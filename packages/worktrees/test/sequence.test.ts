/**
 * Reap sequence: resumable and idempotent (property), guardrails on the delete path.
 * Real git in temp dirs; fake Postgres; MemoryStore.
 */
import fs from "node:fs";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { REAP_STEPS, type ReapStep, type WorktreeEntry } from "@devstation/contracts";
import { readReaperLog } from "../src/reaper-log.ts";
import type { FakePg } from "./helpers/fakes.ts";
import { commit, push, sh } from "./helpers/repo.ts";
import { station, type Station } from "./helpers/setup.ts";

const bases: string[] = [];
afterEach(() => {
  for (const b of bases.splice(0)) fs.rmSync(b, { recursive: true, force: true });
});

class Crash extends Error {}

async function mergedWorktree(s: Station, branch = "feat/done"): Promise<WorktreeEntry> {
  await s.mod.addRepo(s.repo.root);
  const e = await s.mod.create("fixture", branch, `${s.base}/wt/${branch.replaceAll("/", "-")}`);
  s.gh.merged(branch, commit(e.path, "f.txt", "f"));
  push(e.path, branch);
  await s.deps.store.put(`app/${e.id}/api/logs/2026/12/17/12/a.json`, "{}");
  await s.deps.store.put("agent/claude-code/logs/2026/12/17/12/s.json", "{}");
  s.deps.clock.advanceHours(1); // quiet
  return e;
}

function branches(s: Station): string[] {
  return sh(s.repo.root, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
}

async function assertReaped(s: Station, e: WorktreeEntry): Promise<void> {
  const after = await s.mod.get(e.id);
  expect(after).toMatchObject({ status: "reaped", port_base: null, reap: { steps_done: [...REAP_STEPS] } });
  expect(fs.existsSync(e.path)).toBe(false);
  expect(branches(s)).not.toContain(e.branch);
  expect((s.adapters.pg as FakePg).dbs.has(e.database)).toBe(false);
  expect(await s.deps.store.list(`app/${e.id}/`)).toEqual([]);
  expect(await s.deps.store.list("agent/")).toHaveLength(1);
  const primary = (await s.mod.list()).find((w) => w.is_primary);
  expect(primary?.status).toBe("active");
}

describe("reap sequence", () => {
  it("finishes from any crash point and is idempotent afterwards (property)", async () => {
    const points = REAP_STEPS.flatMap((step) => (["done", "recorded"] as const).map((phase) => ({ step, phase })));
    const examples = points.flatMap((p): [typeof p, string][] => [[p, "reap"], [p, "rm"]]);
    expect(examples).toHaveLength(24);
    await fc.assert(
      fc.property(fc.constantFrom(...points), fc.constantFrom("reap", "rm"), async ({ step, phase }, via: string) => {
        const s = station({ config: { reaper: { enabled: true } } });
        bases.push(s.base);
        const e = await mergedWorktree(s);
        const crashing = s.restart({
          hooks: {
            onStep: (_id: string, st: ReapStep, ph: "done" | "recorded") => {
              if (st === step && ph === phase) throw new Crash(`crash after ${st} ${ph}`);
            },
          },
        });
        if (via === "reap") await crashing.reap({ dryRun: false });
        else await expect(crashing.remove(e.id, { dryRun: false })).rejects.toThrow(Crash);

        const mid = await s.mod.get(e.id);
        const lastStep = REAP_STEPS.at(-1);
        if (!(step === lastStep && phase === "recorded")) expect(mid.status).toBe("reaping");

        // next run (a restarted daemon) finishes the job
        const run = await s.restart().reap({ dryRun: false });
        expect(run.errors).toEqual([]);
        await assertReaped(s, e);

        // and is a no-op from then on
        const before = fs.readFileSync(`${s.deps.stateDir}/registry.json`, "utf8");
        await s.restart().reap({ dryRun: false });
        expect(fs.readFileSync(`${s.deps.stateDir}/registry.json`, "utf8")).toBe(before);
        const log = await readReaperLog(s.deps.stateDir, 100);
        expect(log.filter((l) => l.worktree === e.id && (l.action === "reaped" || l.action === "resumed"))).toHaveLength(1);
      }),
      // every crash point by both entry routes (numRuns counts the examples), then a few random ones
      { examples, numRuns: examples.length + 4 },
    );
  }, 120_000);

  it("a merged, clean worktree is removed with its database, ports and app/ prefix; agent data remains; audit entry written", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    const e = await mergedWorktree(s);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.reaped).toEqual([e.id]);
    await assertReaped(s, e);
    const [last] = await s.mod.reaperLog(1);
    expect(last).toMatchObject({
      action: "reaped",
      mode: "enabled",
      worktree: e.id,
      branch: "feat/done",
      reason: "merged",
      deleted: { worktree_path: e.path, branch: "feat/done", database: e.database, app_prefix: `app/${e.id}/`, port_base: e.port_base },
    });
    expect(last?.head_sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("a dirty worktree is flagged and untouched, even when merged", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    const e = await mergedWorktree(s);
    fs.writeFileSync(`${e.path}/wip.txt`, "unsaved");
    const run = await s.mod.reap({ dryRun: false });
    expect(run.flagged).toEqual([e.id]);
    expect(await s.mod.get(e.id)).toMatchObject({ status: "flagged", flags: ["dirty"], port_base: e.port_base });
    expect(fs.existsSync(`${e.path}/wip.txt`)).toBe(true);
    expect((s.adapters.pg as FakePg).dbs.has(e.database)).toBe(true);
    expect(await s.deps.store.list(`app/${e.id}/`)).toHaveLength(1);
    expect(branches(s)).toContain("feat/done");
    await expect(s.mod.remove(e.id, { dryRun: false })).rejects.toThrow(/uncommitted/);
  });

  it("a failing git worktree remove flags the entry and deletes nothing else", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    const e = await mergedWorktree(s);
    sh(s.repo.root, "worktree", "lock", e.path);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.reaped).toEqual([]);
    expect(await s.mod.get(e.id)).toMatchObject({ status: "flagged", flags: ["remove_failed"], reap: null });
    expect(fs.existsSync(e.path)).toBe(true);
    expect((s.adapters.pg as FakePg).dbs.has(e.database)).toBe(true);
    expect(await s.deps.store.list(`app/${e.id}/`)).toHaveLength(1);
    expect((await s.mod.reaperLog(5)).some((l) => l.action === "failed" && l.worktree === e.id)).toBe(true);
    sh(s.repo.root, "worktree", "unlock", e.path);
  });

  it("an idle reap keeps the branch", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    await s.mod.addRepo(s.repo.root);
    const e = await s.mod.create("fixture", "feat/idle", `${s.base}/wt/idle`);
    commit(e.path, "g.txt", "g");
    push(e.path, "feat/idle");
    s.deps.clock.advanceHours(49);
    const run = await s.mod.reap({ dryRun: false });
    expect(run.reaped).toEqual([e.id]);
    expect(branches(s)).toContain("feat/idle");
    expect((await s.mod.reaperLog(1))[0]).toMatchObject({ reason: "idle", deleted: { branch: null } });
  });

  it("stops and flags when facts change between decision and reap", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    const e = await mergedWorktree(s);
    let calls = 0;
    const flaky = s.restart({
      gh: {
        pr: async (root, branch) => {
          calls++;
          // first look: merged; re-check: no longer merged (e.g. PR reopened)
          return calls === 1 ? s.gh.pr(root, branch) : { available: true, pr: null };
        },
      },
    });
    const run = await flaky.reap({ dryRun: false });
    expect(run.reaped).toEqual([]);
    expect((await s.mod.get(e.id)).flags).toContain("facts_changed");
    expect(fs.existsSync(e.path)).toBe(true);
  });

  it("`worktree rm` removes by hand in report-only mode (the reaper's mode does not gate an explicit request)", async () => {
    const s = station();
    bases.push(s.base);
    expect(s.deps.config.reaper.enabled).toBe(false);
    await s.mod.addRepo(s.repo.root);
    const e = await s.mod.create("fixture", "feat/manual", `${s.base}/wt/manual`);
    const res = await s.mod.remove(e.id, { dryRun: false });
    expect(res).toMatchObject({ removed: true, decision: { reason: "manual" }, entry: { status: "reaped" } });
    expect(branches(s)).toContain("feat/manual");
    expect((await s.mod.reaperLog(1))[0]).toMatchObject({ action: "reaped", reason: "manual" });
  });

  it("`worktree rm` finishes a worktree whose directory was deleted by hand", async () => {
    const s = station();
    bases.push(s.base);
    await s.mod.addRepo(s.repo.root);
    const e = await s.mod.create("fixture", "feat/gone", `${s.base}/wt/gone`);
    fs.rmSync(e.path, { recursive: true });
    expect((await s.mod.reconcile()).missing).toEqual([e.id]);
    const res = await s.mod.remove(e.id, { dryRun: false });
    expect(res.removed).toBe(true);
    expect((s.adapters.pg as FakePg).dbs.has(e.database)).toBe(false);
    expect(sh(s.repo.root, "worktree", "list", "--porcelain")).not.toContain(e.path);
  });

  it("refuses the primary checkout", async () => {
    const s = station({ config: { reaper: { enabled: true } } });
    bases.push(s.base);
    await s.mod.addRepo(s.repo.root);
    const primary = (await s.mod.list())[0];
    await expect(s.mod.remove(primary?.id ?? "", { dryRun: false })).rejects.toThrow(/primary/);
    expect(fs.existsSync(s.repo.root)).toBe(true);
  });
});
