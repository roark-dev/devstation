/**
 * `devstation` CLI: a thin client of the daemon API (DESIGN.md "CLI"). Every read command
 * takes --json. Five commands run locally by design: `install` sets up the login items (Docker
 * and devstationd itself), `shell-init` prints the shell hook (it runs
 * at every shell start and must not need the daemon), `agents setup` edits the user's own agent
 * settings under $HOME, `e2e` starts its own isolated station, and `telemetry purge` deletes from
 * the store itself (the daemon's purge route is web-UI-only) and then has the daemon rebuild the index.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentPurgeInputSchema, MANIFEST_FILE, ROUTES, STATE_FILES, UI_PATHS, type DevstationConfig, type RouteName, type StoreClient } from "@devstation/contracts";
import { agentPurgePlan, agentsSetup, ensureColimaAtLogin, execFileRunner, installLaunchAgent, purgeAgent, shellInit, type Exec } from "@devstation/ingest";
import { S3Store } from "@devstation/store";
import { appendJsonLine, loadConfig, stateDir } from "./config.ts";

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetch: typeof fetch;
  /** Starts devstationd in the background (overridable in tests). */
  spawnDaemon: () => void;
  openUrl: (url: string) => void;
  /** Runs the end-to-end script; resolves true when every step passed (overridable in tests). */
  e2e?: (opts: { replay: boolean; out: (s: string) => void }) => Promise<boolean>;
  /** The object store for `telemetry purge` (default an S3Store on `config.store`; tests pass a MemoryStore). */
  store?: (config: DevstationConfig) => StoreClient;
  now?: () => Date;
  /** Runs brew and launchctl for `install` (default: the real commands; tests pass a recorder). */
  exec?: Exec;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, notImplemented: 3, daemonDown: 4 } as const;

interface Parsed {
  words: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[]): Parsed {
  const words: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const next = argv[i + 1];
        const valueFlags = new Set(["repo", "path", "hours", "older-than", "tool"]);
        if (valueFlags.has(a.slice(2)) && next !== undefined && !next.startsWith("--")) {
          flags[a.slice(2)] = next;
          i++;
        } else flags[a.slice(2)] = true;
      }
    } else words.push(a);
  }
  return { words, flags };
}

export const USAGE = `usage: devstation <command> [--json]

  install [--dry-run] | up | down | status | doctor
  agents setup | shell-init
  repo add [path]
  worktree create <branch> [--repo <name>] [--path <dir>]
  worktree adopt [path] | worktree list | worktree rm <id> [--dry-run]
  worktree keep <id> [--hours <n> | --clear]
  reap [--dry-run] | db reset <id> [--from-scratch]
  agents setup [--dry-run] | shell-init [zsh|bash]
  index rebuild | open [ui-path] | e2e [--replay]
  telemetry purge --older-than <days> [--tool claude-code|codex] [--dry-run | --yes]`;

/** Finds the repo name from the nearest devstation.json above `dir`. */
export function repoFromCwd(dir: string): string | null {
  let d = path.resolve(dir);
  for (;;) {
    const f = path.join(d, MANIFEST_FILE);
    if (fs.existsSync(f)) {
      const m = JSON.parse(fs.readFileSync(f, "utf8")) as { name?: unknown };
      return typeof m.name === "string" ? m.name : null;
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

class CliError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const { words, flags } = parseArgs(argv);
  const config = loadConfig(stateDir(io.env));
  const base = `http://127.0.0.1:${config.ports.daemon}`;

  async function call(name: RouteName, params: Record<string, string> = {}, body?: unknown): Promise<unknown> {
    const route = ROUTES[name];
    const p = route.path.replace(/:(\w+)/g, (_m, k: string) => encodeURIComponent(params[k] ?? ""));
    let res: Response;
    try {
      res = await io.fetch(`${base}${p}`, {
        method: route.method,
        headers: { "content-type": "application/json", "x-devstation-actor": "cli" },
        body: route.method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      });
    } catch {
      throw new CliError(EXIT.daemonDown, `devstationd is not reachable at ${base}; run \`devstation up\``);
    }
    const json: unknown = await res.json();
    if (!res.ok) {
      const msg = (json as { error?: { code?: string; message?: string } }).error;
      throw new CliError(res.status === 501 ? EXIT.notImplemented : EXIT.failed, `${msg?.code ?? res.status}: ${msg?.message ?? "request failed"}`);
    }
    return json;
  }

  async function daemonUp(): Promise<boolean> {
    try {
      const r = await io.fetch(`${base}/api/health`);
      return r.ok;
    } catch {
      return false;
    }
  }

  const print = (v: unknown): void => {
    // Human formatting per command lands in Phase 2; JSON is the stable form either way.
    io.out(flags.json === true ? JSON.stringify(v) : JSON.stringify(v, null, 2));
  };

  const cmd = words.join(" ");
  const arg = (i: number): string | undefined => words[i];
  try {
    switch (true) {
      case cmd === "up": {
        if (!(await daemonUp())) {
          io.spawnDaemon();
          const deadline = Date.now() + 15_000;
          while (!(await daemonUp())) {
            if (Date.now() > deadline) throw new CliError(EXIT.daemonDown, "devstationd did not start within 15 seconds");
            await new Promise((r) => setTimeout(r, 250));
          }
        }
        print(await call("stackUp"));
        return EXIT.ok;
      }
      case cmd === "down":
        print(await call("stackDown"));
        return EXIT.ok;
      case cmd === "status":
        print(await call("overview"));
        return EXIT.ok;
      case cmd === "doctor": {
        const r = (await call("doctor")) as { ok?: boolean };
        print(r);
        return r.ok === true ? EXIT.ok : EXIT.failed;
      }
      case cmd === "repo add" || (words[0] === "repo" && words[1] === "add"):
        print(await call("repoAdd", {}, { path: path.resolve(io.cwd, arg(2) ?? ".") }));
        return EXIT.ok;
      case words[0] === "worktree" && words[1] === "create": {
        const branch = arg(2);
        const repo = typeof flags.repo === "string" ? flags.repo : repoFromCwd(io.cwd);
        if (branch === undefined || repo === null) throw new CliError(EXIT.usage, "usage: devstation worktree create <branch> [--repo <name>]");
        const body: Record<string, string> = { repo, branch };
        if (typeof flags.path === "string") body.path = path.resolve(io.cwd, flags.path);
        print(await call("worktreeCreate", {}, body));
        return EXIT.ok;
      }
      case words[0] === "worktree" && words[1] === "adopt":
        print(await call("worktreeAdopt", {}, { path: path.resolve(io.cwd, arg(2) ?? ".") }));
        return EXIT.ok;
      case cmd === "worktree list":
        print(await call("worktreesList"));
        return EXIT.ok;
      case words[0] === "worktree" && words[1] === "rm": {
        const id = arg(2);
        if (id === undefined) throw new CliError(EXIT.usage, "usage: devstation worktree rm <id> [--dry-run]");
        print(await call("worktreeRemove", { id }, { dry_run: flags["dry-run"] === true }));
        return EXIT.ok;
      }
      case cmd === "reap":
        print(await call("reap", {}, { dry_run: flags["dry-run"] === true }));
        return EXIT.ok;
      case words[0] === "db" && words[1] === "reset": {
        const id = arg(2);
        if (id === undefined) throw new CliError(EXIT.usage, "usage: devstation db reset <id> [--from-scratch]");
        print(await call("dbReset", { id }, { from_scratch: flags["from-scratch"] === true }));
        return EXIT.ok;
      }
      case cmd === "index rebuild":
        print(await call("indexRebuild"));
        return EXIT.ok;
      case cmd === "telemetry purge": {
        const parsed = AgentPurgeInputSchema.safeParse({
          older_than_days: typeof flags["older-than"] === "string" ? Number(flags["older-than"]) : Number.NaN,
          ...(typeof flags.tool === "string" ? { tool: flags.tool } : {}),
        });
        if (!parsed.success) throw new CliError(EXIT.usage, "usage: devstation telemetry purge --older-than <days ≥ 1> [--tool claude-code|codex] [--dry-run | --yes]");
        const store = (io.store ?? ((c: DevstationConfig) => new S3Store(c.store)))(config);
        const now = (io.now ?? (() => new Date()))();
        if (flags.yes !== true || flags["dry-run"] === true) {
          print({ dry_run: true, ...(await agentPurgePlan(store, parsed.data, now)).preview });
          io.err("devstation: dry run, nothing deleted; add --yes to delete");
          return EXIT.ok;
        }
        // The index must be rebuilt after deleting: refuse up front rather than leave it stale.
        if (!(await daemonUp())) throw new CliError(EXIT.daemonDown, `devstationd is not reachable at ${base}; it rebuilds the index after a purge: run \`devstation up\` first`);
        const deleted = await purgeAgent(store, parsed.data, now);
        appendJsonLine(path.join(stateDir(io.env), STATE_FILES.auditLog), {
          at: now.toISOString(),
          actor: "cli",
          action: "agentPurge",
          target: null,
          ok: true,
          detail: { older_than_days: deleted.older_than_days, tool: deleted.tool, keep_from: deleted.keep_from, objects: deleted.total.objects, bytes: deleted.total.bytes },
        });
        print({ dry_run: false, deleted, index: await call("indexRebuild") });
        return EXIT.ok;
      }
      case words[0] === "open": {
        const target = arg(1) ?? UI_PATHS.overview;
        io.openUrl(`${base}${target.startsWith("/") ? target : `/${target}`}`);
        return EXIT.ok;
      }
      case words[0] === "worktree" && words[1] === "keep": {
        const id = arg(2);
        const hours = flags.clear === true ? null : Number(typeof flags.hours === "string" ? flags.hours : 24);
        if (id === undefined || (hours !== null && !(hours > 0))) throw new CliError(EXIT.usage, "usage: devstation worktree keep <id> [--hours <n> | --clear]");
        print(await call("worktreeKeep", { id }, { hours }));
        return EXIT.ok;
      }
      case cmd === "install": {
        // Login items: Docker (colima via brew services) and devstationd (its LaunchAgent). Both are
        // idempotent; --dry-run only reads. Runs locally: it is how the daemon gets started at all.
        const home = io.env.HOME ?? os.homedir();
        const exec = io.exec ?? execFileRunner;
        const dryRun = flags["dry-run"] === true;
        const devstationHome = io.env.DEVSTATION_HOME;
        try {
          const docker = await ensureColimaAtLogin(exec, dryRun);
          const agent = await installLaunchAgent({ home, launchctl: exec, dryRun, ...(devstationHome === undefined ? {} : { devstationHome }) });
          print({
            dry_run: dryRun,
            docker_at_login: { action: docker.action, detail: docker.detail, command: docker.command },
            daemon_at_login: {
              plist: agent.path,
              action: agent.changed ? (dryRun ? "would install" : "installed") : "unchanged",
              commands: agent.commands,
            },
          });
        } catch (err) {
          throw new CliError(EXIT.failed, err instanceof Error ? err.message : String(err));
        }
        return EXIT.ok;
      }
      case cmd === "agents setup": {
        const home = io.env.HOME ?? os.homedir();
        const r = await agentsSetup({ home, dryRun: flags["dry-run"] === true, config });
        print({
          dry_run: r.dryRun,
          changes: r.changes.map((c) => ({ file: c.file, action: c.action, backup: c.backup, removed: c.removed, ...(r.dryRun ? { content: c.content } : {}) })),
        });
        return EXIT.ok;
      }
      case words[0] === "shell-init": {
        const shell = arg(1) ?? path.basename(io.env.SHELL ?? "zsh");
        if (shell !== "zsh" && shell !== "bash") throw new CliError(EXIT.usage, "usage: devstation shell-init [zsh|bash]");
        io.out(shellInit(shell));
        return EXIT.ok;
      }
      case words[0] === "e2e": {
        const run = io.e2e ?? (async (o: { replay: boolean; out: (s: string) => void }) => (await import("./e2e.ts")).runE2e(o));
        return (await run({ replay: flags.replay === true, out: io.out })) ? EXIT.ok : EXIT.failed;
      }
      default:
        io.err(USAGE);
        return EXIT.usage;
    }
  } catch (err) {
    if (err instanceof CliError) {
      io.err(`devstation: ${err.message}`);
      return err.code;
    }
    throw err;
  }
}
