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
import { RESOURCE_ATTRS, type AgentTool, type NormalizedTokenRow, type TimelineEntry } from "@devstation/contracts";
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
  events: {
    user_prompt: "user_prompt",
    api_request: "api_request",
    api_error: "api_error",
    tool_decision: "tool_decision",
    tool_result: "tool_result",
    assistant_response: "assistant_response",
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
  events: {
    user_prompt: "codex.user_prompt",
    sse_event: "codex.sse_event",
    api_request: "codex.api_request",
    tool_decision: "codex.tool_decision",
    tool_result: "codex.tool_result",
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

/** Classifies one agent record for the timeline and the session counters. */
/** Claude Code sends `<REDACTED>` unless prompt logging is on (`OTEL_LOG_USER_PROMPTS=1`). */
const REDACTED = "<REDACTED>";

/** The first recorded prompt text; `<REDACTED>` when only a redacted one was sent. */
function recordedPrompt(...candidates: (string | null)[]): string | null {
  return candidates.find((c) => c !== null && c !== REDACTED) ?? candidates.find((c) => c !== null) ?? null;
}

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
        return { ...base, type: "tool_decision", toolName: str(rec, CLAUDE.toolName), text: null };
      case CLAUDE.events.tool_result:
        return {
          ...base,
          type: "tool_result",
          toolName: str(rec, CLAUDE.toolName),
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
      return { ...base, type: "tool_decision", toolName: str(rec, CODEX.toolName), text: null };
    case CODEX.events.tool_result:
      return {
        ...base,
        type: "tool_result",
        toolName: str(rec, CODEX.toolName),
        success: bool(rec, CODEX.success),
        durationMs,
        text: str(rec, CODEX.output_text),
      };
    default:
      return base;
  }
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
