/**
 * Store-backed indexer (DESIGN.md "Derived index"): per session a detail object (entries, hour
 * buckets, turns) and a compact summary derived from it, daily spend rollups, the trace map and
 * the checkpoint, all under `index/`.
 *
 * Attribution. A record belongs to the session its session id names. A record with no session id
 * but a trace id belongs to the first session (in raw key order) seen on that trace; until one is
 * seen, its object waits in the trace map's `pending` list (see `TraceMapSchema`).
 *
 * Crash safety. A pass writes rollups, then details, then summaries, then the trace map, then the
 * checkpoint. Applying an entry (object, trace) is skipped when the detail already holds it.
 * Before applying, the session's rollup rows are compared with its detail; a mismatch means an
 * earlier pass died between the two writes, and the session is recomputed from its raw entries.
 * Summaries are rewritten from the detail whenever they disagree. So a restart at any point never
 * double counts and never loses a record.
 *
 * Location. A session without a log location is looked up (`SessionLocator`) when a pass applies new
 * records to it, and on rebuild; a found location is kept in the detail from then on (a rebuild
 * carries it over), so it outlives the agent's log. Rollup rows carry the session's effective
 * location (`effectiveLocation`) and are relabelled when it changes.
 */
import {
  AGENT_TOOLS,
  CHECKPOINT_KEY,
  CheckpointSchema,
  INDEX_AGENT_PREFIX,
  INDEX_FORMAT_VERSION,
  INDEX_SESSION_PREFIX,
  INDEX_SPEND_PREFIX,
  SPEND_ROLLUP_VERSION,
  SessionDetailSchema,
  SessionLocationSchema,
  SessionSummarySchema,
  SpendRollupSchema,
  TRACE_MAP_KEY,
  TraceMapSchema,
  agentSignalPrefix,
  parseRawKey,
  sessionDetailKey,
  sessionSummaryKey,
  spendRollupKey,
  type AgentTool,
  type Checkpoint,
  type Clock,
  type Logger,
  type NormalizedTokenRow,
  type SessionDetail,
  type SessionLocation,
  type StoreClient,
  type SpendRollupRow,
  type StoreObject,
  type TraceMap,
} from "@devstation/contracts";
import { decodeObject, parseObjectJson, type DecodedRecord } from "./decode.ts";
import {
  addRows,
  applyDelta,
  buildDelta,
  canonicalDetail,
  daysBetween,
  effectiveLocation,
  entryIndexes,
  hasEntry,
  labelSessionRows,
  partition,
  removeSessionRows,
  rollupFromRows,
  rollupMatchesDetail,
  rowsFromRollup,
  sessionKeyOf,
  sessionRollupByModel,
  summarize,
  type RollupDays,
  type SessionDelta,
} from "./index-core.ts";
import type { SessionLocator } from "./locate.ts";
import { compareRawKeys, getIndexJson, getJson, hourStartMs, indexFormatOf, putJson } from "./store-json.ts";
import { z } from "zod";

/** Just the location of a stored detail of the current format (rebuild carries it over). */
const StoredLocationSchema = z.object({ schema_version: z.literal(INDEX_FORMAT_VERSION), location: SessionLocationSchema.nullable() });

/** Signals the indexer reads. Metrics carry no per-session records worth indexing. */
const INDEXED_SIGNALS = ["logs", "traces"] as const;

export interface IndexerOptions {
  /**
   * An object is only passed by the checkpoint once it has been visible this long, so an upload
   * that becomes visible out of key order is still picked up. Re-reading is idempotent.
   */
  settleMs: number;
  /** Upper bound of objects read per pass; the rest wait for the next pass. */
  maxObjectsPerPass: number;
}

export const DEFAULT_INDEXER_OPTIONS: IndexerOptions = { settleMs: 60_000, maxObjectsPerPass: 2_000 };

export interface RecentSession {
  tool: AgentTool;
  session_id: string;
  worktree: string | null;
  last_seen_at: string;
}

export interface IndexerDeps {
  store: StoreClient;
  clock: Clock;
  log: Logger;
  /** Finds a session's location in the agent's own log; none: locations come from OTel tags only. */
  locator?: SessionLocator | null;
}

interface Located {
  obj: StoreObject;
  tool: AgentTool;
  signalPrefix: string;
  hour: string;
}

/** `index/agent/<YYYY>/<MM>/<DD>/<tool>/<session>.json` -> session key, or null. */
export function sessionKeyFromSummaryKey(key: string): string | null {
  const m = /^index\/agent\/\d{4}\/\d{2}\/\d{2}\/(claude-code|codex)\/([^/]+)\.json$/.exec(key);
  return m === null ? null : `${m[1] ?? ""}/${m[2] ?? ""}`;
}

/** Lists every session summary key; duplicates (a crash while moving a summary) resolve to the earliest day. */
export async function loadSessionMap(store: StoreClient): Promise<{ map: Map<string, string>; stale: string[] }> {
  const map = new Map<string, string>();
  const stale: string[] = [];
  for (const o of await store.list(INDEX_AGENT_PREFIX)) {
    const sk = sessionKeyFromSummaryKey(o.key);
    if (sk === null) continue;
    const prev = map.get(sk);
    if (prev === undefined) map.set(sk, o.key);
    else stale.push(o.key); // listing is lexicographic, so the first key is the earliest day
  }
  return { map, stale };
}

function locate(obj: StoreObject): Located | null {
  const k = parseRawKey(obj.key);
  if (k?.kind !== "agent" || k.signal === "metrics") return null;
  return { obj, tool: k.tool, signalPrefix: agentSignalPrefix(k.tool, k.signal), hour: k.hour };
}

/** Latest `last_key` recorded for a signal prefix, if any. */
function resumeKey(cp: Checkpoint | null, signalPrefix: string): string | undefined {
  let best: string | undefined;
  for (const [p, v] of Object.entries(cp?.prefixes ?? {})) {
    if (p.startsWith(signalPrefix) && (best === undefined || v.last_key > best)) best = v.last_key;
  }
  return best;
}

function detailDays(s: SessionDetail | null): string[] {
  return s === null ? [] : daysBetween(new Date(s.started_at), new Date(s.last_seen_at));
}

function deltaDays(ds: readonly SessionDelta[]): string[] {
  return ds.flatMap((d) => d.rows.map((r) => r.at.slice(0, 10)));
}

/** Trace map entries not seen for this many hours of raw key time are dropped. */
export const TRACE_TTL_HOURS = 48;

function emptyTraceMap(nowIso: string): TraceMap {
  return { schema_version: 1, hour: "", traces: {}, updated_at: nowIso };
}

/** The trace map plus the deltas that attribution produces; shared by passes and rebuilds. */
class Attribution {
  readonly tm: TraceMap;
  private readonly load: (key: string) => Promise<DecodedRecord[] | null>;
  readonly bySession = new Map<string, SessionDelta[]>();

  constructor(tm: TraceMap, load: (key: string) => Promise<DecodedRecord[] | null>) {
    this.tm = tm;
    this.load = load;
  }

  private push(d: SessionDelta): void {
    const sk = sessionKeyOf(d.tool, d.session_id);
    this.bySession.set(sk, [...(this.bySession.get(sk) ?? []), d]);
  }

  private advance(hour: string): void {
    if (hour <= this.tm.hour) return;
    this.tm.hour = hour;
    const cutoff = hourStartMs(hour) - TRACE_TTL_HOURS * 3_600_000;
    this.tm.traces = Object.fromEntries(Object.entries(this.tm.traces).filter(([, v]) => hourStartMs(v.hour) >= cutoff));
  }

  /** Folds one object, in raw key order. */
  async add(key: string, tool: AgentTool, hour: string, records: readonly DecodedRecord[]): Promise<void> {
    this.advance(hour);
    const fallbackAt = hourStartMs(hour);
    const p = partition(tool, records);
    for (const [sid, idxs] of p.bySession) this.push(buildDelta(key, tool, sid, null, records, idxs, fallbackAt));
    const resolved: { trace: string; sid: string; pending: string[] }[] = [];
    for (const [trace, sid] of p.traceSessions) {
      const tk = `${tool}/${trace}`;
      const e = this.tm.traces[tk];
      if (e === undefined) this.tm.traces[tk] = { session_id: sid, hour, pending: [] };
      else {
        if (e.session_id === null) {
          resolved.push({ trace, sid, pending: e.pending.filter((k) => k !== key) });
          e.session_id = sid;
          e.pending = [];
        }
        if (hour > e.hour) e.hour = hour;
      }
    }
    for (const [trace, idxs] of p.orphans) {
      const tk = `${tool}/${trace}`;
      const e = this.tm.traces[tk];
      if (e?.session_id !== null && e?.session_id !== undefined) {
        this.push(buildDelta(key, tool, e.session_id, trace, records, idxs, fallbackAt));
        if (hour > e.hour) e.hour = hour;
      } else if (e === undefined) {
        this.tm.traces[tk] = { session_id: null, hour, pending: [key] };
      } else {
        if (!e.pending.includes(key)) e.pending = [...e.pending, key].toSorted(compareRawKeys);
        if (hour > e.hour) e.hour = hour;
      }
    }
    // Objects that waited for this trace's session.
    for (const r of resolved) {
      for (const pk of r.pending) {
        const parsed = parseRawKey(pk);
        const recs = parsed === null ? null : await this.load(pk);
        if (parsed === null || recs === null) continue;
        const idxs = partition(tool, recs).orphans.get(r.trace) ?? [];
        if (idxs.length > 0) this.push(buildDelta(pk, tool, r.sid, r.trace, recs, idxs, hourStartMs(parsed.hour)));
      }
    }
  }
}

export class Indexer {
  private readonly deps: IndexerDeps;
  private readonly opts: IndexerOptions;
  private sessionMap: Map<string, string> | null = null;
  private readonly recent = new Map<string, RecentSession>();
  private chain: Promise<unknown> = Promise.resolve();
  private warnedOutdated = false;

  constructor(deps: IndexerDeps, opts: Partial<IndexerOptions> = {}) {
    this.deps = deps;
    this.opts = { ...DEFAULT_INDEXER_OPTIONS, ...opts };
  }

  /** Serializes passes and rebuilds. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  recentSessions(): RecentSession[] {
    return [...this.recent.values()];
  }

  async checkpoint(): Promise<Checkpoint | null> {
    if ((await indexFormatOf(this.deps.store, CHECKPOINT_KEY)) !== INDEX_FORMAT_VERSION) return null;
    return getJson(this.deps.store, CHECKPOINT_KEY, CheckpointSchema);
  }

  /** True when the store holds an index written by an older format (rebuild needed). */
  async outdated(): Promise<boolean> {
    const v = await indexFormatOf(this.deps.store, CHECKPOINT_KEY);
    return v !== null && v !== INDEX_FORMAT_VERSION;
  }

  private async ensureSessionMap(): Promise<Map<string, string>> {
    if (this.sessionMap !== null) return this.sessionMap;
    const { map, stale } = await loadSessionMap(this.deps.store);
    if (stale.length > 0) {
      this.deps.log.warn("indexer: removing duplicate session summaries", { keys: stale });
      await this.deps.store.delete(stale);
    }
    this.sessionMap = map;
    return map;
  }

  private async listNew(cp: Checkpoint | null): Promise<Located[]> {
    const out: Located[] = [];
    for (const tool of AGENT_TOOLS) {
      for (const signal of INDEXED_SIGNALS) {
        const prefix = agentSignalPrefix(tool, signal);
        const after = resumeKey(cp, prefix);
        const listed = await this.deps.store.list(prefix, after === undefined ? {} : { startAfter: after });
        for (const o of listed) {
          const l = locate(o);
          if (l !== null) out.push(l);
        }
      }
    }
    return out.toSorted((a, b) => compareRawKeys(a.obj.key, b.obj.key));
  }

  /** New checkpoint: per signal prefix, advance over the leading run of settled objects. */
  private nextCheckpoint(prev: Checkpoint | null, processed: readonly Located[], nowMs: number): Checkpoint {
    const nowIso = new Date(nowMs).toISOString();
    const prefixes: Checkpoint["prefixes"] = {};
    const bySignal = new Map<string, Located[]>();
    for (const l of processed) bySignal.set(l.signalPrefix, [...(bySignal.get(l.signalPrefix) ?? []), l]);
    for (const tool of AGENT_TOOLS) {
      for (const signal of INDEXED_SIGNALS) {
        const sp = agentSignalPrefix(tool, signal);
        let last: Located | null = null;
        for (const l of (bySignal.get(sp) ?? []).toSorted((a, b) => (a.obj.key < b.obj.key ? -1 : 1))) {
          if (nowMs - l.obj.lastModified.getTime() < this.opts.settleMs) break;
          last = l;
        }
        if (last !== null) {
          prefixes[`${sp}${last.hour}/`] = { last_key: last.obj.key, updated_at: nowIso };
          continue;
        }
        // Keep the previous position for this signal prefix.
        for (const [p, v] of Object.entries(prev?.prefixes ?? {})) {
          if (p.startsWith(sp) && v.last_key === resumeKey(prev, sp)) prefixes[p] = v;
        }
      }
    }
    return { schema_version: INDEX_FORMAT_VERSION, updated_at: nowIso, prefixes };
  }

  private async loadRecords(key: string): Promise<DecodedRecord[] | null> {
    const bytes = await this.deps.store.get(key);
    if (bytes === null) return null;
    try {
      return decodeObject(bytes).records;
    } catch (err) {
      this.deps.log.warn("indexer: skipping unreadable object", { key, error: String(err) });
      return null;
    }
  }

  private async readDeltas(objs: readonly Located[], tm: TraceMap): Promise<{ read: number; bySession: Map<string, SessionDelta[]> }> {
    const attribution = new Attribution(tm, (k) => this.loadRecords(k));
    let read = 0;
    for (const l of objs) {
      const records = await this.loadRecords(l.obj.key);
      if (records === null) continue;
      read += 1;
      await attribution.add(l.obj.key, l.tool, l.hour, records);
    }
    return { read, bySession: attribution.bySession };
  }

  /** Recomputes one session from the raw entries of its detail (repair after a crash between writes). */
  private async recompute(detail: SessionDetail, sk: string, nowIso: string): Promise<{ detail: SessionDetail | null; deltas: SessionDelta[] }> {
    let out: SessionDetail | null = null;
    const deltas: SessionDelta[] = [];
    for (const e of detail.entries) {
      const parsed = parseRawKey(e.k);
      const records = parsed === null ? null : await this.loadRecords(e.k);
      if (parsed === null || records === null) continue;
      const idxs = entryIndexes(detail.tool, records, sk, e.t);
      if (idxs.length === 0) continue;
      const d = buildDelta(e.k, detail.tool, detail.session_id, e.t, records, idxs, hourStartMs(parsed.hour));
      out = applyDelta(out, d, nowIso);
      deltas.push(d);
    }
    return { detail: out, deltas };
  }

  private async locate(detail: SessionDetail): Promise<SessionLocation | null> {
    return (await this.deps.locator?.locate(detail.tool, detail.session_id)) ?? null;
  }

  /** The location in the stored detail of this format, if any (unreadable or older details: none). */
  private async storedLocation(detail: SessionDetail): Promise<SessionLocation | null> {
    const bytes = await this.deps.store.get(sessionDetailKey(detail.tool, detail.session_id));
    if (bytes === null) return null;
    try {
      return StoredLocationSchema.parse(parseObjectJson(bytes)).location;
    } catch {
      return null;
    }
  }

  private async loadTraceMap(nowIso: string): Promise<TraceMap> {
    return (await getJson(this.deps.store, TRACE_MAP_KEY, TraceMapSchema)) ?? emptyTraceMap(nowIso);
  }

  /** One incremental pass from the checkpoint. Does nothing while the index is in an older format. */
  indexOnce(): Promise<{ objects_read: number }> {
    return this.exclusive(async () => {
      const { store, clock } = this.deps;
      if (await this.outdated()) {
        if (!this.warnedOutdated) this.deps.log.warn("indexer: the index is in an older format; run `devstation index rebuild` (POST /api/index/rebuild)");
        this.warnedOutdated = true;
        return { objects_read: 0 };
      }
      const nowMs = clock.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const cp = await this.checkpoint();
      const sessionMap = await this.ensureSessionMap();
      const tm = await this.loadTraceMap(nowIso);
      const batch = (await this.listNew(cp)).slice(0, this.opts.maxObjectsPerPass);
      const { read, bySession } = await this.readDeltas(batch, tm);

      // Load details and the rollup days each touched session spans.
      const days: RollupDays = new Map();
      const loadedDays = new Set<string>();
      const loadDays = async (ds: Iterable<string>): Promise<void> => {
        for (const day of ds) {
          if (loadedDays.has(day)) continue;
          loadedDays.add(day);
          const r = await getIndexJson(store, spendRollupKey(new Date(`${day}T00:00:00Z`)), SpendRollupSchema, SPEND_ROLLUP_VERSION);
          days.set(day, r === null ? new Map<string, SpendRollupRow>() : rowsFromRollup(r));
        }
      };

      const dirtyDays = new Set<string>();
      const touched = new Map<string, { previousKey: string | undefined; detail: SessionDetail; changed: boolean }>();
      for (const [sk, items] of bySession) {
        const tool = items[0]?.tool;
        if (tool === undefined) continue;
        const previousKey = sessionMap.get(sk);
        const sid = items[0]?.session_id ?? "";
        let detail = await getJson(store, sessionDetailKey(tool, sid), SessionDetailSchema);
        let changed = false;
        await loadDays([...detailDays(detail), ...deltaDays(items)]);

        if (!rollupMatchesDetail(sessionRollupByModel(days, tool, sk), detail)) {
          this.deps.log.warn("indexer: rollup and detail disagree, recomputing session", { session: sk });
          const fixed = detail === null ? { detail: null, deltas: [] } : await this.recompute(detail, sk, nowIso);
          if (fixed.detail !== null && detail !== null) fixed.detail.location = detail.location;
          await loadDays([...detailDays(fixed.detail), ...deltaDays(fixed.deltas)]);
          for (const d of removeSessionRows(days, tool, sk)) dirtyDays.add(d);
          const loc = fixed.detail === null ? { worktree: null, repo: null } : effectiveLocation(fixed.detail);
          for (const d of fixed.deltas) for (const day of addRows(days, d.rows, loc)) dirtyDays.add(day);
          detail = fixed.detail;
          changed = true;
        }

        let applied = false;
        const newRows: NormalizedTokenRow[] = [];
        for (const delta of items.toSorted((a, b) => compareRawKeys(a.entry.k, b.entry.k))) {
          if (hasEntry(detail, delta.entry)) continue;
          detail = applyDelta(detail, delta, nowIso);
          newRows.push(...delta.rows);
          applied = true;
          changed = true;
        }
        if (detail === null) continue;
        // New records: look for the log while the session has no location (bounded by new data).
        if (applied && detail.location === null) {
          const found = await this.locate(detail);
          if (found !== null) detail.location = found;
        }
        const loc = effectiveLocation(detail);
        for (const day of addRows(days, newRows, loc)) dirtyDays.add(day);
        for (const day of labelSessionRows(days, tool, sk, loc)) dirtyDays.add(day);
        const summaryKey = sessionSummaryKey(new Date(detail.started_at), detail.tool, detail.session_id);
        if (!changed) {
          // A crash between the detail and the summary write leaves the summary behind: rewrite it.
          const summary = previousKey === undefined ? null : await getJson(store, previousKey, SessionSummarySchema).catch(() => null);
          changed = summary === null || summary.entry_count !== detail.entries.length || previousKey !== summaryKey;
        }
        touched.set(sk, { previousKey, detail, changed });
      }

      // Write order: rollups, details, summaries, trace map, checkpoint (see the module comment).
      for (const day of [...dirtyDays].toSorted()) {
        await putJson(store, spendRollupKey(new Date(`${day}T00:00:00Z`)), rollupFromRows(day, days.get(day) ?? new Map<string, SpendRollupRow>(), nowIso));
      }
      for (const { detail, changed } of touched.values()) {
        if (changed) await putJson(store, sessionDetailKey(detail.tool, detail.session_id), canonicalDetail(detail));
      }
      for (const [sk, { previousKey, detail, changed }] of touched) {
        if (!changed) continue;
        const key = sessionSummaryKey(new Date(detail.started_at), detail.tool, detail.session_id);
        await putJson(store, key, summarize(detail));
        if (previousKey !== undefined && previousKey !== key) await store.delete([previousKey]);
        sessionMap.set(sk, key);
        this.recent.set(sk, { tool: detail.tool, session_id: detail.session_id, worktree: effectiveLocation(detail).worktree, last_seen_at: detail.last_seen_at });
      }
      // The trace map only changes when objects were read.
      if (batch.length > 0) await putJson(store, TRACE_MAP_KEY, { ...tm, updated_at: nowIso });
      await putJson(store, CHECKPOINT_KEY, this.nextCheckpoint(cp, batch, nowMs));
      return { objects_read: read };
    });
  }

  /** Recreates every detail, summary, rollup and the trace map from the raw objects, and deletes stale index objects. */
  rebuild(): Promise<{ objects_read: number; sessions_written: number; rollups_written: number; duration_ms: number }> {
    return this.exclusive(async () => {
      const { store, clock } = this.deps;
      const started = Date.now();
      const nowMs = clock.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const all = await this.listNew(null);
      const tm = emptyTraceMap(nowIso);
      const { read, bySession } = await this.readDeltas(all, tm);
      const details = new Map<string, SessionDetail>();
      const days: RollupDays = new Map();
      for (const [sk, items] of bySession) {
        let detail: SessionDetail | null = null;
        const rows: NormalizedTokenRow[] = [];
        for (const delta of items.toSorted((a, b) => compareRawKeys(a.entry.k, b.entry.k))) {
          if (hasEntry(detail, delta.entry)) continue;
          detail = applyDelta(detail, delta, nowIso);
          rows.push(...delta.rows);
        }
        if (detail === null) continue;
        // A location found earlier is kept (its log may be gone); otherwise look now.
        detail.location = (await this.storedLocation(detail)) ?? (await this.locate(detail));
        addRows(days, rows, effectiveLocation(detail));
        details.set(sk, detail);
      }
      const written = new Set<string>();
      for (const day of [...days.keys()].toSorted()) {
        const key = spendRollupKey(new Date(`${day}T00:00:00Z`));
        await putJson(store, key, rollupFromRows(day, days.get(day) ?? new Map<string, SpendRollupRow>(), nowIso));
        written.add(key);
      }
      for (const d of details.values()) {
        const key = sessionDetailKey(d.tool, d.session_id);
        await putJson(store, key, canonicalDetail(d));
        written.add(key);
      }
      const map = new Map<string, string>();
      this.recent.clear();
      for (const [sk, d] of details) {
        const key = sessionSummaryKey(new Date(d.started_at), d.tool, d.session_id);
        await putJson(store, key, summarize(d));
        written.add(key);
        map.set(sk, key);
        this.recent.set(sk, { tool: d.tool, session_id: d.session_id, worktree: effectiveLocation(d).worktree, last_seen_at: d.last_seen_at });
      }
      const stale = [...(await store.list(INDEX_AGENT_PREFIX)), ...(await store.list(INDEX_SPEND_PREFIX)), ...(await store.list(INDEX_SESSION_PREFIX))]
        .map((o) => o.key)
        .filter((k) => !written.has(k));
      if (stale.length > 0) await store.delete(stale);
      this.sessionMap = map;
      await putJson(store, TRACE_MAP_KEY, { ...tm, updated_at: nowIso });
      await putJson(store, CHECKPOINT_KEY, this.nextCheckpoint(null, all, nowMs));
      this.warnedOutdated = false;
      return { objects_read: read, sessions_written: details.size, rollups_written: days.size, duration_ms: Date.now() - started };
    });
  }
}
