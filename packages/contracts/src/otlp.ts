/**
 * Minimal OTLP/JSON shapes, as written by the collector's `otlp_json` marshaler and the
 * `file` exporter used to record fixtures. One stored object = one ExportRequest
 * (`{resourceLogs}`, `{resourceSpans}` or `{resourceMetrics}`).
 *
 * Proto3 JSON rules apply: 64-bit integers are strings, trace and span ids are lowercase hex,
 * field names are lowerCamelCase. Schemas are deliberately loose (unknown keys pass) because
 * the write path stores OTLP exactly as received.
 */
import { z } from "zod";

export interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  bytesValue?: string;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
}
export interface KeyValue {
  key: string;
  value?: AnyValue;
}

const AnyValueSchema: z.ZodType<AnyValue> = z.lazy(() =>
  z
    .object({
      stringValue: z.string().optional(),
      boolValue: z.boolean().optional(),
      intValue: z.union([z.string(), z.number()]).optional(),
      doubleValue: z.number().optional(),
      bytesValue: z.string().optional(),
      arrayValue: z.object({ values: z.array(AnyValueSchema).optional() }).optional(),
      kvlistValue: z.object({ values: z.array(KeyValueSchema).optional() }).optional(),
    })
    .loose(),
);
const KeyValueSchema: z.ZodType<KeyValue> = z.lazy(() =>
  z.object({ key: z.string(), value: AnyValueSchema.optional() }).loose(),
);

const Resource = z.object({ attributes: z.array(KeyValueSchema).optional() }).loose();
const Scope = z.object({ name: z.string().optional(), version: z.string().optional() }).loose();

export const LogRecordSchema = z
  .object({
    timeUnixNano: z.string().optional(),
    observedTimeUnixNano: z.string().optional(),
    severityNumber: z.number().optional(),
    severityText: z.string().optional(),
    body: AnyValueSchema.optional(),
    attributes: z.array(KeyValueSchema).optional(),
    traceId: z.string().optional(),
    spanId: z.string().optional(),
    eventName: z.string().optional(),
  })
  .loose();
export type LogRecord = z.infer<typeof LogRecordSchema>;

export const SpanSchema = z
  .object({
    traceId: z.string(),
    spanId: z.string(),
    parentSpanId: z.string().optional(),
    name: z.string(),
    kind: z.number().optional(),
    startTimeUnixNano: z.string().optional(),
    endTimeUnixNano: z.string().optional(),
    attributes: z.array(KeyValueSchema).optional(),
    events: z.array(z.object({ name: z.string(), timeUnixNano: z.string().optional(), attributes: z.array(KeyValueSchema).optional() }).loose()).optional(),
    status: z.object({ code: z.number().optional(), message: z.string().optional() }).loose().optional(),
  })
  .loose();
export type Span = z.infer<typeof SpanSchema>;

export const LogsDataSchema = z
  .object({
    resourceLogs: z.array(
      z
        .object({
          resource: Resource.optional(),
          scopeLogs: z.array(z.object({ scope: Scope.optional(), logRecords: z.array(LogRecordSchema).optional() }).loose()).optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type LogsData = z.infer<typeof LogsDataSchema>;

export const TracesDataSchema = z
  .object({
    resourceSpans: z.array(
      z
        .object({
          resource: Resource.optional(),
          scopeSpans: z.array(z.object({ scope: Scope.optional(), spans: z.array(SpanSchema).optional() }).loose()).optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type TracesData = z.infer<typeof TracesDataSchema>;

export const MetricsDataSchema = z
  .object({
    resourceMetrics: z.array(
      z
        .object({
          resource: Resource.optional(),
          scopeMetrics: z.array(z.object({ scope: Scope.optional(), metrics: z.array(z.object({ name: z.string() }).loose()).optional() }).loose()).optional(),
        })
        .loose(),
    ),
  })
  .loose();
export type MetricsData = z.infer<typeof MetricsDataSchema>;

export type Scalar = string | number | boolean | null;
export type JsValue = Scalar | JsValue[] | { [k: string]: JsValue };

/** Converts an OTLP AnyValue to plain JSON. intValue becomes a number when it is safe. */
export function anyValueToJs(v: AnyValue | undefined): JsValue {
  if (v === undefined) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.intValue !== undefined) {
    const n = Number(v.intValue);
    return Number.isSafeInteger(n) ? n : String(v.intValue);
  }
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.bytesValue !== undefined) return v.bytesValue;
  if (v.arrayValue !== undefined) return (v.arrayValue.values ?? []).map(anyValueToJs);
  if (v.kvlistValue !== undefined) return attrsToRecord(v.kvlistValue.values);
  return null;
}

export function attrsToRecord(kvs: readonly KeyValue[] | undefined): Record<string, JsValue> {
  const out: Record<string, JsValue> = {};
  for (const kv of kvs ?? []) out[kv.key] = anyValueToJs(kv.value);
  return out;
}

export interface FlatLogRecord {
  resource: Record<string, JsValue>;
  scope: string | null;
  record: LogRecord;
  attributes: Record<string, JsValue>;
}

export function* flattenLogs(doc: LogsData): Generator<FlatLogRecord> {
  for (const rl of doc.resourceLogs) {
    const resource = attrsToRecord(rl.resource?.attributes);
    for (const sl of rl.scopeLogs ?? []) {
      for (const record of sl.logRecords ?? []) {
        yield { resource, scope: sl.scope?.name ?? null, record, attributes: attrsToRecord(record.attributes) };
      }
    }
  }
}

export interface FlatSpan {
  resource: Record<string, JsValue>;
  scope: string | null;
  span: Span;
  attributes: Record<string, JsValue>;
}

export function* flattenSpans(doc: TracesData): Generator<FlatSpan> {
  for (const rs of doc.resourceSpans) {
    const resource = attrsToRecord(rs.resource?.attributes);
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        yield { resource, scope: ss.scope?.name ?? null, span, attributes: attrsToRecord(span.attributes) };
      }
    }
  }
}

/** Nanosecond timestamp string to an ISO time (millisecond precision). */
export function nanosToIso(nanos: string | undefined): string | null {
  if (nanos === undefined || nanos === "" || nanos === "0") return null;
  return new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString();
}
