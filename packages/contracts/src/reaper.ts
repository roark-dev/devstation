/**
 * Reaper facts, decisions and the audit log (DESIGN.md "Reaper").
 */
import { z } from "zod";
import { FlagReasonSchema, ReapReasonSchema, ReapStepSchema } from "./registry.ts";

const isoTime = z.iso.datetime({ offset: true });

export const ReapFactsSchema = z.object({
  primary: z.boolean(),
  /** null when `gh` is unavailable or unauthenticated: only the idle rule applies. */
  merged: z.boolean().nullable(),
  clean: z.boolean(),
  pushed: z.boolean(),
  /** Hours since the last file change or tagged telemetry. */
  idle_hours: z.number().nonnegative(),
  quiet: z.boolean(),
  kept: z.boolean(),
  head_sha: z.string().nullable(),
});
export type ReapFacts = z.infer<typeof ReapFactsSchema>;

/**
 * - `reap`: remove now (merged and quiet, or idle).
 * - `wait_quiet`: merged and clean but not yet quiet.
 * - `flag`: would qualify but dirty or unpushed; never deleted.
 * - `keep`: active, or kept by the user.
 * - `never`: primary checkout.
 */
export const ReapDecisionKindSchema = z.enum(["reap", "wait_quiet", "flag", "keep", "never"]);
export type ReapDecisionKind = z.infer<typeof ReapDecisionKindSchema>;

export const ReapDecisionSchema = z.object({
  worktree: z.string(),
  decision: ReapDecisionKindSchema,
  reason: ReapReasonSchema.nullable(),
  flags: z.array(FlagReasonSchema),
  facts: ReapFactsSchema,
  /** For an idle, clean worktree: seconds until it becomes reapable. */
  reap_in_seconds: z.number().nullable(),
  explanation: z.string(),
});
export type ReapDecision = z.infer<typeof ReapDecisionSchema>;

export const ReaperModeSchema = z.enum(["enabled", "report_only", "dry_run"]);

export const OrphansSchema = z.object({
  databases: z.array(z.object({ name: z.string(), first_seen_at: isoTime, drop_after: isoTime })),
  build_databases: z.array(z.object({ name: z.string(), first_seen_at: isoTime })),
  port_blocks: z.array(z.object({ port_base: z.number().int(), worktree: z.string() })),
  prefixes: z.array(z.object({ prefix: z.string(), bytes: z.number().nonnegative().nullable() })),
  /**
   * SQS queues named `<namespace>_...` whose namespace has no active registry entry. Report only:
   * the shared ElasticMQ may also hold queues that devstation did not create.
   */
  queues: z.array(z.object({ name: z.string(), namespace: z.string() })).default([]),
});
export type Orphans = z.infer<typeof OrphansSchema>;

export const ReapRunSchema = z.object({
  started_at: isoTime,
  finished_at: isoTime,
  mode: ReaperModeSchema,
  ok: z.boolean(),
  decisions: z.array(ReapDecisionSchema),
  reaped: z.array(z.string()),
  resumed: z.array(z.string()),
  flagged: z.array(z.string()),
  orphans: OrphansSchema,
  errors: z.array(z.object({ worktree: z.string().nullable(), message: z.string() })),
});
export type ReapRun = z.infer<typeof ReapRunSchema>;

/** One JSON object per line in `~/.devstation/reaper.log`. Append-only, kept indefinitely. */
export const ReaperLogEntrySchema = z.object({
  at: isoTime,
  mode: ReaperModeSchema,
  action: z.enum(["reaped", "would_reap", "flagged", "resumed", "orphan_reported", "orphan_dropped", "failed"]),
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  head_sha: z.string().nullable(),
  reason: z.union([ReapReasonSchema, z.literal("orphan")]).nullable(),
  steps_done: z.array(ReapStepSchema),
  deleted: z.object({
    worktree_path: z.string().nullable(),
    branch: z.string().nullable(),
    database: z.string().nullable(),
    queue_namespace: z.string().nullable(),
    app_prefix: z.string().nullable(),
    port_base: z.number().int().nullable(),
  }),
  error: z.string().nullable(),
});
export type ReaperLogEntry = z.infer<typeof ReaperLogEntrySchema>;

/** One JSON object per line in `~/.devstation/audit.log`: every state-changing API call. */
export const AuditEntrySchema = z.object({
  at: isoTime,
  actor: z.enum(["cli", "ui", "daemon", "mcp", "desktop"]),
  action: z.string(),
  target: z.string().nullable(),
  ok: z.boolean(),
  detail: z.record(z.string(), z.unknown()).default({}),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;
