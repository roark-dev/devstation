/**
 * Reading one session's raw records through its detail (`SessionDetail.entries`):
 * - position paging: the records after a position, in (event time, key, record index) order,
 *   loading only the objects whose time range can hold them;
 * - window aggregates: hour buckets inside a window, re-folding from raw only the hours a window
 *   edge cuts through.
 */
import { parseRawKey, type AgentTool, type SessionAgg, type SessionDetail, type SessionEntry } from "@devstation/contracts";
import { z } from "zod";
import type { DecodedRecord } from "./decode.ts";
import { entryIndexes, eventTime, foldInto, hourKeyOf, hourKeyStart, sessionKeyOf } from "./index-core.ts";
import { hourStartMs } from "./store-json.ts";

const HOUR = 3_600_000;

export type LoadRecords = (key: string) => Promise<DecodedRecord[] | null>;

/** A record's place in a session: event time, raw key, index in the object. Totally ordered. */
export interface Pos {
  t: number;
  k: string;
  i: number;
}

export function comparePos(a: Pos, b: Pos): number {
  if (a.t !== b.t) return a.t - b.t;
  if (a.k !== b.k) return a.k < b.k ? -1 : 1;
  return a.i - b.i;
}

const PosCursorBody = z.object({ p: z.object({ t: z.number().int(), k: z.string(), i: z.number().int().nonnegative() }) }).strict();

export function encodePosCursor(p: Pos): string {
  return Buffer.from(JSON.stringify({ p }), "utf8").toString("base64url");
}

const PosCursorSchema = z.string().transform((s, ctx) => {
  try {
    return PosCursorBody.parse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown).p;
  } catch {
    ctx.addIssue({ code: "custom", message: "invalid cursor" });
    return z.NEVER;
  }
});

/** Position in a cursor; null when absent. Throws a ZodError for a malformed cursor. */
export function decodePosCursor(cursor: string | undefined): Pos | null {
  return cursor === undefined ? null : PosCursorSchema.parse(cursor);
}

export interface SessionRecord {
  pos: Pos;
  key: string;
  rec: DecodedRecord;
}

function fallbackOf(key: string): number {
  const k = parseRawKey(key);
  return k === null ? 0 : hourStartMs(k.hour);
}

async function entryRecords(tool: AgentTool, sk: string, e: SessionEntry, load: LoadRecords): Promise<SessionRecord[]> {
  const records = await load(e.k);
  if (records === null) return [];
  const fb = fallbackOf(e.k);
  return entryIndexes(tool, records, sk, e.t).flatMap((i) => {
    const rec = records[i];
    return rec === undefined ? [] : [{ pos: { t: eventTime(rec, fb), k: e.k, i }, key: e.k, rec }];
  });
}

/**
 * Up to `want` records of the session strictly after `after`, in position order. An entry is
 * loaded only once every record before its earliest time has been emitted, so a page reads the
 * objects overlapping its time span (plus long-lived ones), not the whole session.
 */
export async function recordsAfter(detail: SessionDetail, after: Pos | null, want: number, load: LoadRecords): Promise<SessionRecord[]> {
  const sk = sessionKeyOf(detail.tool, detail.session_id);
  const cand = detail.entries.filter((e) => after === null || e.max >= after.t).toSorted((a, b) => a.min - b.min || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const ready: SessionRecord[] = [];
  let pending: SessionRecord[] = [];
  let idx = 0;
  while (ready.length < want) {
    const next = cand[idx];
    const nextMin = next === undefined ? Number.POSITIVE_INFINITY : next.min;
    while (pending.length > 0 && ready.length < want) {
      const head = pending[0];
      if (head === undefined || head.pos.t >= nextMin) break;
      ready.push(head);
      pending = pending.slice(1);
    }
    if (ready.length >= want || next === undefined) break;
    const loaded = (await entryRecords(detail.tool, sk, next, load)).filter((r) => after === null || comparePos(r.pos, after) > 0);
    pending = [...pending, ...loaded].toSorted((a, b) => comparePos(a.pos, b.pos));
    idx += 1;
  }
  return ready;
}

export interface Window {
  from: number;
  to: number;
}

/**
 * The session's hour buckets restricted to records whose event time is in [from, to]. Buckets
 * wholly inside are taken as indexed; buckets a window edge cuts through are re-folded from the raw
 * entries overlapping the cut, so the result is exact.
 */
export async function windowHours(detail: SessionDetail, w: Window, load: LoadRecords): Promise<Map<string, SessionAgg>> {
  const out = new Map<string, SessionAgg>();
  const sk = sessionKeyOf(detail.tool, detail.session_id);
  for (const [hk, agg] of Object.entries(detail.hours)) {
    if (agg.records === 0 || agg.max_at < w.from || agg.min_at > w.to) continue;
    if (agg.min_at >= w.from && agg.max_at <= w.to) {
      out.set(hk, agg);
      continue;
    }
    const lo = Math.max(w.from, hourKeyStart(hk));
    const hi = Math.min(w.to, hourKeyStart(hk) + HOUR - 1);
    const hours: Record<string, SessionAgg> = {};
    for (const e of detail.entries) {
      if (e.max < lo || e.min > hi) continue;
      for (const r of await entryRecords(detail.tool, sk, e, load)) {
        if (r.pos.t < lo || r.pos.t > hi || hourKeyOf(r.pos.t) !== hk) continue;
        foldInto(hours, null, detail.tool, r.rec, r.key, fallbackOf(r.key));
      }
    }
    const cut = hours[hk];
    if (cut !== undefined) out.set(hk, cut);
  }
  return out;
}

/** A small LRU of decoded raw objects. Raw objects are immutable, so entries never go stale. */
export class RecordCache {
  private readonly map = new Map<string, DecodedRecord[] | null>();
  private readonly max: number;
  readonly stats = { hits: 0, loads: 0 };

  constructor(max: number) {
    this.max = max;
  }

  async get(key: string, load: LoadRecords): Promise<DecodedRecord[] | null> {
    if (this.map.has(key)) {
      const v = this.map.get(key) ?? null;
      this.map.delete(key);
      this.map.set(key, v);
      this.stats.hits += 1;
      return v;
    }
    this.stats.loads += 1;
    const v = await load(key);
    this.map.set(key, v);
    if (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    return v;
  }
}
