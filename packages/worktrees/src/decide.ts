/**
 * The reap decision (DESIGN.md "Reaper → Decision"). Pure: facts in, decision out.
 *
 * | Worktree state                       | Clean and pushed | Dirty or unpushed |
 * | PR merged                            | Reap once quiet  | Flag              |
 * | No merged PR, idle >= idle_hours     | Reap (once quiet)| Flag              |
 * | No merged PR, active                 | Keep             | Keep              |
 * | Primary checkout / default branch    | Never            | Never             |
 *
 * Choices beyond the table (noted in the track report):
 * - An idle worktree also waits until quiet (nothing listening on its ports).
 * - A worktree checked out on the repo's default branch is never reaped, like the primary.
 * - A worktree whose path is gone is flagged `missing` rather than reaped (`worktree rm` can still remove it).
 * - Manual removal (`worktree rm`) ignores idle, quiet and keep, but keeps every work guardrail.
 */
import type { FlagReason, ReapDecision, ReapDecisionKind, ReapFacts, ReapReason } from "@devstation/contracts";

export interface DecideContext {
  /** Idle threshold in hours (config `reaper.idle_hours`). */
  idleHours: number;
  /** The worktree's branch is the repo's default branch. */
  defaultBranch: boolean;
  /** The worktree path is gone (reconciliation marked it missing). */
  missing: boolean;
  /** `worktree rm`: the user asked for this one. */
  manual: boolean;
}

export function decide(worktree: string, facts: ReapFacts, ctx: DecideContext): ReapDecision {
  const out = (
    decision: ReapDecisionKind,
    reason: ReapReason | null,
    explanation: string,
    flags: FlagReason[] = [],
    reapIn: number | null = null,
  ): ReapDecision => ({ worktree, decision, reason, flags, facts, reap_in_seconds: reapIn, explanation });

  if (facts.primary) return out("never", null, "primary checkout is never reaped");
  if (ctx.defaultBranch) return out("never", null, "worktree is on the default branch, which is never reaped");
  if (ctx.missing && !ctx.manual) return out("flag", null, "worktree path is missing; remove it by hand with `devstation worktree rm`", ["missing"]);

  const flags: FlagReason[] = [];
  if (!facts.clean) flags.push("dirty");
  if (!facts.pushed) flags.push("unpushed");
  const work = flags.length === 0 ? "" : `has ${flags.map((f) => (f === "dirty" ? "uncommitted or untracked changes" : "unpushed commits")).join(" and ")}`;

  if (ctx.manual) {
    if (flags.length > 0) return out("flag", null, `refusing to remove: worktree ${work}`, flags);
    return out("reap", facts.merged === true ? "merged" : "manual", "removal requested; clean and pushed");
  }

  if (facts.kept) return out("keep", null, "kept by the user");

  if (facts.merged === true) {
    if (flags.length > 0) return out("flag", null, `PR merged but worktree ${work}`, flags);
    if (!facts.quiet) return out("wait_quiet", "merged", "PR merged, clean and pushed; waiting until quiet");
    return out("reap", "merged", "PR merged, clean, pushed and quiet");
  }

  const idleText = `idle ${facts.idle_hours.toFixed(1)} h`;
  if (facts.idle_hours >= ctx.idleHours) {
    if (flags.length > 0) return out("flag", null, `${idleText} but worktree ${work}`, flags);
    if (!facts.quiet) return out("wait_quiet", "idle", `${idleText}, clean and pushed; waiting until quiet`);
    return out("reap", "idle", `${idleText} (threshold ${ctx.idleHours} h), clean, pushed and quiet`);
  }

  const reapIn = flags.length === 0 ? Math.ceil((ctx.idleHours - facts.idle_hours) * 3600) : null;
  const merged = facts.merged === null ? "merge state unknown (gh unavailable)" : "no merged PR";
  return out("keep", null, `active (${idleText}); ${merged}`, [], reapIn);
}
