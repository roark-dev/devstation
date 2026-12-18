import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiErrorSchema, NotImplementedError, ROUTES, ServerEventSchema, type Logger } from "@devstation/contracts";
import { ConfigFileError, loadConfig, stateDir } from "../src/config.ts";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { Scheduler } from "../src/scheduler.ts";
import { parseArgs, runCli, type CliIo } from "../src/cli.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "devstation-daemon-test-"));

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
    d = await startDaemon({ stateDir: dir, port: 0, log: quiet, jobs: false });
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
      if (name === "health" || name === "system") continue;
      const p = r.path.replace(/:\w+/g, "x");
      const body = name === "telemetryList" ? { kind: "agent" } : name === "telemetryGet" ? { kind: "agent", id: "x" } : name === "telemetrySearch" ? { kind: "agent", query: "x" } : name === "repoAdd" || name === "worktreeAdopt" ? { path: "/x" } : name === "worktreeCreate" ? { repo: "x", branch: "y" } : name === "worktreeKeep" ? { hours: 1 } : {};
      const res = await fetch(`${daemon.url}${p}`, { method: r.method, body: r.method === "POST" ? JSON.stringify(body) : undefined });
      expect(res.status, name).toBe(501);
      expect(ApiErrorSchema.safeParse(await res.json()).success).toBe(true);
    }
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

  it("system reports config, pinned images and the state dir", async () => {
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
    await expect(startDaemon({ stateDir: tmp(), port: daemon.port, log: quiet, jobs: false })).rejects.toThrow(/already in use/);
  });
});

describe("cli", () => {
  it("parses words and flags", () => {
    expect(parseArgs(["worktree", "create", "feat/x", "--repo", "acme", "--json"])).toEqual({
      words: ["worktree", "create", "feat/x"],
      flags: { repo: "acme", json: true },
    });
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
    const daemon = await startDaemon({ stateDir: dir, port: 0, log: quiet, jobs: false });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ports: { daemon: daemon.port } }));
    const err: string[] = [];
    const io: CliIo = { out: () => undefined, err: (s) => err.push(s), env: { DEVSTATION_HOME: dir }, cwd: dir, fetch, spawnDaemon: () => undefined, openUrl: () => undefined };
    expect(await runCli(["reap", "--dry-run"], io)).toBe(3);
    expect(err.join("")).toMatch(/not_implemented/);
    await daemon.stop();
  });
});
