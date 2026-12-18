/**
 * A deliberately tiny OTLP/HTTP exporter (JSON encoding) so the fixture app has no
 * dependencies. Batches spans and logs, flushes every second and on shutdown.
 * Honors W3C `traceparent` from inbound headers and from the `TRACEPARENT` environment
 * variable (DESIGN.md "Local apps").
 */
import crypto from "node:crypto";
import type { AppConfig } from "./env.ts";

type Scalar = string | number | boolean;

interface KeyValue {
  key: string;
  value: { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
}

function kv(key: string, v: Scalar): KeyValue {
  if (typeof v === "string") return { key, value: { stringValue: v } };
  if (typeof v === "boolean") return { key, value: { boolValue: v } };
  return Number.isInteger(v) ? { key, value: { intValue: String(v) } } : { key, value: { doubleValue: v } };
}

function attrs(record: Record<string, Scalar | undefined | null>): KeyValue[] {
  return Object.entries(record)
    .filter((e): e is [string, Scalar] => e[1] !== undefined && e[1] !== null)
    .map(([k, v]) => kv(k, v));
}

const nowNanos = (): string => (BigInt(Date.now()) * 1_000_000n + BigInt(process.hrtime()[1] % 1_000_000)).toString();
const hex = (bytes: number): string => crypto.randomBytes(bytes).toString("hex");

export interface SpanContext {
  traceId: string;
  spanId: string;
}

export function parseTraceparent(tp: string | null | undefined): SpanContext | null {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(tp?.trim() ?? "");
  return m ? { traceId: m[1] ?? "", spanId: m[2] ?? "" } : null;
}

export function formatTraceparent(ctx: SpanContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-01`;
}

export interface Span extends SpanContext {
  name: string;
  parentSpanId: string | null;
  kind: number;
  start: string;
  attributes: Record<string, Scalar | undefined | null>;
  end(status?: { error?: string }): void;
}

export class Telemetry {
  private spans: object[] = [];
  private logs: object[] = [];
  private timer: NodeJS.Timeout | null = null;
  private readonly resource: KeyValue[];
  private readonly endpoint: string | null;

  constructor(cfg: AppConfig) {
    this.endpoint = cfg.otlpEndpoint?.replace(/\/+$/, "") ?? null;
    this.resource = attrs({
      ...cfg.resourceAttributes,
      "service.name": process.env.OTEL_SERVICE_NAME ?? cfg.service,
      "devstation.worktree": cfg.worktree,
      "devstation.repo": cfg.repo,
    });
    if (this.endpoint) {
      this.timer = setInterval(() => void this.flush(), 1000);
      this.timer.unref();
    }
  }

  startSpan(name: string, parent: SpanContext | null, kind: number, attributes: Span["attributes"] = {}): Span {
    const span: Span = {
      name,
      traceId: parent?.traceId ?? hex(16),
      spanId: hex(8),
      parentSpanId: parent?.spanId ?? null,
      kind,
      start: nowNanos(),
      attributes,
      end: (status) => {
        this.spans.push({
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          name: span.name,
          kind: span.kind,
          startTimeUnixNano: span.start,
          endTimeUnixNano: nowNanos(),
          attributes: attrs(span.attributes),
          status: status?.error ? { code: 2, message: status.error } : { code: 1 },
        });
      },
    };
    return span;
  }

  log(body: string, attributes: Record<string, Scalar | undefined | null>, ctx: SpanContext | null, severity: "INFO" | "ERROR" = "INFO"): void {
    this.logs.push({
      timeUnixNano: nowNanos(),
      observedTimeUnixNano: nowNanos(),
      severityNumber: severity === "ERROR" ? 17 : 9,
      severityText: severity,
      body: { stringValue: body },
      attributes: attrs(attributes),
      ...(ctx ? { traceId: ctx.traceId, spanId: ctx.spanId } : {}),
    });
  }

  async flush(): Promise<void> {
    if (!this.endpoint) {
      this.spans = [];
      this.logs = [];
      return;
    }
    const scope = { name: "devstation-fixture-app", version: "0.1.0" };
    const sends: Promise<unknown>[] = [];
    if (this.spans.length > 0) {
      const spans = this.spans;
      this.spans = [];
      sends.push(this.post("/v1/traces", { resourceSpans: [{ resource: { attributes: this.resource }, scopeSpans: [{ scope, spans }] }] }));
    }
    if (this.logs.length > 0) {
      const logRecords = this.logs;
      this.logs = [];
      sends.push(this.post("/v1/logs", { resourceLogs: [{ resource: { attributes: this.resource }, scopeLogs: [{ scope, logRecords }] }] }));
    }
    await Promise.all(sends);
  }

  private async post(path: string, body: unknown): Promise<void> {
    try {
      await fetch(`${this.endpoint}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      process.stderr.write(`otlp export to ${path} failed: ${String(err)}\n`);
    }
  }

  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }
}

/** Human-readable text for any thrown value. */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  // JSON.stringify returns undefined at runtime for undefined and functions.
  const json = JSON.stringify(err) as string | undefined;
  return json ?? "unknown error";
}

export const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;
