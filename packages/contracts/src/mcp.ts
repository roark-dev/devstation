/**
 * MCP tool schemas (DESIGN.md "MCP server"). Five read-only tools (DESIGN.md lists four;
 * `agent_insights` was added 2026-12-21, see STATUS.md). The daemon serves them
 * over streamable HTTP at `/mcp`; the read-path package also has a stdio entry point.
 * The same schemas back the REST routes `POST /api/telemetry/*` used by the UI and CLI.
 *
 * Shared rules:
 * - Time defaults to the last 24 hours. `from`/`to` are ISO times; `to` defaults to now. Both ends
 *   are applied exactly and inclusively; `from` after `to` is an input error.
 * - No response exceeds `mcp.response_cap_bytes` (50 KB) of JSON; a capped response sets
 *   `next_cursor`. Cursors are opaque strings.
 * - Every item carries `source_keys`: the object keys it was read from.
 */
import { z } from "zod";
import { CANONICAL_EVENT_NAME } from "./canonical.ts";
import { ErrorCountsSchema, LocationSourceSchema, TokenTotalsSchema, AgentToolSchema } from "./index-objects.ts";

const isoTime = z.iso.datetime({ offset: true });

export const KindSchema = z.enum(["agent", "app"]);
export type Kind = z.infer<typeof KindSchema>;

const Window = {
  from: isoTime.optional().describe("Start of the window, ISO 8601, inclusive. Default: 24 hours before `to`."),
  to: isoTime.optional().describe("End of the window, ISO 8601, inclusive. Default: now."),
};

/** Rejects `from` after `to` (both given). */
function windowOrdered(i: { from?: string | undefined; to?: string | undefined }): boolean {
  return i.from === undefined || i.to === undefined || Date.parse(i.from) <= Date.parse(i.to);
}
const WINDOW_ORDER = { message: "`from` is after `to`", path: ["from"] };

/**
 * Agent session repo filter: one repo name (the main checkout folder name the session started in)
 * or a non-empty list of names, any of which matches. A session without a repo never matches.
 */
export const RepoFilterSchema = z.union([z.string(), z.array(z.string()).min(1)]);
export type RepoFilter = z.infer<typeof RepoFilterSchema>;

/** True when `repo` passes the filter; no filter passes everything. */
export function repoMatches(filter: RepoFilter | undefined, repo: string | null): boolean {
  if (filter === undefined) return true;
  if (repo === null) return false;
  return typeof filter === "string" ? filter === repo : filter.includes(repo);
}

const count = z.number().int().nonnegative();
const rate = z.number().min(0).max(1).nullable();

// ---------------------------------------------------------------- telemetry_list

export const TelemetryListInputSchema = z
  .object({
    kind: KindSchema.describe("`agent` lists agent sessions; `app` lists requests and jobs (canonical log lines)."),
    worktree: z
      .string()
      .optional()
      .describe("Worktree id. For agent sessions, the session's worktree: the `devstation.worktree` tag, else the Devstation worktree id or folder name it started in."),
    repo: RepoFilterSchema.optional().describe(
      "Agent sessions only: the repo (main checkout folder name) the session started in; a list of repos matches any of them.",
    ),
    service: z.string().optional().describe("app: service name; agent: the session's `service.name` (e.g. `claude-code`, `codex_exec`)."),
    tool: AgentToolSchema.optional().describe("Agent tool (kind `agent` only; an error for kind `app`)."),
    ...Window,
    status: z.enum(["ok", "error"]).optional().describe("app: canonical outcome; agent: `error` means error_count > 0."),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  })
  .strict()
  .refine(windowOrdered, WINDOW_ORDER)
  .refine((i) => !(i.kind === "app" && i.tool !== undefined), { error: "`tool` applies to kind `agent` only", path: ["tool"] })
  .refine((i) => !(i.kind === "app" && i.repo !== undefined), { error: "`repo` applies to kind `agent` only", path: ["repo"] });
export type TelemetryListInput = z.input<typeof TelemetryListInputSchema>;

export const SessionListItemSchema = z.object({
  session_id: z.string(),
  tool: AgentToolSchema,
  /** Where the session started: OTel tags first, else the agent's session log (`location_source`). */
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  location_source: LocationSourceSchema.nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  duration_ms: z.number().nonnegative(),
  /** Lifetime counts and totals of the session (not limited to the window). */
  prompt_count: count,
  tool_call_count: count,
  error_count: count,
  models: z.array(z.string()),
  totals: TokenTotalsSchema,
  /** Counts and totals of the session's records whose event time falls in the requested window. */
  window: z.object({
    from: isoTime,
    to: isoTime,
    prompt_count: count,
    tool_call_count: count,
    error_count: count,
    totals: TokenTotalsSchema,
  }),
  source_keys: z.array(z.string()),
});
export type SessionListItem = z.infer<typeof SessionListItemSchema>;

export const RequestListItemSchema = z.object({
  trace_id: z.string().nullable(),
  span_id: z.string().nullable(),
  worktree: z.string(),
  service: z.string(),
  at: isoTime,
  unit_kind: z.enum(["http", "job", "agent_run"]),
  unit_name: z.string(),
  method: z.string().nullable(),
  status_code: z.number().int().nullable(),
  outcome: z.enum(["ok", "error"]),
  duration_ms: z.number().nonnegative(),
  error_type: z.string().nullable(),
  error_message: z.string().nullable(),
  /** The canonical record's remaining attributes. */
  attributes: z.record(z.string(), z.unknown()),
  source_keys: z.array(z.string()),
});
export type RequestListItem = z.infer<typeof RequestListItemSchema>;

export const TelemetryListOutputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), items: z.array(SessionListItemSchema), next_cursor: z.string().nullable() }),
  z.object({ kind: z.literal("app"), items: z.array(RequestListItemSchema), next_cursor: z.string().nullable() }),
]);
export type TelemetryListOutput = z.infer<typeof TelemetryListOutputSchema>;

// ---------------------------------------------------------------- insights (shared by telemetry_get summary and agent_insights)

/** Latency distribution in ms. Percentiles come from a histogram with 10% buckets; mean and max are exact. */
export const LatencySchema = z.object({
  count,
  p50: z.number().nonnegative().nullable(),
  p90: z.number().nonnegative().nullable(),
  p99: z.number().nonnegative().nullable(),
  mean: z.number().nonnegative().nullable(),
  max: z.number().nonnegative().nullable(),
});
export type Latency = z.infer<typeof LatencySchema>;

export const SplitSchema = z.object({
  requests: count,
  input_tokens: count,
  output_tokens: count,
  cache_read_tokens: count,
  cache_write_tokens: count,
  cost_usd: z.number().nonnegative(),
});

export const QueryCategorySchema = z.enum(["main", "subagent", "side"]);

/** One tool or skill over a window. Sizes are means over the calls that report them (Claude only). */
export const ToolRowSchema = z.object({
  name: z.string(),
  calls: count,
  failures: count,
  rejections: count,
  /** failures / calls; null without calls. */
  failure_rate: rate,
  total_ms: count,
  p50_ms: z.number().nonnegative().nullable(),
  p90_ms: z.number().nonnegative().nullable(),
  mean_input_bytes: z.number().nonnegative().nullable(),
  mean_result_bytes: z.number().nonnegative().nullable(),
});
export type ToolRow = z.infer<typeof ToolRowSchema>;

export const InsightsSchema = z.object({
  /**
   * Where tokens go. main: the main thread (`repl_main_thread`, Codex); subagent: `agent:*` query
   * sources; side: everything else (agent_summary, web_fetch_apply, compact, prompt_suggestion, …).
   */
  cost_split: z.object({ main: SplitSchema, subagent: SplitSchema, side: SplitSchema }),
  /** The largest query sources by cost (at most 8). */
  top_sources: z.array(SplitSchema.extend({ source: z.string(), category: QueryCategorySchema })),
  subagents: z.object({
    completed: count,
    /** By agent type (at most 8), from `subagent_completed`. */
    by_type: z.array(z.object({ type: z.string(), count, total_tokens: count, tool_uses: count, duration_ms: count })),
    /** Subagent tokens and cost by type (the `agent:*` query sources, type = last segment; at most 10, costliest first). */
    tokens_by_type: z.array(SplitSchema.extend({ type: z.string() })),
  }),
  cache: z.object({
    /** cache_read / (input + cache_read + cache_write) tokens; null without input. */
    hit_rate: rate,
    read_tokens: count,
    write_tokens: count,
    write_5m_tokens: count,
    write_1h_tokens: count,
    /** Claude `cache_outcome` counts (hit, miss, cold, expected). */
    outcomes: z.record(z.string(), count),
    miss_causes: z.record(z.string(), count),
  }),
  latency: z.object({
    ttft_ms: LatencySchema,
    /** Model call duration (Claude `api_request.duration_ms`). */
    api_ms: LatencySchema,
    /** Codex `codex.turn_ttft`. */
    turn_ttft_ms: LatencySchema,
    /**
     * Summed time: api = model calls; tool = tool execution; blocked_on_user = waiting for a
     * permission decision; interaction = Claude interaction spans (prompt to final answer);
     * receive_wait = Codex waiting on the response stream. Parallel work overlaps.
     */
    time_ms: z.object({ api: count, tool: count, blocked_on_user: count, interaction: count, receive_wait: count }),
    /** Tools by total time (at most 8). */
    slowest_tools: z.array(z.object({ tool: z.string(), calls: count, total_ms: count, p90_ms: z.number().nonnegative().nullable(), max_ms: count })),
  }),
  quality: z.object({
    error_count: count,
    errors: ErrorCountsSchema,
    tool_calls: count,
    /** tool_failure / tool results; null without tool results. */
    tool_failure_rate: rate,
    /** From `api_retries_exhausted`. */
    retries_exhausted_attempts: count,
    retries_exhausted_ms: count,
    max_tokens_stops: count,
    compactions: z.object({ count, auto: count, manual: count, pre_tokens: count, post_tokens: count, duration_ms: count }),
    /** Tools with failures or rejections first, then by calls (at most 10). `calls` includes nested Codex calls. */
    tools: z.array(z.object({ tool: z.string(), calls: count, failures: count, rejections: count, failure_rate: rate })),
  }),
  /** Every tool by total time, longest first (at most 25). */
  tools: z.array(ToolRowSchema),
  /** Skills invoked through Claude's Skill tool, by total time (at most 25). Codex reports no skill use. */
  skills: z.array(ToolRowSchema),
});
export type Insights = z.infer<typeof InsightsSchema>;

export const TurnRowSchema = z.object({
  turn_id: z.string(),
  started_at: isoTime,
  duration_ms: count,
  prompts: count,
  tool_calls: count,
  errors: count,
  /**
   * `records`: the turn's token rows. `turn_span` (Codex): the turn span's token usage; `requests` then
   * counts only rows carrying the turn id. The `(none)` row gives up what the turn spans claimed, so the
   * rows add up to the session totals when spans and rows agree.
   */
  totals: TokenTotalsSchema,
  tokens_from: z.enum(["records", "turn_span"]),
  /** Codex reasoning effort of the turn, when the turn span carries it. */
  effort: z.string().nullable(),
});
export type TurnRow = z.infer<typeof TurnRowSchema>;

/** `telemetry_get` agent summary: compact, a few KB whatever the session length. */
export const SessionViewSchema = z.object({
  tool: AgentToolSchema,
  session_id: z.string(),
  service_name: z.string(),
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  branch: z.string().nullable(),
  location_source: LocationSourceSchema.nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  duration_ms: count,
  prompt_count: count,
  command_count: count,
  turn_count: count,
  tool_call_count: count,
  error_count: count,
  totals: TokenTotalsSchema,
  by_model: z.record(z.string(), TokenTotalsSchema),
  insights: InsightsSchema,
  turns: z.object({
    count,
    /** The costliest turns (at most 10). `(none)` holds records without a turn id. */
    top: z.array(TurnRowSchema),
  }),
  /** The first raw object keys (at most 20); every record's key is in the raw view. */
  raw_keys: z.array(z.string()),
  raw_keys_total: count,
  raw_keys_truncated: z.boolean(),
});
export type SessionView = z.infer<typeof SessionViewSchema>;

// ---------------------------------------------------------------- telemetry_get

export const TelemetryGetInputSchema = z
  .object({
    kind: KindSchema,
    id: z.string().min(1).describe("agent: session id (`session.id` or `conversation.id`); app: trace id (32 hex)."),
    view: z.enum(["summary", "timeline", "raw"]).default("summary"),
    cursor: z.string().optional().describe("Agent timeline/raw cursors encode a position: paging returns each record once, for any page size."),
  })
  .strict();
export type TelemetryGetInput = z.input<typeof TelemetryGetInputSchema>;

export const TimelineEntrySchema = z.object({
  at: isoTime,
  type: z.enum([
    "user_prompt",
    "api_request",
    "api_error",
    "tool_decision",
    "tool_result",
    "assistant_response",
    "span",
    "log",
    "canonical",
    "other",
  ]),
  /** Event or span name as recorded, e.g. `claude_code.api_request`, `codex.sse_event`. */
  name: z.string(),
  duration_ms: z.number().nonnegative().nullable(),
  model: z.string().nullable(),
  tool_name: z.string().nullable(),
  success: z.boolean().nullable(),
  tokens: TokenTotalsSchema.omit({ requests: true }).nullable(),
  /** Prompt, tool output or log body, truncated to 2 KB. */
  text: z.string().nullable(),
  trace_id: z.string().nullable(),
  span_id: z.string().nullable(),
  source_key: z.string(),
});
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;

export const RawRecordSchema = z.object({
  source_key: z.string(),
  signal: z.enum(["logs", "traces", "metrics"]),
  resource: z.record(z.string(), z.unknown()),
  /** The OTLP JSON log record, span or metric exactly as stored. */
  record: z.record(z.string(), z.unknown()),
});

export const SpanSummarySchema = z.object({
  span_id: z.string(),
  parent_span_id: z.string().nullable(),
  name: z.string(),
  service: z.string(),
  start: isoTime,
  duration_ms: z.number().nonnegative(),
  status: z.enum(["unset", "ok", "error"]),
  attributes: z.record(z.string(), z.unknown()),
});

export const TelemetryGetOutputSchema = z.discriminatedUnion("view", [
  z.object({
    view: z.literal("summary"),
    kind: KindSchema,
    /** agent only. */
    session: SessionViewSchema.nullable(),
    /** app only: the canonical line(s) of the trace and its spans, without log bodies. */
    canonical: z.array(RequestListItemSchema),
    spans: z.array(SpanSummarySchema),
    source_keys: z.array(z.string()),
  }),
  z.object({
    view: z.literal("timeline"),
    kind: KindSchema,
    id: z.string(),
    entries: z.array(TimelineEntrySchema),
    next_cursor: z.string().nullable(),
  }),
  z.object({
    view: z.literal("raw"),
    kind: KindSchema,
    id: z.string(),
    records: z.array(RawRecordSchema),
    next_cursor: z.string().nullable(),
  }),
]);
export type TelemetryGetOutput = z.infer<typeof TelemetryGetOutputSchema>;

// ---------------------------------------------------------------- telemetry_search

export const TelemetrySearchInputSchema = z
  .object({
    kind: KindSchema,
    query: z.string().min(1).optional().describe("Case-insensitive substring matched against bodies and string attribute values."),
    attributes: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("Exact attribute matches, record or resource level. All must match."),
    worktree: z.string().optional(),
    service: z.string().optional(),
    tool: AgentToolSchema.optional(),
    ...Window,
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional().describe("From a previous `next_cursor`; repeat the other inputs unchanged."),
  })
  .strict()
  .refine((i) => i.query !== undefined || i.attributes !== undefined, "give query or attributes")
  .refine(windowOrdered, WINDOW_ORDER);
export type TelemetrySearchInput = z.input<typeof TelemetrySearchInputSchema>;

export const SearchMatchSchema = z.object({
  source_key: z.string(),
  signal: z.enum(["logs", "traces", "metrics"]),
  at: isoTime.nullable(),
  kind: KindSchema,
  worktree: z.string().nullable(),
  service: z.string().nullable(),
  tool: AgentToolSchema.nullable(),
  trace_id: z.string().nullable(),
  session_id: z.string().nullable(),
  name: z.string().nullable(),
  /** Matched text with context, at most 500 chars. */
  snippet: z.string(),
  attributes: z.record(z.string(), z.unknown()),
});
export type SearchMatch = z.infer<typeof SearchMatchSchema>;

export const TelemetrySearchOutputSchema = z.object({
  matches: z.array(SearchMatchSchema),
  /** Objects read by this call. */
  scanned_objects: count,
  /** More matches may follow: call again with this cursor. */
  next_cursor: z.string().nullable(),
  /** This call stopped at the per-call object scan cap (the cursor continues the scan). */
  scan_capped: z.boolean(),
  /** The window was longer than `max_search_window_days` and was cut to it. */
  window_capped: z.boolean(),
  /** The window actually searched. */
  from: isoTime,
  to: isoTime,
  /** True when next_cursor is set or the window was capped. */
  truncated: z.boolean(),
});
export type TelemetrySearchOutput = z.infer<typeof TelemetrySearchOutputSchema>;

// ---------------------------------------------------------------- token_spend

export const SpendGroupBySchema = z.enum(["session", "tool", "model", "worktree", "repo", "day"]);

export const TokenSpendInputSchema = z
  .object({
    group_by: SpendGroupBySchema.default("tool"),
    ...Window,
    tool: AgentToolSchema.optional(),
    worktree: z.string().optional().describe("The session's worktree (see telemetry_list)."),
    repo: RepoFilterSchema.optional().describe("The session's repo, or a list of repos matching any of them (see telemetry_list)."),
  })
  .strict()
  .refine(windowOrdered, WINDOW_ORDER);
export type TokenSpendInput = z.input<typeof TokenSpendInputSchema>;

export const TokenSpendOutputSchema = z.object({
  group_by: SpendGroupBySchema,
  /** The window applied, exactly as requested (inclusive). */
  from: isoTime,
  to: isoTime,
  rows: z.array(
    TokenTotalsSchema.extend({
      /** Value of the group_by dimension; `(none)` for a null worktree or repo. */
      key: z.string(),
      sessions: z.number().int().nonnegative(),
      cost_source: z.enum(["reported", "computed", "mixed", "unknown"]),
    }),
  ),
  totals: TokenTotalsSchema,
  source_keys: z.array(z.string()),
});
export type TokenSpendOutput = z.infer<typeof TokenSpendOutputSchema>;

// ---------------------------------------------------------------- agent_insights

export const InsightsGroupBySchema = z.enum(["session", "tool", "day", "worktree", "repo"]);

export const AgentInsightsInputSchema = z
  .object({
    group_by: InsightsGroupBySchema.default("tool"),
    ...Window,
    tool: AgentToolSchema.optional(),
    worktree: z.string().optional(),
    repo: RepoFilterSchema.optional().describe("The session's repo, or a list of repos matching any of them (see telemetry_list)."),
    session: z.string().optional().describe("Restrict to one session id."),
    row_insights: z.boolean().default(false).describe("Add each row's full insights (cache, cost split, tools, skills); rows page to stay under the cap."),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  })
  .strict()
  .refine(windowOrdered, WINDOW_ORDER);
export type AgentInsightsInput = z.input<typeof AgentInsightsInputSchema>;

export const InsightsRowSchema = z.object({
  /** Value of the group_by dimension; `(none)` for a null worktree or repo. */
  key: z.string(),
  sessions: count,
  prompts: count,
  tool_calls: count,
  error_count: count,
  totals: TokenTotalsSchema,
  cost_main_usd: z.number().nonnegative(),
  cost_subagent_usd: z.number().nonnegative(),
  cost_side_usd: z.number().nonnegative(),
  cache_hit_rate: rate,
  ttft_p50_ms: z.number().nonnegative().nullable(),
  ttft_p90_ms: z.number().nonnegative().nullable(),
  tool_failure_rate: rate,
  tool_rejections: count,
  compactions: count,
  /** With `row_insights`: the row's insights (lists emptied when the row would not fit the cap). */
  insights: InsightsSchema.optional(),
});
export type InsightsRow = z.infer<typeof InsightsRowSchema>;

export const AgentInsightsOutputSchema = z.object({
  group_by: InsightsGroupBySchema,
  from: isoTime,
  to: isoTime,
  /** Everything in the window (all rows, not just this page). */
  overall: z.object({
    sessions: count,
    prompts: count,
    totals: TokenTotalsSchema,
    /** Turns that started in the window, with per-turn cost (whole turn). */
    turns: z.object({ count, cost_p50_usd: z.number().nonnegative().nullable(), cost_p90_usd: z.number().nonnegative().nullable(), cost_max_usd: z.number().nonnegative().nullable() }),
    insights: InsightsSchema,
  }),
  /** Sorted by cost, highest first. */
  rows: z.array(InsightsRowSchema),
  next_cursor: z.string().nullable(),
});
export type AgentInsightsOutput = z.infer<typeof AgentInsightsOutputSchema>;

// ---------------------------------------------------------------- registry

export const MCP_TOOLS = {
  telemetry_list: {
    description:
      "List agent sessions (kind=agent) or app requests and jobs (kind=app, canonical log lines). Filters stack: kind, worktree, repo, service or tool, time window, status. Agent items carry lifetime totals and the window's totals.",
    input: TelemetryListInputSchema,
    output: TelemetryListOutputSchema,
  },
  telemetry_get: {
    description:
      "Return one agent session or one app trace. view=summary (default; compact, with insights and the costliest turns), timeline (ordered steps) or raw (original OTLP records, paged).",
    input: TelemetryGetInputSchema,
    output: TelemetryGetOutputSchema,
  },
  telemetry_search: {
    description: "Find records by text or attribute in a window of at most 7 days. A bounded scan, not an index lookup; page with next_cursor.",
    input: TelemetrySearchInputSchema,
    output: TelemetrySearchOutputSchema,
  },
  token_spend: {
    description: "Summarize agent token use and cost, grouped by session, tool, model, worktree, repo or day, over an exact time window.",
    input: TokenSpendInputSchema,
    output: TokenSpendOutputSchema,
  },
  agent_insights: {
    description:
      "Agent quality, latency and token efficiency over a time window, grouped by session, tool, day, worktree or repo: cost split main/subagent/side, cache hit rate and writes, time to first token, tool time and failures, rejections, retries, compactions, per-turn cost; per-tool and per-skill tables (calls, failure rate, rejections, total/p50/p90 time, mean input/result bytes) and subagent tokens by type. Set row_insights for each row's own insights.",
    input: AgentInsightsInputSchema,
    output: AgentInsightsOutputSchema,
  },
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;

export const MCP_PATH = "/mcp";
export const MCP_SERVER_NAME = "devstation";

/** Re-exported so readers can identify canonical records without importing canonical.ts. */
export { CANONICAL_EVENT_NAME };
