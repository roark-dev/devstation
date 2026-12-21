/**
 * The insights aggregate (`SessionAgg`): folding facts of records into it, merging aggregates, and
 * projecting one into the compact `Insights` output. Tool-agnostic: field names live in normalize.ts.
 *
 * Every merge is commutative and associative (integer sums, min, max, histogram sums, costs on the
 * 1e-9 grid), so an aggregate does not depend on the order records are folded in.
 */
import {
  zeroTotals,
  type CostSource,
  type ErrorCounts,
  type Hist,
  type Insights,
  type Latency,
  type NormalizedTokenRow,
  type SessionAgg,
  type TokenTotals,
  type TurnStat,
} from "@devstation/contracts";
import type { Facts } from "./normalize.ts";
import { addTotals, combineCostSource, roundCost, totalsOfRow } from "./totals.ts";

export const NONE = "(none)";
const RATIO = 1.1;
const LOG_RATIO = Math.log(RATIO);

// ---------------------------------------------------------------- histograms

export function emptyHist(): Hist {
  return { n: 0, sum: 0, max: 0, b: {} };
}

export function bucketOf(v: number): number {
  return v <= 1 ? 0 : Math.ceil(Math.log(v) / LOG_RATIO - 1e-9);
}

export function histAdd(h: Hist, value: number): void {
  const v = Math.max(0, Math.round(value));
  const k = String(bucketOf(v));
  h.n += 1;
  h.sum += v;
  h.max = Math.max(h.max, v);
  h.b[k] = (h.b[k] ?? 0) + 1;
}

function histMergeInto(t: Hist, s: Hist): void {
  t.n += s.n;
  t.sum += s.sum;
  t.max = Math.max(t.max, s.max);
  for (const [k, c] of Object.entries(s.b)) t.b[k] = (t.b[k] ?? 0) + c;
}

/** The q-quantile (0..1) as the upper bound of its bucket, capped at the exact max; null when empty. */
export function histQuantile(h: Hist, q: number): number | null {
  if (h.n === 0) return null;
  const rank = Math.max(1, Math.ceil(q * h.n));
  let seen = 0;
  for (const k of Object.keys(h.b).map(Number).toSorted((a, b) => a - b)) {
    seen += h.b[String(k)] ?? 0;
    if (seen >= rank) return Math.min(h.max, Math.round(RATIO ** k));
  }
  return h.max;
}

export function latencyOf(h: Hist): Latency {
  return {
    count: h.n,
    p50: histQuantile(h, 0.5),
    p90: histQuantile(h, 0.9),
    p99: histQuantile(h, 0.99),
    mean: h.n === 0 ? null : Math.round(h.sum / h.n),
    max: h.n === 0 ? null : h.max,
  };
}

// ---------------------------------------------------------------- the aggregate

export function zeroErrors(): ErrorCounts {
  return { api_error: 0, api_retries_exhausted: 0, internal_error: 0, tool_failure: 0, tool_rejected: 0 };
}

export function errorTotal(e: ErrorCounts): number {
  return e.api_error + e.api_retries_exhausted + e.internal_error + e.tool_failure + e.tool_rejected;
}

export function emptyAgg(): SessionAgg {
  return {
    min_at: 0,
    max_at: 0,
    records: 0,
    by_model: {},
    cost_source: {},
    by_source: {},
    prompts: 0,
    commands: 0,
    tool_calls: 0,
    errors: zeroErrors(),
    retry_attempts: 0,
    retry_ms: 0,
    max_tokens_stops: 0,
    compactions: { count: 0, auto: 0, manual: 0, pre_tokens: 0, post_tokens: 0, duration_ms: 0 },
    subagents: {},
    cache: { write_5m: 0, write_1h: 0, outcomes: {}, miss_causes: {} },
    ttft_ms: emptyHist(),
    api_ms: emptyHist(),
    turn_ttft_ms: emptyHist(),
    time_ms: { api: 0, tool: 0, blocked_on_user: 0, interaction: 0, receive_wait: 0 },
    tools: {},
    skills: {},
  };
}

function addTo(m: Record<string, TokenTotals>, k: string, t: TokenTotals): void {
  m[k] = addTotals(m[k] ?? zeroTotals(), t);
}

function inc(m: Record<string, number>, k: string, by = 1): void {
  m[k] = (m[k] ?? 0) + by;
}

function ms(v: number | null): number {
  return v === null ? 0 : Math.max(0, Math.round(v));
}

type ToolStat = SessionAgg["tools"][string];

function statIn(m: Record<string, ToolStat>, name: string | null): ToolStat {
  const k = name ?? "(unknown)";
  let t = m[k];
  if (t === undefined) {
    t = { calls: 0, failures: 0, rejections: 0, ms: emptyHist(), sized_in: 0, input_bytes: 0, sized_out: 0, result_bytes: 0 };
    m[k] = t;
  }
  return t;
}

function toolStat(a: SessionAgg, name: string | null): ToolStat {
  return statIn(a.tools, name);
}

/** The tool's stat and, for a Skill call, the skill's. */
function statsOf(a: SessionAgg, f: Facts): ToolStat[] {
  return f.skill === null ? [toolStat(a, f.toolName)] : [toolStat(a, f.toolName), statIn(a.skills, f.skill)];
}

function mergeStat(p: ToolStat, v: ToolStat): void {
  p.calls += v.calls;
  p.failures += v.failures;
  p.rejections += v.rejections;
  histMergeInto(p.ms, v.ms);
  p.sized_in += v.sized_in;
  p.input_bytes += v.input_bytes;
  p.sized_out += v.sized_out;
  p.result_bytes += v.result_bytes;
}

/**
 * Folds one record into `a` (mutates). `at` is the record's event time (epoch ms), `row` its token
 * row when it is a model call.
 */
export function foldRecord(a: SessionAgg, f: Facts, row: NormalizedTokenRow | null, at: number): void {
  a.min_at = a.records === 0 ? at : Math.min(a.min_at, at);
  a.max_at = a.records === 0 ? at : Math.max(a.max_at, at);
  a.records += 1;
  if (row !== null) {
    const t = totalsOfRow(row);
    addTo(a.by_model, row.model, t);
    a.cost_source[row.model] = combineCostSource(a.cost_source[row.model] ?? null, row.cost_source);
    addTo(a.by_source, f.querySource ?? NONE, t);
  }
  switch (f.kind) {
    case "prompt":
      a.prompts += 1;
      break;
    case "command":
      a.commands += 1;
      break;
    case "api_request":
      if (f.ttftMs !== null) histAdd(a.ttft_ms, f.ttftMs);
      if (f.durationMs !== null) {
        histAdd(a.api_ms, f.durationMs);
        a.time_ms.api += ms(f.durationMs);
      }
      a.cache.write_5m += f.cacheWrite5m ?? 0;
      a.cache.write_1h += f.cacheWrite1h ?? 0;
      if (f.cacheOutcome !== null) inc(a.cache.outcomes, f.cacheOutcome);
      if (f.cacheMissCause !== null) inc(a.cache.miss_causes, f.cacheMissCause);
      break;
    case "api_error":
      a.errors.api_error += 1;
      break;
    case "retries_exhausted":
      a.errors.api_retries_exhausted += 1;
      a.retry_attempts += f.attempts ?? 0;
      a.retry_ms += f.retryMs ?? 0;
      break;
    case "internal_error":
      a.errors.internal_error += 1;
      break;
    case "tool_decision":
      if (f.rejected) {
        a.errors.tool_rejected += 1;
        for (const t of statsOf(a, f)) t.rejections += 1;
      }
      break;
    case "tool_result": {
      for (const t of statsOf(a, f)) {
        t.calls += 1;
        if (f.durationMs !== null) histAdd(t.ms, f.durationMs);
        if (f.success === false) t.failures += 1;
        if (f.inputBytes !== null) {
          t.sized_in += 1;
          t.input_bytes += f.inputBytes;
        }
        if (f.resultBytes !== null) {
          t.sized_out += 1;
          t.result_bytes += f.resultBytes;
        }
      }
      if (f.durationMs !== null) a.time_ms.tool += ms(f.durationMs);
      if (!f.nested) a.tool_calls += 1;
      if (f.success === false) a.errors.tool_failure += 1;
      break;
    }
    case "compaction": {
      const c = a.compactions;
      c.count += 1;
      if (f.compaction?.trigger === "auto") c.auto += 1;
      if (f.compaction?.trigger === "manual") c.manual += 1;
      c.pre_tokens += f.compaction?.pre ?? 0;
      c.post_tokens += f.compaction?.post ?? 0;
      c.duration_ms += ms(f.durationMs);
      break;
    }
    case "subagent": {
      const type = f.subagent?.type ?? "(unknown)";
      const s = a.subagents[type] ?? { count: 0, total_tokens: 0, tool_uses: 0, duration_ms: 0 };
      a.subagents[type] = {
        count: s.count + 1,
        total_tokens: s.total_tokens + (f.subagent?.totalTokens ?? 0),
        tool_uses: s.tool_uses + (f.subagent?.toolUses ?? 0),
        duration_ms: s.duration_ms + ms(f.durationMs),
      };
      break;
    }
    case "llm_span":
      if (f.stopReason === "max_tokens") a.max_tokens_stops += 1;
      break;
    case "blocked_span":
      a.time_ms.blocked_on_user += ms(f.durationMs);
      break;
    case "interaction_span":
      a.time_ms.interaction += ms(f.durationMs);
      break;
    case "receive_wait_span":
      a.time_ms.receive_wait += ms(f.receiveWaitMs);
      break;
    case "turn_ttft":
      if (f.ttftMs !== null) histAdd(a.turn_ttft_ms, f.ttftMs);
      break;
    case "other":
      break;
  }
}

function mergeTotalsMap(t: Record<string, TokenTotals>, s: Record<string, TokenTotals>): void {
  for (const [k, v] of Object.entries(s)) addTo(t, k, v);
}

/** Merges `s` into `t` (mutates `t`). */
export function mergeInto(t: SessionAgg, s: SessionAgg): void {
  if (s.records === 0) return;
  t.min_at = t.records === 0 ? s.min_at : Math.min(t.min_at, s.min_at);
  t.max_at = t.records === 0 ? s.max_at : Math.max(t.max_at, s.max_at);
  t.records += s.records;
  mergeTotalsMap(t.by_model, s.by_model);
  for (const [k, v] of Object.entries(s.cost_source)) t.cost_source[k] = combineCostSource(t.cost_source[k] ?? null, v);
  mergeTotalsMap(t.by_source, s.by_source);
  t.prompts += s.prompts;
  t.commands += s.commands;
  t.tool_calls += s.tool_calls;
  for (const k of Object.keys(t.errors) as (keyof ErrorCounts)[]) t.errors[k] += s.errors[k];
  t.retry_attempts += s.retry_attempts;
  t.retry_ms += s.retry_ms;
  t.max_tokens_stops += s.max_tokens_stops;
  for (const k of Object.keys(t.compactions) as (keyof SessionAgg["compactions"])[]) t.compactions[k] += s.compactions[k];
  for (const [k, v] of Object.entries(s.subagents)) {
    const p = t.subagents[k] ?? { count: 0, total_tokens: 0, tool_uses: 0, duration_ms: 0 };
    t.subagents[k] = { count: p.count + v.count, total_tokens: p.total_tokens + v.total_tokens, tool_uses: p.tool_uses + v.tool_uses, duration_ms: p.duration_ms + v.duration_ms };
  }
  t.cache.write_5m += s.cache.write_5m;
  t.cache.write_1h += s.cache.write_1h;
  for (const [k, v] of Object.entries(s.cache.outcomes)) inc(t.cache.outcomes, k, v);
  for (const [k, v] of Object.entries(s.cache.miss_causes)) inc(t.cache.miss_causes, k, v);
  histMergeInto(t.ttft_ms, s.ttft_ms);
  histMergeInto(t.api_ms, s.api_ms);
  histMergeInto(t.turn_ttft_ms, s.turn_ttft_ms);
  for (const k of Object.keys(t.time_ms) as (keyof SessionAgg["time_ms"])[]) t.time_ms[k] += s.time_ms[k];
  for (const [k, v] of Object.entries(s.tools)) mergeStat(toolStat(t, k), v);
  for (const [k, v] of Object.entries(s.skills)) mergeStat(statIn(t.skills, k), v);
}

export function mergeAll(aggs: Iterable<SessionAgg>): SessionAgg {
  const out = emptyAgg();
  for (const a of aggs) mergeInto(out, a);
  return out;
}

/** Canonical JSON form: maps with sorted keys, so equal aggregates serialize identically. */
function sortRec<T>(r: Record<string, T>, f: (v: T) => T = (v) => v): Record<string, T> {
  return Object.fromEntries(
    Object.entries(r)
      .toSorted(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
      .map(([k, v]) => [k, f(v)]),
  );
}

function canonicalHist(h: Hist): Hist {
  return { n: h.n, sum: h.sum, max: h.max, b: Object.fromEntries(Object.entries(h.b).toSorted(([x], [y]) => Number(x) - Number(y))) };
}

export function canonicalAgg(a: SessionAgg): SessionAgg {
  return {
    ...a,
    by_model: sortRec(a.by_model),
    cost_source: sortRec(a.cost_source),
    by_source: sortRec(a.by_source),
    subagents: sortRec(a.subagents),
    cache: { ...a.cache, outcomes: sortRec(a.cache.outcomes), miss_causes: sortRec(a.cache.miss_causes) },
    ttft_ms: canonicalHist(a.ttft_ms),
    api_ms: canonicalHist(a.api_ms),
    turn_ttft_ms: canonicalHist(a.turn_ttft_ms),
    tools: sortRec(a.tools, (t) => ({ ...t, ms: canonicalHist(t.ms) })),
    skills: sortRec(a.skills, (t) => ({ ...t, ms: canonicalHist(t.ms) })),
  };
}

export function aggTotals(a: SessionAgg): TokenTotals {
  let t = zeroTotals();
  for (const v of Object.values(a.by_model)) t = addTotals(t, v);
  return t;
}

export function aggCostSource(a: SessionAgg, model: string): CostSource {
  return a.cost_source[model] ?? "unknown";
}

// ---------------------------------------------------------------- turns

export function emptyTurn(at: number): TurnStat {
  return { first_at: at, last_at: at, prompts: 0, tool_calls: 0, errors: 0, totals: zeroTotals(), span_totals: null, effort: null };
}

function minOf(a: string | null, b: string | null): string | null {
  return a === null ? b : b === null ? a : a < b ? a : b;
}

function addOpt(a: TokenTotals | null, b: TokenTotals | null): TokenTotals | null {
  return a === null ? b : b === null ? a : addTotals(a, b);
}

/** Folds one record into its turn (mutates `turns`). `end` is the record's end time (start + duration). */
export function foldTurn(turns: Record<string, TurnStat>, f: Facts, row: NormalizedTokenRow | null, at: number, end: number): void {
  const relevant = row !== null || f.kind === "prompt" || f.kind === "command" || f.kind === "tool_result" || f.kind === "turn_span" || isErrorFact(f);
  if (!relevant) return;
  const id = f.turnId ?? NONE;
  const t = turns[id] ?? emptyTurn(at);
  t.first_at = Math.min(t.first_at, at);
  t.last_at = Math.max(t.last_at, end);
  if (f.kind === "prompt") t.prompts += 1;
  if (f.kind === "tool_result" && !f.nested) t.tool_calls += 1;
  if (isErrorFact(f)) t.errors += 1;
  if (row !== null) t.totals = addTotals(t.totals, totalsOfRow(row));
  if (f.kind === "turn_span") {
    t.span_totals = addOpt(t.span_totals, f.turnTotals ?? zeroTotals());
    t.effort = minOf(t.effort, f.effort);
  }
  turns[id] = t;
}

function isErrorFact(f: Facts): boolean {
  return (
    f.kind === "api_error" ||
    f.kind === "retries_exhausted" ||
    f.kind === "internal_error" ||
    (f.kind === "tool_result" && f.success === false) ||
    (f.kind === "tool_decision" && f.rejected)
  );
}

export function mergeTurns(t: Record<string, TurnStat>, s: Record<string, TurnStat>): void {
  for (const [k, v] of Object.entries(s)) {
    const p = t[k];
    t[k] =
      p === undefined
        ? { ...v, totals: { ...v.totals }, span_totals: v.span_totals === null ? null : { ...v.span_totals } }
        : {
            first_at: Math.min(p.first_at, v.first_at),
            last_at: Math.max(p.last_at, v.last_at),
            prompts: p.prompts + v.prompts,
            tool_calls: p.tool_calls + v.tool_calls,
            errors: p.errors + v.errors,
            totals: addTotals(p.totals, v.totals),
            span_totals: addOpt(p.span_totals, v.span_totals),
            effort: minOf(p.effort, v.effort),
          };
  }
}

/** A turn's tokens as shown: the turn span's usage when it has one, else its token rows. */
export interface TurnTokens {
  totals: TokenTotals;
  from: "records" | "turn_span";
}

function sub0(x: number, y: number): number {
  return Math.max(0, x - y);
}

function minus(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    requests: a.requests,
    input_tokens: sub0(a.input_tokens, b.input_tokens),
    output_tokens: sub0(a.output_tokens, b.output_tokens),
    cache_read_tokens: sub0(a.cache_read_tokens, b.cache_read_tokens),
    cache_write_tokens: sub0(a.cache_write_tokens, b.cache_write_tokens),
    reasoning_tokens: sub0(a.reasoning_tokens, b.reasoning_tokens),
    tool_tokens: sub0(a.tool_tokens, b.tool_tokens),
    cost_usd: roundCost(Math.max(0, a.cost_usd - b.cost_usd)),
  };
}

/**
 * Per-turn tokens without double counting. A turn with a span (Codex) shows the span's usage; the
 * rows that usage came from carry no turn id and sit in `(none)`, so `(none)` gives up what the spans
 * claimed beyond their own rows (field by field, never below 0). Session totals are untouched.
 */
export function turnTokens(turns: Record<string, TurnStat>): Map<string, TurnTokens> {
  const out = new Map<string, TurnTokens>();
  let claimed = zeroTotals();
  for (const [id, t] of Object.entries(turns)) {
    if (id === NONE) continue;
    if (t.span_totals === null) {
      out.set(id, { totals: t.totals, from: "records" });
      continue;
    }
    out.set(id, { totals: { ...t.span_totals, requests: t.totals.requests }, from: "turn_span" });
    claimed = addTotals(claimed, minus(t.span_totals, t.totals));
  }
  const none = turns[NONE];
  if (none !== undefined) out.set(NONE, { totals: minus(none.totals, claimed), from: "records" });
  return out;
}

// ---------------------------------------------------------------- projection to Insights

export type QueryCategory = "main" | "subagent" | "side";

/** main: the main thread (and records without a query source, e.g. Codex); subagent: `agent:*`; side: the rest. */
export function categoryOf(source: string): QueryCategory {
  if (source === NONE || source === "repl_main_thread") return "main";
  if (source.startsWith("agent:")) return "subagent";
  return "side";
}

function split(t: TokenTotals): Insights["cost_split"]["main"] {
  return {
    requests: t.requests,
    input_tokens: t.input_tokens,
    output_tokens: t.output_tokens,
    cache_read_tokens: t.cache_read_tokens,
    cache_write_tokens: t.cache_write_tokens,
    cost_usd: t.cost_usd,
  };
}

function ratio(num: number, den: number): number | null {
  return den === 0 ? null : Math.round((num / den) * 1e4) / 1e4;
}

export function cacheHitRate(t: TokenTotals): number | null {
  return ratio(t.cache_read_tokens, t.input_tokens + t.cache_read_tokens + t.cache_write_tokens);
}

export function costByCategory(a: SessionAgg): Record<QueryCategory, TokenTotals> {
  const out: Record<QueryCategory, TokenTotals> = { main: zeroTotals(), subagent: zeroTotals(), side: zeroTotals() };
  for (const [src, t] of Object.entries(a.by_source)) out[categoryOf(src)] = addTotals(out[categoryOf(src)], t);
  return out;
}

const byKey = <T>(a: [string, T], b: [string, T]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

export function toolFailureRate(a: SessionAgg): number | null {
  const results = Object.values(a.tools).reduce((n, t) => n + t.calls, 0);
  return ratio(a.errors.tool_failure, results);
}

/** Rows of a tool (or skill) map, longest total time first, then most calls, then name. */
export function toolRows(m: Record<string, ToolStat>, max: number): Insights["tools"] {
  return Object.entries(m)
    .toSorted(byKey)
    .toSorted((x, y) => y[1].ms.sum - x[1].ms.sum || y[1].calls - x[1].calls)
    .slice(0, max)
    .map(([name, t]) => ({
      name,
      calls: t.calls,
      failures: t.failures,
      rejections: t.rejections,
      failure_rate: ratio(t.failures, t.calls),
      total_ms: t.ms.sum,
      p50_ms: histQuantile(t.ms, 0.5),
      p90_ms: histQuantile(t.ms, 0.9),
      mean_input_bytes: t.sized_in === 0 ? null : Math.round(t.input_bytes / t.sized_in),
      mean_result_bytes: t.sized_out === 0 ? null : Math.round(t.result_bytes / t.sized_out),
    }));
}

/** Subagent type of an `agent:*` query source: its last `:` segment (`agent:builtin:Explore` → `Explore`). */
export function subagentType(source: string): string {
  return source.split(":").at(-1) ?? source;
}

function subagentTokens(a: SessionAgg): Insights["subagents"]["tokens_by_type"] {
  const by: Record<string, TokenTotals> = {};
  for (const [src, t] of Object.entries(a.by_source)) if (categoryOf(src) === "subagent") addTo(by, subagentType(src), t);
  return Object.entries(by)
    .toSorted(byKey)
    .toSorted((x, y) => y[1].cost_usd - x[1].cost_usd || y[1].requests - x[1].requests)
    .slice(0, 10)
    .map(([type, t]) => ({ type, ...split(t) }));
}

export const TOOL_ROWS_MAX = 25;

export function toInsights(a: SessionAgg): Insights {
  const totals = aggTotals(a);
  const cat = costByCategory(a);
  const tools = Object.entries(a.tools).toSorted(byKey);
  return {
    cost_split: { main: split(cat.main), subagent: split(cat.subagent), side: split(cat.side) },
    top_sources: Object.entries(a.by_source)
      .toSorted(byKey)
      .toSorted((x, y) => y[1].cost_usd - x[1].cost_usd || y[1].requests - x[1].requests)
      .slice(0, 8)
      .map(([source, t]) => ({ source, category: categoryOf(source), ...split(t) })),
    subagents: {
      completed: Object.values(a.subagents).reduce((n, s) => n + s.count, 0),
      by_type: Object.entries(a.subagents)
        .toSorted(byKey)
        .toSorted((x, y) => y[1].count - x[1].count)
        .slice(0, 8)
        .map(([type, s]) => ({ type, ...s })),
      tokens_by_type: subagentTokens(a),
    },
    cache: {
      hit_rate: cacheHitRate(totals),
      read_tokens: totals.cache_read_tokens,
      write_tokens: totals.cache_write_tokens,
      write_5m_tokens: a.cache.write_5m,
      write_1h_tokens: a.cache.write_1h,
      outcomes: Object.fromEntries(Object.entries(a.cache.outcomes).toSorted(byKey)),
      miss_causes: Object.fromEntries(Object.entries(a.cache.miss_causes).toSorted(byKey)),
    },
    latency: {
      ttft_ms: latencyOf(a.ttft_ms),
      api_ms: latencyOf(a.api_ms),
      turn_ttft_ms: latencyOf(a.turn_ttft_ms),
      time_ms: { ...a.time_ms },
      slowest_tools: tools
        .filter(([, t]) => t.ms.n > 0)
        .toSorted((x, y) => y[1].ms.sum - x[1].ms.sum)
        .slice(0, 8)
        .map(([tool, t]) => ({ tool, calls: t.calls, total_ms: t.ms.sum, p90_ms: histQuantile(t.ms, 0.9), max_ms: t.ms.max })),
    },
    quality: {
      error_count: errorTotal(a.errors),
      errors: { ...a.errors },
      tool_calls: a.tool_calls,
      tool_failure_rate: toolFailureRate(a),
      retries_exhausted_attempts: a.retry_attempts,
      retries_exhausted_ms: a.retry_ms,
      max_tokens_stops: a.max_tokens_stops,
      compactions: { ...a.compactions },
      tools: tools
        .toSorted((x, y) => y[1].failures + y[1].rejections - (x[1].failures + x[1].rejections) || y[1].calls - x[1].calls)
        .slice(0, 10)
        .map(([tool, t]) => ({ tool, calls: t.calls, failures: t.failures, rejections: t.rejections, failure_rate: ratio(t.failures, t.calls) })),
    },
    tools: toolRows(a.tools, TOOL_ROWS_MAX),
    skills: toolRows(a.skills, TOOL_ROWS_MAX),
  };
}

/** Rounds a USD amount for display fields derived by division. */
export function usd(v: number): number {
  return roundCost(v);
}
