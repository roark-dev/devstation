/**
 * Canonical log line (DESIGN.md "Canonical log line"). One wide OTLP log record per
 * request or job, emitted on completion. Its field names are a contract: `telemetry_list`
 * with kind `app` reads them.
 *
 * Identification: a log record is canonical when its attribute `event.name` is `canonical`
 * (readers also accept the OTLP LogRecord `eventName` field set to `canonical`).
 * Trace and span ids are the LogRecord's own `traceId` / `spanId` fields.
 * `service.name`, `devstation.worktree` and `devstation.repo` come from the resource.
 */
import { z } from "zod";

export const CANONICAL_EVENT_NAME = "canonical";

export const CANONICAL_ATTRS = {
  eventName: "event.name",
  unitKind: "unit.kind",
  unitName: "unit.name",
  httpMethod: "http.request.method",
  httpStatus: "http.response.status_code",
  outcome: "outcome",
  durationMs: "duration_ms",
  errorType: "error.type",
  errorMessage: "error.message",
  dbQueryCount: "db.query_count",
  dbDurationMs: "db.duration_ms",
  llmCalls: "llm.calls",
  llmInputTokens: "llm.input_tokens",
  llmOutputTokens: "llm.output_tokens",
  userId: "user.id",
  tenantId: "tenant.id",
  gitSha: "git.sha",
} as const;

export const RESOURCE_ATTRS = {
  serviceName: "service.name",
  worktree: "devstation.worktree",
  repo: "devstation.repo",
  kind: "devstation.kind",
  tool: "devstation.tool",
  s3Prefix: "devstation.s3_prefix",
} as const;

const nonneg = z.number().nonnegative();

/** Attributes of a canonical record, after flattening OTLP AnyValue to JSON scalars. */
export const CanonicalAttributesSchema = z
  .object({
    "event.name": z.literal(CANONICAL_EVENT_NAME),
    "unit.kind": z.enum(["http", "job", "agent_run"]),
    "unit.name": z.string().min(1),
    "http.request.method": z.string().optional(),
    "http.response.status_code": z.number().int().optional(),
    outcome: z.enum(["ok", "error"]),
    duration_ms: nonneg,
    "error.type": z.string().optional(),
    "error.message": z.string().optional(),
    "db.query_count": nonneg.optional(),
    "db.duration_ms": nonneg.optional(),
    "llm.calls": nonneg.optional(),
    "llm.input_tokens": nonneg.optional(),
    "llm.output_tokens": nonneg.optional(),
    "user.id": z.string().optional(),
    "tenant.id": z.string().optional(),
    "git.sha": z.string().optional(),
  })
  .catchall(z.unknown())
  .superRefine((a, ctx) => {
    if (a.outcome === "error" && a["error.type"] === undefined) {
      ctx.addIssue({ code: "custom", path: ["error.type"], message: "required when outcome is error" });
    }
    if (a["unit.kind"] === "http" && a["http.request.method"] === undefined) {
      ctx.addIssue({ code: "custom", path: ["http.request.method"], message: "required for http units" });
    }
  });
export type CanonicalAttributes = z.infer<typeof CanonicalAttributesSchema>;
