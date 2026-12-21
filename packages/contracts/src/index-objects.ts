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

/**
 * Index format version. A store indexed by an older format must be rebuilt (`devstation index rebuild`).
 * 3: session location (`SessionDetail.location`, effective repo/worktree/branch on summaries and rollups).
 */
export const INDEX_FORMAT_VERSION = 3;

/** Where a session's location came from: the `devstation.*` OTel tags, or the agent's own session log. */
export const LocationSourceSchema = z.enum(["otel", "claude-code-log", "codex-log"]);
export type LocationSource = z.infer<typeof LocationSourceSchema>;

/**
 * A session's location as read from the agent's local session log (Claude Code
 * `~/.claude/projects/<dir>/<session>.jsonl`, Codex `~/.codex/sessions/.../rollout-*-<id>.jsonl`), from the
 * folder the session started in. Names only, never paths: the index may live in a remote bucket.
 * - `repo`: folder name of the main checkout (git common dir), so every worktree of a repo groups together;
 *   null when the folder is not (or no longer) a git checkout and no Devstation worktree claims it.
 * - `worktree`: the Devstation worktree id when the folder is a Devstation-managed worktree, else the
 *   folder name of the worktree's top level (the folder itself when it is not a git checkout).
 * - `branch`: the branch the log recorded at the start (Claude `gitBranch`, Codex `git.branch`), else the
 *   folder's current branch; null when detached or unknown.
 */
export const SessionLocationSchema = z.object({
  repo: z.string().nullable(),
  worktree: z.string().nullable(),
  branch: z.string().nullable(),
  source: z.enum(["claude-code-log", "codex-log"]),
});
export type SessionLocation = z.infer<typeof SessionLocationSchema>;

export const CostSourceSchema = z.enum(["reported", "computed", "mixed", "unknown"]);
export type CostSource = z.infer<typeof CostSourceSchema>;

/**
 * Mergeable latency histogram, integer ms. Bucket `i` holds values in (1.1^(i-1), 1.1^i]; bucket 0
 * holds values <= 1. Percentiles read from it are within 10%; `sum` and `max` are exact.
 */
export const HistSchema = z.object({ n: count, sum: count, max: count, b: z.record(z.string(), count) });
export type Hist = z.infer<typeof HistSchema>;

/** Failures by kind. `error_count` is their sum. */
export const ErrorCountsSchema = z.object({
  /** Failed model-call attempts (Claude `api_error`, Codex `response.failed` or a failed `codex.api_request`). */
  api_error: count,
  /** Claude `api_retries_exhausted`: a request that gave up after retrying. */
  api_retries_exhausted: count,
  /** Claude `internal_error`. */
  internal_error: count,
  /** Tool results with success=false. */
  tool_failure: count,
  /** Tool decisions that rejected the call (config, hook or user). */
  tool_rejected: count,
});
export type ErrorCounts = z.infer<typeof ErrorCountsSchema>;

/**
 * Per tool (or skill). Sizes: Claude `tool_input_size_bytes` / `tool_result_size_bytes`, summed over the
 * `sized_in` / `sized_out` results that carry them (Codex reports none).
 */
export const ToolStatSchema = z.object({
  calls: count,
  failures: count,
  rejections: count,
  ms: HistSchema,
  sized_in: count,
  input_bytes: count,
  sized_out: count,
  result_bytes: count,
});
export const SubagentStatSchema = z.object({ count, total_tokens: count, tool_uses: count, duration_ms: count });

/**
 * Everything the index aggregates about a session's records, for one hour (detail buckets) or merged.
 * Every field merges commutatively (sums, min, max, histogram sums), so folding records in any
 * order gives the same result. Times are epoch ms of the record's event time (span start).
 */
export const SessionAggSchema = z.object({
  min_at: z.number().int(),
  max_at: z.number().int(),
  records: count,
  by_model: z.record(z.string(), TokenTotalsSchema),
  /** Cost source per model. */
  cost_source: z.record(z.string(), CostSourceSchema),
  /** Token totals by Claude `query_source` (`repl_main_thread`, `agent:…`, `agent_summary`, …); `(none)` when absent. */
  by_source: z.record(z.string(), TokenTotalsSchema),
  prompts: count,
  /** Slash commands sent as prompts (Claude `user_prompt` with `command_name`, e.g. /compact). */
  commands: count,
  /** Tool calls the model issued (Codex calls nested in a code-mode `exec` are not counted here). */
  tool_calls: count,
  errors: ErrorCountsSchema,
  /** From `api_retries_exhausted`: attempts made and time spent retrying. */
  retry_attempts: count,
  retry_ms: count,
  /** Model calls that stopped on max_tokens. */
  max_tokens_stops: count,
  compactions: z.object({ count, auto: count, manual: count, pre_tokens: count, post_tokens: count, duration_ms: count }),
  subagents: z.record(z.string(), SubagentStatSchema),
  cache: z.object({ write_5m: count, write_1h: count, outcomes: z.record(z.string(), count), miss_causes: z.record(z.string(), count) }),
  ttft_ms: HistSchema,
  api_ms: HistSchema,
  /** Codex `codex.turn_ttft`. */
  turn_ttft_ms: HistSchema,
  /** Summed durations (parallel work overlaps, so these can exceed wall time). */
  time_ms: z.object({ api: count, tool: count, blocked_on_user: count, interaction: count, receive_wait: count }),
  /**
   * By tool. MCP tools are `mcp__<server>__<tool>` when the record names them (Claude `tool_parameters`
   * `mcp_server_name`/`mcp_tool_name` with OTEL_LOG_TOOL_DETAILS=1, Codex `mcp_server`), else as reported
   * (Claude without details: `mcp_tool`).
   */
  tools: z.record(z.string(), ToolStatSchema),
  /** Claude Skill tool calls by `tool_parameters.skill_name` (`(unknown)` without details). */
  skills: z.record(z.string(), ToolStatSchema),
});
export type SessionAgg = z.infer<typeof SessionAggSchema>;

/** One turn (Claude `prompt.id`, Codex `turn.id`); `(none)` collects records without one. */
export const TurnStatSchema = z.object({
  first_at: z.number().int(),
  last_at: z.number().int(),
  prompts: count,
  tool_calls: count,
  errors: count,
  /** Token rows carrying the turn id (the session totals' source). */
  totals: TokenTotalsSchema,
  /**
   * Codex: the turn's own token usage from its `session_task.turn` span (`codex.turn.token_usage.*`, cost
   * computed as for Codex rows, `requests` 0); null without such a span. Never added to session totals.
   */
  span_totals: TokenTotalsSchema.nullable(),
  /** Codex `codex.turn.reasoning_effort` from the turn span. */
  effort: z.string().nullable(),
});
export type TurnStat = z.infer<typeof TurnStatSchema>;

/**
 * A raw object's records of one session. `t` null: records carrying the session id. `t` a trace
 * id: records with no session id that share that trace with the session. `min`/`max` bound the
 * records' event times (epoch ms), so readers can load only the objects a time range needs.
 */
export const SessionEntrySchema = z.object({ k: z.string(), t: z.string().nullable(), n: count, min: z.number().int(), max: z.number().int() });
export type SessionEntry = z.infer<typeof SessionEntrySchema>;

/** `index/session/<tool>/<session_id>.json`: the session's full index state. The summary is derived from it. */
export const SessionDetailSchema = z.object({
  schema_version: z.literal(INDEX_FORMAT_VERSION),
  tool: AgentToolSchema,
  session_id: z.string(),
  service_name: z.string(),
  /** The records' `devstation.worktree` / `devstation.repo` OTel tags (least value when they differ). */
  otel_worktree: z.string().nullable(),
  otel_repo: z.string().nullable(),
  /**
   * From the agent's session log; null until found. Kept once found (also across rebuilds), so it
   * survives the agent deleting old logs. The OTel tags win over it field by field.
   */
  location: SessionLocationSchema.nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  /** Sorted by key, then trace (null first). Applying an object is idempotent per entry. */
  entries: z.array(SessionEntrySchema),
  /** Hour buckets keyed `YYYY-MM-DDTHH` (UTC, by event time). */
  hours: z.record(z.string(), SessionAggSchema),
  turns: z.record(z.string(), TurnStatSchema),
  updated_at: isoTime,
});
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

/** `index/agent/<YYYY>/<MM>/<DD>/<tool>/<session_id>.json`: compact projection of the detail, for listing. */
export const SessionSummarySchema = z.object({
  schema_version: z.literal(INDEX_FORMAT_VERSION),
  tool: AgentToolSchema,
  session_id: z.string(),
  /** `service.name` as received, e.g. `claude-code` or `codex_exec`. */
  service_name: z.string(),
  /** Effective location: each field from the OTel tag when present, else from the session log. */
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  /** `otel` when any OTel location tag is present, else the log it came from; null when unknown. */
  location_source: LocationSourceSchema.nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  /** User prompts, slash commands excluded. */
  prompt_count: count,
  command_count: count,
  /** Distinct turn ids (Claude `prompt.id`, Codex `turn.id`). */
  turn_count: count,
  tool_call_count: count,
  error_count: count,
  errors: ErrorCountsSchema,
  totals: TokenTotalsSchema,
  by_model: z.record(z.string(), TokenTotalsSchema),
  /** Number of detail entries; equals the detail's when both were written by the same pass. */
  entry_count: count,
  /** Distinct raw objects holding records of this session. */
  raw_key_count: count,
  updated_at: isoTime,
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/**
 * `index/_traces.json`: per `<tool>/<trace_id>`, the session the trace belongs to (first session
 * seen in key order) or, while none is known, the raw keys holding records of the trace without a
 * session id. Entries not seen for 48 hours of key time are dropped.
 */
export const TraceMapSchema = z.object({
  schema_version: z.literal(1),
  /** Greatest raw key hour processed (`YYYY/MM/DD/HH`); "" when empty. */
  hour: z.string(),
  traces: z.record(z.string(), z.object({ session_id: z.string().nullable(), hour: z.string(), pending: z.array(z.string()) })),
  updated_at: isoTime,
});
export type TraceMap = z.infer<typeof TraceMapSchema>;

/** Format of the daily spend rollups (2: session location on every row). */
export const SPEND_ROLLUP_VERSION = 2;

/** One row per (tool, model, session) for the day. `worktree` and `repo` are the session's effective location. */
export const SpendRollupRowSchema = TokenTotalsSchema.extend({
  tool: AgentToolSchema,
  model: z.string(),
  session_id: z.string(),
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  cost_source: CostSourceSchema,
});
export type SpendRollupRow = z.infer<typeof SpendRollupRowSchema>;

/** `index/spend/<YYYY>/<MM>/<DD>.json`, by event day (UTC). */
export const SpendRollupSchema = z.object({
  schema_version: z.literal(SPEND_ROLLUP_VERSION),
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
  /** The index format version (`INDEX_FORMAT_VERSION`). */
  schema_version: z.literal(INDEX_FORMAT_VERSION),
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
  agent: SizeSchema.extend({
    by_tool: z.record(
      z.string(),
      SizeSchema.extend({
        /** Per signal (absent in snapshots written before it existed). */
        by_signal: z.record(z.string(), SizeSchema).optional(),
        /** Oldest hour partition `YYYY/MM/DD/HH` (absent in older snapshots). */
        oldest_hour: z.string().nullable().optional(),
      }),
    ),
  }),
  app: SizeSchema.extend({ by_worktree: z.record(z.string(), SizeSchema) }),
  index: SizeSchema,
  other: SizeSchema,
});
export type StorageSnapshot = z.infer<typeof StorageSnapshotSchema>;
