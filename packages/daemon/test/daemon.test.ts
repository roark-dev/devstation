import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ApiErrorSchema, NotImplementedError, OverviewSchema, ROUTES, STATE_FILES, ServerEventSchema, type Logger } from "@devstation/contracts";
import type { Exec } from "@devstation/ingest";
import { MemoryStore } from "@devstation/store";
import { ConfigFileError, loadConfig, stateDir } from "../src/config.ts";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { Scheduler } from "../src/scheduler.ts";
import { stubModules } from "../src/stubs.ts";
import { parseArgs, runCli, type CliIo } from "../src/cli.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const tmpDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-daemon-test-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("config", () => {
  it("DEVSTATION_HOME overrides ~/.devstation", () => {
    expect(stateDir({ DEVSTATION_HOME: "/x/y" })).toBe("/x/y");
    expect(stateDir({ HOME: "/home/u" })).toBe("/home/u/.devstation");
  });

  it("missing config file means defaults", () => {
    expect(loadConfig(tmp()).ports.daemon).toBe(4700);
  });

  it("reports the offending field of an invalid config", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ports: { daemon: "x" } }));
    expect(() => loadConfig(dir)).toThrow(ConfigFileError);
    expect(() => loadConfig(dir)).toThrow(/ports\.daemon/);
  });
});

describe("scheduler", () => {
  it("never overlaps a job with itself", async () => {
    const s = new Scheduler(quiet);
    let concurrent = 0;
    let maxConcurrent = 0;
    const gate = { release: (): void => undefined };
    s.add("slow", 1000, async () => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise<void>((r) => (gate.release = r));
      concurrent--;
    });
    const first = s.runNow("slow");
    const second = s.runNow("slow");
    gate.release();
    await Promise.all([first, second]);
    expect(maxConcurrent).toBe(1);
    expect(s.status()[0]).toMatchObject({ runs: 1, skipped: 1, last_ok: true });
  });

  it("records failures and keeps going", async () => {
    const s = new Scheduler(quiet);
    let n = 0;
    s.add("flaky", 1000, () => (++n === 1 ? Promise.reject(new Error("boom")) : Promise.resolve()));
    await s.runNow("flaky");
    expect(s.status()[0]).toMatchObject({ last_ok: false, last_error: "boom" });
    await s.runNow("flaky");
    expect(s.status()[0]).toMatchObject({ last_ok: true, last_error: null, runs: 2 });
  });

  it("logs a useful message, the error name and its cause, never an empty error", async () => {
    const warn = vi.fn();
    const s = new Scheduler({ ...quiet, warn });
    // The live failure: the store was unreachable and the AWS SDK rethrew Node's empty-message AggregateError.
    const refused = Object.assign(new AggregateError([new Error("connect ECONNREFUSED ::1:9000"), new Error("connect ECONNREFUSED 127.0.0.1:9000")]), { code: "ECONNREFUSED" });
    s.add("indexer", 1000, () => Promise.reject(refused));
    s.add("wrapped", 1000, () => Promise.reject(new Error("could not list", { cause: refused })));
    s.add("nothing", 1000, () => Promise.reject(undefined as unknown as Error));
    await Promise.all([s.runNow("indexer"), s.runNow("wrapped"), s.runNow("nothing")]);
    expect(warn).toHaveBeenCalledWith("job indexer failed", {
      error: "ECONNREFUSED: connect ECONNREFUSED ::1:9000; connect ECONNREFUSED 127.0.0.1:9000",
      error_name: "AggregateError",
    });
    expect(warn).toHaveBeenCalledWith("job wrapped failed", expect.objectContaining({ error: "could not list", error_cause: expect.stringMatching(/^AggregateError: ECONNREFUSED/) as unknown }));
    expect(warn).toHaveBeenCalledWith("job nothing failed", { error: "non-Error rejection: undefined", error_name: "undefined" });
    for (const st of s.status()) expect(st.last_error).not.toBe("");
  });

  it("logs a NotImplemented stub failure once, not every tick", async () => {
    const warn = vi.fn();
    const s = new Scheduler({ ...quiet, warn });
    s.add("stub", 1000, () => Promise.reject(new NotImplementedError("x")));
    await s.runNow("stub");
    await s.runNow("stub");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

const parseSse = (chunk: Uint8Array | undefined): unknown => JSON.parse(new TextDecoder().decode(chunk).replace(/^data: /, "").trim());

describe("daemon skeleton", () => {
  let d: RunningDaemon | null = null;
  afterEach(async () => {
    await d?.stop();
    d = null;
  });

  async function start(): Promise<{ d: RunningDaemon; dir: string }> {
    const dir = tmp();
    // Stub modules: with the default config the real ones would dial the canonical ports (5432 is another project's).
    d = await startDaemon({ stateDir: dir, port: 0, log: quiet, jobs: false, modules: stubModules });
    return { d, dir };
  }

  it("binds 127.0.0.1 and serves /api/health", async () => {
    const { d: daemon } = await start();
    const addr = daemon.server.address();
    expect(typeof addr === "object" && addr?.address).toBe("127.0.0.1");
    const res = await fetch(`${daemon.url}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, pid: process.pid });
  });

  it("answers every stubbed route with a 501 ApiError", async () => {
    const { d: daemon } = await start();
    for (const [name, r] of Object.entries(ROUTES)) {
      // Daemon-owned routes answer for real; guarded settings routes need the UI's token (settings.test.ts).
      if (name === "health" || name === "system" || name === "overview" || name === "configGet" || "guarded" in r) continue;
      const p = r.path.replace(/:\w+/g, "x");
      const body = name === "telemetryList" ? { kind: "agent" } : name === "telemetryGet" ? { kind: "agent", id: "x" } : name === "telemetrySearch" ? { kind: "agent", query: "x" } : name === "repoAdd" || name === "worktreeAdopt" ? { path: "/x" } : name === "worktreeCreate" ? { repo: "x", branch: "y" } : name === "worktreeKeep" ? { hours: 1 } : {};
      const res = await fetch(`${daemon.url}${p}`, { method: r.method, body: r.method === "POST" ? JSON.stringify(body) : undefined });
      expect(res.status, name).toBe(501);
      expect(ApiErrorSchema.safeParse(await res.json()).success).toBe(true);
    }
  });

  it("the overview degrades instead of failing: every unreadable input becomes a warning", async () => {
    const { d: daemon } = await start();
    const res = await fetch(`${daemon.url}/api/overview`);
    expect(res.status).toBe(200);
    const o = OverviewSchema.parse(await res.json());
    expect(o.worktrees).toEqual([]);
    expect(o.pipeline.warnings.map((w) => w.code)).toEqual(
      expect.arrayContaining(["unavailable:storage", "unavailable:worktrees", "unavailable:health", "unavailable:orphans"]),
    );
  });

  it("rejects invalid bodies with 400 and unknown paths with 404", async () => {
    const { d: daemon } = await start();
    const bad = await fetch(`${daemon.url}/api/repos`, { method: "POST", body: JSON.stringify({ path: "relative" }) });
    expect(bad.status).toBe(400);
    const junk = await fetch(`${daemon.url}/api/repos`, { method: "POST", body: "{not json" });
    expect(junk.status).toBe(400);
    const none = await fetch(`${daemon.url}/api/nope`);
    expect(none.status).toBe(404);
  });

  it("writes an audit entry for every mutating call", async () => {
    const { d: daemon, dir } = await start();
    await fetch(`${daemon.url}/api/reap`, { method: "POST", headers: { "x-devstation-actor": "ui" }, body: JSON.stringify({ dry_run: true }) });
    const lines = fs.readFileSync(path.join(dir, "audit.log"), "utf8").trim().split("\n");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ actor: "ui", action: "reap", ok: false });
  });

  it("system reports config, images and the state dir", async () => {
    const { d: daemon, dir } = await start();
    const res = await fetch(`${daemon.url}/api/system`);
    expect(await res.json()).toMatchObject({ state_dir: dir, images: { collector: expect.stringContaining("0.167.0") as unknown } });
  });

  it("streams server events over SSE", async () => {
    const { d: daemon } = await start();
    const ctrl = new AbortController();
    const res = await fetch(`${daemon.url}/api/events`, { signal: ctrl.signal });
    const reader = res.body?.getReader();
    const first = await reader?.read();
    daemon.events.notify({ level: "warning", title: "t", body: "b", link: "/worktrees/x" });
    const second = await reader?.read();
    ctrl.abort();
    expect(ServerEventSchema.parse(parseSse(first?.value))).toMatchObject({ type: "hello" });
    expect(ServerEventSchema.parse(parseSse(second?.value))).toMatchObject({ type: "notification", notification: { link: "/worktrees/x" } });
  });

  it("refuses to start when its port is taken", async () => {
    const { d: daemon } = await start();
    await expect(startDaemon({ stateDir: tmp(), port: daemon.port, log: quiet, jobs: false, modules: stubModules })).rejects.toThrow(/already in use/);
  });
});

function fakeIo(dir: string, home: string, calls: { url: string; body: unknown }[] = []): CliIo & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return {
    outs,
    errs,
    out: (x) => outs.push(x),
    err: (x) => errs.push(x),
    env: { DEVSTATION_HOME: dir, HOME: home },
    cwd: dir,
    fetch: ((url: string, init?: RequestInit) => {
      calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      return Promise.resolve(new Response(JSON.stringify({ id: "x" }), { status: 200 }));
    }) as typeof fetch,
    spawnDaemon: () => undefined,
    openUrl: () => undefined,
    e2e: (o) => {
      o.out(`e2e replay=${String(o.replay)}`);
      return Promise.resolve(true);
    },
  };
}

/** No brew on PATH (127), and launchctl bootstrap fails. */
const failingBootstrap: Exec = (cmd, args) =>
  Promise.resolve(cmd === "launchctl" && args[0] === "bootstrap" ? { code: 5, stdout: "", stderr: "Bootstrap failed: 5" } : { code: 127, stdout: "", stderr: "" });

describe("cli", () => {
  it("parses words and flags", () => {
    expect(parseArgs(["worktree", "create", "feat/x", "--repo", "acme", "--json"])).toEqual({
      words: ["worktree", "create", "feat/x"],
      flags: { repo: "acme", json: true },
    });
  });

  it("shell-init prints the hook for zsh or bash without a daemon, and refuses other shells", async () => {
    const io = fakeIo(tmp(), tmp());
    expect(await runCli(["shell-init", "zsh"], io)).toBe(0);
    expect(io.outs.join("")).toContain("add-zsh-hook precmd _devstation_hook");
    expect(await runCli(["shell-init", "bash"], io)).toBe(0);
    expect(io.outs.join("")).toContain("PROMPT_COMMAND");
    expect(await runCli(["shell-init", "fish"], io)).toBe(2);
  });

  it("install registers colima and the LaunchAgent under $HOME (a temp dir); a rerun changes nothing; --dry-run only reads", async () => {
    const home = tmp();
    const calls: string[][] = [];
    let registered = false;
    let loaded = false;
    const exec: Exec = (cmd, args) => {
      calls.push([cmd, ...args]);
      const ok = { code: 0, stdout: "", stderr: "" };
      if (cmd === "brew" && args[1] === "info") return Promise.resolve({ ...ok, stdout: JSON.stringify([{ name: "colima", registered }]) });
      if (cmd === "brew" && args[1] === "start") registered = true;
      if (cmd === "launchctl" && args[0] === "bootstrap") loaded = true;
      if (cmd === "launchctl" && args[0] === "print") return Promise.resolve({ ...ok, code: loaded ? 0 : 113 });
      return Promise.resolve(ok);
    };
    const io = { ...fakeIo(tmp(), home), exec };

    expect(await runCli(["install", "--dry-run", "--json"], io)).toBe(0);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(calls).toEqual([["brew", "services", "info", "colima", "--json"]]);
    expect(JSON.parse(io.outs.at(-1) ?? "")).toMatchObject({ dry_run: true, docker_at_login: { action: "registering" }, daemon_at_login: { action: "would install" } });

    calls.length = 0;
    expect(await runCli(["install", "--json"], io)).toBe(0);
    const uid = process.getuid?.() ?? 0;
    expect(calls.slice(1)).toEqual([
      ["brew", "services", "start", "colima"],
      ["launchctl", "bootout", `gui/${uid}/dev.devstation.devstationd`],
      ["launchctl", "bootstrap", `gui/${uid}`, path.join(home, "Library", "LaunchAgents", "dev.devstation.devstationd.plist")],
    ]);
    expect(fs.existsSync(path.join(home, "Library", "LaunchAgents", "dev.devstation.devstationd.plist"))).toBe(true);
    expect(JSON.parse(io.outs.at(-1) ?? "")).toMatchObject({ docker_at_login: { action: "registering" }, daemon_at_login: { action: "installed" } });

    calls.length = 0;
    expect(await runCli(["install", "--json"], io)).toBe(0);
    expect(calls.map((c) => `${c[0]} ${c[1]}`)).toEqual(["brew services", "launchctl print"]);
    expect(JSON.parse(io.outs.at(-1) ?? "")).toMatchObject({ docker_at_login: { action: "registered" }, daemon_at_login: { action: "unchanged", commands: [] } });
  });

  it("install fails (exit 1) when launchctl bootstrap fails", async () => {
    const io = { ...fakeIo(tmp(), tmp()), exec: failingBootstrap };
    expect(await runCli(["install"], io)).toBe(1);
    expect(io.errs.join("")).toContain("Bootstrap failed");
  });

  it("agents setup writes only under $HOME (a temp dir here); --dry-run writes nothing", async () => {
    const home = tmp();
    const io = fakeIo(tmp(), home);
    expect(await runCli(["agents", "setup", "--dry-run"], io)).toBe(0);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(io.outs.join("")).toContain(".claude/settings.json");
    expect(await runCli(["agents", "setup"], io)).toBe(0);
    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")) as { env: Record<string, string> };
    expect(settings.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
    expect(fs.existsSync(path.join(home, ".codex", "config.toml"))).toBe(true);
  });

  it("worktree keep sends hours (default 24) or null with --clear", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const io = fakeIo(tmp(), tmp(), calls);
    expect(await runCli(["worktree", "keep", "a-b-1234", "--hours", "6"], io)).toBe(0);
    expect(await runCli(["worktree", "keep", "a-b-1234"], io)).toBe(0);
    expect(await runCli(["worktree", "keep", "a-b-1234", "--clear"], io)).toBe(0);
    expect(calls.map((c) => [new URL(c.url).pathname, c.body])).toEqual([
      ["/api/worktrees/a-b-1234/keep", { hours: 6 }],
      ["/api/worktrees/a-b-1234/keep", { hours: 24 }],
      ["/api/worktrees/a-b-1234/keep", { hours: null }],
    ]);
  });

  it("telemetry purge: a dry run by default (from the store, no daemon needed); --yes deletes, audits and has the daemon rebuild the index; refuses < 1 day and a down daemon", async () => {
    const NOW = new Date("2026-12-21T12:00:00Z");
    const store = new MemoryStore("b", () => NOW);
    await store.put("agent/codex/logs/2026/10/01/10/a.json.gz", "x".repeat(10));
    await store.put("agent/claude-code/traces/2026/10/02/10/b.json.gz", "x".repeat(20));
    await store.put("agent/claude-code/logs/2026/12/20/10/c.json.gz", "x".repeat(5));
    const keys = (): string[] => [...store.objects.keys()].toSorted();
    const all = keys();
    const dir = tmp();
    const calls: { url: string; body: unknown }[] = [];
    const io = { ...fakeIo(dir, tmp(), calls), store: () => store, now: () => NOW };

    expect(await runCli(["telemetry", "purge", "--older-than", "30"], io)).toBe(0);
    expect(keys()).toEqual(all);
    expect(JSON.parse(io.outs.join(""))).toMatchObject({ dry_run: true, older_than_days: 30, tool: null, keep_from: "2026-11-21", total: { objects: 2, bytes: 30 } });
    expect(io.errs.join("")).toMatch(/dry run, nothing deleted; add --yes/);
    expect(await runCli(["telemetry", "purge", "--older-than", "30", "--yes", "--dry-run"], io)).toBe(0);
    expect(keys()).toEqual(all);
    expect(calls).toEqual([]);

    for (const bad of [["--older-than", "0"], ["--older-than", "x"], [], ["--older-than", "30", "--tool", "other"]]) {
      expect(await runCli(["telemetry", "purge", ...bad], io)).toBe(2);
    }
    const down = { ...io, fetch: () => Promise.reject(new TypeError("fetch failed")) };
    expect(await runCli(["telemetry", "purge", "--older-than", "30", "--yes"], down)).toBe(4);
    expect(keys()).toEqual(all);

    io.outs.length = 0;
    expect(await runCli(["telemetry", "purge", "--older-than", "30", "--tool", "codex", "--yes"], io)).toBe(0);
    expect(keys()).toEqual(all.filter((k) => !k.startsWith("agent/codex/")));
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/health", "/api/index/rebuild"]);
    expect(JSON.parse(io.outs.join(""))).toMatchObject({ dry_run: false, deleted: { tool: "codex", total: { objects: 1, bytes: 10 } } });
    const audit = fs.readFileSync(path.join(dir, STATE_FILES.auditLog), "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(audit).toEqual([{ at: NOW.toISOString(), actor: "cli", action: "agentPurge", target: null, ok: true, detail: { older_than_days: 30, tool: "codex", keep_from: "2026-11-21", objects: 1, bytes: 10 } }]);
  });

  it("e2e runs the end-to-end script and exits non-zero when a step fails", async () => {
    const io = fakeIo(tmp(), tmp());
    expect(await runCli(["e2e", "--replay"], io)).toBe(0);
    expect(io.outs).toContain("e2e replay=true");
    expect(await runCli(["e2e"], { ...io, e2e: () => Promise.resolve(false) })).toBe(1);
  });

  it("calls the daemon API and reports a down daemon clearly", async () => {
    const dir = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: { DEVSTATION_HOME: dir },
      cwd: dir,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
      spawnDaemon: () => undefined,
      openUrl: () => undefined,
    };
    expect(await runCli(["worktree", "list"], io)).toBe(4);
    expect(err.join("")).toMatch(/not reachable/);
  });

  it("round-trips through a running daemon", async () => {
    const dir = tmp();
    const daemon = await startDaemon({ stateDir: dir, port: 0, log: quiet, jobs: false, modules: stubModules });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ports: { daemon: daemon.port } }));
    const err: string[] = [];
    const io: CliIo = { out: () => undefined, err: (s) => err.push(s), env: { DEVSTATION_HOME: dir }, cwd: dir, fetch, spawnDaemon: () => undefined, openUrl: () => undefined };
    expect(await runCli(["reap", "--dry-run"], io)).toBe(3);
    expect(err.join("")).toMatch(/not_implemented/);
    await daemon.stop();
  });
});
