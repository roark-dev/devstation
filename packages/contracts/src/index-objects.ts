/**
 * Derived index objects under `index/` (DESIGN.md "Derived index", "Token normalization", "Overview screen").
 */
import { z } from "zod";
import { AGENT_TOOLS } from "./keys.ts";

const isoTime = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

export const AgentToolSchema = z.enum(AGENT_TOOLS);

/**
 * One normalized model call. Produced only by the read path's normalization module.
 * A field the tool does not report is null, never 0.
 *
 * Semantics (verified against the fixtures, see fixtures/README.md):
 * - `input_tokens` EXCLUDES cache reads and writes (Claude Code's meaning). Codex's
 *   `input_token_count` includes cached tokens, so codex input = input_token_count - cached_token_count.
 * - `cache_write_tokens`: Claude `cache_creation_tokens`; Codex `cache_write_token_count`.
 * - `tool_tokens`: Codex `tool_token_count` as reported. In captured data it equals input + output,
 *   so it is informational only and never added into any total.
 */
export const NormalizedTokenRowSchema = z.object({
  tool: AgentToolSchema,
  session_id: z.string(),
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  model: z.string(),
  at: isoTime,
  input_tokens: count.nullable(),
  output_tokens: count.nullable(),
  cache_read_tokens: count.nullable(),
  cache_write_tokens: count.nullable(),
  reasoning_tokens: count.nullable(),
  tool_tokens: count.nullable(),
  cost_usd: z.number().nonnegative().nullable(),
  cost_source: z.enum(["reported", "computed", "unknown"]),
  /** Raw object key the record came from. */
  source_key: z.string(),
});
export type NormalizedTokenRow = z.infer<typeof NormalizedTokenRowSchema>;

/** Sums over rows; unreported fields count as 0 here. */
export const TokenTotalsSchema = z.object({
  requests: count,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  reasoning_tokens: count,
  tool_tokens: count,
  cost_usd: z.number().nonnegative(),
});
export type TokenTotals = z.infer<typeof TokenTotalsSchema>;

export function zeroTotals(): TokenTotals {
  return {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    tool_tokens: 0,
    cost_usd: 0,
  };
}

/** `index/agent/<YYYY>/<MM>/<DD>/<tool>/<session_id>.json` */
export const SessionSummarySchema = z.object({
  schema_version: z.literal(1),
  tool: AgentToolSchema,
  session_id: z.string(),
  /** `service.name` as received, e.g. `claude-code` or `codex_exec`. */
  service_name: z.string(),
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  prompt_count: count,
  tool_call_count: count,
  error_count: count,
  totals: TokenTotalsSchema,
  by_model: z.record(z.string(), TokenTotalsSchema),
  /** Every raw object key that contains a record of this session, sorted. */
  raw_keys: z.array(z.string()),
  updated_at: isoTime,
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** One row per (tool, model, session, worktree) for the day. */
export const SpendRollupRowSchema = TokenTotalsSchema.extend({
  tool: AgentToolSchema,
  model: z.string(),
  session_id: z.string(),
  worktree: z.string().nullable(),
  cost_source: z.enum(["reported", "computed", "mixed", "unknown"]),
});
export type SpendRollupRow = z.infer<typeof SpendRollupRowSchema>;

/** `index/spend/<YYYY>/<MM>/<DD>.json`, by event day (UTC). */
export const SpendRollupSchema = z.object({
  schema_version: z.literal(1),
  date: z.iso.date(),
  rows: z.array(SpendRollupRowSchema),
  updated_at: isoTime,
});
export type SpendRollup = z.infer<typeof SpendRollupSchema>;

/**
 * `index/_checkpoint.json`. `last_key` is the greatest raw key fully applied under each
 * `<signal prefix><hour>/` listing prefix. Keys sort by time (uuidv7 file names), so
 * resuming means listing with StartAfter=last_key. Applying an object must be idempotent
 * (session summaries record `raw_keys`), so a crash between write and checkpoint cannot double count.
 */
export const CheckpointSchema = z.object({
  schema_version: z.literal(1),
  updated_at: isoTime,
  prefixes: z.record(z.string(), z.object({ last_key: z.string(), updated_at: isoTime })),
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

const SizeSchema = z.object({ bytes: count, objects: count });

/** `index/storage/<YYYY>/<MM>/<DD>.json`: the day's latest storage accounting. */
export const StorageSnapshotSchema = z.object({
  schema_version: z.literal(1),
  date: z.iso.date(),
  taken_at: isoTime,
  /** true when produced by a full listing rather than an incremental update. */
  full: z.boolean(),
  agent: SizeSchema.extend({ by_tool: z.record(z.string(), SizeSchema) }),
  app: SizeSchema.extend({ by_worktree: z.record(z.string(), SizeSchema) }),
  index: SizeSchema,
  other: SizeSchema,
});
export type StorageSnapshot = z.infer<typeof StorageSnapshotSchema>;
