/**
 * The Coding Sessions dashboard: cache hit rate, tokens by main agent / subagents / side calls,
 * tools and skills, each overall or per agent tool. Everything comes from one agent_insights call
 * grouped by tool with row insights, so the screen shows the MCP numbers.
 */
import type { AgentInsightsOutput, Insights, ToolRow } from "@devstation/contracts";
import { formatCount, formatDuration, formatPct, formatUsd } from "./format.ts";
import { html, type Html } from "./html.ts";

const TOOLS = [
  { key: "claude-code", label: "Claude Code" },
  { key: "codex", label: "Codex" },
] as const;

interface Segment {
  key: string;
  label: string;
  insights: Insights;
}

/** One segment per agent tool that has data in the window. */
export function segmentsOf(out: AgentInsightsOutput): Segment[] {
  return TOOLS.flatMap((t) => {
    const i = out.rows.find((r) => r.key === t.key)?.insights;
    return i === undefined ? [] : [{ key: t.key, label: t.label, insights: i }];
  });
}

function ms(n: number | null): string {
  return n === null ? "–" : formatDuration(n);
}

function bytesOrDash(n: number | null): string {
  return n === null ? "–" : `${formatCount(n)} B`;
}

function emptyRow(cols: number, text: string): Html {
  return html`<tr><td colspan="${cols}" class="empty">${text}</td></tr>`;
}

function cacheCell(label: string, key: string, i: Insights): Html {
  return html`<div class="stat" data-cache="${key}"><div class="stat-label">${label}</div><div class="stat-value" data-hit-rate="${i.cache.hit_rate ?? ""}">${formatPct(i.cache.hit_rate)}</div><div class="muted">read ${formatCount(i.cache.read_tokens)} · write ${formatCount(i.cache.write_tokens)}</div></div>`;
}

/** Hit rate = cache_read / (input + cache_read + cache_write), as in agent_insights. */
function cachePanel(overall: Insights, segs: readonly Segment[]): Html {
  return html`<section class="panel" data-panel="cache"><h2>Cache hit rate</h2><div class="stats">${cacheCell("Overall", "overall", overall)}${segs.map((s) => cacheCell(s.label, s.key, s.insights))}</div>
    <p class="muted">Cache read tokens ÷ (input + cache read + cache write) tokens.</p></section>`;
}

function splitRow(label: string, cls: string, t: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number }, attr: string): Html {
  return html`<tr class="${cls}" data-split="${attr}"><td>${label}</td><td class="num">${formatCount(t.input_tokens)}</td><td class="num">${formatCount(t.output_tokens)}</td><td class="num">${formatCount(t.cache_read_tokens)}</td><td class="num">${formatCount(t.cache_write_tokens)}</td><td class="num">${formatUsd(t.cost_usd)}</td></tr>`;
}

/** Main agent vs subagents (by type) vs side calls, per agent tool. */
function tokensPanel(segs: readonly Segment[]): Html {
  return html`<section class="panel" data-panel="tokens"><h2>Tokens: main agent, subagents, side calls</h2>
    <table class="splits"><thead><tr><th>Category</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read</th><th class="num">Cache write</th><th class="num">Cost</th></tr></thead><tbody>
      ${segs.length === 0 ? emptyRow(6, "No agent activity in this window.") : null}
      ${segs.map((s) => {
        const c = s.insights.cost_split;
        return html`<tr class="segment"><th colspan="6">${s.label}</th></tr>
          ${splitRow("Main agent", "", c.main, `${s.key}:main`)}
          ${splitRow("Subagents", "", c.subagent, `${s.key}:subagent`)}
          ${s.insights.subagents.tokens_by_type.map((t) => splitRow(t.type, "sub", t, `${s.key}:subagent:${t.type}`))}
          ${splitRow("Side calls", "", c.side, `${s.key}:side`)}`;
      })}
    </tbody></table>
    <p class="muted">Side calls: summaries, web fetch, compaction and other non-agent queries. Codex reports no subagent split.</p></section>`;
}

function toolTable(kind: "tool" | "skill", segs: readonly { label: string; key: string; rows: readonly ToolRow[] }[], emptyText: string): Html {
  const head = html`<thead><tr><th>${kind === "tool" ? "Tool" : "Skill"}</th><th class="num">Calls</th><th class="num">Success</th><th class="num">Failure rate</th><th class="num">Rejections</th><th class="num">Total time</th><th class="num">p50</th><th class="num">p90</th><th class="num">Mean input</th><th class="num">Mean result</th></tr></thead>`;
  const any = segs.some((s) => s.rows.length > 0);
  return html`<table class="tools" data-table="${kind}">${head}<tbody>
    ${any ? null : emptyRow(10, emptyText)}
    ${segs.map((s) =>
      s.rows.length === 0
        ? null
        : html`<tr class="segment"><th colspan="10">${s.label}</th></tr>${s.rows.map(
            (r) =>
              html`<tr data-${kind}="${s.key}:${r.name}"><td>${r.name}</td><td class="num">${formatCount(r.calls)}</td><td class="num">${formatPct(r.failure_rate === null ? null : 1 - r.failure_rate)}</td><td class="num">${formatPct(r.failure_rate)}</td><td class="num">${formatCount(r.rejections)}</td><td class="num">${formatDuration(r.total_ms)}</td><td class="num">${ms(r.p50_ms)}</td><td class="num">${ms(r.p90_ms)}</td><td class="num">${bytesOrDash(r.mean_input_bytes)}</td><td class="num">${bytesOrDash(r.mean_result_bytes)}</td></tr>`,
          )}`,
    )}
  </tbody></table>`;
}

function toolsPanel(segs: readonly Segment[]): Html {
  return html`<section class="panel" data-panel="tools"><h2>Tools</h2>
    ${toolTable("tool", segs.map((s) => ({ label: s.label, key: s.key, rows: s.insights.tools })), "No tool calls in this window.")}
    <p class="muted">By total time, at most 25 per agent. MCP tools show as <code>mcp__server__tool</code> when the record names them (OTEL_LOG_TOOL_DETAILS=1), else <code>mcp_tool</code>. Sizes are Claude Code's; Codex reports none.</p></section>`;
}

function skillsPanel(segs: readonly Segment[]): Html {
  return html`<section class="panel" data-panel="skills"><h2>Skills</h2>
    ${toolTable("skill", segs.filter((s) => s.key === "claude-code").map((s) => ({ label: s.label, key: s.key, rows: s.insights.skills })), "No skill use recorded yet.")}
    <p class="muted">Claude Code Skill tool calls by skill name (needs OTEL_LOG_TOOL_DETAILS=1; without it they show as <code>(unknown)</code>). Codex telemetry does not identify skill use.</p></section>`;
}

/** The dashboard panels for the screen's window. */
export function renderDashboard(out: AgentInsightsOutput): Html {
  const segs = segmentsOf(out);
  return html`<div class="dashboard">${cachePanel(out.overall.insights, segs)}${tokensPanel(segs)}</div>${toolsPanel(segs)}${skillsPanel(segs)}`;
}
