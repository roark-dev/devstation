/**
 * Agent telemetry storage and the one-off purge on the Coding Sessions screen. The one figure, total
 * agent telemetry stored, comes from the storage accounting (GET /api/storage) and ignores the
 * screen's filters; the purge previews first (POST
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

/** Per area (key path before its date), largest first: shared by the retention and purge previews. */
export function areasTable(areas: AgentPurgePreview["areas"], emptyText: string): Html {
  return html`<table><thead><tr><th>Area</th><th class="num">Objects</th><th class="num">Size</th></tr></thead><tbody>
    ${areas.length === 0 ? html`<tr><td colspan="3" class="empty">${emptyText}</td></tr>` : null}
    ${areas.map((a) => html`<tr data-preview-area="${a.area}"><td><code>${a.area}</code></td><td class="num">${formatCount(a.objects)}</td><td class="num">${size(a.bytes)}</td></tr>`)}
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
    <div class="stat" data-agent-storage><div class="stat-value">${size(s.agent.bytes, "agent")}</div><div class="muted">${s.taken_at === null ? "Not accounted yet." : `As of ${formatTime(s.taken_at)}.`} All agent telemetry in the bucket, whatever the filters above.</div></div>
    <h3>Delete old agent telemetry</h3>
    <p class="muted">One-off; retention settings stay as they are. Preview first, then confirm.</p>
    ${purgeForm(purge)}
    ${purge.preview === null ? null : purgeConfirm(purge.preview)}
  </section>`;
}
