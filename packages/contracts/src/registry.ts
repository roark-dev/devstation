/**
 * Worktree registry, `~/.devstation/registry.json` (DESIGN.md "Worktree registry, ports and env file").
 *
 * The daemon is the only writer. Writes are atomic: temp file in the same directory, then rename.
 * Fields beyond the DESIGN.md example are optional with defaults, so the example entry validates as is.
 */
import { z } from "zod";
import { ManifestSchema, RepoName } from "./manifest.ts";

const isoTime = z.iso.datetime({ offset: true });

export const WorktreeIdSchema = z
  .string()
  .max(48)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

export const WorktreeStatusSchema = z.enum(["active", "flagged", "reaping", "reaped"]);
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

/** Reap steps in execution order (DESIGN.md "Reap sequence"). Recorded as each completes. */
export const REAP_STEPS = [
  "worktree_removed",
  "branch_deleted",
  "database_dropped",
  "queue_deleted",
  "app_prefix_deleted",
  "ports_freed",
] as const;
export const ReapStepSchema = z.enum(REAP_STEPS);
export type ReapStep = z.infer<typeof ReapStepSchema>;

export const ReapReasonSchema = z.enum(["merged", "idle", "manual"]);
export type ReapReason = z.infer<typeof ReapReasonSchema>;

/** Why a worktree is flagged instead of reaped. */
export const FlagReasonSchema = z.enum([
  "dirty",
  "unpushed",
  "facts_changed",
  "remove_failed",
  "missing",
  "env_mismatch",
  "database_missing",
]);
export type FlagReason = z.infer<typeof FlagReasonSchema>;

export const PrStateSchema = z.enum(["open", "closed", "merged"]);

export const PrInfoSchema = z.object({
  number: z.number().int().positive(),
  state: PrStateSchema,
  merged_at: isoTime.nullable().optional(),
  head_sha: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().optional(),
  checked_at: isoTime.optional(),
});

export const ReapProgressSchema = z.object({
  reason: ReapReasonSchema,
  started_at: isoTime,
  head_sha: z.string().nullable(),
  steps_done: z.array(ReapStepSchema),
  last_error: z.string().nullable().default(null),
});

export const WorktreeEntrySchema = z.object({
  id: WorktreeIdSchema,
  repo: RepoName,
  repo_root: z.string().startsWith("/"),
  path: z.string().startsWith("/"),
  branch: z.string().min(1),
  is_primary: z.boolean(),
  /** First port of the block; null once freed (status `reaped`). */
  port_base: z.number().int().nullable(),
  database: z.string().regex(/^wt_[a-z0-9_]+$/),
  created_at: isoTime,
  last_activity_at: isoTime,
  status: WorktreeStatusSchema,
  pr: PrInfoSchema.nullable(),
  flags: z.array(FlagReasonSchema).default([]),
  /** Reaper leaves the worktree alone until this time (UI "keep" action). */
  keep_until: isoTime.nullable().default(null),
  /** Set when reconciliation finds the path gone from `git worktree list`. */
  missing_since: isoTime.nullable().default(null),
  /** Per-worktree broker namespace; null while the queue lives in Postgres. Queue backend is still open. */
  queue_namespace: z.string().nullable().default(null),
  reap: ReapProgressSchema.nullable().default(null),
  reaped_at: isoTime.nullable().default(null),
});
export type WorktreeEntry = z.infer<typeof WorktreeEntrySchema>;

export const TemplateStateSchema = z.object({
  database: z.string().regex(/^tpl_[a-z0-9_]+$/),
  status: z.enum(["absent", "building", "ready", "failed"]),
  /** Hash of the manifest's template_inputs on the default branch. */
  input_hash: z.string().nullable(),
  built_at: isoTime.nullable(),
  last_error: z.string().nullable().default(null),
});

export const RepoEntrySchema = z.object({
  name: RepoName,
  root: z.string().startsWith("/"),
  default_branch: z.string().min(1),
  manifest: ManifestSchema,
  template: TemplateStateSchema,
  added_at: isoTime,
});
export type RepoEntry = z.infer<typeof RepoEntrySchema>;

export const RegistrySchema = z.object({
  schema_version: z.literal(1),
  repos: z.array(RepoEntrySchema),
  worktrees: z.array(WorktreeEntrySchema),
});
export type Registry = z.infer<typeof RegistrySchema>;

export function emptyRegistry(): Registry {
  return { schema_version: 1, repos: [], worktrees: [] };
}
