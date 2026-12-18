/**
 * The reap sequence (DESIGN.md "Reap sequence"). Delete path: built after dry-run and the audit log.
 */
import { NotImplementedError, type ReapReason, type WorktreeEntry } from "@devstation/contracts";
import type { Ctx } from "./context.ts";

export function runSequence(
  ctx: Ctx,
  id: string,
  reason: ReapReason,
  headSha: string | null,
): Promise<{ done: boolean; entry: WorktreeEntry; error: string | null }> {
  return Promise.reject(new NotImplementedError(`reap sequence for ${id} (${reason}, head ${headSha ?? "unknown"}, state ${ctx.deps.stateDir})`));
}
