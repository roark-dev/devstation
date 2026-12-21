/**
 * Error descriptions for logs and API details that are never empty. Node's network errors can
 * have an empty message (an `AggregateError` when `localhost` resolves to ::1 and 127.0.0.1 and
 * both refuse), as can AWS SDK errors without a body and non-Error rejections.
 */

const MESSAGE_MAX = 1_000;
const DEPTH_MAX = 4;

export interface ErrorFields {
  /** What went wrong; never empty. */
  error: string;
  /** `Error.name`, or the `typeof` of a non-Error rejection. */
  error_name: string;
  /** The `cause` chain, outermost first, when there is one. */
  error_cause?: string;
}

function clip(s: string): string {
  return s.length <= MESSAGE_MAX ? s : `${s.slice(0, MESSAGE_MAX - 1)}…`;
}

function stringify(v: unknown): string {
  if (v === undefined || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return Object.prototype.toString.call(v);
  }
}

function prop(err: object, key: string): unknown {
  return (err as Record<string, unknown>)[key];
}

function nameOf(err: unknown): string {
  if (err instanceof Error) return err.name.trim() || err.constructor.name || "Error";
  return err === null ? "null" : typeof err;
}

function describe(err: unknown, seen: Set<unknown>): string {
  if (!(err instanceof Error)) {
    if (typeof err === "string" && err.trim() !== "") return err;
    return `non-Error rejection: ${stringify(err)}`;
  }
  if (err.message.trim() !== "") return err.message;
  seen.add(err);
  const code = prop(err, "code");
  const codeText = typeof code === "string" || typeof code === "number" ? String(code) : "";
  if (err instanceof AggregateError && Array.isArray(err.errors) && err.errors.length > 0 && seen.size < DEPTH_MAX) {
    const inner = (err.errors as unknown[]).filter((e) => !seen.has(e)).map((e) => describe(e, seen));
    if (inner.length > 0) return `${codeText === "" ? "" : `${codeText}: `}${inner.join("; ")}`;
  }
  if (codeText !== "") return codeText;
  const meta = prop(err, "$metadata");
  const status = typeof meta === "object" && meta !== null ? prop(meta, "httpStatusCode") : undefined;
  if (typeof status === "number") return `${nameOf(err)} (HTTP ${status})`;
  if (err.cause !== undefined && !seen.has(err.cause) && seen.size < DEPTH_MAX) return describe(err.cause, seen);
  return `${nameOf(err)} (no message)`;
}

/** A non-empty, bounded description of anything thrown. */
export function errorMessage(err: unknown): string {
  return clip(describe(err, new Set()));
}

/** Log fields for a failure: message, name and cause chain. */
export function errorFields(err: unknown): ErrorFields {
  const out: ErrorFields = { error: errorMessage(err), error_name: nameOf(err) };
  const causes: string[] = [];
  const seen = new Set<unknown>([err]);
  let c: unknown = err instanceof Error ? err.cause : undefined;
  while (c !== undefined && !seen.has(c) && causes.length < DEPTH_MAX) {
    seen.add(c);
    causes.push(`${nameOf(c)}: ${errorMessage(c)}`);
    c = c instanceof Error ? c.cause : undefined;
  }
  if (causes.length > 0) out.error_cause = clip(causes.join(" <- "));
  return out;
}
