/**
 * Tool and skill tables (insights `tools`, `skills`, subagent tokens by type) and agent_insights'
 * per-row insights. Synthetic records following the documented `claude_code.tool_result` shape:
 * `tool_input_size_bytes`, `tool_result_size_bytes`, and with OTEL_LOG_TOOL_DETAILS=1
 * `tool_parameters` = JSON with `mcp_server_name`/`mcp_tool_name` (MCP) or `skill_name` (Skill).
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AgentInsightsOutputSchema, ConfigSchema, MIN_RESPONSE_CAP_BYTES } from "@devstation/contracts";
import { cappedResult } from "../src/mcp.ts";
import { createReadPathModule } from "../src/module.ts";
import { FixedClock, claudeEvent, claudeRequest, logsObject, makeDeps, memStore, putAll, type SynthLog } from "./helpers.ts";

const T0 = Date.parse("2026-12-18T22:00:00Z");
const NOW = T0 + 3_600_000;
const S = "88888888-0000-4000-8000-000000000001";
const X = "019b3000-0000-7000-8000-000000000001";
type Obj = { key: string; body: Uint8Array };

function toolResult(at: number, tool: string, o: { ms: number; ok?: boolean; inBytes?: number; outBytes?: number; params?: Record<string, string> }): SynthLog {
  return claudeEvent(S, at, "tool_result", {
    tool_name: tool,
    success: o.ok === false ? "false" : "true",
    duration_ms: o.ms,
    ...(o.inBytes === undefined ? {} : { tool_input_size_bytes: o.inBytes }),
    ...(o.outBytes === undefined ? {} : { tool_result_size_bytes: o.outBytes }),
    ...(o.params === undefined ? {} : { tool_parameters: JSON.stringify(o.params) }),
  });
}

function codexToolResult(at: number, tool: string, ms: number, mcpServer = "", ok = true): SynthLog {
  return { at, attrs: { "conversation.id": X, "event.name": "codex.tool_result", tool_name: tool, call_id: `call_${at}`, success: String(ok), duration_ms: ms, mcp_server: mcpServer } };
}

async function readPath(objs: readonly Obj[], cap?: number) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, objs);
  const config = ConfigSchema.parse(cap === undefined ? {} : { mcp: { response_cap_bytes: cap } });
  const rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return rp;
}

describe("tools and skills", () => {
  const claude = [
    claudeRequest(S, T0, { source: "repl_main_thread", cost: 1 }),
    claudeRequest(S, T0 + 1, { source: "agent:builtin:general-purpose", input: 100, output: 20, cacheRead: 50, cacheWrite: 7, cost: 0.5 }),
    claudeRequest(S, T0 + 2, { source: "agent:builtin:Explore", cost: 0.25 }),
    claudeRequest(S, T0 + 3, { source: "agent_summary", cost: 0.125 }),
    toolResult(T0 + 10, "Bash", { ms: 1000, inBytes: 100, outBytes: 1000 }),
    toolResult(T0 + 11, "Bash", { ms: 3000, ok: false, inBytes: 300, outBytes: 3000 }),
    toolResult(T0 + 12, "Read", { ms: 10, inBytes: 50 }),
    toolResult(T0 + 13, "mcp_tool", { ms: 500 }),
    toolResult(T0 + 14, "mcp_tool", { ms: 700, params: { mcp_server_name: "docs", mcp_tool_name: "search" } }),
    toolResult(T0 + 15, "Skill", { ms: 2000, params: { skill_name: "pdf" } }),
    toolResult(T0 + 16, "Skill", { ms: 100, ok: false, params: { skill_name: "pdf" } }),
    toolResult(T0 + 17, "Skill", { ms: 50 }),
    claudeEvent(S, T0 + 18, "tool_decision", { tool_name: "Skill", decision: "reject", tool_parameters: JSON.stringify({ skill_name: "xlsx" }) }),
  ];
  const codex = [codexToolResult(T0 + 20, "exec_command", 400), codexToolResult(T0 + 21, "search", 900, "docs")];
  const objs = [logsObject("claude-code", claude, T0 + 60_000, "logs_a"), logsObject("codex", codex, T0 + 60_000, "logs_b")];

  it("one row per tool by total time, with failure rate, rejections, p50/p90 and mean sizes; MCP tools named by server and tool", async () => {
    const rp = await readPath(objs);
    const got = await rp.get({ kind: "agent", id: S });
    if (got.view !== "summary" || got.session === null) throw new Error("expected summary");
    const tools = got.session.insights.tools;
    expect(tools.map((t) => t.name)).toEqual(["Bash", "Skill", "mcp__docs__search", "mcp_tool", "Read"]);
    expect(tools[0]).toMatchObject({ name: "Bash", calls: 2, failures: 1, failure_rate: 0.5, total_ms: 4000, mean_input_bytes: 200, mean_result_bytes: 2000 });
    expect(tools[0]?.p50_ms).toBeGreaterThanOrEqual(900);
    expect(tools[0]?.p90_ms).toBeGreaterThanOrEqual(2700);
    expect(tools.find((t) => t.name === "Read")).toMatchObject({ mean_input_bytes: 50, mean_result_bytes: null });
    expect(tools.find((t) => t.name === "Skill")).toMatchObject({ calls: 3, failures: 1, rejections: 1 });
  });

  it("one row per skill from tool_parameters.skill_name; a Skill call without details is (unknown); rejections count", async () => {
    const rp = await readPath(objs);
    const got = await rp.get({ kind: "agent", id: S });
    if (got.view !== "summary" || got.session === null) throw new Error("expected summary");
    expect(got.session.insights.skills.map((s) => [s.name, s.calls, s.failures, s.rejections, s.total_ms])).toEqual([
      ["pdf", 2, 1, 0, 2100],
      ["(unknown)", 1, 0, 0, 50],
      ["xlsx", 0, 0, 1, 0],
    ]);
  });

  it("subagent tokens and cost by type; Codex MCP tools named by server; Codex has no skills", async () => {
    const rp = await readPath(objs);
    const ins = AgentInsightsOutputSchema.parse(await rp.insights({ group_by: "tool", from: new Date(T0 - 1000).toISOString(), row_insights: true }));
    const c = ins.rows.find((r) => r.key === "claude-code")?.insights;
    const x = ins.rows.find((r) => r.key === "codex")?.insights;
    expect(c?.subagents.tokens_by_type).toEqual([
      { type: "general-purpose", requests: 1, input_tokens: 100, output_tokens: 20, cache_read_tokens: 50, cache_write_tokens: 7, cost_usd: 0.5 },
      { type: "Explore", requests: 1, input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.25 },
    ]);
    expect(c?.cost_split).toMatchObject({ main: { cost_usd: 1 }, subagent: { cost_usd: 0.75 }, side: { cost_usd: 0.125 } });
    expect(x?.tools.map((t) => t.name)).toEqual(["mcp__docs__search", "exec_command"]);
    expect(x?.skills).toEqual([]);
    // Without row_insights rows carry none.
    expect((await rp.insights({ group_by: "tool", from: new Date(T0 - 1000).toISOString() })).rows.every((r) => r.insights === undefined)).toBe(true);
  });

  it("overall insights across both agents: a tool name both report is one row (calls and time add, sizes from the calls that report them); skills are Claude's", async () => {
    const rp = await readPath(objs);
    const ins = await rp.insights({ from: new Date(T0 - 1000).toISOString() });
    const all = ins.overall.insights;
    // Claude's mcp_tool {docs, search} (700 ms) and Codex's `search` on server docs (900 ms) are the same MCP tool.
    expect(all.tools.filter((t) => t.name === "mcp__docs__search")).toEqual([expect.objectContaining({ calls: 2, failures: 0, total_ms: 1600, mean_input_bytes: null })]);
    expect(all.tools.map((t) => t.name).toSorted()).toEqual(["Bash", "Read", "Skill", "exec_command", "mcp__docs__search", "mcp_tool"]);
    expect(all.tools.find((t) => t.name === "Bash")).toMatchObject({ calls: 2, mean_input_bytes: 200, mean_result_bytes: 2000 });
    expect(all.skills.map((s) => s.name)).toEqual(["pdf", "(unknown)", "xlsx"]);
    const codexOnly = (await rp.insights({ tool: "codex", from: new Date(T0 - 1000).toISOString() })).overall.insights;
    expect(codexOnly.skills).toEqual([]);
    expect(codexOnly.tools.map((t) => t.name)).toEqual(["mcp__docs__search", "exec_command"]);
  });

  it("property: filtering by tool gives that tool's row insights as overall; across both tools each tool name's calls, failures, rejections and time are the sums over the tools", async () => {
    const callArb = fc.record({
      byCodex: fc.boolean(),
      tool: fc.constantFrom("Bash", "Read", "search", "exec_command"),
      ms: fc.integer({ min: 0, max: 100_000 }),
      ok: fc.boolean(),
    });
    await fc.assert(
      fc.property(fc.array(callArb, { minLength: 1, maxLength: 40 }), async (calls) => {
        const recs = (fromCodex: boolean): SynthLog[] =>
          calls.flatMap((c, i) => (c.byCodex !== fromCodex ? [] : [fromCodex ? codexToolResult(T0 + i, c.tool, c.ms, "", c.ok) : toolResult(T0 + i, c.tool, { ms: c.ms, ok: c.ok, inBytes: i })]));
        const rp = await readPath([logsObject("claude-code", [claudeRequest(S, T0), ...recs(false)], T0 + 60_000, "logs_a"), logsObject("codex", recs(true), T0 + 60_000, "logs_b")]);
        const from = new Date(T0 - 1000).toISOString();
        const byTool = await rp.insights({ group_by: "tool", from, row_insights: true });
        for (const tool of ["claude-code", "codex"] as const) {
          const row = byTool.rows.find((r) => r.key === tool);
          const only = await rp.insights({ tool, from });
          if (row?.insights === undefined) expect(only.overall.sessions).toBe(0);
          else expect(only.overall.insights).toEqual(row.insights);
        }
        const all = await rp.insights({ from });
        const sums = new Map<string, [number, number, number, number]>();
        for (const r of byTool.rows) {
          for (const t of r.insights?.tools ?? []) {
            const p = sums.get(t.name) ?? [0, 0, 0, 0];
            sums.set(t.name, [p[0] + t.calls, p[1] + t.failures, p[2] + t.rejections, p[3] + t.total_ms]);
          }
        }
        expect(new Map(all.overall.insights.tools.map((t) => [t.name, [t.calls, t.failures, t.rejections, t.total_ms]]))).toEqual(sums);
        expect(all.overall.insights.tools.reduce((n, t) => n + t.calls, 0)).toBe(calls.length);
      }),
      { numRuns: 25 },
    );
  });

  it("property: tool rows count every tool result once, skill rows every Skill call; telemetry_get and agent_insights with row insights stay under the smallest cap", async () => {
    const callArb = fc.record({
      tool: fc.constantFrom("Bash", "Read", "Skill", "mcp_tool", "Agent"),
      skill: fc.option(fc.constantFrom("pdf", "docx", "a-very-long-skill-name-that-takes-room"), { nil: undefined }),
      server: fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
      ms: fc.integer({ min: 0, max: 100_000 }),
      ok: fc.boolean(),
    });
    await fc.assert(
      fc.property(fc.array(callArb, { minLength: 1, maxLength: 80 }), async (calls) => {
        const recs = calls.map((c, i) =>
          toolResult(T0 + i, c.tool, {
            ms: c.ms,
            ok: c.ok,
            inBytes: i,
            outBytes: 2 * i,
            ...(c.tool === "Skill" && c.skill !== undefined ? { params: { skill_name: c.skill } } : {}),
            ...(c.tool === "mcp_tool" && c.server !== undefined ? { params: { mcp_server_name: `server-${c.server}`, mcp_tool_name: "tool" } } : {}),
          }),
        );
        const rp = await readPath([logsObject("claude-code", [claudeRequest(S, T0), ...recs], T0 + 60_000, "logs_a")], MIN_RESPONSE_CAP_BYTES);
        const got = await rp.queries.get({ kind: "agent", id: S }, 1_000_000);
        if (got.view !== "summary" || got.session === null) throw new Error("expected summary");
        const distinct = new Set(calls.map((c) => (c.tool === "mcp_tool" && c.server !== undefined ? `s${c.server}` : c.tool)));
        if (distinct.size <= 25) expect(got.session.insights.tools.reduce((n, t) => n + t.calls, 0)).toBe(calls.length);
        expect(got.session.insights.skills.reduce((n, t) => n + t.calls, 0)).toBe(calls.filter((c) => c.tool === "Skill").length);
        const g = await cappedResult(MIN_RESPONSE_CAP_BYTES, (cap) => rp.queries.get({ kind: "agent", id: S }, cap));
        expect(Buffer.byteLength(JSON.stringify(g))).toBeLessThanOrEqual(MIN_RESPONSE_CAP_BYTES);
        const r = await cappedResult(MIN_RESPONSE_CAP_BYTES, (cap) => rp.queries.insights({ group_by: "tool", from: new Date(T0 - 1000).toISOString(), row_insights: true }, cap));
        expect(r.isError ?? false).toBe(false);
        expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(MIN_RESPONSE_CAP_BYTES);
      }),
      { numRuns: 25 },
    );
  });
});
