/**
 * Every `devstation` command through a real devstationd on an isolated station (temp state and
 * HOME, free ports, its own Compose project). `e2e`, `repo add`, `worktree create` and
 * `worktree rm` are also exercised by e2e.int.test.ts, `reap` by isolation.int.test.ts.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DoctorReportSchema, ReapRunSchema, type WorktreeEntry } from "@devstation/contracts";
import { rcLine } from "@devstation/ingest";
import { E2E_REPO, makeFixtureRepo } from "../src/e2e.ts";
import { startStation, type Station } from "../src/station.ts";

let s: Station;
let root: string;
let wt: WorktreeEntry;

beforeAll(async () => {
  s = await startStation({ upOnStart: false });
}, 120_000);

afterAll(async () => {
  await s.teardown();
}, 120_000);

async function ok(argv: string[]): Promise<string> {
  const r = await s.cli(argv);
  expect(r.code, `${argv.join(" ")}: ${r.err}`).toBe(0);
  return r.out;
}

describe("devstation CLI against devstationd", () => {
  it("up, then (after agents setup and the shell hook line in the temp HOME) doctor passes", async () => {
    await ok(["up"]);
    await ok(["agents", "setup"]);
    fs.appendFileSync(path.join(s.home, ".zshrc"), `${rcLine("zsh")}\n`);
    const r = await s.cli(["doctor", "--json"]);
    const report = DoctorReportSchema.parse(JSON.parse(r.out));
    expect(report.checks.filter((c) => !c.ok && !c.skipped)).toEqual([]);
    expect(r.code).toBe(0);
    expect(report.checks.map((c) => c.name)).toEqual(expect.arrayContaining(["docker", "queue", "otlp_roundtrip", "claude_code_settings", "shell_hook"]));
  }, 240_000);

  it("shell-init prints the hook the doctor looks for", async () => {
    expect(await ok(["shell-init", "zsh"])).toContain("_devstation_hook");
  });

  it("repo add, worktree create, worktree keep, db reset", async () => {
    root = await makeFixtureRepo(s.base);
    await ok(["repo", "add", root]);
    wt = JSON.parse(await ok(["worktree", "create", "cli/one", "--repo", E2E_REPO, "--json"])) as WorktreeEntry;
    const kept = JSON.parse(await ok(["worktree", "keep", wt.id, "--hours", "2", "--json"])) as WorktreeEntry;
    expect(Date.parse(kept.keep_until ?? "") - Date.now()).toBeGreaterThan(60 * 60_000);
    const cleared = JSON.parse(await ok(["worktree", "keep", wt.id, "--clear", "--json"])) as WorktreeEntry;
    expect(cleared.keep_until).toBeNull();
    await s.sql("CREATE TABLE scratch (x int)", [], wt.database);
    await ok(["db", "reset", wt.id]);
    const tables = (await s.sql<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'", [], wt.database)).map((t) => t.tablename);
    expect(tables).toContain("items");
    expect(tables).not.toContain("scratch");
  }, 120_000);

  it("worktree adopt registers a plain `git worktree add`", async () => {
    const plain = path.join(s.base, "plain-wt");
    execFileSync("git", ["worktree", "add", "-q", "-b", "cli/plain", plain], { cwd: root });
    const adopted = JSON.parse(await ok(["worktree", "adopt", plain, "--json"])) as WorktreeEntry;
    expect(adopted).toMatchObject({ path: fs.realpathSync(plain), branch: "cli/plain", status: "active" });
    expect((await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [adopted.database])).length).toBe(1);
    const list = await ok(["worktree", "list", "--json"]);
    expect((JSON.parse(list) as WorktreeEntry[]).map((w) => w.id)).toEqual(expect.arrayContaining([wt.id, adopted.id]));
  }, 120_000);

  it("reap --dry-run decides and deletes nothing", async () => {
    const run = ReapRunSchema.parse(JSON.parse(await ok(["reap", "--dry-run", "--json"])));
    expect(run.mode).toBe("dry_run");
    expect(run.decisions.map((d) => d.worktree)).toContain(wt.id);
    expect(run.reaped).toEqual([]);
    expect((await s.sql("SELECT 1 FROM pg_database WHERE datname = $1", [wt.database])).length).toBe(1);
  });

  it("index rebuild", async () => {
    const out = JSON.parse(await ok(["index", "rebuild", "--json"])) as Record<string, unknown>;
    expect(out).toBeTypeOf("object");
  }, 120_000);

  it("down stops the stack", async () => {
    await ok(["down"]);
    const st = await s.api("stackStatus");
    expect(st.running).toBe(false);
  }, 120_000);
});
