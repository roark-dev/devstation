/**
 * Collector routing (DESIGN.md "Collector pipeline", steps 2 and 3) as data.
 *
 * `routingSteps()` is the single source of truth: `renderOttl()` turns each step into an OTTL
 * resource-context statement for the transform processor, and `evaluateRouting()` runs the same
 * steps in TypeScript so unit tests can prove the stamped `devstation.s3_prefix` equals the
 * contract's `collectorS3Prefix()`. The integration test proves the collector agrees.
 *
 * OTTL semantics mirrored here: statements run in order; `where` conditions are ANDed; a
 * condition on a missing attribute is false (except `== nil`); the processor runs with
 * `error_mode: ignore`, and no step can error because every converter input is guarded.
 */
import { INVALID_SEGMENT, UNASSIGNED_WORKTREE, type AgentPattern, type Signal } from "@devstation/contracts";

export type Expr = { lit: string } | { attr: string } | { lower: string } | { concat: Expr[]; sep: string };

export type Cond =
  | { op: "nil"; attr: string }
  | { op: "notNil"; attr: string }
  | { op: "eq"; attr: string; value: string }
  | { op: "match"; attr: string; pattern: string };

export type Step =
  | { op: "set"; attr: string; expr: Expr; where: Cond[] }
  | { op: "replace"; attr: string; pattern: string; replacement: string }
  | { op: "delete"; attr: string };

export const ATTR = {
  service: "service.name",
  worktree: "devstation.worktree",
  kind: "devstation.kind",
  tool: "devstation.tool",
  prefix: "devstation.s3_prefix",
  /** Temporary attributes, deleted before export. */
  svc: "devstation._svc",
  wt: "devstation._wt",
} as const;

/** Mirrors `sanitizeSegment`: lowercase, then each run outside [a-z0-9._-] becomes one hyphen. */
const SEGMENT_RUN = "[^a-z0-9._-]+";

const set = (attr: string, expr: Expr, ...where: Cond[]): Step => ({ op: "set", attr, expr, where });
const lit = (s: string): Expr => ({ lit: s });
const eq = (attr: string, value: string): Cond => ({ op: "eq", attr, value });

function sanitizeInto(target: string, source: string, missing: string): Step[] {
  return [
    set(target, lit(missing), { op: "nil", attr: source }),
    set(target, { lower: source }, { op: "notNil", attr: source }),
    { op: "replace", attr: target, pattern: SEGMENT_RUN, replacement: "-" },
    ...["", ".", ".."].map((bad) => set(target, lit(INVALID_SEGMENT), eq(target, bad))),
  ];
}

/**
 * The resource statements for one signal's transform processor. Each pattern maps to a known
 * tool (contract `AgentPattern`), so the tool segment is always one of `AGENT_TOOLS`. Later OTTL
 * statements overwrite earlier ones, so the patterns are emitted in reverse: the first match wins,
 * as in `agentToolFor`.
 */
export function routingSteps(agentPatterns: readonly AgentPattern[], signal: Signal): Step[] {
  return [
    // Classify: app unless service.name matches an agent pattern; the pattern names the tool.
    set(ATTR.kind, lit("app")),
    { op: "delete", attr: ATTR.tool },
    ...agentPatterns.toReversed().flatMap((p) => {
      const m: Cond = { op: "match", attr: ATTR.service, pattern: p.pattern };
      return [set(ATTR.kind, lit("agent"), m), set(ATTR.tool, lit(p.tool), m)];
    }),
    // Key segments, sanitized like `sanitizeSegment`. A missing service.name sanitizes like "".
    ...sanitizeInto(ATTR.svc, ATTR.service, ""),
    ...sanitizeInto(ATTR.wt, ATTR.worktree, UNASSIGNED_WORKTREE),
    set(ATTR.worktree, lit(UNASSIGNED_WORKTREE), eq(ATTR.kind, "app"), { op: "nil", attr: ATTR.worktree }),
    set(ATTR.prefix, { concat: [lit("agent"), { attr: ATTR.tool }, lit(signal)], sep: "/" }, eq(ATTR.kind, "agent")),
    set(ATTR.prefix, { concat: [lit("app"), { attr: ATTR.wt }, { attr: ATTR.svc }, lit(signal)], sep: "/" }, eq(ATTR.kind, "app")),
    { op: "delete", attr: ATTR.svc },
    { op: "delete", attr: ATTR.wt },
  ];
}

// ---------------------------------------------------------------- OTTL rendering

function q(s: string): string {
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function path(attr: string): string {
  return `attributes[${q(attr)}]`;
}

function renderExpr(e: Expr): string {
  if ("lit" in e) return q(e.lit);
  if ("attr" in e) return path(e.attr);
  if ("lower" in e) return `ToLowerCase(${path(e.lower)})`;
  return `Concat([${e.concat.map(renderExpr).join(", ")}], ${q(e.sep)})`;
}

function renderCond(c: Cond): string {
  switch (c.op) {
    case "nil":
      return `${path(c.attr)} == nil`;
    case "notNil":
      return `${path(c.attr)} != nil`;
    case "eq":
      return `${path(c.attr)} == ${q(c.value)}`;
    case "match":
      return `IsMatch(${path(c.attr)}, ${q(c.pattern)})`;
  }
}

export function renderOttl(step: Step): string {
  switch (step.op) {
    case "set": {
      const head = `set(${path(step.attr)}, ${renderExpr(step.expr)})`;
      return step.where.length === 0 ? head : `${head} where ${step.where.map(renderCond).join(" and ")}`;
    }
    case "replace":
      return `replace_pattern(${path(step.attr)}, ${q(step.pattern)}, ${q(step.replacement)})`;
    case "delete":
      return `delete_key(attributes, ${q(step.attr)})`;
  }
}

// ---------------------------------------------------------------- reference evaluator

function evalExpr(e: Expr, attrs: ReadonlyMap<string, string>): string | undefined {
  if ("lit" in e) return e.lit;
  if ("attr" in e) return attrs.get(e.attr);
  if ("lower" in e) return attrs.get(e.lower)?.toLowerCase();
  const parts = e.concat.map((x) => evalExpr(x, attrs));
  return parts.some((p) => p === undefined) ? undefined : parts.join(e.sep);
}

function evalCond(c: Cond, attrs: ReadonlyMap<string, string>): boolean {
  const v = attrs.get(c.attr);
  switch (c.op) {
    case "nil":
      return v === undefined;
    case "notNil":
      return v !== undefined;
    case "eq":
      return v === c.value;
    case "match":
      return v !== undefined && new RegExp(c.pattern).test(v);
  }
}

/** Applies the steps to a copy of the resource attributes (string values only). */
export function evaluateRouting(steps: readonly Step[], input: ReadonlyMap<string, string>): Map<string, string> {
  const attrs = new Map(input);
  for (const s of steps) {
    switch (s.op) {
      case "set": {
        if (!s.where.every((c) => evalCond(c, attrs))) break;
        const v = evalExpr(s.expr, attrs);
        if (v !== undefined) attrs.set(s.attr, v);
        break;
      }
      case "replace": {
        const v = attrs.get(s.attr);
        if (v !== undefined) attrs.set(s.attr, v.replace(new RegExp(s.pattern, "g"), s.replacement));
        break;
      }
      case "delete":
        attrs.delete(s.attr);
        break;
    }
  }
  return attrs;
}
