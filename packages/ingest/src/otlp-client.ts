/**
 * Minimal OTLP/HTTP JSON sender and stored-object reader, used by `doctor`'s round-trip check
 * and by the stack tests.
 */
import zlib from "node:zlib";
import type { StoreClient } from "@devstation/contracts";

export interface TestLog {
  serviceName: string | null;
  worktree?: string | null;
  body: string;
  /** Extra resource attributes. */
  resource?: Record<string, string>;
  attributes?: Record<string, string>;
}

const kv = (key: string, value: string): { key: string; value: { stringValue: string } } => ({ key, value: { stringValue: value } });

/** One resource per log, so every log routes on its own resource attributes. */
export function otlpLogs(logs: readonly TestLog[], at: Date): { resourceLogs: unknown[] } {
  const nanos = `${BigInt(at.getTime()) * 1_000_000n}`;
  return {
    resourceLogs: logs.map((l) => ({
      resource: {
        attributes: [
          ...(l.serviceName === null ? [] : [kv("service.name", l.serviceName)]),
          ...(l.worktree === undefined || l.worktree === null ? [] : [kv("devstation.worktree", l.worktree)]),
          ...Object.entries(l.resource ?? {}).map(([k, v]) => kv(k, v)),
        ],
      },
      scopeLogs: [
        {
          scope: { name: "devstation-ingest" },
          logRecords: [
            {
              timeUnixNano: nanos,
              severityNumber: 9,
              severityText: "INFO",
              body: { stringValue: l.body },
              attributes: Object.entries(l.attributes ?? {}).map(([k, v]) => kv(k, v)),
            },
          ],
        },
      ],
    })),
  };
}

export async function postOtlp(
  baseUrl: string,
  signal: "logs" | "traces" | "metrics",
  payload: unknown,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000,
): Promise<void> {
  const res = await fetchImpl(`${baseUrl}/v1/${signal}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OTLP ${signal} export failed: HTTP ${res.status} ${await res.text()}`);
}

/** Reads a stored object as text, gunzipping `.gz` keys. Null if absent. */
export async function readObjectText(store: StoreClient, key: string): Promise<string | null> {
  const bytes = await store.get(key);
  if (bytes === null) return null;
  return (key.endsWith(".gz") ? zlib.gunzipSync(bytes) : Buffer.from(bytes)).toString("utf8");
}
