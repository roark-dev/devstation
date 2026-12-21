/**
 * Pure core of the derived index (DESIGN.md "Derived index"). Incremental indexing and
 * `rebuildIndex()` both fold raw objects through these functions, so they agree by construction:
 * every merge is commutative (min, max, sums on an exact cost grid, sorted sets).
 */
import {
  INDEX_FORMAT_VERSION,
  RESOURCE_ATTRS,
  SPEND_ROLLUP_VERSION,
  isoDay,
  sanitizeSegment,
  zeroTotals,
  type AgentTool,
  type LocationSource,
  type NormalizedTokenRow,
  type SessionAgg,
  type SessionDetail,
  type SessionEntry,
  type SessionSummary,
  type SpendRollup,
  type SpendRollupRow,
  type TokenTotals,
  type TurnStat,
} from "@devstation/contracts";
import { NONE, aggTotals, canonicalAgg, emptyAgg, errorTotal, foldRecord, foldTurn, mergeAll, mergeInto, mergeTurns } from "./agg.ts";
import { strAttr, type DecodedObject, type DecodedRecord } from "./decode.ts";
import { factsOf, sessionIdOf, tokenRow } from "./normalize.ts";
import { addTotals, combineCostSource, pickTotals, totalsEqual, totalsOfRow } from "./totals.ts";

/** What one (raw object, trace) entry contributes to one session. */
export interface SessionDelta {
  tool: AgentTool;
  session_id: string;
  service_name: string | null;
  /** The records' `devstation.worktree` / `devstation.repo` tags (least value). */
  worktree: string | null;
  repo: string | null;
  /** Epoch ms; first record time and last record end (time + duration). */
  first_at: number;
  last_at: number;
  entry: SessionEntry;
  hours: Record<string, SessionAgg>;
  turns: Record<string, TurnStat>;
  rows: NormalizedTokenRow[];
}

/** Identity of a session in the index: tool plus the key-safe session id. */
export function sessionKeyOf(tool: AgentTool, sessionId: string): string {
  return `${tool}/${sanitizeSegment(sessionId)}`;
}

function minStr(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

/** A record's event time: its own time, else the start of its object's hour. */
export function eventTime(rec: DecodedRecord, fallbackAt: number): number {
  return rec.at ?? fallbackAt;
}

/** Hour bucket key `YYYY-MM-DDTHH` (UTC). */
export function hourKeyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

export function hourKeyStart(hk: string): number {
  return Date.parse(`${hk}:00:00.000Z`);
}

/** True when `rec` belongs to entry (`t`) of the session with index key `sk` (`sessionKeyOf`). */
export function belongs(tool: AgentTool, rec: DecodedRecord, sk: string, t: string | null): boolean {
  if (rec.signal === "metrics") return false;
  const sid = sessionIdOf(tool, rec);
  return t === null ? sid !== null && sessionKeyOf(tool, sid) === sk : sid === null && rec.traceId === t;
}

/** Indexes of the records of entry (`sk`, `t`) in an object. */
export function entryIndexes(tool: AgentTool, records: readonly DecodedRecord[], sk: string, t: string | null): number[] {
  const out: number[] = [];
  records.forEach((r, i) => {
    if (belongs(tool, r, sk, t)) out.push(i);
  });
  return out;
}

export interface Partition {
  /** Session id -> indexes of the records carrying it. */
  bySession: Map<string, number[]>;
  /** Trace id -> indexes of records with that trace and no session id. */
  orphans: Map<string, number[]>;
  /** Trace id -> the first session id seen on a record of that trace, in record order. */
  traceSessions: Map<string, string>;
}

export function partition(tool: AgentTool, records: readonly DecodedRecord[]): Partition {
  const p: Partition = { bySession: new Map(), orphans: new Map(), traceSessions: new Map() };
  records.forEach((rec, i) => {
    if (rec.signal === "metrics") return;
    const sid = sessionIdOf(tool, rec);
    if (sid !== null) {
      p.bySession.set(sid, [...(p.bySession.get(sid) ?? []), i]);
      if (rec.traceId !== null && !p.traceSessions.has(rec.traceId)) p.traceSessions.set(rec.traceId, sid);
    } else if (rec.traceId !== null) {
      p.orphans.set(rec.traceId, [...(p.orphans.get(rec.traceId) ?? []), i]);
    }
  });
  return p;
}

/** Folds one record into hour buckets and turns (mutates both). */
export function foldInto(hours: Record<string, SessionAgg>, turns: Record<string, TurnStat> | null, tool: AgentTool, rec: DecodedRecord, key: string, fallbackAt: number): void {
  const at = eventTime(rec, fallbackAt);
  const hk = hourKeyOf(at);
  const facts = factsOf(tool, rec);
  const row = tokenRow(tool, rec, key);
  const agg = hours[hk] ?? emptyAgg();
  hours[hk] = agg;
  foldRecord(agg, facts, row, at);
  if (turns !== null) foldTurn(turns, facts, row, at, at + Math.max(0, rec.durationMs ?? 0));
}

/** The delta of the records `idxs` of one object for session `sessionId`, entry trace `t`. */
export function buildDelta(key: string, tool: AgentTool, sessionId: string, t: string | null, records: readonly DecodedRecord[], idxs: readonly number[], fallbackAt: number): SessionDelta {
  const d: SessionDelta = {
    tool,
    session_id: sessionId,
    service_name: null,
    worktree: null,
    repo: null,
    first_at: Number.POSITIVE_INFINITY,
    last_at: Number.NEGATIVE_INFINITY,
    entry: { k: key, t, n: 0, min: 0, max: 0 },
    hours: {},
    turns: {},
    rows: [],
  };
  for (const i of idxs) {
    const rec = records[i];
    if (rec === undefined) continue;
    const at = eventTime(rec, fallbackAt);
    d.entry.min = d.entry.n === 0 ? at : Math.min(d.entry.min, at);
    d.entry.max = d.entry.n === 0 ? at : Math.max(d.entry.max, at);
    d.entry.n += 1;
    d.service_name = minStr(d.service_name, strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName));
    d.worktree = minStr(d.worktree, strAttr(rec, RESOURCE_ATTRS.worktree));
    d.repo = minStr(d.repo, strAttr(rec, RESOURCE_ATTRS.repo));
    if (rec.at !== null) {
      d.first_at = Math.min(d.first_at, rec.at);
      d.last_at = Math.max(d.last_at, rec.at + (rec.durationMs ?? 0));
    }
    foldInto(d.hours, d.turns, tool, rec, key, fallbackAt);
    const row = tokenRow(tool, rec, key);
    if (row !== null) d.rows.push(row);
  }
  if (!Number.isFinite(d.first_at)) d.first_at = fallbackAt;
  if (!Number.isFinite(d.last_at)) d.last_at = fallbackAt;
  return d;
}

/**
 * Splits a decoded agent object into per-session deltas: the records carrying a session id, plus
 * records without one whose trace `resolve` maps to a session (and, before `resolve`, to a session
 * named by another record of the same object).
 */
export function contributions(key: string, tool: AgentTool, obj: DecodedObject, fallbackAt: number, resolve: (traceId: string) => string | null = () => null): Map<string, SessionDelta[]> {
  const out = new Map<string, SessionDelta[]>();
  const p = partition(tool, obj.records);
  const push = (d: SessionDelta): void => {
    const sk = sessionKeyOf(tool, d.session_id);
    out.set(sk, [...(out.get(sk) ?? []), d]);
  };
  for (const [sid, idxs] of p.bySession) push(buildDelta(key, tool, sid, null, obj.records, idxs, fallbackAt));
  for (const [trace, idxs] of p.orphans) {
    const sid = resolve(trace) ?? p.traceSessions.get(trace) ?? null;
    if (sid !== null) push(buildDelta(key, tool, sid, trace, obj.records, idxs, fallbackAt));
  }
  return out;
}

function compareEntry(a: Pick<SessionEntry, "k" | "t">, b: Pick<SessionEntry, "k" | "t">): number {
  if (a.k !== b.k) return a.k < b.k ? -1 : 1;
  if (a.t === b.t) return 0;
  if (a.t === null) return -1;
  if (b.t === null) return 1;
  return a.t < b.t ? -1 : 1;
}

export function hasEntry(detail: SessionDetail | null, e: Pick<SessionEntry, "k" | "t">): boolean {
  if (detail === null) return false;
  let lo = 0;
  let hi = detail.entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const x = detail.entries[mid];
    if (x === undefined) return false;
    const c = compareEntry(x, e);
    if (c === 0) return true;
    if (c < 0) lo = mid + 1;
    else hi = mid;
  }
  return false;
}

function sortedRecord<T>(m: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(m).toSorted()) {
    const v = m[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Applies one entry's delta to a session detail, in place (a new detail when `detail` is null).
 * The caller guarantees the entry is not yet in `detail.entries` (that check is what makes
 * indexing idempotent). Call `canonicalDetail` before writing.
 */
export function applyDelta(detail: SessionDetail | null, d: SessionDelta, nowIso: string): SessionDetail {
  const out: SessionDetail = detail ?? {
    schema_version: INDEX_FORMAT_VERSION,
    tool: d.tool,
    session_id: d.session_id,
    service_name: d.service_name ?? d.tool,
    otel_worktree: d.worktree,
    otel_repo: d.repo,
    location: null,
    started_at: new Date(d.first_at).toISOString(),
    last_seen_at: new Date(d.last_at).toISOString(),
    entries: [],
    hours: {},
    turns: {},
    updated_at: nowIso,
  };
  for (const [hk, a] of Object.entries(d.hours)) {
    const t = out.hours[hk] ?? emptyAgg();
    mergeInto(t, a);
    out.hours[hk] = t;
  }
  mergeTurns(out.turns, d.turns);
  if (detail !== null) {
    out.session_id = minStr(detail.session_id, d.session_id) ?? d.session_id;
    out.service_name = minStr(detail.service_name, d.service_name) ?? d.tool;
    out.otel_worktree = minStr(detail.otel_worktree, d.worktree);
    out.otel_repo = minStr(detail.otel_repo, d.repo);
    out.started_at = new Date(Math.min(Date.parse(detail.started_at), d.first_at)).toISOString();
    out.last_seen_at = new Date(Math.max(Date.parse(detail.last_seen_at), d.last_at)).toISOString();
  }
  let lo = 0;
  let hi = out.entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const e = out.entries[mid];
    if (e !== undefined && compareEntry(e, d.entry) < 0) lo = mid + 1;
    else hi = mid;
  }
  out.entries.splice(lo, 0, { ...d.entry });
  out.updated_at = nowIso;
  return out;
}

/** Sorted maps and canonical aggregates, so equal details serialize identically. */
export function canonicalDetail(d: SessionDetail): SessionDetail {
  return {
    ...d,
    hours: Object.fromEntries(Object.entries(sortedRecord(d.hours)).map(([k, a]) => [k, canonicalAgg(a)])),
    turns: sortedRecord(d.turns),
  };
}

/** The session's lifetime aggregate (all hour buckets merged). */
export function lifetimeAgg(detail: SessionDetail): SessionAgg {
  return mergeAll(Object.values(detail.hours));
}

/** A session's effective location. */
export interface EffectiveLocation {
  worktree: string | null;
  repo: string | null;
  branch: string | null;
  source: LocationSource | null;
}

/**
 * Precedence: each of worktree and repo comes from the session's OTel tag when present, else from
 * the session log; the branch only exists in the log. `source` is `otel` when any tag is present.
 */
export function effectiveLocation(d: Pick<SessionDetail, "otel_worktree" | "otel_repo" | "location">): EffectiveLocation {
  const l = d.location;
  const tagged = d.otel_worktree !== null || d.otel_repo !== null;
  return {
    worktree: d.otel_worktree ?? l?.worktree ?? null,
    repo: d.otel_repo ?? l?.repo ?? null,
    branch: l?.branch ?? null,
    source: tagged ? "otel" : (l?.source ?? null),
  };
}

/** The compact summary written next to the detail, for listing. */
export function summarize(detail: SessionDetail): SessionSummary {
  const a = lifetimeAgg(detail);
  const loc = effectiveLocation(detail);
  return {
    schema_version: INDEX_FORMAT_VERSION,
    tool: detail.tool,
    session_id: detail.session_id,
    service_name: detail.service_name,
    worktree: loc.worktree,
    repo: loc.repo,
    branch: loc.branch,
    location_source: loc.source,
    started_at: detail.started_at,
    last_seen_at: detail.last_seen_at,
    prompt_count: a.prompts,
    command_count: a.commands,
    turn_count: Object.keys(detail.turns).filter((k) => k !== NONE).length,
    tool_call_count: a.tool_calls,
    error_count: errorTotal(a.errors),
    errors: a.errors,
    totals: aggTotals(a),
    by_model: sortedRecord(a.by_model),
    entry_count: detail.entries.length,
    raw_key_count: new Set(detail.entries.map((e) => e.k)).size,
    updated_at: detail.updated_at,
  };
}

// ---------------------------------------------------------------- spend rollups

/** day (YYYY-MM-DD) -> row key -> row */
export type RollupDays = Map<string, Map<string, SpendRollupRow>>;

export function rollupRowKey(r: Pick<SpendRollupRow, "tool" | "model" | "session_id">): string {
  return JSON.stringify([r.tool, r.model, r.session_id]);
}

/** The location a session's rollup rows carry. */
export type RowLocation = Pick<EffectiveLocation, "worktree" | "repo">;

/** Adds token rows of one session, labelled with the session's location. */
export function addRows(days: RollupDays, rows: readonly NormalizedTokenRow[], loc: RowLocation): Set<string> {
  const touched = new Set<string>();
  for (const r of rows) {
    const day = isoDay(new Date(r.at));
    touched.add(day);
    let m = days.get(day);
    if (m === undefined) {
      m = new Map();
      days.set(day, m);
    }
    const k = rollupRowKey(r);
    const prev = m.get(k);
    const totals = addTotals(prev === undefined ? zeroTotals() : pickTotals(prev), totalsOfRow(r));
    m.set(k, {
      ...totals,
      tool: r.tool,
      model: r.model,
      session_id: r.session_id,
      worktree: loc.worktree,
      repo: loc.repo,
      cost_source: combineCostSource(prev?.cost_source ?? null, r.cost_source),
    });
  }
  return touched;
}

/** Sets the location on every row of a session in the loaded days; returns the days that changed. */
export function labelSessionRows(days: RollupDays, tool: AgentTool, sessionKey: string, loc: RowLocation): Set<string> {
  const touched = new Set<string>();
  for (const [day, m] of days) {
    for (const [k, r] of m) {
      if (!sameSession(r, tool, sessionKey) || (r.worktree === loc.worktree && r.repo === loc.repo)) continue;
      m.set(k, { ...r, worktree: loc.worktree, repo: loc.repo });
      touched.add(day);
    }
  }
  return touched;
}

function sameSession(r: SpendRollupRow, tool: AgentTool, sessionKey: string): boolean {
  return r.tool === tool && sessionKeyOf(r.tool, r.session_id) === sessionKey;
}

/** Removes every row of a session from the given days; returns the days that changed. */
export function removeSessionRows(days: RollupDays, tool: AgentTool, sessionKey: string): Set<string> {
  const touched = new Set<string>();
  for (const [day, m] of days) {
    for (const [k, r] of m) {
      if (sameSession(r, tool, sessionKey)) {
        m.delete(k);
        touched.add(day);
      }
    }
  }
  return touched;
}

/** Per-model totals of one session across the loaded days. */
export function sessionRollupByModel(days: RollupDays, tool: AgentTool, sessionKey: string): Map<string, TokenTotals> {
  const out = new Map<string, TokenTotals>();
  for (const m of days.values()) {
    for (const r of m.values()) {
      if (!sameSession(r, tool, sessionKey)) continue;
      out.set(r.model, addTotals(out.get(r.model) ?? zeroTotals(), pickTotals(r)));
    }
  }
  return out;
}

/** True when the rollup rows of a session agree with its detail (no half-applied object). */
export function rollupMatchesDetail(byModel: Map<string, TokenTotals>, detail: SessionDetail | null): boolean {
  const expected = new Map(Object.entries(detail === null ? {} : lifetimeAgg(detail).by_model).filter(([, t]) => t.requests > 0));
  const actual = new Map([...byModel].filter(([, t]) => t.requests > 0));
  if (expected.size !== actual.size) return false;
  for (const [model, t] of expected) {
    const a = actual.get(model);
    if (a === undefined || !totalsEqual(a, t)) return false;
  }
  return true;
}

export function rollupFromRows(date: string, rows: Map<string, SpendRollupRow>, nowIso: string): SpendRollup {
  return {
    schema_version: SPEND_ROLLUP_VERSION,
    date,
    rows: [...rows.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r),
    updated_at: nowIso,
  };
}

export function rowsFromRollup(r: SpendRollup): Map<string, SpendRollupRow> {
  return new Map(r.rows.map((row) => [rollupRowKey(row), row]));
}

/** Every day (YYYY-MM-DD) from `from` to `to`, inclusive. */
export function daysBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  while (d.getTime() <= to.getTime()) {
    out.push(isoDay(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
