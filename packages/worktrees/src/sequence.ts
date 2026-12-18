/**
 * The reap sequence (DESIGN.md "Reap sequence"), steps in `REAP_STEPS` order. Each step is
 * "make sure X is gone", so re-running a step is harmless; each completed step is recorded on the
 * registry entry before the next starts, and an interrupted reap resumes from the record.
 *
 * Guardrails: the primary checkout is refused; `git worktree remove` runs without `--force`
 * and its failure flags the entry and stops before anything else is deleted; the branch is
 * deleted only after a merge, only if it still points at the head the decision saw, and never
 * when it is the default branch; only `wt_*` databases can be dropped (pg.ts).
 */
import {
  ConflictError,
  NotFoundError,
  REAP_STEPS,
  appWorktreePrefix,
  type ReapReason,
  type ReapStep,
  type WorktreeEntry,
} from "@devstation/contracts";
import { errorMessage, log, nowIso, type Ctx } from "./context.ts";
import { reapLogged } from "./reaper-log.ts";
import { branchDelete, branchExists, pathExists, revParse, worktreeList, worktreePrune, worktreeRemove } from "./git.ts";

export interface SequenceResult {
  done: boolean;
  entry: WorktreeEntry;
  error: string | null;
}

async function begin(ctx: Ctx, id: string, reason: ReapReason, headSha: string | null): Promise<{ entry: WorktreeEntry; resumed: boolean }> {
  return ctx.registry.update((r) => {
    const e = r.worktrees.find((w) => w.id === id);
    if (e === undefined) throw new NotFoundError(`worktree ${id} not found`);
    if (e.is_primary) throw new ConflictError(`worktree ${id} is the primary checkout and is never reaped`);
    if (e.status === "reaped" || (e.status === "reaping" && e.reap !== null)) return { entry: e, resumed: e.status === "reaping" };
    e.status = "reaping";
    e.flags = [];
    e.reap = { reason, started_at: nowIso(ctx), head_sha: headSha, steps_done: [], last_error: null };
    return { entry: e, resumed: false };
  });
}

/** Runs one step against the world. Returns what it deleted, for the audit entry. */
async function perform(ctx: Ctx, e: WorktreeEntry, step: ReapStep, defaultBranch: string): Promise<string | number | null> {
  const reap = e.reap;
  if (reap === null) throw new Error(`worktree ${e.id} has no reap progress`);
  switch (step) {
    case "worktree_removed": {
      if (await pathExists(e.path)) {
        const listed = (await worktreeList(e.repo_root)).some((w) => w.path === e.path);
        if (!listed) throw new Error(`${e.path} exists but is not a git worktree of ${e.repo_root}; refusing to delete it`);
        await worktreeRemove(e.repo_root, e.path);
      } else {
        await worktreePrune(e.repo_root);
      }
      return e.path;
    }
    case "branch_deleted": {
      if (reap.reason !== "merged" || e.branch === defaultBranch) return null;
      if (!(await branchExists(e.repo_root, e.branch))) return e.branch;
      const tip = await revParse(e.repo_root, `refs/heads/${e.branch}`);
      if (reap.head_sha !== null && tip !== reap.head_sha) {
        ctx.deps.log.warn("branch moved since the reap decision; keeping it", { worktree: e.id, branch: e.branch, tip, decided: reap.head_sha });
        return null;
      }
      await branchDelete(e.repo_root, e.branch);
      return e.branch;
    }
    case "database_dropped": {
      await ctx.pg.drop(e.database);
      if (await ctx.pg.exists(e.database)) throw new Error(`database ${e.database} still present in pg_database after DROP`);
      return e.database;
    }
    case "queue_deleted": {
      if (e.queue_namespace === null) return null;
      // only a broker queue has a namespace; a Postgres queue went with the database
      await ctx.broker().deleteNamespace(e.queue_namespace);
      return e.queue_namespace;
    }
    case "app_prefix_deleted": {
      const prefix = appWorktreePrefix(e.id);
      await ctx.deps.store.deletePrefix(prefix);
      return prefix;
    }
    case "ports_freed":
      return e.port_base;
  }
}

async function record(ctx: Ctx, id: string, step: ReapStep): Promise<WorktreeEntry> {
  return ctx.registry.update((r) => {
    const e = r.worktrees.find((w) => w.id === id);
    if (e?.reap === null || e === undefined) throw new NotFoundError(`worktree ${id} lost its reap record`);
    const reap = e.reap;
    if (!reap.steps_done.includes(step)) reap.steps_done.push(step);
    reap.last_error = null;
    if (step === "ports_freed") {
      e.port_base = null;
      e.status = "reaped";
      e.reaped_at = nowIso(ctx);
    }
    return e;
  });
}

export async function runSequence(ctx: Ctx, id: string, reason: ReapReason, headSha: string | null): Promise<SequenceResult> {
  const started = await begin(ctx, id, reason, headSha);
  let entry = started.entry;
  if (entry.status === "reaped") return { done: true, entry, error: null };
  const reap = entry.reap;
  if (reap === null) throw new Error(`worktree ${id} has no reap progress`);
  const repo = (await ctx.registry.read()).repos.find((r) => r.name === entry.repo);
  const defaultBranch = repo?.default_branch ?? "main";
  const portBase = entry.port_base;
  const deleted = {
    worktree_path: null as string | null,
    branch: null as string | null,
    database: null as string | null,
    queue_namespace: null as string | null,
    app_prefix: null as string | null,
    port_base: null as number | null,
  };
  // steps finished by an earlier, interrupted run
  for (const s of reap.steps_done) {
    if (s === "worktree_removed") deleted.worktree_path = entry.path;
    if (s === "branch_deleted" && reap.reason === "merged") deleted.branch = entry.branch;
    if (s === "database_dropped") deleted.database = entry.database;
    if (s === "queue_deleted") deleted.queue_namespace = entry.queue_namespace;
    if (s === "app_prefix_deleted") deleted.app_prefix = appWorktreePrefix(entry.id);
  }
  const base = { worktree: id, repo: entry.repo, branch: entry.branch, head_sha: reap.head_sha, reason: reap.reason };

  for (const step of REAP_STEPS) {
    if (entry.reap?.steps_done.includes(step) === true) continue;
    let what: string | number | null;
    try {
      what = await perform(ctx, entry, step, defaultBranch);
    } catch (err) {
      const msg = errorMessage(err);
      const after = await ctx.registry.update((r) => {
        const e = r.worktrees.find((w) => w.id === id);
        if (e === undefined) throw new NotFoundError(`worktree ${id} not found`);
        if (step === "worktree_removed") {
          // nothing deleted yet: hand the worktree back, flagged
          e.status = "flagged";
          e.flags = ["remove_failed"];
          e.reap = null;
        } else if (e.reap !== null) {
          e.reap.last_error = `${step}: ${msg}`;
        }
        return e;
      });
      await log(ctx, { mode: "enabled", action: "failed", ...base, steps_done: after.reap?.steps_done ?? [], deleted, error: `${step}: ${msg}` });
      if (step === "worktree_removed") {
        ctx.deps.notify({ level: "warning", title: `Could not remove worktree ${id}`, body: msg, link: `/worktrees/${id}` });
      }
      return { done: false, entry: after, error: `${step}: ${msg}` };
    }
    switch (step) {
      case "worktree_removed":
        deleted.worktree_path = typeof what === "string" ? what : null;
        break;
      case "branch_deleted":
        deleted.branch = typeof what === "string" ? what : null;
        break;
      case "database_dropped":
        deleted.database = typeof what === "string" ? what : null;
        break;
      case "queue_deleted":
        deleted.queue_namespace = typeof what === "string" ? what : null;
        break;
      case "app_prefix_deleted":
        deleted.app_prefix = typeof what === "string" ? what : null;
        break;
      case "ports_freed":
        deleted.port_base = portBase;
        break;
    }
    // The audit entry goes in before the last step is recorded, so a crash can never leave a
    // reaped entry without one; a resumed run that finds it already written does not repeat it.
    if (step === "ports_freed" && !(await reapLogged(ctx.deps.stateDir, id, reap.started_at))) {
      await log(ctx, { mode: "enabled", action: started.resumed ? "resumed" : "reaped", ...base, steps_done: [...REAP_STEPS], deleted });
    }
    await ctx.hooks.onStep?.(id, step, "done");
    entry = await record(ctx, id, step);
    await ctx.hooks.onStep?.(id, step, "recorded");
  }

  ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id });
  return { done: true, entry, error: null };
}
