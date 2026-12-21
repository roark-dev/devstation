/**
 * The Coding Sessions dashboard: cache hit rate, tokens by main agent / subagents / side calls,
 * tools and skills for the selected agent (or all agents together) and repos. Everything comes
 * from the `overall` insights of one agent_insights call with the screen's filters, so the screen
 * shows the MCP numbers.
 */
import type { AgentInsightsOutput, AgentTool, Insights, ToolRow } from "@devstation/contracts";
import { formatCount, formatDuration, formatPct, formatUsd } from "./format.ts";
import { html, type Html } from "./html.ts";

export const TOOL_LABELS: Record<AgentTool, string> = { "claude-code": "Claude Code", codex: "Codex" };

function ms(n: number | null): string {
  return n === null ? "–" : formatDuration(n);
}

function bytesOrDash(n: number | null): string {
  return n === null ? "–" : `${formatCount(n)} B`;
}

function emptyRow(cols: number, text: string): Html {
  return html`<tr><td colspan="${cols}" class="empty">${text}</td></tr>`;
}

/** Hit rate = cache_read / (input + cache_read + cache_write), as in agent_insights. */
function cachePanel(i: Insights, tool: AgentTool | null): Html {
  return html`<section class="panel" data-panel="cache"><h2>Cache hit rate</h2><div class="stat" data-cache="${tool ?? "all"}"><div class="stat-label">${tool === null ? "All agents" : TOOL_LABELS[tool]}</div><div class="stat-value" data-hit-rate="${i.cache.hit_rate ?? ""}">${formatPct(i.cache.hit_rate)}</div><div class="muted">read ${formatCount(i.cache.read_tokens)} · write ${formatCount(i.cache.write_tokens)}</div></div>
    <p class="muted">Cache read tokens ÷ (input + cache read + cache write) tokens.</p></section>`;
}

function splitRow(label: string, cls: string, t: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number }, attr: string): Html {
  return html`<tr class="${cls}" data-split="${attr}"><td>${label}</td><td class="num">${formatCount(t.input_tokens)}</td><td class="num">${formatCount(t.output_tokens)}</td><td class="num">${formatCount(t.cache_read_tokens)}</td><td class="num">${formatCount(t.cache_write_tokens)}</td><td class="num">${formatUsd(t.cost_usd)}</td></tr>`;
}

/** Main agent vs subagents (by type) vs side calls. */
function tokensPanel(i: Insights, active: boolean, tool: AgentTool | null): Html {
  const c = i.cost_split;
  return html`<section class="panel" data-panel="tokens"><h2>Tokens: main agent, subagents, side calls</h2>
    <table class="splits"><thead><tr><th>Category</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read</th><th class="num">Cache write</th><th class="num">Cost</th></tr></thead><tbody>
      ${active
        ? html`${splitRow("Main agent", "", c.main, "main")}
          ${splitRow("Subagents", "", c.subagent, "subagent")}
          ${i.subagents.tokens_by_type.map((t) => splitRow(t.type, "sub", t, `subagent:${t.type}`))}
          ${splitRow("Side calls", "", c.side, "side")}`
        : emptyRow(6, "No agent activity in this window.")}
    </tbody></table>
    <p class="muted">Side calls: summaries, web fetch, compaction and other non-agent queries.${tool === "claude-code" ? "" : " Codex reports no subagent split."}</p></section>`;
}

function toolTable(kind: "tool" | "skill", rows: readonly ToolRow[], emptyText: string): Html {
  return html`<table class="tools" data-table="${kind}"><thead><tr><th>${kind === "tool" ? "Tool" : "Skill"}</th><th class="num">Calls</th><th class="num">Success</th><th class="num">Failure rate</th><th class="num">Rejections</th><th class="num">Total time</th><th class="num">p50</th><th class="num">p90</th><th class="num">Mean input</th><th class="num">Mean result</th></tr></thead><tbody>
    ${rows.length === 0 ? emptyRow(10, emptyText) : null}
    ${rows.map(
      (r) =>
        html`<tr data-${kind}="${r.name}"><td>${r.name}</td><td class="num">${formatCount(r.calls)}</td><td class="num">${formatPct(r.failure_rate === null ? null : 1 - r.failure_rate)}</td><td class="num">${formatPct(r.failure_rate)}</td><td class="num">${formatCount(r.rejections)}</td><td class="num">${formatDuration(r.total_ms)}</td><td class="num">${ms(r.p50_ms)}</td><td class="num">${ms(r.p90_ms)}</td><td class="num">${bytesOrDash(r.mean_input_bytes)}</td><td class="num">${bytesOrDash(r.mean_result_bytes)}</td></tr>`,
    )}
  </tbody></table>`;
}

function toolsPanel(i: Insights, tool: AgentTool | null): Html {
  return html`<section class="panel" data-panel="tools"><h2>Tools</h2>
    ${toolTable("tool", i.tools, "No tool calls in this window.")}
    <p class="muted">By total time, at most 25.${tool === null ? " A tool name both agents report (an MCP tool, say) is one row." : ""} MCP tools show as <code>mcp__server__tool</code> when the record names them (OTEL_LOG_TOOL_DETAILS=1), else <code>mcp_tool</code>.${tool === "claude-code" ? "" : " Sizes are Claude Code's; Codex reports none."}</p></section>`;
}

function skillsPanel(i: Insights, tool: AgentTool | null): Html {
  if (tool === "codex") return html`<section class="panel" data-panel="skills"><h2>Skills</h2><p class="muted" data-no-skills>Codex telemetry does not identify skill use.</p></section>`;
  return html`<section class="panel" data-panel="skills"><h2>Skills</h2>
    ${toolTable("skill", i.skills, "No skill use recorded yet.")}
    <p class="muted">Claude Code Skill tool calls by skill name (needs OTEL_LOG_TOOL_DETAILS=1; without it they show as <code>(unknown)</code>).${tool === null ? " Codex telemetry does not identify skill use." : ""}</p></section>`;
}

/** The dashboard panels for the screen's window, agent and repos: one set of figures. */
export function renderDashboard(out: AgentInsightsOutput, tool: AgentTool | null): Html {
  const i = out.overall.insights;
  return html`<div class="dashboard">${cachePanel(i, tool)}${tokensPanel(i, out.overall.sessions > 0, tool)}</div>${toolsPanel(i, tool)}${skillsPanel(i, tool)}`;
}
