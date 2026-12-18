/**
 * The four read tools (DESIGN.md "MCP server"): list, get, search, spend. Read-only: nothing
 * here writes to the store. Every output is bounded to `capBytes` of JSON.
 */
import {
  AGENT_TOOLS,
  INDEX_AGENT_PREFIX,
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
  spendRollupKey,
  zeroTotals,
  type AgentTool,
  type Clock,
  type DevstationConfig,
  type Logger,
  type RawKey,
  type RequestListItem,
  type SearchMatch,
  type SessionListItem,
  type SessionSummary,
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
import { decodeCursor, fitPage, fitPrefix, jsonBytes, shrinkStrings, truncate } from "./cap.ts";
import { decodeObject, strAttr, type DecodedRecord } from "./decode.ts";
import { daysBetween, sessionKeyOf } from "./index-core.ts";
import { loadSessionMap } from "./indexer.ts";
import { classify, eventNameOf, sessionIdOf, tokenRow } from "./normalize.ts";
import { discoverSignalPrefixes, getJson, hourStartMs } from "./store-json.ts";
import { addTotals, combineCostSource, pickTotals, totalsOfRow, type CostSource } from "./totals.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** `telemetry_list` agent: sessions that started up to this long before the window are still considered. */
export const SESSION_LOOKBACK_DAYS = 7;
/** `telemetry_search`: objects read per call at most. */
export const SEARCH_MAX_OBJECTS = 2_000;
const SNIPPET_MAX = 500;
const ATTR_VALUE_MAX = 200;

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

export class Queries {
  private readonly deps: QueryDeps;
  private sessionMap: Map<string, string> | null = null;

  constructor(deps: QueryDeps) {
    this.deps = deps;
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
        const summary = await getJson(this.deps.store, key, SessionSummarySchema);
        if (summary !== null) return { key, summary };
      }
      this.sessionMap = null;
    }
    return null;
  }

  private sessionItem(key: string, s: SessionSummary): SessionListItem {
    return {
      session_id: s.session_id,
      tool: s.tool,
      worktree: s.worktree,
      repo: s.repo,
      started_at: s.started_at,
      last_seen_at: s.last_seen_at,
      duration_ms: Math.max(0, Date.parse(s.last_seen_at) - Date.parse(s.started_at)),
      prompt_count: s.prompt_count,
      tool_call_count: s.tool_call_count,
      error_count: s.error_count,
      models: Object.keys(s.by_model),
      totals: s.totals,
      source_keys: [key],
    };
  }

  // ---------------------------------------------------------------- telemetry_list

  async list(raw: TelemetryListInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetryListOutput> {
    const input = TelemetryListInputSchema.parse(raw);
    const w = this.window(input);
    const offset = decodeCursor(input.cursor);
    if (input.kind === "agent") {
      const items: SessionListItem[] = [];
      const tools = input.tool === undefined ? AGENT_TOOLS : [input.tool];
      for (const day of daysBetween(new Date(w.from - SESSION_LOOKBACK_DAYS * DAY), new Date(w.to))) {
        for (const tool of tools) {
          const prefix = `${INDEX_AGENT_PREFIX}${dayPartition(new Date(`${day}T00:00:00Z`))}/${tool}/`;
          for (const o of await this.deps.store.list(prefix)) {
            const s = await getJson(this.deps.store, o.key, SessionSummarySchema);
            if (s === null) continue;
            if (Date.parse(s.started_at) > w.to || Date.parse(s.last_seen_at) < w.from) continue;
            if (input.worktree !== undefined && s.worktree !== input.worktree) continue;
            if (input.status === "error" && s.error_count === 0) continue;
            if (input.status === "ok" && s.error_count > 0) continue;
            items.push(this.sessionItem(o.key, s));
          }
        }
      }
      items.sort((a, b) => (a.last_seen_at === b.last_seen_at ? (a.session_id < b.session_id ? -1 : 1) : a.last_seen_at < b.last_seen_at ? 1 : -1));
      return fitPage(items, offset, input.limit, capBytes, (page, next) => ({ kind: "agent" as const, items: page, next_cursor: next }));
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
    const offset = decodeCursor(input.cursor);
    if (input.kind === "agent") return this.getSession(input.id, input.view, offset, capBytes);
    return this.getTrace(input.id.toLowerCase(), input.view, offset, capBytes);
  }

  private async getSession(id: string, view: "summary" | "timeline" | "raw", offset: number, cap: number): Promise<TelemetryGetOutput> {
    const found = await this.findSession(id);
    if (found === null) throw new NotFoundError(`no agent session ${id}`);
    const { key, summary } = found;
    if (view === "summary") {
      // raw_keys can outgrow the cap on a very long session; keep the earliest that fit.
      return fitPrefix(summary.raw_keys, cap, (kept) => ({
        view: "summary" as const,
        kind: "agent" as const,
        session: { ...summary, raw_keys: kept },
        canonical: [],
        spans: [],
        source_keys: [key],
      }));
    }
    const tool = summary.tool;
    const entries: { at: number; seq: number; entry: TimelineEntry; rawRecord: { source_key: string; signal: "logs" | "traces" | "metrics"; resource: Record<string, unknown>; record: Record<string, unknown> } }[] = [];
    let seq = 0;
    for (const rk of summary.raw_keys) {
      const obj = await this.load(rk);
      if (obj === null) continue;
      for (const rec of obj.records) {
        if (sessionIdOf(tool, rec) !== summary.session_id) continue;
        seq += 1;
        const at = recordTime(rec, obj.parsed);
        entries.push({ at, seq, entry: this.agentEntry(tool, rec, rk, at), rawRecord: { source_key: rk, signal: rec.signal, resource: rec.resource, record: rec.raw } });
      }
    }
    entries.sort((a, b) => a.at - b.at || a.seq - b.seq);
    if (view === "timeline") {
      return fitPage(entries.map((e) => e.entry), offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "timeline" as const, kind: "agent" as const, id, entries: page, next_cursor: next }));
    }
    return fitPage(entries.map((e) => e.rawRecord), offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "raw" as const, kind: "agent" as const, id, records: page, next_cursor: next }));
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
    const w = this.window(input);
    let truncated = false;
    const maxSpan = this.deps.config.mcp.max_search_window_days * DAY;
    if (w.to - w.from > maxSpan) {
      w.from = w.to - maxSpan;
      truncated = true;
    }
    const prefixes =
      input.kind === "agent"
        ? (input.tool === undefined ? AGENT_TOOLS : [input.tool]).flatMap((t) => [agentSignalPrefix(t, "logs"), agentSignalPrefix(t, "traces")])
        : await this.appSignalPrefixes(input.worktree, input.service, ["logs", "traces"]);
    const keys = await this.keysInWindow(prefixes, w);
    const needle = input.query?.toLowerCase();
    const matches: SearchMatch[] = [];
    let scanned = 0;
    for (const key of keys) {
      if (matches.length >= input.limit) {
        truncated = true;
        break;
      }
      if (scanned >= SEARCH_MAX_OBJECTS) {
        truncated = true;
        break;
      }
      const obj = await this.load(key);
      scanned += 1;
      if (obj === null) continue;
      for (const rec of obj.records) {
        if (matches.length >= input.limit) break;
        const at = recordTime(rec, obj.parsed);
        if (at < w.from || at > w.to) continue;
        if (input.kind === "agent" && input.worktree !== undefined && strAttr(rec, RESOURCE_ATTRS.worktree) !== input.worktree) continue;
        if (input.kind === "agent" && input.service !== undefined && strAttr(rec, RESOURCE_ATTRS.serviceName) !== input.service) continue;
        const m = this.matchRecord(rec, needle, input.attributes);
        if (m === null) continue;
        matches.push(this.searchMatch(rec, obj, at, m));
      }
    }
    const out = fitPrefix(matches, capBytes, (kept) => ({ matches: kept, scanned_objects: scanned, truncated: truncated || kept.length < matches.length }));
    return out;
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
    // Rollups are daily: the window widens to whole UTC days.
    const fromDay = new Date(Date.UTC(new Date(w.from).getUTCFullYear(), new Date(w.from).getUTCMonth(), new Date(w.from).getUTCDate()));
    const days = daysBetween(fromDay, new Date(w.to));
    const groups = new Map<string, { totals: TokenTotals; sessions: Set<string>; source: CostSource | null }>();
    const sourceKeys: string[] = [];
    for (const day of days) {
      const key = spendRollupKey(new Date(`${day}T00:00:00Z`));
      const r = await getJson(this.deps.store, key, SpendRollupSchema);
      if (r === null) continue;
      sourceKeys.push(key);
      for (const row of r.rows) {
        if (input.tool !== undefined && row.tool !== input.tool) continue;
        if (input.worktree !== undefined && row.worktree !== input.worktree) continue;
        const g =
          input.group_by === "session" ? row.session_id
          : input.group_by === "tool" ? row.tool
          : input.group_by === "model" ? row.model
          : input.group_by === "worktree" ? (row.worktree ?? "(none)")
          : day;
        const prev = groups.get(g) ?? { totals: zeroTotals(), sessions: new Set<string>(), source: null };
        prev.totals = addTotals(prev.totals, pickTotals(row));
        prev.sessions.add(`${row.tool}/${row.session_id}`);
        prev.source = combineCostSource(prev.source, row.cost_source);
        groups.set(g, prev);
      }
    }
    const rows = [...groups.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, g]) => ({ ...g.totals, key, sessions: g.sessions.size, cost_source: g.source ?? ("unknown" as const) }));
    const totals = rows.reduce<TokenTotals>((t, r) => addTotals(t, pickTotals(r)), zeroTotals());
    const out: TokenSpendOutput = {
      group_by: input.group_by,
      from: fromDay.toISOString(),
      to: new Date(w.to).toISOString(),
      rows,
      totals,
      source_keys: sourceKeys,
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
}
