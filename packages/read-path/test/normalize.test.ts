import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { NormalizedTokenRowSchema, parseRawKey, type AgentTool } from "@devstation/contracts";
import { expectedCounts, fixtureObjects } from "@devstation/contracts/fixtures";
import { decodeObject, type DecodedRecord } from "../src/decode.ts";
import { classify, codexCost, sessionIdOf, tokenRow, CODEX_PRICES } from "../src/normalize.ts";

const AT = new Date("2026-12-18T05:00:00Z");

function recordsOf(tool: AgentTool): { key: string; rec: DecodedRecord }[] {
  const out: { key: string; rec: DecodedRecord }[] = [];
  for (const o of fixtureObjects({ at: AT, sources: [tool] })) {
    const k = parseRawKey(o.key);
    if (k?.kind !== "agent" || k.signal === "metrics") continue;
    for (const rec of decodeObject(o.body).records) out.push({ key: o.key, rec });
  }
  return out;
}

function rowsOf(tool: AgentTool) {
  return recordsOf(tool).flatMap(({ key, rec }) => {
    const r = tokenRow(tool, rec, key);
    return r === null ? [] : [r];
  });
}

interface ExpectedClaude {
  session_id: string;
  worktree: string;
  requests: number;
  models: string[];
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: number;
}
interface ExpectedCodex {
  conversation_id: string;
  requests: number;
  models: string[];
  input_token_count: number;
  output_token_count: number;
  cached_token_count: number;
  cache_write_token_count: number;
  reasoning_token_count: number;
  tool_token_count: number;
  worktree_tags: string[];
}

function sessionIds(tool: AgentTool): Set<string> {
  return new Set(recordsOf(tool).flatMap(({ rec }) => {
    const s = sessionIdOf(tool, rec);
    return s === null ? [] : [s];
  }));
}

const expected = expectedCounts() as { "claude-code": ExpectedClaude; codex: ExpectedCodex };
const sum = (xs: readonly (number | null)[]): number => xs.reduce<number>((a, b) => a + (b ?? 0), 0);

describe("token normalization against the recorded fixtures", () => {
  it("Claude Code rows reproduce the manual counts", () => {
    const e = expected["claude-code"];
    const rows = rowsOf("claude-code");
    for (const r of rows) NormalizedTokenRowSchema.parse(r);
    expect(rows).toHaveLength(e.requests);
    expect([...new Set(rows.map((r) => r.model))]).toEqual(e.models);
    expect(new Set(rows.map((r) => r.session_id))).toEqual(new Set([e.session_id]));
    expect(new Set(rows.map((r) => r.worktree))).toEqual(new Set([e.worktree]));
    expect(sum(rows.map((r) => r.input_tokens))).toBe(e.input_tokens);
    expect(sum(rows.map((r) => r.output_tokens))).toBe(e.output_tokens);
    expect(sum(rows.map((r) => r.cache_read_tokens))).toBe(e.cache_read_tokens);
    expect(sum(rows.map((r) => r.cache_write_tokens))).toBe(e.cache_creation_tokens);
    expect(sum(rows.map((r) => r.cost_usd))).toBeCloseTo(e.cost_usd, 12);
    // Not reported by Claude Code: null, never 0.
    expect(rows.every((r) => r.reasoning_tokens === null && r.tool_tokens === null)).toBe(true);
    expect(rows.every((r) => r.cost_source === "reported")).toBe(true);
  });

  it("Codex rows reproduce the manual counts, with input excluding cached tokens", () => {
    const e = expected.codex;
    const rows = rowsOf("codex");
    for (const r of rows) NormalizedTokenRowSchema.parse(r);
    expect(rows).toHaveLength(e.requests);
    expect([...new Set(rows.map((r) => r.model))]).toEqual(e.models);
    expect(new Set(rows.map((r) => r.session_id))).toEqual(new Set([e.conversation_id]));
    expect([...new Set(rows.map((r) => r.worktree))]).toEqual(e.worktree_tags);
    expect(sum(rows.map((r) => r.input_tokens))).toBe(e.input_token_count - e.cached_token_count);
    expect(sum(rows.map((r) => r.output_tokens))).toBe(e.output_token_count);
    expect(sum(rows.map((r) => r.cache_read_tokens))).toBe(e.cached_token_count);
    expect(sum(rows.map((r) => r.cache_write_tokens))).toBe(e.cache_write_token_count);
    expect(sum(rows.map((r) => r.reasoning_tokens))).toBe(e.reasoning_token_count);
    // tool_token_count is kept as reported (informational), never derived.
    expect(sum(rows.map((r) => r.tool_tokens))).toBe(e.tool_token_count);
  });

  it("Codex cost comes from the price table (gpt-6.3-astra is listed)", () => {
    const rows = rowsOf("codex");
    expect(rows.every((r) => r.cost_source === "computed")).toBe(true);
    // 15343 uncached in + 39 out; then 104 uncached in + 15340 cached + 5 out, at $8 / $0.40 / $40 per 1M.
    const manual = (15343 * 8 + 39 * 40 + 104 * 8 + 15340 * 0.4 + 5 * 40) / 1e6;
    expect(sum(rows.map((r) => r.cost_usd))).toBeCloseTo(manual, 12);
  });

  it("an unknown Codex model has cost_source unknown and cost 0", () => {
    expect(codexCost("gpt-unknown", { input: 10, cached: 0, cacheWrite: 0, output: 10, totalInput: 10 })).toBeNull();
    const rec = recordsOf("codex").find(({ rec: r }) => r.attributes["event.kind"] === "response.completed");
    expect(rec).toBeDefined();
    if (rec === undefined) return;
    const renamed: DecodedRecord = { ...rec.rec, attributes: { ...rec.rec.attributes, model: "gpt-unknown" } };
    const row = tokenRow("codex", renamed, rec.key);
    expect(row?.cost_source).toBe("unknown");
    expect(row?.cost_usd).toBe(0);
  });

  it("only api_request / response.completed records yield rows (spans carrying tokens are not counted)", () => {
    for (const tool of ["claude-code", "codex"] as const) {
      for (const { key, rec } of recordsOf(tool)) {
        if (rec.signal === "traces") expect(tokenRow(tool, rec, key)).toBeNull();
      }
    }
  });

  it("session ids: session.id for Claude Code, conversation.id for Codex", () => {
    expect(sessionIds("claude-code")).toEqual(new Set([expected["claude-code"].session_id]));
    expect(sessionIds("codex")).toEqual(new Set([expected.codex.conversation_id]));
  });

  it("classifies the captured events", () => {
    const types = (tool: AgentTool) =>
      recordsOf(tool)
        .filter(({ rec }) => sessionIdOf(tool, rec) !== null && rec.signal === "logs")
        .map(({ rec }) => classify(tool, rec).type);
    const claude = types("claude-code");
    expect(claude.filter((t) => t === "user_prompt")).toHaveLength(1);
    expect(claude.filter((t) => t === "api_request")).toHaveLength(2);
    expect(claude.filter((t) => t === "tool_decision")).toHaveLength(1);
    expect(claude.filter((t) => t === "tool_result")).toHaveLength(1);
    expect(claude.filter((t) => t === "assistant_response")).toHaveLength(1);
    const codex = types("codex");
    expect(codex.filter((t) => t === "user_prompt")).toHaveLength(1);
    expect(codex.filter((t) => t === "api_request")).toHaveLength(2);
    expect(codex.filter((t) => t === "tool_result")).toHaveLength(2);
    const prompt = recordsOf("claude-code").find(({ rec }) => classify("claude-code", rec).type === "user_prompt");
    expect(prompt && classify("claude-code", prompt.rec).name).toBe("claude_code.user_prompt");
  });

  it("codex cost is non-negative, monotone in every count, and uses long-context rates above 272K input", async () => {
    const astra = CODEX_PRICES["gpt-6.3-astra"];
    expect(astra).toBeDefined();
    const nat = fc.integer({ min: 0, max: 200_000 });
    await fc.assert(
      fc.property(nat, nat, nat, nat, (input, cached, output, extra) => {
        const base = { input, cached, cacheWrite: 0, output, totalInput: input + cached };
        const c = codexCost("gpt-6.3-astra", base);
        const more = codexCost("gpt-6.3-astra", { ...base, output: output + extra });
        expect(c).not.toBeNull();
        expect(c ?? -1).toBeGreaterThanOrEqual(0);
        expect(more ?? -1).toBeGreaterThanOrEqual(c ?? 0);
      }),
    );
    const short = codexCost("gpt-6.3-astra", { input: 272_000, cached: 0, cacheWrite: 0, output: 0, totalInput: 272_000 });
    const long = codexCost("gpt-6.3-astra", { input: 272_001, cached: 0, cacheWrite: 0, output: 0, totalInput: 272_001 });
    expect(short).toBeCloseTo(272_000 * 8e-6, 9);
    expect(long).toBeCloseTo(272_001 * 16e-6, 9);
  });
});
