/**
 * The reaper run (DESIGN.md "Reaper"): gather facts, decide, and then by mode
 * - `dry_run`: return the decisions; write nothing at all.
 * - `report_only` (default, `reaper.enabled = false`): record PR state, activity and flags,
 *   log `would_reap` / `flagged`, notify; delete nothing.
 * - `enabled`: as report-only, then re-check and run the reap sequence for each `reap` decision,
 *   and resume interrupted reaps.
 * The orphan sweep runs after every run, in the same mode.
 */
import {
  NotFoundError,
  type ReapDecision,
  type ReapRun,
  type RepoEntry,
  type WorktreeEntry,
} from "@devstation/contracts";
import { errorMessage, log, nowIso, type Ctx } from "./context.ts";
import { decide } from "./decide.ts";
import { gatherFacts, type Gathered } from "./facts.ts";
import { sweepOrphans } from "./orphans.ts";
import { runSequence } from "./sequence.ts";

export type ReaperMode = ReapRun["mode"];

export function reaperMode(ctx: Ctx, dryRun: boolean): ReaperMode {
  if (dryRun) return "dry_run";
  return ctx.deps.config.reaper.enabled ? "enabled" : "report_only";
}

export async function evaluate(
  ctx: Ctx,
  entry: WorktreeEntry,
  repo: RepoEntry,
  manual: boolean,
): Promise<{ decision: ReapDecision; gathered: Gathered }> {
  const gathered = await gatherFacts(entry, repo, { gh: ctx.gh, probe: ctx.probe, config: ctx.deps.config, now: ctx.deps.clock.now() }, manual);
  return { decision: decide(entry.id, gathered.facts, gathered.context), gathered };
}

/** Records what the run observed (PR, activity, flags). Returns true when the entry became flagged or its flags changed. */
async function persistObservation(ctx: Ctx, id: string, decision: ReapDecision, g: Gathered): Promise<boolean> {
  return ctx.registry.update((r) => {
    const e = r.worktrees.find((w) => w.id === id);
    if (e === undefined || e.status === "reaping" || e.status === "reaped") return false;
    if (g.pr !== undefined) e.pr = g.pr;
    if (g.lastChange.getTime() > new Date(e.last_activity_at).getTime()) e.last_activity_at = g.lastChange.toISOString();
    if (decision.decision === "flag") {
      const changed = e.status !== "flagged" || JSON.stringify(e.flags) !== JSON.stringify(decision.flags);
      e.status = "flagged";
      e.flags = decision.flags;
      return changed;
    }
    if (e.status === "flagged" && !e.flags.includes("remove_failed")) {
      e.status = "active";
      e.flags = [];
    }
    return false;
  });
}

function sameDecision(a: ReapDecision, b: ReapDecision): boolean {
  return a.decision === b.decision && a.reason === b.reason && a.facts.head_sha === b.facts.head_sha;
}

/**
 * Re-checks every fact, then runs the reap sequence (DESIGN "Reap sequence" step 1).
 * On any change the worktree is flagged `facts_changed` and nothing is deleted.
 */
export async function recheckAndReap(
  ctx: Ctx,
  id: string,
  first: ReapDecision,
  manual: boolean,
): Promise<{ reaped: boolean; entry: WorktreeEntry; error: string | null }> {
  const reg = await ctx.registry.read();
  const entry = reg.worktrees.find((w) => w.id === id);
  const repo = reg.repos.find((r) => r.name === entry?.repo);
  if (entry === undefined || repo === undefined) throw new NotFoundError(`worktree ${id} not found`);
  const { decision: again } = await evaluate(ctx, entry, repo, manual);
  if (!sameDecision(first, again) || first.reason === null) {
    const flags = [...new Set(["facts_changed" as const, ...again.flags])];
    const flagged = await ctx.registry.update((r) => {
      const e = r.worktrees.find((w) => w.id === id);
      if (e === undefined) throw new NotFoundError(`worktree ${id} not found`);
      e.status = "flagged";
      e.flags = flags;
      return e;
    });
    await log(ctx, { mode: "enabled", action: "flagged", worktree: id, repo: entry.repo, branch: entry.branch, head_sha: again.facts.head_sha, error: `facts changed before reap: ${again.explanation}` });
    return { reaped: false, entry: flagged, error: "facts changed" };
  }
  const res = await runSequence(ctx, id, first.reason, first.facts.head_sha);
  return { reaped: res.done, entry: res.entry, error: res.error };
}

export async function runReaper(ctx: Ctx, dryRun: boolean): Promise<ReapRun> {
  const mode = reaperMode(ctx, dryRun);
  const startedAt = nowIso(ctx);
  const run: Omit<ReapRun, "finished_at" | "ok" | "orphans"> = {
    started_at: startedAt,
    mode,
    decisions: [],
    reaped: [],
    resumed: [],
    flagged: [],
    errors: [],
  };
  const reg = await ctx.registry.read();
  const wouldReap: string[] = [];

  for (const entry of reg.worktrees) {
    if (entry.status === "reaped") continue;
    const repo = reg.repos.find((r) => r.name === entry.repo);
    if (repo === undefined) {
      run.errors.push({ worktree: entry.id, message: `repo ${entry.repo} is not registered` });
      continue;
    }
    try {
      if (entry.status === "reaping" && entry.reap !== null) {
        const { gathered } = await evaluate(ctx, entry, repo, true);
        run.decisions.push({
          worktree: entry.id,
          decision: "reap",
          reason: entry.reap.reason,
          flags: [],
          facts: gathered.facts,
          reap_in_seconds: null,
          explanation: `interrupted reap; steps done: ${entry.reap.steps_done.join(", ") || "none"}`,
        });
        if (mode === "enabled") {
          const res = await runSequence(ctx, entry.id, entry.reap.reason, entry.reap.head_sha);
          run.resumed.push(entry.id);
          if (res.done) run.reaped.push(entry.id);
          else run.errors.push({ worktree: entry.id, message: res.error ?? "reap did not finish" });
        } else if (mode === "report_only") {
          wouldReap.push(entry.id);
          await log(ctx, { mode, action: "would_reap", worktree: entry.id, repo: entry.repo, branch: entry.branch, head_sha: entry.reap.head_sha, reason: entry.reap.reason, steps_done: entry.reap.steps_done });
        }
        continue;
      }

      const { decision, gathered } = await evaluate(ctx, entry, repo, false);
      run.decisions.push(decision);
      if (mode === "dry_run") continue;

      const newlyFlagged = await persistObservation(ctx, entry.id, decision, gathered);
      if (decision.decision === "flag") {
        run.flagged.push(entry.id);
        if (newlyFlagged) {
          await log(ctx, { mode, action: "flagged", worktree: entry.id, repo: entry.repo, branch: entry.branch, head_sha: decision.facts.head_sha, error: decision.explanation });
          ctx.deps.notify({ level: "warning", title: `Worktree ${entry.id} flagged`, body: decision.explanation, link: `/worktrees/${entry.id}` });
          ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id: entry.id });
        }
      }
      if (decision.decision !== "reap") continue;
      if (mode === "report_only") {
        wouldReap.push(entry.id);
        await log(ctx, { mode, action: "would_reap", worktree: entry.id, repo: entry.repo, branch: entry.branch, head_sha: decision.facts.head_sha, reason: decision.reason });
        continue;
      }
      const res = await recheckAndReap(ctx, entry.id, decision, false);
      if (res.reaped) run.reaped.push(entry.id);
      else if (res.error === "facts changed") run.flagged.push(entry.id);
      else run.errors.push({ worktree: entry.id, message: res.error ?? "reap did not finish" });
    } catch (err) {
      run.errors.push({ worktree: entry.id, message: errorMessage(err) });
      if (mode !== "dry_run") await log(ctx, { mode, action: "failed", worktree: entry.id, repo: entry.repo, branch: entry.branch, error: errorMessage(err) });
    }
  }

  let orphans: ReapRun["orphans"] = { databases: [], build_databases: [], port_blocks: [], prefixes: [], queues: [] };
  try {
    orphans = await sweepOrphans(ctx, mode);
  } catch (err) {
    run.errors.push({ worktree: null, message: `orphan sweep: ${errorMessage(err)}` });
  }

  if (wouldReap.length > 0) {
    ctx.deps.notify({ level: "info", title: `Reaper (report only) would reap ${wouldReap.length} worktree(s)`, body: wouldReap.join(", "), link: "/worktrees" });
  }
  for (const id of run.reaped) ctx.deps.emit({ type: "worktree.updated", at: nowIso(ctx), id });
  return { ...run, orphans, finished_at: nowIso(ctx), ok: run.errors.length === 0 };
}
