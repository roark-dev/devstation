/**
 * Token normalization and event classification (DESIGN.md "Token normalization").
 *
 * This is the ONLY module that knows Claude Code and Codex field names. Everything else
 * reads `NormalizedTokenRow`s and `EventInfo`s. Semantics, verified against the fixtures
 * (`packages/contracts/fixtures/README.md`):
 * - Claude Code: `event.name` is unprefixed (`api_request`); tokens on `api_request`;
 *   `input_tokens` excludes cache; `cost_usd` is reported.
 * - Codex: `event.name` is prefixed (`codex.sse_event`); tokens on kind `response.completed`;
 *   `input_token_count` INCLUDES cached tokens, so input = input - cached; `tool_token_count`
 *   is a total (input + output), kept as reported and never summed into anything else;
 *   no cost attribute, so cost comes from `CODEX_PRICES`.
 */
import { RESOURCE_ATTRS, type AgentTool, type NormalizedTokenRow, type TimelineEntry, type TokenTotals } from "@devstation/contracts";
import type { DecodedRecord } from "./decode.ts";
import { roundCost } from "./totals.ts";

// ---------------------------------------------------------------- field names

const CLAUDE = {
  prefix: "claude_code.",
  sessionId: "session.id",
  eventName: "event.name",
  model: "model",
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read_tokens",
  cacheWrite: "cache_creation_tokens",
  cost: "cost_usd",
  durationMs: "duration_ms",
  toolName: "tool_name",
  success: "success",
  prompt: "prompt",
  /** Newer Claude Code versions also send the prompt here. */
  promptText: "prompt_text",
  response: "response",
  error: "error",
  toolInput: "tool_input",
  /** JSON string with OTEL_LOG_TOOL_DETAILS=1: `mcp_server_name`/`mcp_tool_name` (MCP), `skill_name` (Skill). */
  toolParameters: "tool_parameters",
  toolInputBytes: "tool_input_size_bytes",
  toolResultBytes: "tool_result_size_bytes",
  skillTool: "Skill",
  promptId: "prompt.id",
  querySource: "query_source",
  commandName: "command_name",
  ttft: "ttft_ms",
  cacheWrite5m: "cache_creation_5m_tokens",
  cacheWrite1h: "cache_creation_1h_tokens",
  cacheOutcome: "cache_outcome",
  cacheMissCause: "cache_miss_cause",
  decision: "decision",
  stopReason: "stop_reason",
  totalAttempts: "total_attempts",
  totalRetryMs: "total_retry_duration_ms",
  compactTrigger: "trigger",
  preTokens: "pre_tokens",
  postTokens: "post_tokens",
  agentType: "agent_type",
  totalTokens: "total_tokens",
  totalToolUses: "total_tool_uses",
  spans: {
    llmRequest: "claude_code.llm_request",
    blockedOnUser: "claude_code.tool.blocked_on_user",
    interaction: "claude_code.interaction",
  },
  events: {
    user_prompt: "user_prompt",
    api_request: "api_request",
    api_error: "api_error",
    tool_decision: "tool_decision",
    tool_result: "tool_result",
    assistant_response: "assistant_response",
    api_retries_exhausted: "api_retries_exhausted",
    internal_error: "internal_error",
    compaction: "compaction",
    subagent_completed: "subagent_completed",
  },
} as const;

const CODEX = {
  sessionId: "conversation.id",
  /** Some Codex records (guardian probes, a few spans) carry the conversation id only here. */
  sessionIdFallback: "thread_id",
  eventName: "event.name",
  eventKind: "event.kind",
  model: "model",
  input: "input_token_count",
  output: "output_token_count",
  cached: "cached_token_count",
  cacheWrite: "cache_write_token_count",
  reasoning: "reasoning_token_count",
  tool: "tool_token_count",
  durationMs: "duration_ms",
  toolName: "tool_name",
  success: "success",
  prompt: "prompt",
  output_text: "output",
  error: "error.message",
  ttft: "ttft_ms",
  decision: "decision",
  callId: "call_id",
  /** Calls a code-mode `exec` makes itself carry `exec-…` call ids; model-issued calls carry `call_…`. */
  nestedCallPrefix: "exec-",
  turnIds: ["turn.id", "turn_id"],
  /** The span of one turn; carries `turn.id`, the turn's token usage and reasoning effort (Codex 0.179). */
  turnSpan: "session_task.turn",
  turnUsage: {
    input: "codex.turn.token_usage.input_tokens",
    cached: "codex.turn.token_usage.cached_input_tokens",
    nonCached: "codex.turn.token_usage.non_cached_input_tokens",
    cacheWrite: "codex.turn.token_usage.cache_write_input_tokens",
    output: "codex.turn.token_usage.output_tokens",
    reasoning: "codex.turn.token_usage.reasoning_output_tokens",
  },
  effort: "codex.turn.reasoning_effort",
  /** Non-empty on MCP tool calls. */
  mcpServer: "mcp_server",
  receiveWait: "codex.response.receive_wait_ms",
  events: {
    user_prompt: "codex.user_prompt",
    sse_event: "codex.sse_event",
    api_request: "codex.api_request",
    tool_decision: "codex.tool_decision",
    tool_result: "codex.tool_result",
    turn_ttft: "codex.turn_ttft",
  },
  completed: "response.completed",
  failed: "response.failed",
} as const;

// ---------------------------------------------------------------- Codex price table

export interface CodexPrice {
  /** USD per 1M tokens, requests with at most `long_context_threshold` input tokens. */
  input: number;
  cached_input: number;
  output: number;
  /** Cache write price; Codex does not say which TTL, so the 30m write rate is used. */
  cache_write: number;
  /** Rates applied to the whole request when input tokens exceed the threshold; null = none listed. */
  long: { input: number; cached_input: number; output: number; cache_write: number } | null;
}

export const LONG_CONTEXT_THRESHOLD = 272_000;

/**
 * Standard-tier API prices, USD per 1M tokens. Source: https://developers.openai.com/api/docs/pricing,
 * read 2026-12-17 (rows quoted verbatim twice). Codex under a ChatGPT plan is not billed per token, so
 * this is an API-equivalent estimate. A model not listed here gets `cost_source: "unknown"`.
 */
export const CODEX_PRICES: Readonly<Record<string, CodexPrice>> = {
  "gpt-6.3-astra": { input: 8, cached_input: 0.4, output: 40, cache_write: 10, long: { input: 16, cached_input: 0.8, output: 60, cache_write: 20 } },
  "gpt-6.2-sol": { input: 2, cached_input: 0.1, output: 10, cache_write: 2.5, long: { input: 4, cached_input: 0.2, output: 15, cache_write: 5 } },
  "gpt-6.1-terra": { input: 1, cached_input: 0.05, output: 5, cache_write: 1.25, long: { input: 2, cached_input: 0.1, output: 7.5, cache_write: 2.5 } },
  "gpt-6-luna": { input: 0.1, cached_input: 0.01, output: 0.5, cache_write: 0.125, long: { input: 0.2, cached_input: 0.02, output: 0.75, cache_write: 0.25 } },
  "gpt-5.3-codex": { input: 1.75, cached_input: 0.175, output: 14, cache_write: 1.75, long: null },
};

export interface CodexCounts {
  /** Uncached input (input_token_count - cached). */
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  /** input_token_count as reported, used for the long-context threshold. */
  totalInput: number;
}

/** API-equivalent cost of one Codex request, or null when the model is not in the table. */
export function codexCost(model: string, c: CodexCounts): number | null {
  const p = CODEX_PRICES[model];
  if (p === undefined) return null;
  const r = c.totalInput > LONG_CONTEXT_THRESHOLD && p.long !== null ? p.long : p;
  return roundCost((c.input * r.input + c.cached * r.cached_input + c.cacheWrite * r.cache_write + c.output * r.output) / 1e6);
}

// ---------------------------------------------------------------- helpers

function attr(rec: DecodedRecord, key: string): unknown {
  return rec.attributes[key];
}

function str(rec: DecodedRecord, key: string): string | null {
  const v = attr(rec, key);
  if (typeof v === "string") return v === "" ? null : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}

/** Non-negative integer attribute; null when absent or not a number. */
function count(rec: DecodedRecord, key: string): number | null {
  const v = attr(rec, key);
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function num(rec: DecodedRecord, key: string): number | null {
  const v = attr(rec, key);
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

function bool(rec: DecodedRecord, key: string): boolean | null {
  const v = attr(rec, key);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    if (v.toLowerCase() === "true") return true;
    if (v.toLowerCase() === "false") return false;
  }
  return null;
}

function contextOf(rec: DecodedRecord, key: string): string | null {
  const v = rec.attributes[key] ?? rec.resource[key];
  return typeof v === "string" && v !== "" ? v : null;
}

// ---------------------------------------------------------------- session id and event names

/** The agent session a record belongs to, or null. */
export function sessionIdOf(tool: AgentTool, rec: DecodedRecord): string | null {
  if (tool === "claude-code") return str(rec, CLAUDE.sessionId);
  return str(rec, CODEX.sessionId) ?? str(rec, CODEX.sessionIdFallback);
}

/** Event name as the tool documents it: `claude_code.api_request`, `codex.sse_event`; span name for spans. */
export function eventNameOf(tool: AgentTool, rec: DecodedRecord): string | null {
  if (rec.signal !== "logs") return rec.name;
  const raw = str(rec, tool === "claude-code" ? CLAUDE.eventName : CODEX.eventName);
  if (raw === null) return rec.name;
  if (tool === "claude-code" && !raw.startsWith(CLAUDE.prefix)) return `${CLAUDE.prefix}${raw}`;
  return raw;
}

export interface EventInfo {
  type: TimelineEntry["type"];
  name: string;
  model: string | null;
  toolName: string | null;
  success: boolean | null;
  durationMs: number | null;
  /** Prompt, response, tool output, error or body; untruncated. */
  text: string | null;
}

/** Claude Code sends `<REDACTED>` unless prompt logging is on (`OTEL_LOG_USER_PROMPTS=1`). */
const REDACTED = "<REDACTED>";

/** The first recorded prompt text; `<REDACTED>` when only a redacted one was sent. */
function recordedPrompt(...candidates: (string | null)[]): string | null {
  return candidates.find((c) => c !== null && c !== REDACTED) ?? candidates.find((c) => c !== null) ?? null;
}

/** Classifies one agent record for the timeline and the session counters. */
export function classify(tool: AgentTool, rec: DecodedRecord): EventInfo {
  const name = eventNameOf(tool, rec) ?? "(unnamed)";
  const base: EventInfo = {
    type: "other",
    name,
    model: str(rec, tool === "claude-code" ? CLAUDE.model : CODEX.model),
    toolName: null,
    success: null,
    durationMs: rec.durationMs,
    text: rec.body,
  };
  // Tool spans (`claude_code.tool*`, Codex `exec_command`, ...) name their tool like the tool events do.
  if (rec.signal === "traces") return { ...base, type: "span", toolName: str(rec, tool === "claude-code" ? CLAUDE.toolName : CODEX.toolName), text: null };
  if (rec.signal !== "logs") return base;
  if (tool === "claude-code") {
    const ev = name.slice(CLAUDE.prefix.length);
    const durationMs = num(rec, CLAUDE.durationMs);
    switch (ev) {
      case CLAUDE.events.user_prompt:
        return { ...base, type: "user_prompt", text: recordedPrompt(str(rec, CLAUDE.prompt), str(rec, CLAUDE.promptText)) };
      case CLAUDE.events.api_request:
        return { ...base, type: "api_request", durationMs, text: null };
      case CLAUDE.events.api_error:
        return { ...base, type: "api_error", durationMs, success: false, text: str(rec, CLAUDE.error) ?? base.text };
      case CLAUDE.events.tool_decision:
        return { ...base, type: "tool_decision", toolName: toolLabel(tool, rec), text: null };
      case CLAUDE.events.tool_result:
        return {
          ...base,
          type: "tool_result",
          toolName: toolLabel(tool, rec),
          success: bool(rec, CLAUDE.success),
          durationMs,
          text: str(rec, CLAUDE.toolInput),
        };
      case CLAUDE.events.assistant_response:
        return { ...base, type: "assistant_response", text: str(rec, CLAUDE.response) };
      default:
        return base;
    }
  }
  const durationMs = num(rec, CODEX.durationMs);
  switch (name) {
    case CODEX.events.user_prompt:
      return { ...base, type: "user_prompt", text: str(rec, CODEX.prompt) };
    case CODEX.events.sse_event: {
      const kind = str(rec, CODEX.eventKind);
      if (kind === CODEX.completed) return { ...base, type: "api_request", durationMs, text: null };
      if (kind === CODEX.failed) return { ...base, type: "api_error", success: false, durationMs, text: str(rec, CODEX.error) ?? base.text };
      return base;
    }
    case CODEX.events.api_request: {
      const success = bool(rec, CODEX.success);
      return success === false ? { ...base, type: "api_error", success, durationMs, text: str(rec, CODEX.error) ?? base.text } : base;
    }
    case CODEX.events.tool_decision:
      return { ...base, type: "tool_decision", toolName: toolLabel(tool, rec), text: null };
    case CODEX.events.tool_result:
      return {
        ...base,
        type: "tool_result",
        toolName: toolLabel(tool, rec),
        success: bool(rec, CODEX.success),
        durationMs,
        text: str(rec, CODEX.output_text),
      };
    default:
      return base;
  }
}

// ---------------------------------------------------------------- tool names

/** Claude `tool_parameters` as an object; null when absent or not JSON. */
function toolParameters(rec: DecodedRecord): Record<string, unknown> | null {
  const raw = str(rec, CLAUDE.toolParameters);
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * A tool call's name: MCP tools as `mcp__<server>__<tool>` when the record names server and tool
 * (Claude `tool_parameters`, Codex `mcp_server`), else the reported `tool_name`.
 */
export function toolLabel(tool: AgentTool, rec: DecodedRecord): string | null {
  const name = str(rec, tool === "claude-code" ? CLAUDE.toolName : CODEX.toolName);
  if (tool === "codex") {
    const server = str(rec, CODEX.mcpServer);
    return server !== null && name !== null ? `mcp__${server}__${name}` : name;
  }
  const p = toolParameters(rec);
  const server = nonEmpty(p?.mcp_server_name);
  const mcpTool = nonEmpty(p?.mcp_tool_name);
  return server !== null && mcpTool !== null ? `mcp__${server}__${mcpTool}` : name;
}

/** The skill a Claude Skill tool call ran (`tool_parameters.skill_name`, `(unknown)` without it); null for other calls. */
export function skillOf(tool: AgentTool, rec: DecodedRecord): string | null {
  if (tool !== "claude-code" || str(rec, CLAUDE.toolName) !== CLAUDE.skillTool) return null;
  return nonEmpty(toolParameters(rec)?.skill_name) ?? "(unknown)";
}

// ---------------------------------------------------------------- token rows

/** The normalized token row of a model call record, or null for any other record. */
export function tokenRow(tool: AgentTool, rec: DecodedRecord, sourceKey: string): NormalizedTokenRow | null {
  if (rec.signal !== "logs" || rec.at === null) return null;
  const info = classify(tool, rec);
  if (info.type !== "api_request") return null;
  const sessionId = sessionIdOf(tool, rec);
  if (sessionId === null) return null;
  const ctx = {
    tool,
    session_id: sessionId,
    worktree: contextOf(rec, RESOURCE_ATTRS.worktree),
    repo: contextOf(rec, RESOURCE_ATTRS.repo),
    model: info.model ?? "(unknown)",
    at: new Date(rec.at).toISOString(),
    source_key: sourceKey,
  };
  if (tool === "claude-code") {
    const cost = num(rec, CLAUDE.cost);
    return {
      ...ctx,
      input_tokens: count(rec, CLAUDE.input),
      output_tokens: count(rec, CLAUDE.output),
      cache_read_tokens: count(rec, CLAUDE.cacheRead),
      cache_write_tokens: count(rec, CLAUDE.cacheWrite),
      reasoning_tokens: null,
      tool_tokens: null,
      cost_usd: cost === null || cost < 0 ? null : roundCost(cost),
      cost_source: cost === null || cost < 0 ? "unknown" : "reported",
    };
  }
  const totalInput = count(rec, CODEX.input);
  const cached = count(rec, CODEX.cached);
  const input = totalInput === null ? null : Math.max(0, totalInput - (cached ?? 0));
  const output = count(rec, CODEX.output);
  const cacheWrite = count(rec, CODEX.cacheWrite);
  const cost = codexCost(ctx.model, {
    input: input ?? 0,
    cached: cached ?? 0,
    cacheWrite: cacheWrite ?? 0,
    output: output ?? 0,
    totalInput: totalInput ?? 0,
  });
  return {
    ...ctx,
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cached,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: count(rec, CODEX.reasoning),
    tool_tokens: count(rec, CODEX.tool),
    cost_usd: cost ?? 0,
    cost_source: cost === null ? "unknown" : "computed",
  };
}

/**
 * Token usage of a Codex `session_task.turn` span, normalized like a Codex row (input excludes cached
 * tokens; cost from CODEX_PRICES). `requests` is 0: the span is not a model call. Null without usage.
 */
export function codexTurnTotals(rec: DecodedRecord): TokenTotals | null {
  const u = CODEX.turnUsage;
  const totalInput = count(rec, u.input);
  const output = count(rec, u.output);
  if (totalInput === null && output === null) return null;
  const cached = count(rec, u.cached) ?? 0;
  const input = count(rec, u.nonCached) ?? Math.max(0, (totalInput ?? 0) - cached);
  const cacheWrite = count(rec, u.cacheWrite) ?? 0;
  const cost = codexCost(str(rec, CODEX.model) ?? "(unknown)", { input, cached, cacheWrite, output: output ?? 0, totalInput: totalInput ?? input + cached });
  return {
    requests: 0,
    input_tokens: input,
    output_tokens: output ?? 0,
    cache_read_tokens: cached,
    cache_write_tokens: cacheWrite,
    reasoning_tokens: count(rec, u.reasoning) ?? 0,
    tool_tokens: 0,
    cost_usd: roundCost(cost ?? 0),
  };
}

// ---------------------------------------------------------------- facts for the insights aggregates

/** Finer event kind than `EventInfo.type`, for the aggregates. */
export type FactKind =
  | "prompt"
  | "command"
  | "api_request"
  | "api_error"
  | "retries_exhausted"
  | "internal_error"
  | "tool_decision"
  | "tool_result"
  | "compaction"
  | "subagent"
  | "llm_span"
  | "blocked_span"
  | "interaction_span"
  | "receive_wait_span"
  | "turn_ttft"
  | "turn_span"
  | "other";

/** Tool-agnostic facts of one agent record. A field the record does not carry is null. */
export interface Facts {
  kind: FactKind;
  model: string | null;
  /** Claude `query_source`; null for Codex and when absent. */
  querySource: string | null;
  /** Claude `prompt.id`, Codex `turn.id` / `turn_id`. */
  turnId: string | null;
  toolName: string | null;
  durationMs: number | null;
  success: boolean | null;
  /** tool_decision only: the call was rejected. */
  rejected: boolean;
  /** Codex tool result issued by a code-mode `exec`, not by the model. */
  nested: boolean;
  ttftMs: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  cacheOutcome: string | null;
  cacheMissCause: string | null;
  stopReason: string | null;
  attempts: number | null;
  retryMs: number | null;
  compaction: { trigger: string | null; pre: number; post: number } | null;
  subagent: { type: string; totalTokens: number; toolUses: number } | null;
  receiveWaitMs: number | null;
  /** Codex turn span: the turn's token usage (requests 0) and reasoning effort. */
  turnTotals: TokenTotals | null;
  effort: string | null;
  /** Tool calls through Claude's Skill tool: the skill. */
  skill: string | null;
  /** Claude tool_result sizes. */
  inputBytes: number | null;
  resultBytes: number | null;
}

const REJECTED_DECISIONS = new Set(["reject", "rejected", "deny", "denied", "abort"]);

function firstStr(rec: DecodedRecord, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = str(rec, k);
    if (v !== null) return v;
  }
  return null;
}

/** Facts of one agent record (logs and traces; metrics yield kind `other`). */
export function factsOf(tool: AgentTool, rec: DecodedRecord): Facts {
  const info = classify(tool, rec);
  const claude = tool === "claude-code";
  const decision = str(rec, claude ? CLAUDE.decision : CODEX.decision);
  const f: Facts = {
    kind: "other",
    model: info.model,
    querySource: claude ? str(rec, CLAUDE.querySource) : null,
    turnId: claude ? str(rec, CLAUDE.promptId) : firstStr(rec, CODEX.turnIds),
    toolName: info.toolName,
    durationMs: info.durationMs,
    success: info.success,
    rejected: false,
    nested: false,
    ttftMs: null,
    cacheWrite5m: null,
    cacheWrite1h: null,
    cacheOutcome: null,
    cacheMissCause: null,
    stopReason: null,
    attempts: null,
    retryMs: null,
    compaction: null,
    subagent: null,
    receiveWaitMs: null,
    turnTotals: null,
    effort: null,
    skill: null,
    inputBytes: null,
    resultBytes: null,
  };
  if (rec.signal === "metrics") return f;
  if (rec.signal === "traces") {
    if (!claude && rec.name === CODEX.turnSpan) return { ...f, kind: "turn_span", turnTotals: codexTurnTotals(rec), effort: str(rec, CODEX.effort) };
    if (claude && rec.name === CLAUDE.spans.llmRequest) return { ...f, kind: "llm_span", stopReason: str(rec, CLAUDE.stopReason) };
    if (claude && rec.name === CLAUDE.spans.blockedOnUser) return { ...f, kind: "blocked_span" };
    if (claude && rec.name === CLAUDE.spans.interaction) return { ...f, kind: "interaction_span" };
    const wait = claude ? null : count(rec, CODEX.receiveWait);
    if (wait !== null) return { ...f, kind: "receive_wait_span", receiveWaitMs: wait };
    return f;
  }
  switch (info.type) {
    case "user_prompt":
      return { ...f, kind: claude && str(rec, CLAUDE.commandName) !== null ? "command" : "prompt" };
    case "api_request":
      return claude
        ? {
            ...f,
            kind: "api_request",
            ttftMs: count(rec, CLAUDE.ttft),
            cacheWrite5m: count(rec, CLAUDE.cacheWrite5m),
            cacheWrite1h: count(rec, CLAUDE.cacheWrite1h),
            cacheOutcome: str(rec, CLAUDE.cacheOutcome),
            cacheMissCause: str(rec, CLAUDE.cacheMissCause),
          }
        : { ...f, kind: "api_request", ttftMs: count(rec, CODEX.ttft) };
    case "api_error":
      return { ...f, kind: "api_error" };
    case "tool_decision":
      return { ...f, kind: "tool_decision", skill: skillOf(tool, rec), rejected: decision !== null && REJECTED_DECISIONS.has(decision.toLowerCase()) };
    case "tool_result":
      return {
        ...f,
        kind: "tool_result",
        skill: skillOf(tool, rec),
        inputBytes: claude ? count(rec, CLAUDE.toolInputBytes) : null,
        resultBytes: claude ? count(rec, CLAUDE.toolResultBytes) : null,
        nested: !claude && (str(rec, CODEX.callId) ?? "").startsWith(CODEX.nestedCallPrefix),
      };
    default:
      break;
  }
  const name = info.name;
  if (claude) {
    switch (name.slice(CLAUDE.prefix.length)) {
      case CLAUDE.events.api_retries_exhausted:
        return { ...f, kind: "retries_exhausted", attempts: count(rec, CLAUDE.totalAttempts), retryMs: count(rec, CLAUDE.totalRetryMs) };
      case CLAUDE.events.internal_error:
        return { ...f, kind: "internal_error" };
      case CLAUDE.events.compaction:
        return {
          ...f,
          kind: "compaction",
          durationMs: num(rec, CLAUDE.durationMs),
          compaction: { trigger: str(rec, CLAUDE.compactTrigger), pre: count(rec, CLAUDE.preTokens) ?? 0, post: count(rec, CLAUDE.postTokens) ?? 0 },
        };
      case CLAUDE.events.subagent_completed:
        return {
          ...f,
          kind: "subagent",
          durationMs: num(rec, CLAUDE.durationMs),
          subagent: { type: str(rec, CLAUDE.agentType) ?? "(unknown)", totalTokens: count(rec, CLAUDE.totalTokens) ?? 0, toolUses: count(rec, CLAUDE.totalToolUses) ?? 0 },
        };
      default:
        return f;
    }
  }
  if (name === CODEX.events.turn_ttft) return { ...f, kind: "turn_ttft", ttftMs: count(rec, CODEX.durationMs) };
  return f;
}
