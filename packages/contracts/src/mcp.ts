/**
 * MCP tool schemas (DESIGN.md "MCP server"). Four read-only tools. The daemon serves them
 * over streamable HTTP at `/mcp`; the read-path package also has a stdio entry point.
 * The same schemas back the REST routes `POST /api/telemetry/*` used by the UI and CLI.
 *
 * Shared rules:
 * - Time defaults to the last 24 hours. `from`/`to` are ISO times; `to` defaults to now.
 * - No response exceeds `mcp.response_cap_bytes` (50 KB) of JSON; a capped response sets
 *   `next_cursor`. Cursors are opaque strings.
 * - Every item carries `source_keys`: the object keys it was read from.
 */
import { z } from "zod";
import { CANONICAL_EVENT_NAME } from "./canonical.ts";
import { SessionSummarySchema, TokenTotalsSchema, AgentToolSchema } from "./index-objects.ts";

const isoTime = z.iso.datetime({ offset: true });

export const KindSchema = z.enum(["agent", "app"]);
export type Kind = z.infer<typeof KindSchema>;

const Window = {
  from: isoTime.optional().describe("Start of the window, ISO 8601. Default: 24 hours before `to`."),
  to: isoTime.optional().describe("End of the window, ISO 8601. Default: now."),
};

// ---------------------------------------------------------------- telemetry_list

export const TelemetryListInputSchema = z
  .object({
    kind: KindSchema.describe("`agent` lists agent sessions; `app` lists requests and jobs (canonical log lines)."),
    worktree: z.string().optional().describe("Worktree id. For agent sessions, the `devstation.worktree` tag."),
    service: z.string().optional().describe("App service name (kind `app` only)."),
    tool: AgentToolSchema.optional().describe("Agent tool (kind `agent` only)."),
    ...Window,
    status: z.enum(["ok", "error"]).optional().describe("app: canonical outcome; agent: `error` means error_count > 0."),
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
  })
  .strict();
export type TelemetryListInput = z.input<typeof TelemetryListInputSchema>;

export const SessionListItemSchema = z.object({
  session_id: z.string(),
  tool: AgentToolSchema,
  worktree: z.string().nullable(),
  repo: z.string().nullable(),
  started_at: isoTime,
  last_seen_at: isoTime,
  duration_ms: z.number().nonnegative(),
  prompt_count: z.number().int().nonnegative(),
  tool_call_count: z.number().int().nonnegative(),
  error_count: z.number().int().nonnegative(),
  models: z.array(z.string()),
  totals: TokenTotalsSchema,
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

// ---------------------------------------------------------------- telemetry_get

export const TelemetryGetInputSchema = z
  .object({
    kind: KindSchema,
    id: z.string().min(1).describe("agent: session id (`session.id` or `conversation.id`); app: trace id (32 hex)."),
    view: z.enum(["summary", "timeline", "raw"]).default("summary"),
    cursor: z.string().optional(),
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
    session: SessionSummarySchema.nullable(),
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
  })
  .strict()
  .refine((i) => i.query !== undefined || i.attributes !== undefined, "give query or attributes");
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
  scanned_objects: z.number().int().nonnegative(),
  /** True when the limit, the window cap or the size cap stopped the scan early. */
  truncated: z.boolean(),
});
export type TelemetrySearchOutput = z.infer<typeof TelemetrySearchOutputSchema>;

// ---------------------------------------------------------------- token_spend

export const SpendGroupBySchema = z.enum(["session", "tool", "model", "worktree", "day"]);

export const TokenSpendInputSchema = z
  .object({
    group_by: SpendGroupBySchema.default("tool"),
    ...Window,
    tool: AgentToolSchema.optional(),
    worktree: z.string().optional(),
  })
  .strict();
export type TokenSpendInput = z.input<typeof TokenSpendInputSchema>;

export const TokenSpendOutputSchema = z.object({
  group_by: SpendGroupBySchema,
  from: isoTime,
  to: isoTime,
  rows: z.array(
    TokenTotalsSchema.extend({
      /** Value of the group_by dimension; `(none)` for a null worktree. */
      key: z.string(),
      sessions: z.number().int().nonnegative(),
      cost_source: z.enum(["reported", "computed", "mixed", "unknown"]),
    }),
  ),
  totals: TokenTotalsSchema,
  source_keys: z.array(z.string()),
});
export type TokenSpendOutput = z.infer<typeof TokenSpendOutputSchema>;

// ---------------------------------------------------------------- registry

export const MCP_TOOLS = {
  telemetry_list: {
    description:
      "List agent sessions (kind=agent) or app requests and jobs (kind=app). Filters stack: kind, worktree, service or tool, time window, status.",
    input: TelemetryListInputSchema,
    output: TelemetryListOutputSchema,
  },
  telemetry_get: {
    description: "Return one agent session or one app trace. view=summary (default), timeline (ordered steps) or raw (original OTLP records, paged).",
    input: TelemetryGetInputSchema,
    output: TelemetryGetOutputSchema,
  },
  telemetry_search: {
    description: "Find records by text or attribute in a window of at most 7 days. A bounded scan, not an index lookup.",
    input: TelemetrySearchInputSchema,
    output: TelemetrySearchOutputSchema,
  },
  token_spend: {
    description: "Summarize agent token use and cost, grouped by session, tool, model, worktree or day.",
    input: TokenSpendInputSchema,
    output: TokenSpendOutputSchema,
  },
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;

export const MCP_PATH = "/mcp";
export const MCP_SERVER_NAME = "devstation";

/** Re-exported so readers can identify canonical records without importing canonical.ts. */
export { CANONICAL_EVENT_NAME };
