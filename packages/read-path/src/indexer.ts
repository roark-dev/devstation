/**
 * Store-backed indexer (DESIGN.md "Derived index"): session summaries, daily spend rollups and
 * the checkpoint, all under `index/`.
 *
 * Crash safety. A pass writes rollups, then summaries, then the checkpoint. Applying an object to
 * a session is skipped when its key is already in the summary's `raw_keys`. Before applying, the
 * session's rollup rows are compared with its summary; a mismatch means an earlier pass died
 * between the two writes, and the session is recomputed from its raw keys. So a restart at any
 * point never double counts and never loses a record.
 */
import {
  AGENT_TOOLS,
  CHECKPOINT_KEY,
  CheckpointSchema,
  INDEX_AGENT_PREFIX,
  INDEX_SPEND_PREFIX,
  SessionSummarySchema,
  SpendRollupSchema,
  agentSignalPrefix,
  parseRawKey,
  sessionSummaryKey,
  spendRollupKey,
  type AgentTool,
  type Checkpoint,
  type Clock,
  type Logger,
  type SessionSummary,
  type StoreClient,
  type SpendRollupRow,
  type StoreObject,
} from "@devstation/contracts";
import { decodeObject } from "./decode.ts";
import {
  addRows,
  applyDelta,
  contributions,
  daysBetween,
  removeSessionRows,
  rollupFromRows,
  rollupMatchesSummary,
  rowsFromRollup,
  sessionRollupByModel,
  type RollupDays,
  type SessionDelta,
} from "./index-core.ts";
import { compareRawKeys, getJson, hourStartMs, putJson } from "./store-json.ts";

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

function summaryDays(s: SessionSummary | null): string[] {
  return s === null ? [] : daysBetween(new Date(s.started_at), new Date(s.last_seen_at));
}

function deltaDays(ds: readonly SessionDelta[]): string[] {
  return ds.flatMap((d) => d.rows.map((r) => r.at.slice(0, 10)));
}

export class Indexer {
  private readonly deps: IndexerDeps;
  private readonly opts: IndexerOptions;
  private sessionMap: Map<string, string> | null = null;
  private readonly recent = new Map<string, RecentSession>();
  private chain: Promise<unknown> = Promise.resolve();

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
    return getJson(this.deps.store, CHECKPOINT_KEY, CheckpointSchema);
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
    return { schema_version: 1, updated_at: nowIso, prefixes };
  }

  private async readDeltas(objs: readonly Located[]): Promise<{ read: number; bySession: Map<string, { key: string; delta: SessionDelta }[]> }> {
    const bySession = new Map<string, { key: string; delta: SessionDelta }[]>();
    let read = 0;
    for (const l of objs) {
      const bytes = await this.deps.store.get(l.obj.key);
      if (bytes === null) continue;
      read += 1;
      let decoded;
      try {
        decoded = decodeObject(bytes);
      } catch (err) {
        this.deps.log.warn("indexer: skipping unreadable object", { key: l.obj.key, error: String(err) });
        continue;
      }
      for (const [sk, delta] of contributions(l.obj.key, l.tool, decoded, hourStartMs(l.hour))) {
        bySession.set(sk, [...(bySession.get(sk) ?? []), { key: l.obj.key, delta }]);
      }
    }
    return { read, bySession };
  }

  /** Recomputes one session from its raw keys (repair after a crash between writes). */
  private async recompute(tool: AgentTool, sk: string, rawKeys: readonly string[], nowIso: string): Promise<{ summary: SessionSummary | null; deltas: SessionDelta[] }> {
    let summary: SessionSummary | null = null;
    const deltas: SessionDelta[] = [];
    for (const key of rawKeys) {
      const parsed = parseRawKey(key);
      const bytes = await this.deps.store.get(key);
      if (bytes === null || parsed === null) continue;
      try {
        const d = contributions(key, tool, decodeObject(bytes), hourStartMs(parsed.hour)).get(sk);
        if (d === undefined) continue;
        summary = applyDelta(summary, key, d, nowIso);
        deltas.push(d);
      } catch (err) {
        this.deps.log.warn("indexer: skipping unreadable object during repair", { key, error: String(err) });
      }
    }
    return { summary, deltas };
  }

  /** One incremental pass from the checkpoint. */
  indexOnce(): Promise<{ objects_read: number }> {
    return this.exclusive(async () => {
      const { store, clock } = this.deps;
      const nowMs = clock.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const cp = await this.checkpoint();
      const sessionMap = await this.ensureSessionMap();
      const batch = (await this.listNew(cp)).slice(0, this.opts.maxObjectsPerPass);
      const { read, bySession } = await this.readDeltas(batch);

      // Load summaries and the rollup days each touched session spans.
      const days: RollupDays = new Map();
      const loadedDays = new Set<string>();
      const loadDays = async (ds: Iterable<string>): Promise<void> => {
        for (const day of ds) {
          if (loadedDays.has(day)) continue;
          loadedDays.add(day);
          const r = await getJson(store, spendRollupKey(new Date(`${day}T00:00:00Z`)), SpendRollupSchema);
          days.set(day, r === null ? new Map<string, SpendRollupRow>() : rowsFromRollup(r));
        }
      };

      const dirtyDays = new Set<string>();
      const updated = new Map<string, { previousKey: string | undefined; summary: SessionSummary }>();
      for (const [sk, items] of bySession) {
        const tool = items[0]?.delta.tool;
        if (tool === undefined) continue;
        const previousKey = sessionMap.get(sk);
        let summary = previousKey === undefined ? null : await getJson(store, previousKey, SessionSummarySchema);
        await loadDays([...summaryDays(summary), ...deltaDays(items.map((i) => i.delta))]);

        if (!rollupMatchesSummary(sessionRollupByModel(days, tool, sk), summary)) {
          this.deps.log.warn("indexer: rollup and summary disagree, recomputing session", { session: sk });
          const fixed = await this.recompute(tool, sk, summary?.raw_keys ?? [], nowIso);
          await loadDays([...summaryDays(fixed.summary), ...deltaDays(fixed.deltas)]);
          for (const d of removeSessionRows(days, tool, sk)) dirtyDays.add(d);
          for (const d of fixed.deltas) for (const day of addRows(days, d.rows)) dirtyDays.add(day);
          summary = fixed.summary;
          if (summary !== null) updated.set(sk, { previousKey, summary });
        }

        for (const { key, delta } of items.toSorted((a, b) => compareRawKeys(a.key, b.key))) {
          if (summary?.raw_keys.includes(key) === true) continue;
          summary = applyDelta(summary, key, delta, nowIso);
          for (const day of addRows(days, delta.rows)) dirtyDays.add(day);
          updated.set(sk, { previousKey, summary });
        }
      }

      // Write order: rollups, summaries, checkpoint (see the module comment).
      for (const day of [...dirtyDays].toSorted()) {
        await putJson(store, spendRollupKey(new Date(`${day}T00:00:00Z`)), rollupFromRows(day, days.get(day) ?? new Map<string, SpendRollupRow>(), nowIso));
      }
      for (const [sk, { previousKey, summary }] of updated) {
        const key = sessionSummaryKey(new Date(summary.started_at), summary.tool, summary.session_id);
        await putJson(store, key, summary);
        if (previousKey !== undefined && previousKey !== key) await store.delete([previousKey]);
        sessionMap.set(sk, key);
        this.recent.set(sk, { tool: summary.tool, session_id: summary.session_id, worktree: summary.worktree, last_seen_at: summary.last_seen_at });
      }
      await putJson(store, CHECKPOINT_KEY, this.nextCheckpoint(cp, batch, nowMs));
      return { objects_read: read };
    });
  }

  /** Recreates every summary and rollup from the raw objects and deletes stale index objects. */
  rebuild(): Promise<{ objects_read: number; sessions_written: number; rollups_written: number; duration_ms: number }> {
    return this.exclusive(async () => {
      const { store, clock } = this.deps;
      const started = Date.now();
      const nowMs = clock.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const all = await this.listNew(null);
      const { read, bySession } = await this.readDeltas(all);
      const summaries = new Map<string, SessionSummary>();
      const days: RollupDays = new Map();
      for (const [sk, items] of bySession) {
        let summary: SessionSummary | null = null;
        for (const { key, delta } of items.toSorted((a, b) => compareRawKeys(a.key, b.key))) {
          if (summary?.raw_keys.includes(key) === true) continue;
          summary = applyDelta(summary, key, delta, nowIso);
          addRows(days, delta.rows);
        }
        if (summary !== null) summaries.set(sk, summary);
      }
      const written = new Set<string>();
      for (const day of [...days.keys()].toSorted()) {
        const key = spendRollupKey(new Date(`${day}T00:00:00Z`));
        await putJson(store, key, rollupFromRows(day, days.get(day) ?? new Map<string, SpendRollupRow>(), nowIso));
        written.add(key);
      }
      const map = new Map<string, string>();
      this.recent.clear();
      for (const [sk, s] of summaries) {
        const key = sessionSummaryKey(new Date(s.started_at), s.tool, s.session_id);
        await putJson(store, key, s);
        written.add(key);
        map.set(sk, key);
        this.recent.set(sk, { tool: s.tool, session_id: s.session_id, worktree: s.worktree, last_seen_at: s.last_seen_at });
      }
      const stale = [...(await store.list(INDEX_AGENT_PREFIX)), ...(await store.list(INDEX_SPEND_PREFIX))]
        .map((o) => o.key)
        .filter((k) => !written.has(k));
      if (stale.length > 0) await store.delete(stale);
      this.sessionMap = map;
      await putJson(store, CHECKPOINT_KEY, this.nextCheckpoint(null, all, nowMs));
      return { objects_read: read, sessions_written: summaries.size, rollups_written: days.size, duration_ms: Date.now() - started };
    });
  }
}

