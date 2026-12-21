/**
 * The read tools (DESIGN.md "MCP server"): list, get, search, spend, insights. Read-only: nothing
 * here writes to the store. Every output is bounded to `capBytes` of JSON.
 *
 * Windows are exact and inclusive: hour buckets wholly inside a window come from the session
 * details, and the hours a window edge cuts through are re-folded from the raw objects
 * (`session-read.ts`). token_spend reads whole days inside the window from the daily rollups.
 */
import {
  AGENT_TOOLS,
  AgentInsightsInputSchema,
  INDEX_AGENT_PREFIX,
  INDEX_FORMAT_VERSION,
  SPEND_ROLLUP_VERSION,
  SessionDetailSchema,
  NotFoundError,
  RESOURCE_ATTRS,
  SessionSummarySchema,
  SpendRollupSchema,
  TelemetryGetInputSchema,
  TelemetryListInputSchema,
  TelemetrySearchInputSchema,
  TokenSpendInputSchema,
  agentSignalPrefix,
  appServicePrefix,
  appWorktreePrefix,
  dayPartition,
  hourPartition,
  parseRawKey,
  sanitizeSegment,
  sessionDetailKey,
  spendRollupKey,
  zeroTotals,
  type AgentInsightsInput,
  type AgentInsightsOutput,
  type AgentTool,
  type Clock,
  type DevstationConfig,
  type Logger,
  type RawKey,
  type RequestListItem,
  type SearchMatch,
  type Insights,
  type InsightsRow,
  type SessionAgg,
  type SessionDetail,
  type SessionListItem,
  type SessionSummary,
  type SessionView,
  type StoreClient,
  type TelemetryGetInput,
  type TelemetryGetOutput,
  type TelemetryListInput,
  type TelemetryListOutput,
  type TelemetrySearchInput,
  type TelemetrySearchOutput,
  type TimelineEntry,
  type TokenSpendInput,
  type TokenSpendOutput,
  type TokenTotals,
} from "@devstation/contracts";
import { appTimelineEntry, canonicalItem, recordTime, spanSummary, TEXT_MAX, type SpanSummary } from "./app-records.ts";
import {
  NONE,
  aggTotals,
  cacheHitRate,
  costByCategory,
  emptyAgg,
  errorTotal,
  histQuantile,
  mergeAll,
  mergeInto,
  toInsights,
  toolFailureRate,
  turnTokens,
} from "./agg.ts";
import { decodeCursor, encodeCursor, firstFitting, fitHead, fitPage, fitPrefix, jsonBytes, shrinkStrings, truncate } from "./cap.ts";
import { decodeObject, strAttr, type DecodedRecord } from "./decode.ts";
import { daysBetween, lifetimeAgg, sessionKeyOf } from "./index-core.ts";
import { loadSessionMap } from "./indexer.ts";
import { classify, eventNameOf, sessionIdOf, tokenRow } from "./normalize.ts";
import { RecordCache, decodePosCursor, encodePosCursor, recordsAfter, windowHours, type SessionRecord } from "./session-read.ts";
import { discoverSignalPrefixes, getIndexJson, hourStartMs } from "./store-json.ts";
import { addTotals, combineCostSource, pickTotals, totalsOfRow, type CostSource } from "./totals.ts";
import { z } from "zod";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Sessions that started up to this long before a window are still considered. */
export const SESSION_LOOKBACK_DAYS = 7;
/** `telemetry_search`: objects read per call at most. */
export const SEARCH_MAX_OBJECTS = 2_000;
/** Records gathered per timeline / raw page before fitting the cap. */
const TIMELINE_GATHER = 300;
const RAW_GATHER = 100;
/** First gather of a page; grows 4x while the page has room. */
const PAGE_FIRST_GATHER = 16;
/** Decoded raw objects kept in memory across pages. */
const RECORD_CACHE_OBJECTS = 64;
const SNIPPET_MAX = 500;
const ATTR_VALUE_MAX = 200;
const SUMMARY_RAW_KEYS = 20;
const SUMMARY_TURNS = 10;

export interface QueryDeps {
  store: StoreClient;
  clock: Clock;
  config: DevstationConfig;
  log: Logger;
}

interface Window {
  from: number;
  to: number;
}

interface Loaded {
  key: string;
  parsed: RawKey;
  records: DecodedRecord[];
}

interface Located {
  key: string;
  summary: SessionSummary;
}

function toTokens(t: TokenTotals): Omit<TokenTotals, "requests"> {
  return {
    input_tokens: t.input_tokens,
    output_tokens: t.output_tokens,
    cache_read_tokens: t.cache_read_tokens,
    cache_write_tokens: t.cache_write_tokens,
    reasoning_tokens: t.reasoning_tokens,
    tool_tokens: t.tool_tokens,
    cost_usd: t.cost_usd,
  };
}

function dayStart(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

const SearchCursorBody = z.object({ s: z.object({ f: z.number(), t: z.number(), k: z.string(), i: z.number().int().nonnegative() }) }).strict();
type SearchPos = z.infer<typeof SearchCursorBody>["s"];

function encodeSearchCursor(p: SearchPos): string {
  return Buffer.from(JSON.stringify({ s: p }), "utf8").toString("base64url");
}

const SearchCursorSchema = z.string().transform((s, ctx) => {
  try {
    return SearchCursorBody.parse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown).s;
  } catch {
    ctx.addIssue({ code: "custom", message: "invalid cursor" });
    return z.NEVER;
  }
});

/** Search iteration order: newest hour first, then key descending. */
function compareSearchKeys(a: string, b: string): number {
  const ha = parseRawKey(a)?.hour ?? "";
  const hb = parseRawKey(b)?.hour ?? "";
  if (ha !== hb) return ha < hb ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

/** Insights without their per-tool, per-source and per-type lists (for tight caps). */
function leanInsights(i: Insights): Insights {
  return {
    ...i,
    top_sources: [],
    subagents: { ...i.subagents, by_type: [], tokens_by_type: [] },
    cache: { ...i.cache, miss_causes: {} },
    latency: { ...i.latency, slowest_tools: [] },
    quality: { ...i.quality, tools: [] },
    tools: [],
    skills: [],
  };
}

export class Queries {
  private readonly deps: QueryDeps;
  private sessionMap: Map<string, string> | null = null;
  private readonly cache = new RecordCache(RECORD_CACHE_OBJECTS);

  constructor(deps: QueryDeps) {
    this.deps = deps;
  }

  /** Decoded-object cache counters (tests measure paging cost with them). */
  get recordCacheStats(): { hits: number; loads: number } {
    return this.cache.stats;
  }

  private window(input: { from?: string | undefined; to?: string | undefined }): Window {
    const to = input.to === undefined ? this.deps.clock.now().getTime() : Date.parse(input.to);
    const from = input.from === undefined ? to - this.deps.config.mcp.default_window_hours * HOUR : Date.parse(input.from);
    return { from, to };
  }

  private async load(key: string): Promise<Loaded | null> {
    const parsed = parseRawKey(key);
    if (parsed === null) return null;
    const bytes = await this.deps.store.get(key);
    if (bytes === null) return null;
    try {
      return { key, parsed, records: decodeObject(bytes).records };
    } catch (err) {
      this.deps.log.warn("read path: skipping unreadable object", { key, error: String(err) });
      return null;
    }
  }

  /** Raw keys under the signal prefixes whose write hour can hold records of the window, newest first. */
  private async keysInWindow(signalPrefixes: readonly string[], w: Window): Promise<string[]> {
    const lastHour = hourPartition(new Date(w.to + HOUR));
    const out: string[] = [];
    for (const p of signalPrefixes) {
      for (const o of await this.deps.store.list(p, { startAfter: `${p}${hourPartition(new Date(w.from))}` })) {
        const k = parseRawKey(o.key);
        if (k !== null && k.hour <= lastHour) out.push(o.key);
      }
    }
    return out.toSorted((a, b) => {
      const ha = parseRawKey(a)?.hour ?? "";
      const hb = parseRawKey(b)?.hour ?? "";
      if (ha !== hb) return ha < hb ? 1 : -1;
      return a < b ? 1 : a > b ? -1 : 0;
    });
  }

  private async appSignalPrefixes(worktree: string | undefined, service: string | undefined, signals: readonly string[]): Promise<string[]> {
    const root = worktree === undefined ? "app/" : service === undefined ? appWorktreePrefix(worktree) : appServicePrefix(worktree, service);
    const all = await discoverSignalPrefixes(this.deps.store, root);
    const svc = service === undefined ? null : sanitizeSegment(service);
    return all.filter((p) => {
      const parts = p.split("/");
      return signals.includes(parts[3] ?? "") && (svc === null || parts[2] === svc);
    });
  }

  private readonly loadRecords = (key: string): Promise<DecodedRecord[] | null> =>
    this.cache.get(key, async (k) => (await this.load(k))?.records ?? null);

  // ---------------------------------------------------------------- sessions

  private async sessionKeys(): Promise<Map<string, string>> {
    this.sessionMap ??= (await loadSessionMap(this.deps.store)).map;
    return this.sessionMap;
  }

  /** Finds a session summary by session id (either tool); reloads the key map once on a miss. */
  async findSession(id: string): Promise<{ key: string; summary: SessionSummary } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const map = await this.sessionKeys();
      for (const tool of AGENT_TOOLS) {
        const key = map.get(sessionKeyOf(tool, id));
        if (key === undefined) continue;
        const summary = await getIndexJson(this.deps.store, key, SessionSummarySchema, INDEX_FORMAT_VERSION);
        if (summary !== null) return { key, summary };
      }
      this.sessionMap = null;
    }
    return null;
  }

  private async detailOf(tool: AgentTool, sessionId: string): Promise<SessionDetail> {
    const key = sessionDetailKey(tool, sessionId);
    const d = await getIndexJson(this.deps.store, key, SessionDetailSchema, INDEX_FORMAT_VERSION);
    if (d === null) throw new NotFoundError(`no index detail for agent session ${sessionId} (${key}); the index may need a rebuild`);
    return d;
  }

  /** Session summaries whose time span overlaps the window (sessions starting up to SESSION_LOOKBACK_DAYS before it). */
  private async summariesOverlapping(w: Window, tools: readonly AgentTool[]): Promise<Located[]> {
    const out: Located[] = [];
    for (const day of daysBetween(new Date(w.from - SESSION_LOOKBACK_DAYS * DAY), new Date(w.to))) {
      for (const tool of tools) {
        const prefix = `${INDEX_AGENT_PREFIX}${dayPartition(new Date(`${day}T00:00:00Z`))}/${tool}/`;
        for (const o of await this.deps.store.list(prefix)) {
          const s = await getIndexJson(this.deps.store, o.key, SessionSummarySchema, INDEX_FORMAT_VERSION);
          if (s === null) continue;
          if (Date.parse(s.started_at) > w.to || Date.parse(s.last_seen_at) < w.from) continue;
          out.push({ key: o.key, summary: s });
        }
      }
    }
    return out;
  }

  private async windowAgg(tool: AgentTool, sessionId: string, w: Window): Promise<{ detail: SessionDetail; hours: Map<string, SessionAgg> }> {
    const detail = await this.detailOf(tool, sessionId);
    return { detail, hours: await windowHours(detail, w, this.loadRecords) };
  }

  private async sessionItem(loc: Located, w: Window): Promise<SessionListItem> {
    const s = loc.summary;
    const { hours } = await this.windowAgg(s.tool, s.session_id, w);
    const a = mergeAll(hours.values());
    return {
      session_id: s.session_id,
      tool: s.tool,
      worktree: s.worktree,
      repo: s.repo,
      branch: s.branch,
      location_source: s.location_source,
      started_at: s.started_at,
      last_seen_at: s.last_seen_at,
      duration_ms: Math.max(0, Date.parse(s.last_seen_at) - Date.parse(s.started_at)),
      prompt_count: s.prompt_count,
      tool_call_count: s.tool_call_count,
      error_count: s.error_count,
      models: Object.keys(s.by_model),
      totals: s.totals,
      window: {
        from: new Date(w.from).toISOString(),
        to: new Date(w.to).toISOString(),
        prompt_count: a.prompts,
        tool_call_count: a.tool_calls,
        error_count: errorTotal(a.errors),
        totals: aggTotals(a),
      },
      source_keys: [loc.key],
    };
  }

  // ---------------------------------------------------------------- telemetry_list

  async list(raw: TelemetryListInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetryListOutput> {
    const input = TelemetryListInputSchema.parse(raw);
    const w = this.window(input);
    const offset = decodeCursor(input.cursor);
    if (input.kind === "agent") {
      const found = (await this.summariesOverlapping(w, input.tool === undefined ? AGENT_TOOLS : [input.tool])).filter(({ summary: s }) => {
        if (input.worktree !== undefined && s.worktree !== input.worktree) return false;
        if (input.repo !== undefined && s.repo !== input.repo) return false;
        if (input.service !== undefined && s.service_name !== input.service) return false;
        if (input.status === "error" && s.error_count === 0) return false;
        if (input.status === "ok" && s.error_count > 0) return false;
        return true;
      });
      found.sort((a, b) => {
        const x = a.summary;
        const y = b.summary;
        return x.last_seen_at === y.last_seen_at ? (x.session_id < y.session_id ? -1 : 1) : x.last_seen_at < y.last_seen_at ? 1 : -1;
      });
      const start = Math.min(offset, found.length);
      const slice = found.slice(start, start + input.limit);
      const items: SessionListItem[] = [];
      for (const loc of slice) items.push(await this.sessionItem(loc, w));
      return fitHead(items, capBytes, (page, consumed) => ({
        kind: "agent" as const,
        items: page,
        next_cursor: start + consumed < found.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
      }));
    }
    const items: RequestListItem[] = [];
    const prefixes = await this.appSignalPrefixes(input.worktree, input.service, ["logs"]);
    for (const key of await this.keysInWindow(prefixes, w)) {
      const obj = await this.load(key);
      if (obj === null) continue;
      for (const rec of obj.records) {
        const item = canonicalItem(rec, key, obj.parsed);
        if (item === null) continue;
        const at = Date.parse(item.at);
        if (at < w.from || at > w.to) continue;
        if (input.status !== undefined && item.outcome !== input.status) continue;
        items.push(item);
      }
    }
    items.sort((a, b) => (a.at === b.at ? ((a.trace_id ?? "") < (b.trace_id ?? "") ? -1 : 1) : a.at < b.at ? 1 : -1));
    return fitPage(items, offset, input.limit, capBytes, (page, next) => ({ kind: "app" as const, items: page, next_cursor: next }));
  }

  // ---------------------------------------------------------------- telemetry_get

  async get(raw: TelemetryGetInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetryGetOutput> {
    const input = TelemetryGetInputSchema.parse(raw);
    if (input.kind === "agent") return this.getSession(input.id, input.view, input.cursor, capBytes);
    return this.getTrace(input.id.toLowerCase(), input.view, decodeCursor(input.cursor), capBytes);
  }

  private async getSession(id: string, view: "summary" | "timeline" | "raw", cursor: string | undefined, cap: number): Promise<TelemetryGetOutput> {
    const after = decodePosCursor(cursor);
    const found = await this.findSession(id);
    if (found === null) throw new NotFoundError(`no agent session ${id}`);
    const { key, summary } = found;
    const detail = await this.detailOf(summary.tool, summary.session_id);
    if (view === "summary") {
      const v = this.sessionView(summary, detail);
      const out = (session: SessionView) => ({ view: "summary" as const, kind: "agent" as const, session, canonical: [], spans: [], source_keys: [key, sessionDetailKey(summary.tool, summary.session_id)] });
      const lean = { ...v, raw_keys: [], raw_keys_truncated: v.raw_keys_total > 0 };
      const leaner = { ...lean, turns: { count: v.turns.count, top: [] } };
      const leanest = { ...leaner, by_model: {}, insights: leanInsights(v.insights) };
      return firstFitting(cap, [() => out(v), () => out(lean), () => out(leaner), () => out(leanest)]);
    }
    // Gather a few records, then more only while the page still has room: a page reads about the
    // objects it returns (plus the long-lived ones spanning its start), never the whole session.
    const tool = summary.tool;
    const max = view === "timeline" ? TIMELINE_GATHER : RAW_GATHER;
    for (let want = Math.min(PAGE_FIRST_GATHER, max); ; want = Math.min(want * 4, max)) {
      const recs = await recordsAfter(detail, after, want + 1, this.loadRecords);
      const head = recs.slice(0, want);
      const next = (consumed: number): string | null => {
        const last: SessionRecord | undefined = head[consumed - 1];
        return consumed < recs.length && last !== undefined ? encodePosCursor(last.pos) : null;
      };
      const page =
        view === "timeline"
          ? fitHead(
              head.map((r) => this.agentEntry(tool, r.rec, r.key, r.pos.t)),
              cap,
              (entries, consumed) => ({ view: "timeline" as const, kind: "agent" as const, id, entries, next_cursor: next(consumed) }),
            )
          : fitHead(
              head.map((r) => ({ source_key: r.key, signal: r.rec.signal, resource: r.rec.resource, record: r.rec.raw })),
              cap,
              (records, consumed) => ({ view: "raw" as const, kind: "agent" as const, id, records, next_cursor: next(consumed) }),
            );
      const returned = page.view === "timeline" ? page.entries.length : page.records.length;
      if (returned < head.length || recs.length <= want || want >= max) return page;
    }
  }

  /** The compact session summary: counts, totals, insights, the costliest turns and the first raw keys. */
  private sessionView(s: SessionSummary, detail: SessionDetail): SessionView {
    const agg = lifetimeAgg(detail);
    const keys = [...new Set(detail.entries.map((e) => e.k))].toSorted();
    const tokens = turnTokens(detail.turns);
    const turns = Object.entries(detail.turns)
      .map(([turn_id, t]) => ({
        turn_id,
        started_at: new Date(t.first_at).toISOString(),
        duration_ms: Math.max(0, t.last_at - t.first_at),
        prompts: t.prompts,
        tool_calls: t.tool_calls,
        errors: t.errors,
        totals: tokens.get(turn_id)?.totals ?? t.totals,
        tokens_from: tokens.get(turn_id)?.from ?? ("records" as const),
        effort: t.effort,
      }))
      .toSorted((a, b) => b.totals.cost_usd - a.totals.cost_usd || b.totals.requests - a.totals.requests || (a.turn_id < b.turn_id ? -1 : 1));
    return {
      tool: s.tool,
      session_id: s.session_id,
      service_name: s.service_name,
      worktree: s.worktree,
      repo: s.repo,
      branch: s.branch,
      location_source: s.location_source,
      started_at: s.started_at,
      last_seen_at: s.last_seen_at,
      duration_ms: Math.max(0, Date.parse(s.last_seen_at) - Date.parse(s.started_at)),
      prompt_count: s.prompt_count,
      command_count: s.command_count,
      turn_count: s.turn_count,
      tool_call_count: s.tool_call_count,
      error_count: s.error_count,
      totals: s.totals,
      by_model: s.by_model,
      insights: toInsights(agg),
      turns: { count: turns.filter((t) => t.turn_id !== NONE).length, top: turns.slice(0, SUMMARY_TURNS) },
      raw_keys: keys.slice(0, SUMMARY_RAW_KEYS),
      raw_keys_total: keys.length,
      raw_keys_truncated: keys.length > SUMMARY_RAW_KEYS,
    };
  }

  private agentEntry(tool: AgentTool, rec: DecodedRecord, sourceKey: string, at: number): TimelineEntry {
    const info = classify(tool, rec);
    const row = tokenRow(tool, rec, sourceKey);
    return {
      at: new Date(at).toISOString(),
      type: info.type,
      name: info.name,
      duration_ms: info.durationMs === null ? null : Math.max(0, info.durationMs),
      model: info.model,
      tool_name: info.toolName,
      success: info.success,
      tokens: row === null ? null : toTokens(totalsOfRow(row)),
      text: info.text === null ? null : truncate(info.text, TEXT_MAX),
      trace_id: rec.traceId,
      span_id: rec.spanId,
      source_key: sourceKey,
    };
  }

  /** Scans app logs and traces, newest hour first within the search window cap, for one trace id. */
  private async findTrace(traceId: string): Promise<Loaded[]> {
    const now = this.deps.clock.now().getTime();
    const w = { from: now - this.deps.config.mcp.max_search_window_days * DAY, to: now };
    const keys = await this.keysInWindow(await this.appSignalPrefixes(undefined, undefined, ["logs", "traces"]), w);
    const byHour = new Map<string, string[]>();
    for (const k of keys) {
      const h = parseRawKey(k)?.hour ?? "";
      byHour.set(h, [...(byHour.get(h) ?? []), k]);
    }
    const hours = [...byHour.keys()].toSorted().toReversed();
    const hit = new Map<string, Loaded>();
    const scanHour = async (h: string): Promise<void> => {
      for (const k of byHour.get(h) ?? []) {
        if (hit.has(k)) continue;
        const obj = await this.load(k);
        if (obj?.records.some((r) => r.traceId === traceId) === true) hit.set(k, obj);
      }
    };
    for (const h of hours) {
      await scanHour(h);
      if (hit.size === 0) continue;
      // The trace's hour and its neighbours (a trace can straddle an hour boundary).
      const t = hourStartMs(h);
      await scanHour(hourPartition(new Date(t - HOUR)));
      await scanHour(hourPartition(new Date(t + HOUR)));
      break;
    }
    return [...hit.values()].toSorted((a, b) => (a.key < b.key ? -1 : 1));
  }

  private async getTrace(traceId: string, view: "summary" | "timeline" | "raw", offset: number, cap: number): Promise<TelemetryGetOutput> {
    const objs = await this.findTrace(traceId);
    if (objs.length === 0) throw new NotFoundError(`no app trace ${traceId} in the last ${this.deps.config.mcp.max_search_window_days} days`);
    const recs = objs.flatMap((o) => o.records.filter((r) => r.traceId === traceId).map((r, i) => ({ obj: o, rec: r, at: recordTime(r, o.parsed), i })));
    recs.sort((a, b) => a.at - b.at || (a.obj.key < b.obj.key ? -1 : a.obj.key > b.obj.key ? 1 : 0) || a.i - b.i);
    const sourceKeys = objs.map((o) => o.key);
    if (view === "summary") {
      const canonical = recs.flatMap(({ obj, rec }) => {
        const c = canonicalItem(rec, obj.key, obj.parsed);
        return c === null ? [] : [c];
      });
      const spans = recs.flatMap(({ obj, rec }) => {
        const s = spanSummary(rec, obj.parsed);
        return s === null ? [] : [s];
      });
      const build = (kept: SpanSummary[]) => ({ view: "summary" as const, kind: "app" as const, session: null, canonical, spans: kept, source_keys: sourceKeys });
      return fitPrefix(spans.map((s) => shrinkStrings(s, ATTR_VALUE_MAX * 5)), cap, build);
    }
    if (view === "timeline") {
      return fitPage(recs.map(({ obj, rec }) => appTimelineEntry(rec, obj.key, obj.parsed)), offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "timeline" as const, kind: "app" as const, id: traceId, entries: page, next_cursor: next }));
    }
    const records = recs.map(({ obj, rec }) => ({ source_key: obj.key, signal: rec.signal, resource: rec.resource, record: rec.raw }));
    return fitPage(records, offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "raw" as const, kind: "app" as const, id: traceId, records: page, next_cursor: next }));
  }

  // ---------------------------------------------------------------- telemetry_search

  async search(raw: TelemetrySearchInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetrySearchOutput> {
    const input = TelemetrySearchInputSchema.parse(raw);
    const resume = input.cursor === undefined ? null : SearchCursorSchema.parse(input.cursor);
    let w = this.window(input);
    let windowCapped = false;
    const maxSpan = this.deps.config.mcp.max_search_window_days * DAY;
    if (w.to - w.from > maxSpan) {
      w = { from: w.to - maxSpan, to: w.to };
      windowCapped = true;
    }
    // A cursor pins the window it was issued for, so `to` defaulting to now cannot shift pages.
    if (resume !== null) w = { from: resume.f, to: resume.t };
    const prefixes =
      input.kind === "agent"
        ? (input.tool === undefined ? AGENT_TOOLS : [input.tool]).flatMap((t) => [agentSignalPrefix(t, "logs"), agentSignalPrefix(t, "traces")])
        : await this.appSignalPrefixes(input.worktree, input.service, ["logs", "traces"]);
    const keys = await this.keysInWindow(prefixes, w);
    const startIdx = resume === null ? 0 : keys.findIndex((k) => compareSearchKeys(k, resume.k) >= 0);
    const needle = input.query?.toLowerCase();
    const found: { match: SearchMatch; pos: SearchPos }[] = [];
    let scanned = 0;
    let stoppedAt: SearchPos | null = null;
    for (let ki = startIdx < 0 ? keys.length : startIdx; ki < keys.length; ki++) {
      const key = keys[ki] ?? "";
      if (found.length > input.limit) break;
      if (scanned >= SEARCH_MAX_OBJECTS) {
        stoppedAt = { f: w.from, t: w.to, k: key, i: 0 };
        break;
      }
      const obj = await this.load(key);
      scanned += 1;
      if (obj === null) continue;
      const first = resume !== null && key === resume.k ? resume.i : 0;
      for (let ri = first; ri < obj.records.length && found.length <= input.limit; ri++) {
        const rec = obj.records[ri];
        if (rec === undefined) continue;
        const at = recordTime(rec, obj.parsed);
        if (at < w.from || at > w.to) continue;
        if (input.kind === "agent" && input.worktree !== undefined && strAttr(rec, RESOURCE_ATTRS.worktree) !== input.worktree) continue;
        if (input.kind === "agent" && input.service !== undefined && strAttr(rec, RESOURCE_ATTRS.serviceName) !== input.service) continue;
        const m = this.matchRecord(rec, needle, input.attributes);
        if (m === null) continue;
        found.push({ match: this.searchMatch(rec, obj, at, m), pos: { f: w.from, t: w.to, k: key, i: ri + 1 } });
      }
    }
    const head = found.slice(0, input.limit);
    return fitHead(head, capBytes, (page, consumed) => {
      const last = head[consumed - 1];
      const next = consumed < found.length && last !== undefined ? encodeSearchCursor(last.pos) : stoppedAt === null ? null : encodeSearchCursor(stoppedAt);
      return {
        matches: page.map((p) => p.match),
        scanned_objects: scanned,
        next_cursor: next,
        scan_capped: stoppedAt !== null,
        window_capped: windowCapped,
        from: new Date(w.from).toISOString(),
        to: new Date(w.to).toISOString(),
        truncated: next !== null || windowCapped,
      };
    });
  }

  /** The matched text (for the snippet), or null when the record does not match. */
  private matchRecord(rec: DecodedRecord, needle: string | undefined, attrs: Record<string, string | number | boolean> | undefined): { text: string; index: number } | null {
    if (attrs !== undefined) {
      for (const [k, v] of Object.entries(attrs)) {
        const actual = rec.attributes[k] ?? rec.resource[k];
        if (typeof actual !== "string" && typeof actual !== "number" && typeof actual !== "boolean") return null;
        if (String(actual) !== String(v)) return null;
      }
    }
    const candidates = [rec.body, rec.signal === "traces" ? rec.name : null, ...Object.values(rec.attributes).filter((v): v is string => typeof v === "string")];
    if (needle === undefined) {
      return { text: candidates.find((c) => c !== null) ?? rec.name ?? "", index: 0 };
    }
    for (const c of candidates) {
      if (c === null) continue;
      const i = c.toLowerCase().indexOf(needle);
      if (i >= 0) return { text: c, index: i };
    }
    return null;
  }

  private searchMatch(rec: DecodedRecord, obj: Loaded, at: number, m: { text: string; index: number }): SearchMatch {
    const k = obj.parsed;
    const tool = k.kind === "agent" ? k.tool : null;
    const start = Math.max(0, m.index - 150);
    const snippet = truncate(`${start > 0 ? "…" : ""}${m.text.slice(start)}`, SNIPPET_MAX);
    return {
      source_key: obj.key,
      signal: rec.signal,
      at: new Date(at).toISOString(),
      kind: k.kind,
      worktree: strAttr(rec, RESOURCE_ATTRS.worktree) ?? (k.kind === "app" ? k.worktree : null),
      service: strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName) ?? (k.kind === "app" ? k.service : null),
      tool,
      trace_id: rec.traceId,
      session_id: tool === null ? null : sessionIdOf(tool, rec),
      name: tool === null ? (strAttr(rec, "event.name") ?? rec.name) : eventNameOf(tool, rec),
      snippet,
      attributes: shrinkStrings(rec.attributes, ATTR_VALUE_MAX),
    };
  }

  // ---------------------------------------------------------------- token_spend

  async spend(raw: TokenSpendInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TokenSpendOutput> {
    const input = TokenSpendInputSchema.parse(raw);
    const w = this.window(input);
    const groups = new Map<string, { totals: TokenTotals; sessions: Set<string>; source: CostSource | null }>();
    const sourceKeys = new Set<string>();
    const add = (g: string, t: TokenTotals, session: string, source: CostSource): void => {
      const prev = groups.get(g) ?? { totals: zeroTotals(), sessions: new Set<string>(), source: null };
      prev.totals = addTotals(prev.totals, t);
      prev.sessions.add(session);
      prev.source = combineCostSource(prev.source, source);
      groups.set(g, prev);
    };
    interface Where {
      worktree: string | null;
      repo: string | null;
    }
    const groupKey = (tool: AgentTool, sessionId: string, model: string, where: Where, day: string): string =>
      input.group_by === "session" ? sessionId
      : input.group_by === "tool" ? tool
      : input.group_by === "model" ? model
      : input.group_by === "worktree" ? (where.worktree ?? NONE)
      : input.group_by === "repo" ? (where.repo ?? NONE)
      : day;
    // Rows carry the session's location, so the filters and groups are per session.
    const rollup = async (day: string) => {
      const key = spendRollupKey(new Date(`${day}T00:00:00Z`));
      const r = await getIndexJson(this.deps.store, key, SpendRollupSchema, SPEND_ROLLUP_VERSION);
      if (r !== null) sourceKeys.add(key);
      return (r?.rows ?? []).filter(
        (row) =>
          (input.tool === undefined || row.tool === input.tool) &&
          (input.worktree === undefined || row.worktree === input.worktree) &&
          (input.repo === undefined || row.repo === input.repo),
      );
    };
    // Whole UTC days inside the window come from the daily rollups.
    const firstFull = dayStart(w.from) === w.from ? w.from : dayStart(w.from) + DAY;
    let fullEnd = firstFull;
    while (fullEnd + DAY - 1 <= w.to) {
      const day = new Date(fullEnd).toISOString().slice(0, 10);
      for (const row of await rollup(day)) add(groupKey(row.tool, row.session_id, row.model, row, day), pickTotals(row), `${row.tool}/${row.session_id}`, row.cost_source);
      fullEnd += DAY;
    }
    // The partial days at either end come from the session details, cut exactly at the window.
    const partial: Window[] = fullEnd === firstFull ? [w] : [{ from: w.from, to: firstFull - 1 }, { from: fullEnd, to: w.to }];
    for (const range of partial) {
      if (range.from > range.to) continue;
      const sessions = new Map<string, { tool: AgentTool; session_id: string; where: Where }>();
      for (const day of daysBetween(new Date(range.from), new Date(range.to))) {
        for (const row of await rollup(day)) sessions.set(`${row.tool}/${row.session_id}`, { tool: row.tool, session_id: row.session_id, where: row });
      }
      for (const [sk, s] of [...sessions].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
        const { hours } = await this.windowAgg(s.tool, s.session_id, range);
        sourceKeys.add(sessionDetailKey(s.tool, s.session_id));
        for (const [hk, agg] of hours) {
          for (const [model, totals] of Object.entries(agg.by_model)) {
            add(groupKey(s.tool, s.session_id, model, s.where, hk.slice(0, 10)), totals, sk, agg.cost_source[model] ?? "unknown");
          }
        }
      }
    }
    const rows = [...groups.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, g]) => ({ ...g.totals, key, sessions: g.sessions.size, cost_source: g.source ?? ("unknown" as const) }));
    const totals = rows.reduce<TokenTotals>((t, r) => addTotals(t, pickTotals(r)), zeroTotals());
    const out: TokenSpendOutput = {
      group_by: input.group_by,
      from: new Date(w.from).toISOString(),
      to: new Date(w.to).toISOString(),
      rows,
      totals,
      source_keys: [...sourceKeys].toSorted(),
    };
    return jsonBytes(out) <= capBytes ? out : this.foldTail(out, capBytes);
  }

  /** No cursor exists for token_spend: past the cap, the smallest groups fold into one `(other)` row. */
  private foldTail(out: TokenSpendOutput, cap: number): TokenSpendOutput {
    const bySize = out.rows.toSorted((a, b) => b.cost_usd - a.cost_usd || b.requests - a.requests);
    const build = (keep: number): TokenSpendOutput => {
      const head = bySize.slice(0, keep);
      const tail = bySize.slice(keep);
      const other = tail.reduce(
        (acc, r) => ({ totals: addTotals(acc.totals, pickTotals(r)), sessions: acc.sessions + r.sessions, source: combineCostSource(acc.source, r.cost_source) }),
        { totals: zeroTotals(), sessions: 0, source: null as CostSource | null },
      );
      const rows = tail.length === 0 ? head : [...head, { ...other.totals, key: "(other)", sessions: other.sessions, cost_source: other.source ?? ("unknown" as const) }];
      return { ...out, rows, source_keys: out.source_keys };
    };
    let lo = 0;
    let hi = bySize.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonBytes(build(mid)) <= cap) lo = mid;
      else hi = mid - 1;
    }
    const folded = build(lo);
    return jsonBytes(folded) <= cap ? folded : fitPrefix(folded.source_keys, cap, (kept) => ({ ...folded, source_keys: kept }));
  }
  // ---------------------------------------------------------------- agent_insights

  async insights(raw: AgentInsightsInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<AgentInsightsOutput> {
    const input = AgentInsightsInputSchema.parse(raw);
    const w = this.window(input);
    const offset = decodeCursor(input.cursor);
    const located = (await this.summariesOverlapping(w, input.tool === undefined ? AGENT_TOOLS : [input.tool])).filter(
      ({ summary: s }) =>
        (input.worktree === undefined || s.worktree === input.worktree) &&
        (input.repo === undefined || s.repo === input.repo) &&
        (input.session === undefined || s.session_id === input.session),
    );
    const groups = new Map<string, { agg: SessionAgg; sessions: Set<string> }>();
    const overall = emptyAgg();
    const sessions = new Set<string>();
    const turnCosts: number[] = [];
    for (const { summary: s } of located.toSorted((a, b) => (a.key < b.key ? -1 : 1))) {
      const { detail, hours } = await this.windowAgg(s.tool, s.session_id, w);
      if (hours.size === 0) continue;
      const sk = `${s.tool}/${s.session_id}`;
      sessions.add(sk);
      const tokens = turnTokens(detail.turns);
      for (const [turnId, t] of Object.entries(detail.turns)) {
        if (turnId !== NONE && t.first_at >= w.from && t.first_at <= w.to) turnCosts.push(tokens.get(turnId)?.totals.cost_usd ?? t.totals.cost_usd);
      }
      for (const [hk, agg] of hours) {
        const key =
          input.group_by === "session" ? s.session_id
          : input.group_by === "tool" ? s.tool
          : input.group_by === "worktree" ? (s.worktree ?? NONE)
          : input.group_by === "repo" ? (s.repo ?? NONE)
          : hk.slice(0, 10);
        const g = groups.get(key) ?? { agg: emptyAgg(), sessions: new Set<string>() };
        mergeInto(g.agg, agg);
        g.sessions.add(sk);
        groups.set(key, g);
        mergeInto(overall, agg);
      }
    }
    const rows: InsightsRow[] = [...groups.entries()]
      .map(([key, g]) => {
        const totals = aggTotals(g.agg);
        const cat = costByCategory(g.agg);
        return {
          key,
          sessions: g.sessions.size,
          prompts: g.agg.prompts,
          tool_calls: g.agg.tool_calls,
          error_count: errorTotal(g.agg.errors),
          totals,
          cost_main_usd: cat.main.cost_usd,
          cost_subagent_usd: cat.subagent.cost_usd,
          cost_side_usd: cat.side.cost_usd,
          cache_hit_rate: cacheHitRate(totals),
          ttft_p50_ms: histQuantile(g.agg.ttft_ms, 0.5),
          ttft_p90_ms: histQuantile(g.agg.ttft_ms, 0.9),
          tool_failure_rate: toolFailureRate(g.agg),
          tool_rejections: g.agg.errors.tool_rejected,
          compactions: g.agg.compactions.count,
          ...(input.row_insights ? { insights: toInsights(g.agg) } : {}),
        };
      })
      .toSorted((a, b) => b.totals.cost_usd - a.totals.cost_usd || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const sortedCosts = turnCosts.toSorted((a, b) => a - b);
    const quantile = (q: number): number | null => (sortedCosts.length === 0 ? null : (sortedCosts[Math.max(0, Math.ceil(q * sortedCosts.length) - 1)] ?? null));
    const base = {
      group_by: input.group_by,
      from: new Date(w.from).toISOString(),
      to: new Date(w.to).toISOString(),
      overall: {
        sessions: sessions.size,
        prompts: overall.prompts,
        totals: aggTotals(overall),
        turns: { count: sortedCosts.length, cost_p50_usd: quantile(0.5), cost_p90_usd: quantile(0.9), cost_max_usd: sortedCosts.at(-1) ?? null },
        insights: toInsights(overall),
      },
    };
    const start = Math.min(offset, rows.length);
    const slice = rows.slice(start, start + input.limit);
    const page = (b: typeof base, items: InsightsRow[] = slice) =>
      fitHead(items, capBytes, (p, consumed) => ({
        ...b,
        rows: p,
        next_cursor: start + consumed < rows.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
      }));
    // The overall lists give way when they would crowd out the rows; then the rows' own lists.
    const full = page(base);
    if (full.rows.length === slice.length && jsonBytes(full) <= capBytes) return full;
    const leanBase = { ...base, overall: { ...base.overall, insights: leanInsights(base.overall.insights) } };
    const lean = page(leanBase);
    const best = jsonBytes(full) <= capBytes && full.rows.length >= lean.rows.length ? full : lean;
    if (!input.row_insights || (best.rows.length > 0 && jsonBytes(best) <= capBytes)) return best;
    return page(leanBase, slice.map((r) => (r.insights === undefined ? r : { ...r, insights: leanInsights(r.insights) })));
  }
}
