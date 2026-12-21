/**
 * Response bounding (DESIGN.md "MCP server": no response over ~50 KB without a cursor).
 * Cursors are opaque base64url JSON offsets; a malformed cursor is a ZodError (HTTP 400).
 */
import { z } from "zod";

export function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), "utf8");
}

const CursorBody = z.object({ o: z.number().int().nonnegative() }).strict();

export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
}

const CursorSchema = z.string().transform((s, ctx) => {
  try {
    return CursorBody.parse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as unknown).o;
  } catch {
    ctx.addIssue({ code: "custom", message: "invalid cursor" });
    return z.NEVER;
  }
});

/** Offset encoded in a cursor; 0 when absent. Throws a ZodError for a malformed cursor. */
export function decodeCursor(cursor: string | undefined): number {
  return cursor === undefined ? 0 : CursorSchema.parse(cursor);
}

/** Truncates a string to `max` characters, marking the cut. */
export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Deep copy with every string longer than `max` truncated. */
export function shrinkStrings<T>(v: T, max: number): T {
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return truncate(x, max);
    if (Array.isArray(x)) return x.map(walk);
    if (x !== null && typeof x === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x)) out[k] = walk(val);
      return out;
    }
    return x;
  };
  return walk(v) as T;
}

const SHRINK_STEPS = [8192, 2048, 512, 128, 32];

/**
 * The largest page of `items` starting at `offset` (at most `limit` items) whose built output
 * fits in `cap` bytes. `build` gets the page and the cursor for the rest (null when none).
 * A single item too big on its own is returned alone with its strings truncated.
 */
export function fitPage<T, O>(items: readonly T[], offset: number, limit: number, cap: number, build: (page: T[], next: string | null) => O): O {
  const start = Math.min(offset, items.length);
  const maxN = Math.min(limit, items.length - start);
  const at = (n: number): O => build(items.slice(start, start + n), start + n < items.length ? encodeCursor(start + n) : null);
  if (jsonBytes(at(maxN)) <= cap) return at(maxN);
  let lo = 0;
  let hi = maxN;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(at(mid)) <= cap) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 || maxN === 0) return at(lo);
  const first = items[start];
  const next = start + 1 < items.length ? encodeCursor(start + 1) : null;
  for (const max of SHRINK_STEPS) {
    if (first === undefined) break;
    const out = build([shrinkStrings(first, max)], next);
    if (jsonBytes(out) <= cap) return out;
  }
  return build([], next);
}

/** Keeps the longest prefix of `items` for which `build` fits in `cap` (no cursor available). */
export function fitPrefix<T, O>(items: readonly T[], cap: number, build: (kept: T[]) => O): O {
  if (jsonBytes(build([...items])) <= cap) return build([...items]);
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(build(items.slice(0, mid))) <= cap) lo = mid;
    else hi = mid - 1;
  }
  return build(items.slice(0, lo));
}

/**
 * The longest head of `items` whose built output fits in `cap`. `build` gets the page and how many
 * items it consumed (for the cursor). A first item too big on its own is returned alone with its
 * strings truncated, or skipped (consumed, not shown) when even that does not fit.
 */
export function fitHead<T, O>(items: readonly T[], cap: number, build: (page: T[], consumed: number) => O): O {
  const at = (n: number): O => build(items.slice(0, n), n);
  if (jsonBytes(at(items.length)) <= cap) return at(items.length);
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(at(mid)) <= cap) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) return at(lo);
  const first = items[0];
  if (first === undefined) return at(0);
  for (const max of SHRINK_STEPS) {
    const out = build([shrinkStrings(first, max)], 1);
    if (jsonBytes(out) <= cap) return out;
  }
  return build([], 1);
}

/** The first of `candidates` (most to least complete) that fits in `cap`; the last one otherwise. */
export function firstFitting<O>(cap: number, candidates: readonly (() => O)[]): O {
  let last: O | undefined;
  for (const c of candidates) {
    last = c();
    if (jsonBytes(last) <= cap) return last;
  }
  if (last === undefined) throw new Error("firstFitting: no candidates");
  return last;
}
