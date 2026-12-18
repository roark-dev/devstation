/**
 * M5 "A dry run gives the right decision for each case" and the report-only mode, against real git
 * worktrees in a temp dir with fake gh, Postgres and store. Nothing here can delete anything.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ReapRunSchema,
  worktreeDatabase,
  worktreeId,
  type RepoEntry,
  type WorktreeEntry,
} from "@devstation/contracts";
import { makeCtx, type Ctx } from "../src/context.ts";
import { runReaper } from "../src/reaper.ts";
import { readReaperLog, reaperLogPath } from "../src/reaper-log.ts";
import { FakeGh, FakePg, TestClock, quietProbe, testDeps, tmpDir, type TestDeps } from "./helpers/fakes.ts";
import { addWorktree, commit, makeFixtureRepo, push, type TestRepo } from "./helpers/repo.ts";

let base: string;
let repo: TestRepo;
let deps: TestDeps;
let gh: FakeGh;
let pg: FakePg;
let ctx: Ctx;
const ids: Record<string, string> = {};

function repoEntry(r: TestRepo): RepoEntry {
  const manifest = JSON.parse(fs.readFileSync(path.join(r.root, "devstation.json"), "utf8")) as RepoEntry["manifest"];
  return {
    name: "fixture",
    root: r.root,
    default_branch: "main",
    manifest,
    template: { database: "tpl_fixture", status: "ready", input_hash: null, built_at: null, last_error: null },
    added_at: "2026-12-17T00:00:00.000Z",
  };
}

function entry(p: string, branch: string, n: number, primary: boolean, activity: Date): WorktreeEntry {
  const id = worktreeId("fixture", branch, p);
  return {
    id,
    repo: "fixture",
    repo_root: repo.root,
    path: p,
    branch,
    is_primary: primary,
    port_base: 41000 + 10 * n,
    database: worktreeDatabase(id),
    created_at: activity.toISOString(),
    last_activity_at: activity.toISOString(),
    status: "active",
    pr: null,
    flags: [],
    keep_until: null,
    missing_since: null,
    queue_namespace: null,
    reap: null,
    reaped_at: null,
  };
}

beforeEach(async () => {
  base = tmpDir("dryrun");
  repo = makeFixtureRepo(base);
  const realNow = new Date();
  const clock = new TestClock(new Date(realNow.getTime() + 49 * 3_600_000).toISOString());
  deps = testDeps(path.join(base, "state"), {}, clock);
  gh = new FakeGh();
  pg = new FakePg();
  ctx = makeCtx(deps, { gh, pg, probe: quietProbe() });

  const mergedClean = addWorktree(repo, "feat/merged-clean");
  gh.merged("feat/merged-clean", commit(mergedClean, "a.txt", "a"));
  push(mergedClean, "feat/merged-clean");

  const mergedDirty = addWorktree(repo, "feat/merged-dirty");
  gh.merged("feat/merged-dirty", commit(mergedDirty, "b.txt", "b"));
  push(mergedDirty, "feat/merged-dirty");
  fs.writeFileSync(path.join(mergedDirty, "scratch.txt"), "untracked work");

  const idlePushed = addWorktree(repo, "feat/idle-pushed");
  commit(idlePushed, "c.txt", "c");
  push(idlePushed, "feat/idle-pushed");

  const idleUnpushed = addWorktree(repo, "feat/idle-unpushed");
  commit(idleUnpushed, "d.txt", "d");

  const active = addWorktree(repo, "feat/active");
  commit(active, "e.txt", "e");
  push(active, "feat/active");

  const recent = new Date(clock.now().getTime() - 3_600_000);
  const entries = [
    entry(repo.root, "main", 0, true, realNow),
    entry(mergedClean, "feat/merged-clean", 1, false, realNow),
    entry(mergedDirty, "feat/merged-dirty", 2, false, realNow),
    entry(idlePushed, "feat/idle-pushed", 3, false, realNow),
    entry(idleUnpushed, "feat/idle-unpushed", 4, false, realNow),
    entry(active, "feat/active", 5, false, recent),
  ];
  for (const e of entries) {
    ids[e.branch] = e.id;
    await pg.create(e.database, null);
  }
  await ctx.registry.update((r) => {
    r.repos = [repoEntry(repo)];
    r.worktrees = entries;
  });
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const expected = [
  ["main", "never", null, []],
  ["feat/merged-clean", "reap", "merged", []],
  ["feat/merged-dirty", "flag", null, ["dirty"]],
  ["feat/idle-pushed", "reap", "idle", []],
  ["feat/idle-unpushed", "flag", null, ["unpushed"]],
  ["feat/active", "keep", null, []],
] as const;

function worktreesOnDisk(): string[] {
  return fs.readdirSync(path.join(base, "wt")).toSorted();
}

describe("reap --dry-run", () => {
  it("gives the right decision for each M5 case and changes nothing", async () => {
    const before = fs.readFileSync(ctx.registry.path, "utf8");
    const run = ReapRunSchema.parse(await runReaper(ctx, true));
    expect(run.mode).toBe("dry_run");
    for (const [branch, decision, reason, flags] of expected) {
      const d = run.decisions.find((x) => x.worktree === ids[branch]);
      expect(d, branch).toMatchObject({ decision, reason, flags });
    }
    expect(run.reaped).toEqual([]);
    expect(fs.readFileSync(ctx.registry.path, "utf8")).toBe(before);
    expect(fs.existsSync(reaperLogPath(deps.stateDir))).toBe(false);
    expect(deps.notifications).toEqual([]);
    expect(worktreesOnDisk()).toHaveLength(5);
    expect(pg.calls.filter((c) => c.startsWith("drop"))).toEqual([]);
  });

  it("decides on idle alone when gh is unavailable", async () => {
    gh.available = false;
    const run = await runReaper(ctx, true);
    const merged = run.decisions.find((x) => x.worktree === ids["feat/merged-clean"]);
    expect(merged).toMatchObject({ decision: "reap", reason: "idle" });
    expect(merged?.facts.merged).toBeNull();
  });
});

describe("report-only mode (reaper.enabled = false, the shipped default)", () => {
  it("logs would_reap and flagged entries, flags dirty and unpushed worktrees, and deletes nothing", async () => {
    expect(deps.config.reaper.enabled).toBe(false);
    deps.store.objects.set(`app/${ids["feat/merged-clean"] ?? ""}/api/logs/x.json`, { body: new Uint8Array(3), lastModified: new Date() });
    const run = ReapRunSchema.parse(await runReaper(ctx, false));
    expect(run.mode).toBe("report_only");
    expect(run.reaped).toEqual([]);
    expect(run.flagged.toSorted()).toEqual([ids["feat/merged-dirty"], ids["feat/idle-unpushed"]].toSorted());

    const logEntries = await readReaperLog(deps.stateDir, 100);
    const would = logEntries.filter((e) => e.action === "would_reap").map((e) => [e.worktree, e.reason]);
    expect(would.toSorted()).toEqual([[ids["feat/idle-pushed"], "idle"], [ids["feat/merged-clean"], "merged"]].toSorted());
    const flagged = logEntries.filter((e) => e.action === "flagged").map((e) => e.worktree);
    expect(flagged.toSorted()).toEqual([ids["feat/merged-dirty"], ids["feat/idle-unpushed"]].toSorted());
    for (const e of logEntries) expect(e.mode).toBe("report_only");

    const reg = await ctx.registry.read();
    const byBranch = (b: string): WorktreeEntry | undefined => reg.worktrees.find((w) => w.branch === b);
    expect(byBranch("feat/merged-dirty")).toMatchObject({ status: "flagged", flags: ["dirty"] });
    expect(byBranch("feat/idle-unpushed")).toMatchObject({ status: "flagged", flags: ["unpushed"] });
    expect(byBranch("feat/merged-clean")).toMatchObject({ status: "active", pr: { state: "merged" } });

    // nothing deleted
    expect(worktreesOnDisk()).toHaveLength(5);
    expect(pg.calls.filter((c) => c.startsWith("drop"))).toEqual([]);
    expect(pg.dbs.size).toBe(6);
    expect(deps.store.objects.size).toBe(1);
    expect(deps.notifications.some((n) => n.title.includes("would reap 2"))).toBe(true);

    // a second run does not re-log the same flags
    await runReaper(ctx, false);
    const again = await readReaperLog(deps.stateDir, 100);
    expect(again.filter((e) => e.action === "flagged")).toHaveLength(2);
  });

  it("clears a flag once the worktree is clean again", async () => {
    await runReaper(ctx, false);
    const reg = await ctx.registry.read();
    const dirty = reg.worktrees.find((w) => w.branch === "feat/merged-dirty");
    fs.rmSync(path.join(dirty?.path ?? "", "scratch.txt"));
    await runReaper(ctx, false);
    expect((await ctx.registry.read()).worktrees.find((w) => w.branch === "feat/merged-dirty")).toMatchObject({ status: "active", flags: [] });
  });

  it("reports an unregistered wt_ database and app prefix without touching them", async () => {
    await pg.create("wt_stray_db", null);
    deps.store.objects.set("app/ghost-wt/api/logs/x.json", { body: new Uint8Array(10), lastModified: new Date() });
    const run = await runReaper(ctx, false);
    expect(run.orphans.databases.map((d) => d.name)).toEqual(["wt_stray_db"]);
    expect(run.orphans.prefixes).toEqual([{ prefix: "app/ghost-wt/", bytes: 10 }]);
    expect(pg.dbs.has("wt_stray_db")).toBe(true);
    const log = await readReaperLog(deps.stateDir, 100);
    expect(log.filter((e) => e.action === "orphan_reported")).toHaveLength(2);
  });

  it("never reports prefixes that are not worktree ids: the doctor probe, _unassigned, _invalid, uppercase", async () => {
    for (const seg of ["_doctor", "_unassigned", "_invalid", "Not-An-Id", "a--b", "x".repeat(49)]) {
      deps.store.objects.set(`app/${seg}/svc/logs/x.json`, { body: new Uint8Array(3), lastModified: new Date() });
    }
    deps.store.objects.set("app/ghost-wt/api/logs/x.json", { body: new Uint8Array(10), lastModified: new Date() });
    const run = await runReaper(ctx, false);
    expect(run.orphans.prefixes).toEqual([{ prefix: "app/ghost-wt/", bytes: 10 }]);
  });
});
