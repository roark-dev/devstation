/**
 * Generic decoding of stored raw objects (gzipped OTLP JSON, one ExportRequest per object)
 * into flat records. Tool-agnostic: tool-specific field names live in `normalize.ts`.
 */
import zlib from "node:zlib";
import {
  LogsDataSchema,
  MetricsDataSchema,
  TracesDataSchema,
  anyValueToJs,
  attrsToRecord,
  flattenLogs,
  flattenSpans,
  nanosToIso,
  type JsValue,
  type Signal,
} from "@devstation/contracts";

export interface DecodedRecord {
  signal: Signal;
  resource: Record<string, JsValue>;
  scope: string | null;
  /** The OTLP JSON log record, span or metric exactly as stored. */
  raw: Record<string, unknown>;
  attributes: Record<string, JsValue>;
  /** Event time (log), start time (span) or null. Epoch ms. */
  at: number | null;
  /** Span duration in ms; null for logs and metrics. */
  durationMs: number | null;
  /** Span name or metric name; for logs, the body when it is a string, else the OTLP eventName. */
  name: string | null;
  /** Log body as a string (stringified when structured), null when empty. */
  body: string | null;
  traceId: string | null;
  spanId: string | null;
  parentSpanId: string | null;
  /** Span status code: 0 unset, 1 ok, 2 error. */
  statusCode: number | null;
  statusMessage: string | null;
}

export interface DecodedObject {
  signal: Signal;
  records: DecodedRecord[];
}

function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Raw bytes as stored (gzipped or plain) to parsed JSON. */
export function parseObjectJson(bytes: Uint8Array): unknown {
  const text = (isGzip(bytes) ? zlib.gunzipSync(bytes) : Buffer.from(bytes)).toString("utf8");
  return JSON.parse(text) as unknown;
}

function nanosToMs(nanos: string | undefined): number | null {
  const iso = nanosToIso(nanos);
  return iso === null ? null : Date.parse(iso);
}

function emptyToNull(s: string | undefined): string | null {
  return s === undefined || s === "" ? null : s;
}

function bodyText(v: JsValue): string | null {
  if (v === null) return null;
  if (typeof v === "string") return v === "" ? null : v;
  if (typeof v === "object" && Object.keys(v).length === 0) return null;
  return JSON.stringify(v);
}

/** Time from the record, falling back to a string `event.timestamp` attribute, then observed time. */
function logTime(record: { timeUnixNano?: string; observedTimeUnixNano?: string }, attrs: Record<string, JsValue>): number | null {
  const t = nanosToMs(record.timeUnixNano);
  if (t !== null) return t;
  const ts = attrs["event.timestamp"];
  if (typeof ts === "string") {
    const p = Date.parse(ts);
    if (!Number.isNaN(p)) return p;
  }
  return nanosToMs(record.observedTimeUnixNano);
}

function asRecord(v: unknown): Record<string, unknown> {
  return v as Record<string, unknown>;
}

/**
 * Decodes one stored object. Throws on malformed bytes or JSON; returns an empty record list
 * for JSON that is none of the three OTLP request shapes.
 */
export function decodeObject(bytes: Uint8Array): DecodedObject {
  const json = parseObjectJson(bytes);
  const logs = LogsDataSchema.safeParse(json);
  if (logs.success) {
    const records: DecodedRecord[] = [];
    for (const f of flattenLogs(logs.data)) {
      const body = anyValueToJs(f.record.body);
      const bodyStr = bodyText(body);
      records.push({
        signal: "logs",
        resource: f.resource,
        scope: f.scope,
        raw: asRecord(f.record),
        attributes: f.attributes,
        at: logTime(f.record, f.attributes),
        durationMs: null,
        name: typeof body === "string" && body !== "" ? body : emptyToNull(f.record.eventName),
        body: bodyStr,
        traceId: emptyToNull(f.record.traceId),
        spanId: emptyToNull(f.record.spanId),
        parentSpanId: null,
        statusCode: null,
        statusMessage: null,
      });
    }
    return { signal: "logs", records };
  }
  const traces = TracesDataSchema.safeParse(json);
  if (traces.success) {
    const records: DecodedRecord[] = [];
    for (const f of flattenSpans(traces.data)) {
      const start = nanosToMs(f.span.startTimeUnixNano);
      const end = nanosToMs(f.span.endTimeUnixNano);
      records.push({
        signal: "traces",
        resource: f.resource,
        scope: f.scope,
        raw: asRecord(f.span),
        attributes: f.attributes,
        at: start,
        durationMs: start !== null && end !== null ? Math.max(0, end - start) : null,
        name: f.span.name,
        body: null,
        traceId: emptyToNull(f.span.traceId),
        spanId: emptyToNull(f.span.spanId),
        parentSpanId: emptyToNull(f.span.parentSpanId),
        statusCode: f.span.status?.code ?? 0,
        statusMessage: emptyToNull(f.span.status?.message),
      });
    }
    return { signal: "traces", records };
  }
  const metrics = MetricsDataSchema.safeParse(json);
  if (metrics.success) {
    const records: DecodedRecord[] = [];
    for (const rm of metrics.data.resourceMetrics) {
      const resource = attrsToRecord(rm.resource?.attributes);
      for (const sm of rm.scopeMetrics ?? []) {
        for (const m of sm.metrics ?? []) {
          records.push({
            signal: "metrics",
            resource,
            scope: sm.scope?.name ?? null,
            raw: asRecord(m),
            attributes: {},
            at: null,
            durationMs: null,
            name: m.name,
            body: null,
            traceId: null,
            spanId: null,
            parentSpanId: null,
            statusCode: null,
            statusMessage: null,
          });
        }
      }
    }
    return { signal: "metrics", records };
  }
  return { signal: "logs", records: [] };
}

/** String attribute (record level first, then resource), or null. */
export function strAttr(rec: Pick<DecodedRecord, "attributes" | "resource">, key: string): string | null {
  const v = rec.attributes[key] ?? rec.resource[key];
  return typeof v === "string" && v !== "" ? v : null;
}
