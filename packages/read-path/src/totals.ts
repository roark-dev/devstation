/**
 * Token totals arithmetic. Costs are kept on a 1e-9 USD grid after every operation, so sums are
 * exact and independent of the order rows arrive in (incremental indexing equals a rebuild).
 */
import { zeroTotals, type NormalizedTokenRow, type TokenTotals } from "@devstation/contracts";

export type CostSource = "reported" | "computed" | "mixed" | "unknown";

const COST_SCALE = 1e9;

export function roundCost(usd: number): number {
  return Math.round(usd * COST_SCALE) / COST_SCALE;
}

export function totalsOfRow(r: NormalizedTokenRow): TokenTotals {
  return {
    requests: 1,
    input_tokens: r.input_tokens ?? 0,
    output_tokens: r.output_tokens ?? 0,
    cache_read_tokens: r.cache_read_tokens ?? 0,
    cache_write_tokens: r.cache_write_tokens ?? 0,
    reasoning_tokens: r.reasoning_tokens ?? 0,
    tool_tokens: r.tool_tokens ?? 0,
    cost_usd: roundCost(r.cost_usd ?? 0),
  };
}

/** a + b, field by field. Pure. */
export function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    requests: a.requests + b.requests,
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
    cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
    reasoning_tokens: a.reasoning_tokens + b.reasoning_tokens,
    tool_tokens: a.tool_tokens + b.tool_tokens,
    cost_usd: roundCost(a.cost_usd + b.cost_usd),
  };
}

export function sumTotals(xs: Iterable<TokenTotals>): TokenTotals {
  let t = zeroTotals();
  for (const x of xs) t = addTotals(t, x);
  return t;
}

/** Copies only the TokenTotals fields of a wider object (e.g. a rollup row). */
export function pickTotals(x: TokenTotals): TokenTotals {
  return addTotals(zeroTotals(), x);
}

export function totalsEqual(a: TokenTotals, b: TokenTotals): boolean {
  return (
    a.requests === b.requests &&
    a.input_tokens === b.input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.cache_read_tokens === b.cache_read_tokens &&
    a.cache_write_tokens === b.cache_write_tokens &&
    a.reasoning_tokens === b.reasoning_tokens &&
    a.tool_tokens === b.tool_tokens &&
    Math.abs(a.cost_usd - b.cost_usd) < 0.5 / COST_SCALE
  );
}

export function combineCostSource(a: CostSource | null, b: CostSource): CostSource {
  if (a === null || a === b) return b;
  return "mixed";
}
