/**
 * `devstation e2e` (DESIGN.md "End-to-end script"): the single test that says the station works.
 * It starts an isolated station (temp state dir and HOME, free ports, its own Compose project),
 * runs the seven steps against it through the CLI, the HTTP API and the MCP endpoint, asserts each
 * result, and tears everything down. `--replay` replays the recorded Claude Code and Codex fixtures
 * through the collector instead of running the live tools, so it spends no tokens.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parse as parseToml } from "smol-toml";
import {
  ENV_FILE_NAME,
  MCP_PATH,
  SIGNALS,
  TelemetryListOutputSchema,
  appWorktreePrefix,
  blockPorts,
  parseEnvFile,
  type SessionListItem,
  type Signal,
  type TelemetryListInput,
  type TelemetryListOutput,
  type WorktreeEntry,
} from "@devstation/contracts";
import { loadFixture } from "@devstation/contracts/fixtures";
import { agentsSetup, postOtlp, shellInit } from "@devstation/ingest";
import { portFree } from "./daemon.ts";
import { startStation, type Station, type StationOptions } from "./station.ts";

export const E2E_REPO = "e2efix";
const FIXTURE_APP = path.resolve(import.meta.dirname, "..", "..", "fixture-app");

export interface StepResult {
  n: number;
  title: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface E2eState {
  repoRoot: string;
  a: WorktreeEntry;
  b: WorktreeEntry;
  apps: Map<string, ChildProcess[]>;
  agentObjectsBefore: number;
  envA: string;
}

// ---------------------------------------------------------------- helpers

function gitEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) e[k] = v;
  return { ...e, GIT_AUTHOR_NAME: "devstation e2e", GIT_AUTHOR_EMAIL: "e2e@example.invalid", GIT_COMMITTER_NAME: "devstation e2e", GIT_COMMITTER_EMAIL: "e2e@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: gitEnv() }, (err, stdout, stderr) => {
      if (err === null) resolve(stdout);
      else reject(new Error(`git ${args.join(" ")}: ${stderr.trim()}`));
    });
  });
}

/** A bare origin and a primary checkout holding a copy of the fixture app (the repo contract). */
export async function makeFixtureRepo(base: string, name = E2E_REPO): Promise<string> {
  const remote = path.join(base, "origin.git");
  const root = path.join(base, name);
  await git(base, "init", "-q", "--bare", "-b", "main", remote);
  fs.mkdirSync(root);
  for (const d of ["src", "migrations", "seed"]) fs.cpSync(path.join(FIXTURE_APP, d), path.join(root, d), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE_APP, "devstation.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(root, "devstation.json"), `${JSON.stringify({ ...manifest, name }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name, private: true, type: "module" }, null, 2)}\n`);
  fs.writeFileSync(path.join(root, ".gitignore"), ".env.devstation\nnode_modules/\n");
  await git(root, "init", "-q", "-b", "main");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "fixture app");
  await git(root, "remote", "add", "origin", remote);
  await git(root, "push", "-q", "-u", "origin", "main");
  return fs.realpathSync(root);
}

/** Env for app processes: nothing inherited that the worktree's env file should decide. */
function appEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(?:OTEL_|PORT_|DEVSTATION_|GIT_)/.test(k) && k !== "TRACEPARENT" && k !== "TRACESTATE" && k !== "DATABASE_URL") env[k] = v;
  }
  return env;
}

/** Runs `node <args>` in a worktree as its repo commands run: env from the worktree's env file only. */
export function runNode(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { cwd, env: appEnv(), timeout: 60_000 }, (err, stdout, stderr) => {
      if (err === null) resolve(`${stdout}${stderr}`);
      else reject(new Error(`node ${args.join(" ")} in ${cwd}: ${stderr.trim() || err.message}`));
    });
  });
}

export function startApp(cwd: string, service: "api" | "worker"): ChildProcess {
  return spawn(process.execPath, [`src/${service}.ts`], { cwd, env: appEnv(), stdio: ["ignore", "ignore", "pipe"] });
}

export async function stopApps(apps: readonly ChildProcess[]): Promise<void> {
  await Promise.all(
    apps.map(
      (c) =>
        new Promise<void>((resolve) => {
          if (c.exitCode !== null || c.signalCode !== null) {
            resolve();
            return;
          }
          const t = setTimeout(() => c.kill("SIGKILL"), 5_000);
          c.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
          c.kill("SIGTERM");
        }),
    ),
  );
}

export async function poll<T>(what: string, fn: () => Promise<T | null>, timeoutMs: number, everyMs = 500): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const v = await fn();
      if (v !== null) return v;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}${last === "" ? "" : ` (last error: ${last})`}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

function check(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

export function envOf(wt: WorktreeEntry): Record<string, string> {
  return parseEnvFile(fs.readFileSync(path.join(wt.path, ENV_FILE_NAME), "utf8"));
}

export async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- replay

const TIME_KEYS = new Set(["timeUnixNano", "observedTimeUnixNano", "startTimeUnixNano", "endTimeUnixNano"]);

function minTime(v: unknown, acc: { min: bigint | null }): void {
  if (Array.isArray(v)) for (const x of v) minTime(x, acc);
  else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      if (TIME_KEYS.has(k) && typeof x === "string" && /^\d+$/.test(x) && x !== "0") {
        const t = BigInt(x);
        if (acc.min === null || t < acc.min) acc.min = t;
      } else minTime(x, acc);
    }
  }
}

/**
 * A recorded export request moved to now and tagged with the worktree: every OTLP time field and
 * `event.timestamp` shifts by the same amount, and `devstation.worktree`/`devstation.repo` are
 * rewritten wherever they appear (resource and event attributes), as the shell hook would set them.
 */
export function rebaseRequest(v: unknown, shiftNs: bigint, worktree: string, repo: string): unknown {
  if (Array.isArray(v)) return v.map((x) => rebaseRequest(x, shiftNs, worktree, repo));
  if (typeof v !== "object" || v === null) return v;
  const o = v as Record<string, unknown>;
  if (typeof o.key === "string" && typeof o.value === "object" && o.value !== null) {
    if (o.key === "devstation.worktree") return { key: o.key, value: { stringValue: worktree } };
    if (o.key === "devstation.repo") return { key: o.key, value: { stringValue: repo } };
    const sv = (o.value as { stringValue?: unknown }).stringValue;
    if (o.key === "event.timestamp" && typeof sv === "string" && !Number.isNaN(Date.parse(sv))) {
      return { key: o.key, value: { stringValue: new Date(Date.parse(sv) + Number(shiftNs / 1_000_000n)).toISOString() } };
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    out[k] = TIME_KEYS.has(k) && typeof x === "string" && /^\d+$/.test(x) && x !== "0" ? (BigInt(x) + shiftNs).toString() : rebaseRequest(x, shiftNs, worktree, repo);
  }
  return out;
}

const TOKEN_BEARING = /token_count|input_tokens/;

/**
 * Posts the Claude Code and Codex fixtures to the collector as if both ran in `worktree` just now.
 * As live, each tool's token-bearing log exports (and everything after them) arrive `lateMs`
 * after the session's first records, so a reader sees the session before its token totals.
 */
export async function replayAgentFixtures(otlpBase: string, worktree: string, repo: string, opts: { now?: Date; lateMs?: number } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const sources = ["claude-code", "codex"] as const;
  const acc: { min: bigint | null } = { min: null };
  for (const s of sources) for (const sig of SIGNALS) minTime(loadFixture(s, sig), acc);
  const shift = BigInt(now.getTime() - 120_000) * 1_000_000n - (acc.min ?? 0n);
  const early: [Signal, unknown][] = [];
  const late: [Signal, unknown][] = [];
  for (const s of sources) {
    for (const sig of SIGNALS) {
      const reqs = loadFixture(s, sig);
      const cut = sig === "logs" ? reqs.findIndex((r) => TOKEN_BEARING.test(JSON.stringify(r))) : -1;
      reqs.forEach((req, i) => {
        (cut >= 0 && i >= cut ? late : early).push([sig, rebaseRequest(req, shift, worktree, repo)]);
      });
    }
  }
  for (const [sig, req] of early) await postOtlp(otlpBase, sig, req);
  if (late.length > 0 && (opts.lateMs ?? 0) > 0) await new Promise((r) => setTimeout(r, opts.lateMs));
  for (const [sig, req] of late) await postOtlp(otlpBase, sig, req);
  return early.length + late.length;
}

// ---------------------------------------------------------------- live agents

const q = (a: string): string => `'${a.replaceAll("'", `'\\''`)}'`;

function tomlInline(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlInline).join(", ")}]`;
  if (typeof v === "object" && v !== null) {
    return `{ ${Object.entries(v)
      .map(([k, x]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlInline(x)}`)
      .join(", ")} }`;
  }
  throw new Error(`no TOML form for ${String(v)}`);
}

/**
 * Runs one short headless Claude Code and one Codex session in the worktree, with telemetry passed
 * per command from what `agents setup` wrote into the station's temporary HOME, and the worktree
 * tag from the `shell-init` hook. The user's own config files are never read or written.
 */
async function runLiveAgents(s: Station, worktreePath: string): Promise<string> {
  await agentsSetup({ home: s.home, dryRun: false, config: s.config });
  const hook = path.join(s.home, "hook.zsh");
  fs.writeFileSync(hook, shellInit("zsh"));
  const run = (argv: readonly string[]): Promise<void> => {
    const script = `source ${q(hook)}\ncd ${q(worktreePath)}\n_devstation_hook\nexec ${argv.map(q).join(" ")} < /dev/null`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OTEL_") && k !== "TRACEPARENT" && k !== "TRACESTATE"));
    return new Promise((resolve, reject) => {
      execFile("zsh", ["-f", "-c", script], { env, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err === null) resolve();
        else reject(new Error(`${argv[0] ?? "?"} failed: ${stderr.slice(-1000)}`));
      });
    });
  };
  const settings = JSON.parse(fs.readFileSync(path.join(s.home, ".claude", "settings.json"), "utf8")) as { env: Record<string, string> };
  await run(["claude", "-p", "Reply with exactly the word ok.", "--model", "claude-haiku-5-5", "--settings", JSON.stringify({ env: settings.env }), "--setting-sources", "project", "--strict-mcp-config"]);
  const codex = parseToml(fs.readFileSync(path.join(s.home, ".codex", "config.toml"), "utf8")) as { otel: Record<string, unknown> };
  const overrides = Object.entries(codex.otel).flatMap(([k, v]) => ["-c", `otel.${k}=${tomlInline(v)}`]);
  await run(["codex", "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "-s", "read-only", ...overrides, "Reply with exactly the word ok. Do not run any commands."]);
  return "ran claude -p and codex exec in the first worktree";
}

// ---------------------------------------------------------------- MCP

export async function mcpList(s: Station, input: TelemetryListInput): Promise<TelemetryListOutput> {
  const client = new Client({ name: "devstation-e2e", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}${MCP_PATH}`)));
  try {
    const res = await client.callTool({ name: "telemetry_list", arguments: input });
    if (res.isError === true) throw new Error(`telemetry_list failed: ${JSON.stringify(res.content)}`);
    return TelemetryListOutputSchema.parse(res.structuredContent);
  } finally {
    await client.close();
  }
}

async function agentSessions(s: Station): Promise<SessionListItem[]> {
  const out = await mcpList(s, { kind: "agent" });
  return out.kind === "agent" ? out.items : [];
}

async function countPrefix(s: Station, prefix: string): Promise<number> {
  return (await s.store.list(prefix)).length;
}

// ---------------------------------------------------------------- steps

const recent = (t: string | null): boolean => t !== null && Date.now() - Date.parse(t) < 10 * 60_000;

export type Step = { n: number; title: string; run: (s: Station, st: E2eState) => Promise<string> };

export function steps(opts: { replay: boolean }): Step[] {
  return [
    {
      n: 1,
      title: "Create two worktrees of the fixture app; each gets its own port block and database",
      async run(s, st) {
        st.repoRoot = await makeFixtureRepo(s.base);
        const add = await s.cli(["repo", "add", st.repoRoot]);
        check(add.code === 0, `devstation repo add failed: ${add.err}`);
        for (const [key, branch] of [["a", "e2e/first"], ["b", "e2e/second"]] as const) {
          const r = await s.cli(["worktree", "create", branch, "--repo", E2E_REPO, "--json"]);
          check(r.code === 0, `devstation worktree create ${branch} failed: ${r.err}`);
          st[key] = (await s.api("worktreeGet", { id: (JSON.parse(r.out) as WorktreeEntry).id })).entry;
        }
        const { a, b } = st;
        check(a.port_base !== null && b.port_base !== null && a.port_base !== b.port_base, `port blocks not distinct: ${a.port_base} ${b.port_base}`);
        check(a.database !== b.database, "databases not distinct");
        for (const wt of [a, b]) {
          const rows = await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [wt.database]);
          check(rows.length === 1, `database ${wt.database} missing from Postgres`);
        }
        const [ea, eb] = [envOf(a), envOf(b)];
        check(ea.PORT_API !== eb.PORT_API && ea.DATABASE_URL !== eb.DATABASE_URL, "env files share a port or database");
        st.envA = fs.readFileSync(path.join(a.path, ENV_FILE_NAME), "utf8");
        return `${a.id} ports ${a.port_base}-${a.port_base + 9} db ${a.database}; ${b.id} ports ${b.port_base}-${b.port_base + 9} db ${b.database}`;
      },
    },
    {
      n: 2,
      title: "Start both apps and call one endpoint on each",
      async run(_s, st) {
        const out: string[] = [];
        for (const wt of [st.a, st.b]) {
          st.apps.set(wt.id, [startApp(wt.path, "api"), startApp(wt.path, "worker")]);
          const port = envOf(wt).PORT_API ?? "";
          await poll(`${wt.id} api on ${port}`, async () => ((await getJson(`http://127.0.0.1:${port}/healthz`)) as { ok?: boolean }).ok === true || null, 30_000);
          const hello = (await getJson(`http://127.0.0.1:${port}/hello`)) as { hello?: string };
          check(hello.hello === wt.id, `${wt.id} /hello answered ${JSON.stringify(hello)}`);
          out.push(`${wt.id} GET /hello on ${port}`);
        }
        return out.join("; ");
      },
    },
    {
      n: 3,
      title: opts.replay
        ? "Replay one Claude Code and one Codex session in the first worktree (recorded fixtures, no tokens)"
        : "Run one short headless Claude Code and one Codex session in the first worktree",
      async run(s, st) {
        const detail = opts.replay
          ? `replayed ${await replayAgentFixtures(`http://127.0.0.1:${s.config.ports.otlp_http}`, st.a.id, E2E_REPO, { lateMs: 8_000 })} export requests through the collector, token-bearing ones 8 s late`
          : await runLiveAgents(s, st.a.path);
        await poll("agent telemetry from both tools in the bucket", async () => ((await countPrefix(s, "agent/claude-code/")) > 0 && (await countPrefix(s, "agent/codex/")) > 0) || null, 60_000);
        return detail;
      },
    },
    {
      n: 4,
      title: "MCP: each request is listed under its own worktree only; both agent sessions are listed with tool, worktree tag and token totals",
      async run(s, st) {
        const lists = new Map<string, string[]>();
        for (const wt of [st.a, st.b]) {
          const items = await poll(
            `requests of ${wt.id} through MCP`,
            async () => {
              const out = await mcpList(s, { kind: "app", worktree: wt.id });
              return out.kind === "app" && out.items.some((i) => i.unit_name.includes("hello")) ? out.items : null;
            },
            60_000,
          );
          check(items.every((i) => i.worktree === wt.id), `${wt.id} list holds another worktree's request: ${JSON.stringify(items.map((i) => i.worktree))}`);
          lists.set(wt.id, items.map((i) => i.trace_id ?? ""));
        }
        const [ta, tb] = [lists.get(st.a.id) ?? [], lists.get(st.b.id) ?? []];
        check(ta.every((t) => !tb.includes(t)), "a trace is listed under both worktrees");
        // Sessions show up before their token totals (the tools export in batches): wait for both.
        let seen: SessionListItem[] = [];
        const sessions = await poll(
          "both agent sessions with token totals through MCP",
          async () => {
            seen = await agentSessions(s);
            const complete = seen.filter((x) => x.totals.input_tokens + x.totals.output_tokens > 0);
            return new Set(complete.map((x) => x.tool)).size === 2 ? seen : null;
          },
          120_000,
          1_000,
        ).catch((err: unknown) => {
          const got = seen.map((x) => `${x.tool} ${x.session_id} in ${String(x.worktree)}: ${x.totals.input_tokens} in / ${x.totals.output_tokens} out`).join("; ");
          throw new Error(`${err instanceof Error ? err.message : String(err)}; sessions seen: ${got === "" ? "none" : got}`, { cause: err });
        });
        for (const x of sessions) check(x.worktree === st.a.id, `${x.tool} session ${x.session_id} tagged ${String(x.worktree)}, expected ${st.a.id}`);
        return `app: ${ta.length} under ${st.a.id}, ${tb.length} under ${st.b.id}; agent: ${sessions
          .map((x) => `${x.tool} ${x.session_id.slice(0, 8)} in ${String(x.worktree)} (${x.totals.input_tokens} in / ${x.totals.output_tokens} out)`)
          .join(", ")}`;
      },
    },
    {
      n: 5,
      title: "Overview: storage shows non-zero agent and app sizes; both worktrees show listening ports and a recent log time",
      async run(s, st) {
        const o = await poll(
          "the overview to show both worktrees with logs and non-zero storage",
          async () => {
            const ov = await s.api("overview");
            const rows = [st.a.id, st.b.id].map((id) => ov.worktrees.find((r) => r.id === id));
            const ready = ov.storage.agent.bytes > 0 && ov.storage.app.bytes > 0 && rows.every((r) => r !== undefined && r.services.some((x) => x.listening) && recent(r.last_log_at));
            return ready ? ov : null;
          },
          90_000,
          1_000,
        );
        const rows = o.worktrees.filter((r) => r.id === st.a.id || r.id === st.b.id);
        return `agent ${o.storage.agent.bytes} B, app ${o.storage.app.bytes} B; ${rows
          .map((r) => `${r.id}: ${r.services.filter((x) => x.listening).map((x) => `${x.name}:${x.port}`).join(" ")} last log ${r.last_log_at ?? "-"}`)
          .join("; ")}`;
      },
    },
    {
      n: 6,
      title: "Reap the second worktree with `devstation worktree rm`: ports free, database absent, app/ prefix empty, entry reaped",
      async run(s, st) {
        st.agentObjectsBefore = await countPrefix(s, "agent/");
        await stopApps(st.apps.get(st.b.id) ?? []);
        // Let the collector flush the stopped app's last batch before its prefix is deleted.
        await new Promise((r) => setTimeout(r, (s.config.collector.batch_seconds + 2) * 1000));
        const r = await s.cli(["worktree", "rm", st.b.id, "--json"]);
        check(r.code === 0, `devstation worktree rm failed: ${r.err}`);
        const res = JSON.parse(r.out) as { removed: boolean };
        check(res.removed, `worktree rm did not remove ${st.b.id}: ${r.out}`);
        const base = st.b.port_base ?? 0;
        for (const p of blockPorts(s.config.worktree_ports, base)) check(await portFree(p), `port ${p} is still held`);
        check((await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [st.b.database])).length === 0, `database ${st.b.database} still exists`);
        check((await countPrefix(s, appWorktreePrefix(st.b.id))) === 0, `${appWorktreePrefix(st.b.id)} is not empty`);
        const entry = (await s.api("worktreesList")).find((w) => w.id === st.b.id);
        check(entry?.status === "reaped" && entry.port_base === null, `registry entry is ${entry?.status ?? "missing"}`);
        check(!fs.existsSync(st.b.path), `worktree path ${st.b.path} still exists`);
        return `${st.b.id}: ports ${base}-${base + 9} free, ${st.b.database} dropped, ${appWorktreePrefix(st.b.id)} empty, status reaped`;
      },
    },
    {
      n: 7,
      title: "The first worktree is untouched and every agent record is still present",
      async run(s, st) {
        const a = (await s.api("worktreesList")).find((w) => w.id === st.a.id);
        check(a?.status === "active" && a.port_base === st.a.port_base, `first worktree changed: ${JSON.stringify(a)}`);
        check((await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [st.a.database])).length === 1, `database ${st.a.database} is gone`);
        check(fs.readFileSync(path.join(st.a.path, ENV_FILE_NAME), "utf8") === st.envA, "first worktree's env file changed");
        const port = envOf(st.a).PORT_API ?? "";
        check(((await getJson(`http://127.0.0.1:${port}/healthz`)) as { ok?: boolean }).ok === true, "first worktree's api stopped answering");
        const appObjects = await countPrefix(s, appWorktreePrefix(st.a.id));
        check(appObjects > 0, `${appWorktreePrefix(st.a.id)} is empty`);
        const agentObjects = await countPrefix(s, "agent/");
        check(agentObjects >= st.agentObjectsBefore, `agent/ lost objects: ${st.agentObjectsBefore} before, ${agentObjects} after`);
        const sessions = await agentSessions(s);
        check(new Set(sessions.map((x) => x.tool)).size === 2, "an agent session is no longer listed");
        return `${st.a.id} active, database present, api answering, ${appObjects} app objects; agent/ ${st.agentObjectsBefore} -> ${agentObjects} objects, both sessions listed`;
      },
    },
  ];
}

/** Runs the steps in order; stops at the first failure because later steps build on earlier ones. */
export async function runSteps(s: Station, opts: { replay: boolean; out: (line: string) => void }): Promise<{ ok: boolean; results: StepResult[]; state: E2eState }> {
  const st = { apps: new Map(), agentObjectsBefore: 0, envA: "" } as unknown as E2eState;
  const results: StepResult[] = [];
  for (const step of steps(opts)) {
    const t0 = Date.now();
    try {
      const detail = await step.run(s, st);
      results.push({ n: step.n, title: step.title, ok: true, detail, ms: Date.now() - t0 });
      opts.out(`ok   ${step.n}. ${step.title}\n       ${detail} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      results.push({ n: step.n, title: step.title, ok: false, detail, ms: Date.now() - t0 });
      opts.out(`FAIL ${step.n}. ${step.title}\n       ${detail}`);
      return { ok: false, results, state: st };
    }
  }
  return { ok: true, results, state: st };
}

export interface E2eOptions extends StationOptions {
  replay: boolean;
  out: (line: string) => void;
  /** Called with the station after the steps, before teardown (the Chrome test looks at the live UI here). */
  inspect?: (s: Station, state: E2eState) => Promise<void>;
}

/** `devstation e2e`: start an isolated station, bring it up, run the seven steps, tear it down. */
export async function runE2e(opts: E2eOptions): Promise<boolean> {
  opts.out(`devstation e2e${opts.replay ? " --replay" : ""}: starting an isolated station (temp state, free ports, own Compose project)`);
  const s = await startStation(opts);
  let state: E2eState | null = null;
  try {
    const up = await s.cli(["up"]);
    if (up.code !== 0) {
      opts.out(`FAIL devstation up: ${up.err}`);
      return false;
    }
    opts.out(`ok   devstation up (project ${s.project}, daemon ${s.url})`);
    const r = await runSteps(s, opts);
    state = r.state;
    if (r.ok && opts.inspect) await opts.inspect(s, r.state);
    opts.out(r.ok ? "e2e passed: all 7 steps" : `e2e FAILED at step ${r.results.at(-1)?.n ?? "?"}`);
    return r.ok;
  } finally {
    if (state !== null) for (const apps of state.apps.values()) await stopApps(apps);
    await s.teardown();
    opts.out("station torn down");
  }
}
