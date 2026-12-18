/** App telemetry readers: canonical log lines (the app "index") and spans. */
import {
  CANONICAL_ATTRS,
  CANONICAL_EVENT_NAME,
  CanonicalAttributesSchema,
  RESOURCE_ATTRS,
  type RawKey,
  type RequestListItem,
  type SpanSummarySchema,
  type TimelineEntry,
} from "@devstation/contracts";
import type { z } from "zod";
import { strAttr, type DecodedRecord } from "./decode.ts";
import { truncate } from "./cap.ts";
import { hourStartMs } from "./store-json.ts";

export type SpanSummary = z.infer<typeof SpanSummarySchema>;

export const TEXT_MAX = 2048;

const MAPPED = new Set<string>([
  CANONICAL_ATTRS.eventName,
  CANONICAL_ATTRS.unitKind,
  CANONICAL_ATTRS.unitName,
  CANONICAL_ATTRS.httpMethod,
  CANONICAL_ATTRS.httpStatus,
  CANONICAL_ATTRS.outcome,
  CANONICAL_ATTRS.durationMs,
  CANONICAL_ATTRS.errorType,
  CANONICAL_ATTRS.errorMessage,
]);

export function isCanonical(rec: DecodedRecord): boolean {
  return rec.signal === "logs" && (rec.attributes[CANONICAL_ATTRS.eventName] === CANONICAL_EVENT_NAME || rec.raw.eventName === CANONICAL_EVENT_NAME);
}

export function recordTime(rec: DecodedRecord, key: RawKey): number {
  return rec.at ?? hourStartMs(key.hour);
}

/** A canonical log line as a list item; null when the record is not a valid canonical line. */
export function canonicalItem(rec: DecodedRecord, sourceKey: string, key: RawKey): RequestListItem | null {
  if (!isCanonical(rec)) return null;
  const parsed = CanonicalAttributesSchema.safeParse({ ...rec.attributes, [CANONICAL_ATTRS.eventName]: CANONICAL_EVENT_NAME });
  if (!parsed.success) return null;
  const a = parsed.data;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec.attributes)) if (!MAPPED.has(k)) rest[k] = v;
  return {
    trace_id: rec.traceId,
    span_id: rec.spanId,
    worktree: strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.worktree) ?? (key.kind === "app" ? key.worktree : ""),
    service: strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName) ?? (key.kind === "app" ? key.service : ""),
    at: new Date(recordTime(rec, key)).toISOString(),
    unit_kind: a["unit.kind"],
    unit_name: a["unit.name"],
    method: a["http.request.method"] ?? null,
    status_code: a["http.response.status_code"] ?? null,
    outcome: a.outcome,
    duration_ms: a.duration_ms,
    error_type: a["error.type"] ?? null,
    error_message: a["error.message"] ?? null,
    attributes: rest,
    source_keys: [sourceKey],
  };
}

function spanStatus(code: number | null): "unset" | "ok" | "error" {
  return code === 2 ? "error" : code === 1 ? "ok" : "unset";
}

export function spanSummary(rec: DecodedRecord, key: RawKey): SpanSummary | null {
  if (rec.signal !== "traces" || rec.spanId === null) return null;
  return {
    span_id: rec.spanId,
    parent_span_id: rec.parentSpanId,
    name: rec.name ?? "(unnamed)",
    service: strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName) ?? (key.kind === "app" ? key.service : ""),
    start: new Date(recordTime(rec, key)).toISOString(),
    duration_ms: rec.durationMs ?? 0,
    status: spanStatus(rec.statusCode),
    attributes: rec.attributes,
  };
}

/** Timeline entry for an app record (canonical line, other log, or span). */
export function appTimelineEntry(rec: DecodedRecord, sourceKey: string, key: RawKey): TimelineEntry {
  const canonical = canonicalItem(rec, sourceKey, key);
  const status = spanStatus(rec.statusCode);
  return {
    at: new Date(recordTime(rec, key)).toISOString(),
    type: canonical !== null ? "canonical" : rec.signal === "traces" ? "span" : "log",
    name: canonical !== null ? `${canonical.unit_kind} ${canonical.unit_name}` : (rec.name ?? "(unnamed)"),
    duration_ms: canonical?.duration_ms ?? rec.durationMs,
    model: null,
    tool_name: null,
    success: canonical !== null ? canonical.outcome === "ok" : rec.signal === "traces" && status !== "unset" ? status === "ok" : null,
    tokens: null,
    text: (() => {
      const t = canonical?.error_message ?? rec.body ?? rec.statusMessage;
      return t === null ? null : truncate(t, TEXT_MAX);
    })(),
    trace_id: rec.traceId,
    span_id: rec.spanId,
    source_key: sourceKey,
  };
}
