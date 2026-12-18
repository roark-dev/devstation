/**
 * M5 (DESIGN.md "Acceptance checks → M5") and the database isolation tests "Clone cleanup",
 * "Interrupted reap", "Orphan sweep" and "Stale build", at module level: real git repos in temp
 * dirs, the fixture app, a throwaway Postgres 18 container, MemoryStore for the bucket, fake gh.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ENV_FILE_NAME,
  REAP_STEPS,
  ReapRunSchema,
  ReaperLogEntrySchema,
  blockPorts,
  parseEnvFile,
  type WorktreeEntry,
} from "@devstation/contracts";
import { shellRunner } from "../src/context.ts";
import { PgClientAdmin } from "../src/pg.ts";
import { netProbe } from "../src/ports.ts";
import { reaperLogPath } from "../src/reaper-log.ts";
import { cleanEnv, getJson, otlpSink, startService, stopAll, waitFor, type Sink } from "./helpers/apps.ts";
import { startPostgres, type PgContainer } from "./helpers/pg-container.ts";
import { commit, push, sh } from "./helpers/repo.ts";
import { station, type Station } from "./helpers/setup.ts";

let pgc: PgContainer;
let sink: Sink;
let s: Station;
const wt: Record<string, WorktreeEntry> = {};
const range = { start: 41000, end: 41999, block_size: 10 };

async function dbNames(): Promise<string[]> {
  return (await pgc.databases()).map((d) => d.datname);
}

beforeAll(async () => {
  pgc = await startPostgres();
  sink = await otlpSink();
  s = station({
    config: { ports: { postgres: pgc.port, otlp_http: sink.port }, postgres: { host: "127.0.0.1" }, reaper: { enabled: true } },
    adapters: { pg: new PgClientAdmin({ host: "127.0.0.1", port: pgc.port, user: "devstation", password: "devstation" }), probe: netProbe, runCommand: shellRunner },
  });
  await s.mod.addRepo(s.repo.root);
  const make = async (key: string, branch: string): Promise<WorktreeEntry> => {
    const e = await s.mod.create("fixture", branch, path.join(s.base, "wt", key));
    wt[key] = e;
    return e;
  };
  const mergedClean = await make("mergedClean", "feat/merged-clean");
  s.gh.merged("feat/merged-clean", commit(mergedClean.path, "a.txt", "a"));
  push(mergedClean.path, "feat/merged-clean");

  const mergedDirty = await make("mergedDirty", "feat/merged-dirty");
  s.gh.merged("feat/merged-dirty", commit(mergedDirty.path, "b.txt", "b"));
  push(mergedDirty.path, "feat/merged-dirty");
  fs.writeFileSync(path.join(mergedDirty.path, "notes.txt"), "uncommitted thoughts");

  const idlePushed = await make("idlePushed", "feat/idle-pushed");
  commit(idlePushed.path, "c.txt", "c");
  push(idlePushed.path, "feat/idle-pushed");

  const idleUnpushed = await make("idleUnpushed", "feat/idle-unpushed");
  commit(idleUnpushed.path, "d.txt", "d");

  await make("active", "feat/active");

  // app telemetry for every worktree, and agent sessions that must survive every reap
  for (const e of Object.values(wt)) await s.deps.store.put(`app/${e.id}/api/logs/2026/12/17/12/x.json`, "{}");
  await s.deps.store.put("agent/claude-code/logs/2026/12/17/12/session.json", "{}");
  await s.deps.store.put("agent/codex/logs/2026/12/17/12/session.json", "{}");

  // queue state in the merged worktree: a job enqueued through its own api
  startService(mergedClean.path, "api");
  const port = Number(parseEnvFile(fs.readFileSync(path.join(mergedClean.path, ENV_FILE_NAME), "utf8")).PORT_API);
  await waitFor(() => getJson(port, "/healthz"), "api");
  await getJson(port, "/jobs", "POST", JSON.stringify({ name: "pending-in-merged" }));
  await stopAll();
  expect(await pgc.query(mergedClean.database, "SELECT 1 FROM jobs")).toHaveLength(1);

  s.deps.clock.advanceHours(49);
  await s.mod.touch(wt.active?.id ?? "", new Date(s.deps.clock.now().getTime() - 3_600_000));
}, 240_000);

afterAll(async () => {
  await stopAll();
  await sink.close();
  await pgc.stop();
  fs.rmSync(s.base, { recursive: true, force: true });
});

describe("M5: reaper (module level)", () => {
  it("a dry run gives the right decision for each case and deletes nothing", async () => {
    const before = await dbNames();
    const registry = fs.readFileSync(path.join(s.deps.stateDir, "registry.json"), "utf8");
    const run = ReapRunSchema.parse(await s.mod.reap({ dryRun: true }));
    const by = (key: string): unknown => run.decisions.find((d) => d.worktree === wt[key]?.id);
    const primary = run.decisions.find((d) => d.facts.primary);
    expect(by("mergedClean")).toMatchObject({ decision: "reap", reason: "merged" });
    expect(by("mergedDirty")).toMatchObject({ decision: "flag", flags: ["dirty"] });
    expect(by("idlePushed")).toMatchObject({ decision: "reap", reason: "idle" });
    expect(by("idleUnpushed")).toMatchObject({ decision: "flag", flags: ["unpushed"] });
    expect(by("active")).toMatchObject({ decision: "keep" });
    expect(primary).toMatchObject({ decision: "never" });
    expect(await dbNames()).toEqual(before);
    expect(fs.readFileSync(path.join(s.deps.stateDir, "registry.json"), "utf8")).toBe(registry);
    expect(fs.existsSync(reaperLogPath(s.deps.stateDir))).toBe(false);
  });

  it("a reap killed after worktree removal (SIGKILL, before the database drop) leaves a recorded step", async () => {
    const e = wt.mergedClean;
    if (e === undefined) throw new Error("setup");
    const child = spawn(
      process.execPath,
      [
        path.join(import.meta.dirname, "helpers", "reap-child.ts"),
        JSON.stringify({
          stateDir: s.deps.stateDir,
          config: s.deps.config,
          now: s.deps.clock.now().toISOString(),
          merged: { branch: "feat/merged-clean", head: sh(e.path, "rev-parse", "HEAD").trim() },
          pgPort: pgc.port,
        }),
      ],
      { env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const signal = await new Promise<NodeJS.Signals | null>((r) => child.once("exit", (_c, sig) => { r(sig); }));
    expect(signal, out).toBe("SIGKILL");
    const mid = await s.mod.get(e.id);
    expect(mid).toMatchObject({ status: "reaping", reap: { reason: "merged", steps_done: ["worktree_removed"] } });
    expect(fs.existsSync(e.path)).toBe(false);
    expect(await dbNames()).toContain(e.database);
  });

  it("the next run finishes it: database absent from Postgres, no queue state, ports and app/ prefix freed, agent sessions remain", async () => {
    const run = ReapRunSchema.parse(await s.mod.reap({ dryRun: false }));
    expect(run.mode).toBe("enabled");
    expect(run.errors).toEqual([]);
    const e = wt.mergedClean;
    if (e === undefined || e.port_base === null) throw new Error("setup");
    expect(run.resumed).toEqual([e.id]);
    const after = await s.mod.get(e.id);
    expect(after).toMatchObject({ status: "reaped", port_base: null, reap: { steps_done: [...REAP_STEPS] } });
    expect(await dbNames()).not.toContain(e.database);
    expect(after.queue_namespace).toBeNull(); // the queue lived in the dropped database
    expect(await s.deps.store.list(`app/${e.id}/`)).toEqual([]);
    expect(await s.deps.store.list("agent/")).toHaveLength(2);
    for (const p of blockPorts(range, e.port_base)) expect(await netProbe.isFree(p)).toBe(true);
    expect(sh(s.repo.root, "branch", "--list", "feat/merged-clean").trim()).toBe("");
  });

  it("the same run reaps the idle, pushed worktree and keeps its branch (clone cleanup)", async () => {
    const e = wt.idlePushed;
    if (e === undefined) throw new Error("setup");
    expect(await s.mod.get(e.id)).toMatchObject({ status: "reaped", port_base: null });
    expect(await dbNames()).not.toContain(e.database);
    expect(fs.existsSync(e.path)).toBe(false);
    expect(sh(s.repo.root, "branch", "--list", "feat/idle-pushed").trim()).toBe("feat/idle-pushed");
  });

  it("a dirty worktree is flagged and untouched (and so is an unpushed one)", async () => {
    for (const [key, flag] of [["mergedDirty", "dirty"], ["idleUnpushed", "unpushed"]] as const) {
      const e = wt[key];
      if (e === undefined) throw new Error("setup");
      expect(await s.mod.get(e.id)).toMatchObject({ status: "flagged", flags: [flag], port_base: e.port_base });
      expect(fs.existsSync(e.path)).toBe(true);
      expect(await dbNames()).toContain(e.database);
      expect(await s.deps.store.list(`app/${e.id}/`)).toHaveLength(1);
    }
    expect(fs.readFileSync(path.join(wt.mergedDirty?.path ?? "", "notes.txt"), "utf8")).toBe("uncommitted thoughts");
    expect(s.deps.notifications.some((n) => n.title.includes("flagged"))).toBe(true);
    expect(await s.mod.get(wt.active?.id ?? "")).toMatchObject({ status: "active" });
  });

  it("every reap writes an audit entry to reaper.log", async () => {
    const lines = fs.readFileSync(reaperLogPath(s.deps.stateDir), "utf8").trim().split("\n");
    const entries = lines.map((l) => ReaperLogEntrySchema.parse(JSON.parse(l)));
    const reaped = (await s.mod.list()).filter((w) => w.status === "reaped");
    expect(reaped.map((w) => w.id).toSorted()).toEqual([wt.mergedClean?.id, wt.idlePushed?.id].toSorted());
    for (const w of reaped) {
      const entry = entries.find((x) => x.worktree === w.id && (x.action === "reaped" || x.action === "resumed"));
      expect(entry, w.id).toMatchObject({ branch: w.branch, deleted: { database: w.database, worktree_path: w.path, app_prefix: `app/${w.id}/` } });
      expect(entry?.head_sha).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it("a `wt_` database with no registry entry is reported, then dropped after the grace period", async () => {
    await pgc.query("postgres", "CREATE DATABASE wt_made_by_hand");
    const r1 = await s.mod.reap({ dryRun: false });
    expect(r1.orphans.databases.map((d) => d.name)).toEqual(["wt_made_by_hand"]);
    expect(await dbNames()).toContain("wt_made_by_hand");
    s.deps.clock.advanceMinutes(30);
    await s.mod.reap({ dryRun: false });
    expect(await dbNames()).toContain("wt_made_by_hand");
    s.deps.clock.advanceMinutes(31);
    await s.mod.reap({ dryRun: false });
    expect(await dbNames()).not.toContain("wt_made_by_hand");
    const log = await s.mod.reaperLog(100);
    expect(log.some((l) => l.action === "orphan_reported" && l.error?.includes("wt_made_by_hand") === true)).toBe(true);
    expect(log.some((l) => l.action === "orphan_dropped" && l.deleted.database === "wt_made_by_hand")).toBe(true);
  });

  it("stale build: a leftover tpl_<repo>_build database from a crashed template build is removed", async () => {
    await pgc.query("postgres", "CREATE DATABASE tpl_fixture_build");
    const run = await s.mod.reap({ dryRun: false });
    expect(run.orphans.build_databases.map((b) => b.name)).toEqual(["tpl_fixture_build"]);
    const names = await dbNames();
    expect(names).not.toContain("tpl_fixture_build");
    expect(names).toContain("tpl_fixture");
  });

  it("`worktree rm` reaps one worktree by hand: ports free, database absent, app/ prefix empty, entry reaped; others untouched", async () => {
    const e = await s.mod.create("fixture", "feat/rm-me", path.join(s.base, "wt", "rm-me"));
    await s.deps.store.put(`app/${e.id}/api/logs/2026/12/17/12/y.json`, "{}");
    const dry = await s.mod.remove(e.id, { dryRun: true });
    expect(dry).toMatchObject({ removed: false, decision: { decision: "reap", reason: "manual" } });
    const res = await s.mod.remove(e.id, { dryRun: false });
    expect(res.removed).toBe(true);
    expect(res.entry).toMatchObject({ status: "reaped", port_base: null });
    expect(await dbNames()).not.toContain(e.database);
    expect(await s.deps.store.list(`app/${e.id}/`)).toEqual([]);
    for (const p of blockPorts(range, e.port_base ?? 0)) expect(await netProbe.isFree(p)).toBe(true);
    expect(await s.mod.get(wt.active?.id ?? "")).toMatchObject({ status: "active" });
    expect(await dbNames()).toContain(wt.active?.database);
  });
});
