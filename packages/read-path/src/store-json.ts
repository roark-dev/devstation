import { ConflictError, parseRawKey, type RawKey, type StoreClient } from "@devstation/contracts";
import type { z } from "zod";
import { parseObjectJson } from "./decode.ts";

/** Reads and validates a JSON index object; null when absent. Throws when present but invalid. */
export async function getJson<T extends z.ZodType>(store: StoreClient, key: string, schema: T): Promise<z.infer<T> | null> {
  const bytes = await store.get(key);
  if (bytes === null) return null;
  return schema.parse(parseObjectJson(bytes));
}

/** `schema_version` of a stored index object, or null when absent or unreadable. */
export async function indexFormatOf(store: StoreClient, key: string): Promise<number | null> {
  const bytes = await store.get(key);
  if (bytes === null) return null;
  try {
    const v = (parseObjectJson(bytes) as { schema_version?: unknown }).schema_version;
    return typeof v === "number" ? v : null;
  } catch {
    return null;
  }
}

/** Thrown by readers that meet an index object of an older format (HTTP 409). */
export class IndexOutdatedError extends ConflictError {
  constructor(key: string) {
    super(`index object ${key} is in an older index format: run \`devstation index rebuild\` (POST /api/index/rebuild)`);
  }
}

/** Like getJson for index objects: an older `schema_version` raises IndexOutdatedError instead of a parse error. */
export async function getIndexJson<T extends z.ZodType>(store: StoreClient, key: string, schema: T, version: number): Promise<z.infer<T> | null> {
  const bytes = await store.get(key);
  if (bytes === null) return null;
  const json = parseObjectJson(bytes);
  const v = (json as { schema_version?: unknown } | null)?.schema_version;
  if (typeof v === "number" && v !== version) throw new IndexOutdatedError(key);
  return schema.parse(json);
}

export async function putJson(store: StoreClient, key: string, value: unknown): Promise<void> {
  await store.put(key, JSON.stringify(value), "application/json");
}

/** Epoch ms of the start of a raw key's hour partition (`YYYY/MM/DD/HH`). */
export function hourStartMs(hour: string): number {
  const [y, m, d, h] = hour.split("/").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, h ?? 0);
}

/** The signal prefix of a raw key: everything before the hour partition, with trailing slash. */
export function signalPrefixOf(k: RawKey): string {
  return k.kind === "agent" ? `agent/${k.tool}/${k.signal}/` : `app/${k.worktree}/${k.service}/${k.signal}/`;
}

/** Orders raw keys by hour, then key: time order across signal prefixes. */
export function compareRawKeys(a: string, b: string): number {
  const ha = parseRawKey(a)?.hour ?? "";
  const hb = parseRawKey(b)?.hour ?? "";
  if (ha !== hb) return ha < hb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Distinct signal prefixes under `root` (e.g. `app/` or `app/<wt>/`), found by skip-scan:
 * one `list(limit 1)` per prefix, then StartAfter jumps past that prefix's subtree.
 */
export async function discoverSignalPrefixes(store: StoreClient, root: string): Promise<string[]> {
  const out: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await store.list(root, after === undefined ? { limit: 1 } : { startAfter: after, limit: 1 });
    const first = page[0];
    if (first === undefined) return out;
    const parsed = parseRawKey(first.key);
    if (parsed === null) {
      after = first.key;
      continue;
    }
    const prefix = signalPrefixOf(parsed);
    out.push(prefix);
    // "0" sorts right after "/", so this skips every key under `prefix`.
    after = `${prefix.slice(0, -1)}0`;
  }
}
