/**
 * Pure core of the derived index (DESIGN.md "Derived index"). Incremental indexing and
 * `rebuildIndex()` both fold raw objects through these functions, so they agree by construction:
 * every merge is commutative (min, max, sums on an exact cost grid, sorted sets).
 */
import {
  RESOURCE_ATTRS,
  isoDay,
  sanitizeSegment,
  zeroTotals,
  type AgentTool,
  type NormalizedTokenRow,
  type SessionSummary,
  type SpendRollup,
  type SpendRollupRow,
  type TokenTotals,
} from "@devstation/contracts";
import { strAttr, type DecodedObject } from "./decode.ts";
import { classify, sessionIdOf, tokenRow } from "./normalize.ts";
import { addTotals, combineCostSource, pickTotals, totalsEqual, totalsOfRow } from "./totals.ts";

/** What one raw object contributes to one session. */
export interface SessionDelta {
  tool: AgentTool;
  session_id: string;
  service_name: string | null;
  worktree: string | null;
  repo: string | null;
  /** Epoch ms; null when no record carried a time. */
  first_at: number | null;
  last_at: number | null;
  prompts: number;
  tool_calls: number;
  errors: number;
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

function minNum(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function maxNum(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/**
 * Splits a decoded agent object into per-session deltas. `fallbackAt` (the key's hour) is used
 * as the time of a session whose records carry no timestamp at all.
 */
export function contributions(key: string, tool: AgentTool, obj: DecodedObject, fallbackAt: number): Map<string, SessionDelta> {
  const out = new Map<string, SessionDelta>();
  for (const rec of obj.records) {
    if (rec.signal === "metrics") continue;
    const sid = sessionIdOf(tool, rec);
    if (sid === null) continue;
    const sk = sessionKeyOf(tool, sid);
    let d = out.get(sk);
    if (d === undefined) {
      d = {
        tool,
        session_id: sid,
        service_name: null,
        worktree: null,
        repo: null,
        first_at: null,
        last_at: null,
        prompts: 0,
        tool_calls: 0,
        errors: 0,
        rows: [],
      };
      out.set(sk, d);
    }
    d.service_name = minStr(d.service_name, strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName));
    d.worktree = minStr(d.worktree, strAttr(rec, RESOURCE_ATTRS.worktree));
    d.repo = minStr(d.repo, strAttr(rec, RESOURCE_ATTRS.repo));
    if (rec.at !== null) {
      d.first_at = minNum(d.first_at, rec.at);
      d.last_at = maxNum(d.last_at, rec.at + (rec.durationMs ?? 0));
    }
    const info = classify(tool, rec);
    if (info.type === "user_prompt") d.prompts += 1;
    if (info.type === "tool_result") {
      d.tool_calls += 1;
      if (info.success === false) d.errors += 1;
    }
    if (info.type === "api_error") d.errors += 1;
    const row = tokenRow(tool, rec, key);
    if (row !== null) d.rows.push(row);
  }
  for (const d of out.values()) {
    d.first_at ??= fallbackAt;
    d.last_at ??= fallbackAt;
  }
  return out;
}

function sortedRecord<T>(m: Map<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of [...m.keys()].toSorted()) {
    const v = m.get(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function insertSorted(keys: readonly string[], key: string): string[] {
  if (keys.includes(key)) return [...keys];
  return [...keys, key].toSorted();
}

/**
 * Applies one object's delta to a session summary. The caller guarantees `key` is not yet in
 * `summary.raw_keys` (that check is what makes indexing idempotent).
 */
export function applyDelta(summary: SessionSummary | null, key: string, d: SessionDelta, nowIso: string): SessionSummary {
  const first = d.first_at ?? 0;
  const last = d.last_at ?? first;
  const byModel = new Map<string, TokenTotals>(Object.entries(summary?.by_model ?? {}));
  let totals = summary?.totals ?? zeroTotals();
  for (const r of d.rows) {
    const t = totalsOfRow(r);
    totals = addTotals(totals, t);
    byModel.set(r.model, addTotals(byModel.get(r.model) ?? zeroTotals(), t));
  }
  const started = summary === null ? first : Math.min(Date.parse(summary.started_at), first);
  const lastSeen = summary === null ? last : Math.max(Date.parse(summary.last_seen_at), last);
  return {
    schema_version: 1,
    tool: d.tool,
    session_id: summary === null ? d.session_id : minStr(summary.session_id, d.session_id) ?? d.session_id,
    service_name: minStr(summary?.service_name ?? null, d.service_name) ?? d.tool,
    worktree: minStr(summary?.worktree ?? null, d.worktree),
    repo: minStr(summary?.repo ?? null, d.repo),
    started_at: new Date(started).toISOString(),
    last_seen_at: new Date(lastSeen).toISOString(),
    prompt_count: (summary?.prompt_count ?? 0) + d.prompts,
    tool_call_count: (summary?.tool_call_count ?? 0) + d.tool_calls,
    error_count: (summary?.error_count ?? 0) + d.errors,
    totals,
    by_model: sortedRecord(byModel),
    raw_keys: insertSorted(summary?.raw_keys ?? [], key),
    updated_at: nowIso,
  };
}

// ---------------------------------------------------------------- spend rollups

/** day (YYYY-MM-DD) -> row key -> row */
export type RollupDays = Map<string, Map<string, SpendRollupRow>>;

export function rollupRowKey(r: Pick<SpendRollupRow, "tool" | "model" | "session_id" | "worktree">): string {
  return JSON.stringify([r.tool, r.model, r.session_id, r.worktree]);
}

export function addRows(days: RollupDays, rows: readonly NormalizedTokenRow[]): Set<string> {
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
      worktree: r.worktree,
      cost_source: combineCostSource(prev?.cost_source ?? null, r.cost_source),
    });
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

/** True when the rollup rows of a session agree with its summary (no half-applied object). */
export function rollupMatchesSummary(byModel: Map<string, TokenTotals>, summary: SessionSummary | null): boolean {
  const expected = new Map(Object.entries(summary?.by_model ?? {}).filter(([, t]) => t.requests > 0));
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
    schema_version: 1,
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
