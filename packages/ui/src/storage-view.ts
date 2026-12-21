/**
 * Agent telemetry storage and the one-off purge on the Coding Sessions screen. Figures come from
 * the storage accounting (GET /api/storage); the purge previews first (POST
 * /api/telemetry/purge/preview), then deletes only on an explicit confirm.
 */
import type { AgentPurgePreview, StoragePanel } from "@devstation/contracts";
import { formatBytes, formatCount, formatTime } from "./format.ts";
import { html, type Html } from "./html.ts";

/** The purge form's state: what was typed, the preview awaiting confirmation, a validation error. */
export interface PurgeState {
  days: string;
  tool: "" | "claude-code" | "codex";
  preview: AgentPurgePreview | null;
  error: string | null;
}

export const EMPTY_PURGE: PurgeState = { days: "", tool: "", preview: null, error: null };

function size(n: number, figure = ""): Html {
  return html`<span class="bytes" data-figure="${figure}" data-bytes="${n}" title="${formatCount(n)} bytes">${formatBytes(n)}</span>`;
}

function perDay(n: number | null): string {
  if (n === null) return "– (needs two days of snapshots)";
  return `${n < 0 ? "−" : "+"}${formatBytes(Math.abs(n))}/day`;
}

/** Per area (key path before its date), largest first: shared by the retention and purge previews. */
export function areasTable(areas: AgentPurgePreview["areas"], emptyText: string): Html {
  return html`<table><thead><tr><th>Area</th><th class="num">Objects</th><th class="num">Size</th></tr></thead><tbody>
    ${areas.length === 0 ? html`<tr><td colspan="3" class="empty">${emptyText}</td></tr>` : null}
    ${areas.map((a) => html`<tr data-preview-area="${a.area}"><td><code>${a.area}</code></td><td class="num">${formatCount(a.objects)}</td><td class="num">${size(a.bytes)}</td></tr>`)}
  </tbody></table>`;
}

function storageTable(s: StoragePanel): Html {
  const a = s.agent;
  return html`<table class="storage" data-agent-storage><thead><tr><th>Agent / signal</th><th class="num">Objects</th><th class="num">Size</th><th>Oldest</th><th class="num">Growth</th></tr></thead><tbody>
    ${a.by_tool.length === 0 ? html`<tr><td colspan="5" class="empty">No agent telemetry stored.</td></tr>` : null}
    ${a.by_tool.map(
      (t) => html`<tr class="segment" data-storage-tool="${t.tool}"><th>${t.tool}</th><td class="num">${formatCount(t.objects)}</td><td class="num">${size(t.bytes, `agent:${t.tool}`)}</td><td>${t.oldest_day ?? "–"}</td><td class="num">${perDay(t.growth_bytes_per_day)}</td></tr>
        ${t.by_signal.map((x) => html`<tr class="sub" data-storage-signal="${t.tool}:${x.signal}"><td>${x.signal}</td><td class="num">${formatCount(x.objects)}</td><td class="num">${size(x.bytes, `agent:${t.tool}:${x.signal}`)}</td><td></td><td></td></tr>`)}`,
    )}
    <tr class="total"><th>All agents</th><td class="num">${formatCount(a.objects)}</td><td class="num">${size(a.bytes, "agent")}</td><td>${a.oldest_day ?? "–"}</td><td class="num">${perDay(a.growth_bytes_per_day)}</td></tr>
  </tbody></table>`;
}

function purgeForm(p: PurgeState): Html {
  const opt = (v: PurgeState["tool"], label: string) => html`<option value="${v}" ${p.tool === v ? "selected" : ""}>${label}</option>`;
  return html`<form class="purge" data-purge-form>
    <label>Delete agent telemetry older than <input type="number" name="older_than_days" min="1" step="1" required value="${p.days}"> days</label>
    <label>for <select name="tool">${opt("", "all agents")}${opt("claude-code", "Claude Code")}${opt("codex", "Codex")}</select></label>
    <button type="submit">Preview</button>
    ${p.error === null ? null : html`<span class="err" data-purge-error>${p.error}</span>`}
  </form>`;
}

function purgeConfirm(v: AgentPurgePreview): Html {
  const what = `${formatCount(v.total.objects)} objects (${formatBytes(v.total.bytes)})`;
  return html`<div class="confirm" data-purge-preview data-preview-objects="${v.total.objects}">
    <p>Listed ${formatTime(v.listed_at)}: <strong>${what}</strong> of ${v.tool ?? "agent"} telemetry dated before ${v.keep_from} would be deleted. Sessions and spend are then rebuilt from what is left; a session that started earlier keeps only its newer records.</p>
    ${areasTable(v.areas, `Nothing is older than ${v.older_than_days} days.`)}
    <div class="actions">
      ${v.total.objects === 0 ? null : html`<button type="button" class="danger" data-action="confirm-purge">Delete ${what}</button>`}
      <button type="button" data-action="cancel-purge">Cancel</button>
    </div>
  </div>`;
}

export function renderAgentStorage(s: StoragePanel, purge: PurgeState): Html {
  return html`<section class="panel" data-panel="storage"><h2>Agent telemetry storage</h2>
    <p class="muted">${s.taken_at === null ? "Not accounted yet." : `As of ${formatTime(s.taken_at)}.`} Oldest is the earliest day partition the collector wrote; growth is the net change per day across the daily snapshots (retention and purges count).</p>
    ${storageTable(s)}
    <h3>Delete old agent telemetry</h3>
    <p class="muted">One-off; retention settings stay as they are. Preview first, then confirm.</p>
    ${purgeForm(purge)}
    ${purge.preview === null ? null : purgeConfirm(purge.preview)}
  </section>`;
}
