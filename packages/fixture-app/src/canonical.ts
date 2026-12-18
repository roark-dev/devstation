/**
 * Canonical log line (repo contract rule 4): exactly one wide record per request or job,
 * emitted in a finally block on every path, including errors.
 */
import type { AppConfig } from "./env.ts";
import { errorText, type Span, type Telemetry } from "./otel.ts";

type Scalar = string | number | boolean | null | undefined;

export class UnitContext {
  readonly fields: Record<string, Scalar> = {};
  dbQueries = 0;
  dbMs = 0;
  private emitted = false;
  private readonly started = performance.now();
  private readonly telemetry: Telemetry;
  private readonly cfg: AppConfig;
  readonly span: Span;

  constructor(telemetry: Telemetry, cfg: AppConfig, span: Span, unitKind: "http" | "job" | "agent_run", unitName: string) {
    this.telemetry = telemetry;
    this.cfg = cfg;
    this.span = span;
    this.fields["unit.kind"] = unitKind;
    this.fields["unit.name"] = unitName;
  }

  set(key: string, value: Scalar): void {
    this.fields[key] = value;
  }

  /** Emits the canonical record once. Later calls are ignored. */
  emit(error: unknown): void {
    if (this.emitted) return;
    this.emitted = true;
    const failed = error !== undefined && error !== null;
    const attributes: Record<string, Scalar> = {
      "event.name": "canonical",
      ...this.fields,
      outcome: failed ? "error" : "ok",
      duration_ms: Math.round((performance.now() - this.started) * 1000) / 1000,
      "db.query_count": this.dbQueries,
      "db.duration_ms": Math.round(this.dbMs * 1000) / 1000,
      "git.sha": this.cfg.gitSha,
    };
    if (failed) {
      attributes["error.type"] = error instanceof Error ? error.name : "Error";
      attributes["error.message"] = errorText(error);
    }
    const body = `${String(this.fields["unit.kind"])} ${String(this.fields["unit.name"])} ${failed ? "error" : "ok"}`;
    this.telemetry.log(body, attributes, this.span, failed ? "ERROR" : "INFO");
  }
}
