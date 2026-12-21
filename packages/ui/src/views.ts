/**
 * Pure render functions: data in, escaped markup out. `data-*` attributes carry exact values
 * (bytes, ports, times) so tests can compare the page against the API without parsing text.
 */
import type {
  Notification,
  Overview,
  RequestListItem,
  ServiceCheck,
  SessionListItem,
  TimelineEntry,
  TokenSpendOutput,
  Warning,
  WorktreeRow,
} from "@devstation/contracts";
import { UI_PATHS } from "@devstation/contracts";
import { formatAge, formatBytes, formatCount, formatDuration, formatTime, formatUsd } from "./format.ts";
import { html, raw, type Html } from "./html.ts";
import { NAV, type UiRoute } from "./routes.ts";
import type { ScreenData } from "./screens.ts";

// ---------------------------------------------------------------- layout

export function renderNav(route: UiRoute): Html {
  return html`<ul>${NAV.map((n) => html`<li><a href="${n.path}" class="${n.screens.includes(route.screen) ? "current" : ""}">${n.label}</a></li>`)}</ul>`;
}

export type Connection = "connecting" | "open" | "lost";

/** Pipeline failures and a lost event stream, shown on every screen. */
export function renderBanner(checks: readonly ServiceCheck[], connection: Connection): Html {
  const failed = checks.filter((c) => !c.ok);
  return html`${failed.map(
    (c) => html`<div class="banner error" data-banner="check" data-check="${c.name}">${checkLabel(c.name)} is down${c.detail === null ? "" : `: ${c.detail}`} (checked ${formatTime(c.checked_at)})</div>`,
  )}${connection === "lost" ? html`<div class="banner warning" data-banner="connection">Lost the event stream from the daemon; retrying.</div>` : null}`;
}

export function renderToasts(items: readonly Notification[]): Html {
  return html`${items.map(
    (n) => html`<div class="toast ${n.level}" data-notification="${n.id}">
      <strong>${n.title}</strong> <span>${n.body}</span>
      ${n.link === null ? null : html`<a href="${n.link}" data-toast-link>Open</a>`}
      <button type="button" data-dismiss="${n.id}" aria-label="Dismiss">×</button>
    </div>`,
  )}`;
}

function checkLabel(name: ServiceCheck["name"]): string {
  return { collector: "Collector", store: "Store", postgres: "Postgres", queue: "Queue (ElasticMQ)", daemon: "Daemon" }[name];
}

function warnings(ws: readonly Warning[]): Html {
  if (ws.length === 0) return html``;
  return html`<ul class="warnings">${ws.map(
    (w) => html`<li class="${w.level}" data-warning="${w.code}">${w.link === null ? w.message : html`<a href="${w.link}">${w.message}</a>`}</li>`,
  )}</ul>`;
}

function bytes(n: number | null, figure?: string): Html {
  return html`<span class="bytes" data-figure="${figure ?? ""}" data-bytes="${n ?? ""}" title="${n === null ? "unknown" : `${formatCount(n)} bytes`}">${formatBytes(n)}</span>`;
}

function time(iso: string | null, now: Date, attr = "data-time"): Html {
  return html`<time ${raw(attr)}="${iso ?? ""}" datetime="${iso ?? ""}" title="${formatTime(iso)}">${formatAge(iso, now)}</time>`;
}

function empty(cols: number, text: string): Html {
  return html`<tr><td colspan="${cols}" class="empty">${text}</td></tr>`;
}

// ---------------------------------------------------------------- overview

function sparkline(values: readonly number[]): Html {
  if (values.length < 2) return html``;
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(1)},${(22 - (v / max) * 20).toFixed(1)}`).join(" ");
  return raw(`<svg class="spark" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}"/></svg>`);
}

function storagePanel(s: Overview["storage"], now: Date): Html {
  const other = s.total_bytes - s.agent.bytes - s.app.bytes - s.index.bytes;
  return html`<section class="panel" id="storage">
    <h2>Storage</h2>
    <p class="total">Bucket total ${bytes(s.total_bytes, "total")}, measured ${time(s.taken_at, now)}</p>
    <table>
      <thead><tr><th>Segment</th><th class="num">Logs</th><th class="num">Objects</th><th class="num">Database</th><th>30 days</th></tr></thead>
      <tbody>
        <tr class="segment"><th>Agent logs</th><td class="num">${bytes(s.agent.bytes, "agent")}</td><td class="num">${formatCount(s.agent.objects)}</td><td></td><td>${sparkline(s.trend.map((t) => t.agent_bytes))}</td></tr>
        ${s.agent.by_tool.map((t) => html`<tr class="sub" data-tool="${t.tool}"><td>${t.tool}</td><td class="num">${bytes(t.bytes, `agent:${t.tool}`)}</td><td class="num">${formatCount(t.objects)}</td><td></td><td></td></tr>`)}
        <tr class="segment"><th>App logs</th><td class="num">${bytes(s.app.bytes, "app")}</td><td class="num">${formatCount(s.app.objects)}</td><td></td><td>${sparkline(s.trend.map((t) => t.app_bytes))}</td></tr>
        ${s.app.by_worktree.map(
          (w) => html`<tr class="sub" data-app-worktree="${w.worktree}"><td>${w.worktree === "_unassigned" ? html`<em>_unassigned</em>` : html`<a href="${UI_PATHS.worktree(w.worktree)}">${w.worktree}</a>`}</td><td class="num">${bytes(w.bytes, `app:${w.worktree}`)}</td><td class="num">${formatCount(w.objects)}</td><td class="num">${bytes(w.database_bytes)}</td><td></td></tr>`,
        )}
        <tr class="segment"><th>Index</th><td class="num">${bytes(s.index.bytes, "index")}</td><td class="num">${formatCount(s.index.objects)}</td><td></td><td>${sparkline(s.trend.map((t) => t.index_bytes))}</td></tr>
        ${other > 0 ? html`<tr class="segment"><th>Other</th><td class="num">${bytes(other, "other")}</td><td></td><td></td><td></td></tr>` : null}
      </tbody>
    </table>
    ${warnings(s.warnings)}
  </section>`;
}

function statusCell(r: WorktreeRow): Html {
  const left = r.status === "idle" && r.reap_in_seconds !== null ? html` <span class="muted">reaped in ${formatDuration(r.reap_in_seconds * 1000)}</span>` : null;
  return html`<span class="status ${r.status}">${r.status}</span>${left}`;
}

function prText(r: WorktreeRow): string {
  return r.pr === null ? "no PR" : `PR #${r.pr.number} ${r.pr.state}`;
}

export function worktreeStack(rows: readonly WorktreeRow[], now: Date): Html {
  return html`<section class="panel" id="worktrees">
    <h2>Worktrees</h2>
    <table class="stack">
      <thead><tr><th>Worktree</th><th>Status</th><th>Services</th><th>Last log</th><th class="num">Requests / errors (1 h)</th><th>Agent</th><th class="num">Storage (logs / db)</th></tr></thead>
      <tbody>
        ${rows.length === 0 ? empty(7, "No worktrees registered.") : null}
        ${rows.map(
          (r) => html`<tr data-worktree="${r.id}" class="${r.status}${r.warnings.length > 0 ? " warn" : ""}">
            <td><a href="${UI_PATHS.worktree(r.id)}">${r.id}</a><div class="muted">${r.branch} · ${prText(r)}${r.is_primary ? " · primary" : ""}</div>${warnings(r.warnings)}</td>
            <td>${statusCell(r)}</td>
            <td>${r.services.map(
              (s) => html`<span class="svc ${s.listening ? (s.foreign_listener ? "foreign" : "up") : "down"}" data-service="${s.name}" data-port="${s.port}" title="${s.name} on ${s.port}: ${s.listening ? (s.foreign_listener ? "held by a process outside the worktree" : "listening") : "not listening"}">${s.name} :${s.port}</span> `,
            )}</td>
            <td>${time(r.last_log_at, now, "data-last-log")}</td>
            <td class="num">${formatCount(r.requests_last_hour)} / <span class="${r.errors_last_hour > 0 ? "err" : ""}">${formatCount(r.errors_last_hour)}</span></td>
            <td>${r.agent.active ? html`<span class="agent">${r.agent.tool ?? "agent"}</span>` : html`<span class="muted">none</span>`}</td>
            <td class="num">${bytes(r.storage.app_log_bytes)} / ${bytes(r.storage.database_bytes)}</td>
          </tr>`,
        )}
      </tbody>
    </table>
  </section>`;
}

function pipelinePanel(p: Overview["pipeline"], now: Date): Html {
  const orphans = p.orphans.databases.length + p.orphans.build_databases.length + p.orphans.port_blocks.length + p.orphans.prefixes.length;
  return html`<section class="panel" id="pipeline">
    <h2>Pipeline health</h2>
    <ul class="checks">${p.checks.map(
      (c) => html`<li data-check="${c.name}" data-ok="${String(c.ok)}" class="${c.ok ? "ok" : "fail"}">${checkLabel(c.name)}: ${c.ok ? "healthy" : `down${c.detail === null ? "" : ` (${c.detail})`}`} <span class="muted">${time(c.checked_at, now)}</span></li>`,
    )}</ul>
    <table>
      <tbody>
        ${p.last_record.map((r) => html`<tr><th>Last record, ${r.source}</th><td>${time(r.at, now)}</td></tr>`)}
        <tr><th>Export failures / queue depth</th><td>${p.collector === null ? "unknown" : `${formatCount(p.collector.export_failures)} / ${formatCount(p.collector.queue_depth)}`}</td></tr>
        <tr><th>Unassigned telemetry</th><td>${bytes(p.unassigned_bytes, "unassigned")}</td></tr>
        <tr><th>Indexer lag</th><td>${p.indexer.lag_seconds === null ? "unknown" : formatDuration(p.indexer.lag_seconds * 1000)}</td></tr>
        <tr><th>Reaper (${p.reaper.mode.replace("_", " ")})</th><td>${p.reaper.last_ok === false ? html`<span class="err">failed</span> ` : null}${time(p.reaper.last_run_at, now)}</td></tr>
        <tr><th>Orphans</th><td>${formatCount(orphans)}</td></tr>
        <tr><th>Disk free</th><td>${bytes(p.disk_free_bytes)}</td></tr>
      </tbody>
    </table>
    ${warnings(p.warnings)}
  </section>`;
}

export function renderOverview(o: Overview, now: Date): Html {
  return html`<h1 data-screen-title>Overview</h1><div class="overview">${storagePanel(o.storage, now)}${pipelinePanel(o.pipeline, now)}${worktreeStack(o.worktrees, now)}</div>`;
}

// ---------------------------------------------------------------- tables shared by screens

function tokens(t: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }): string {
  return `${formatCount(t.input_tokens)} in · ${formatCount(t.output_tokens)} out · ${formatCount(t.cache_read_tokens + t.cache_write_tokens)} cache`;
}

function sessionsTable(items: readonly SessionListItem[], now: Date): Html {
  return html`<table class="sessions">
    <thead><tr><th>Session</th><th>Tool</th><th>Worktree</th><th>Started</th><th class="num">Duration</th><th>Tokens</th><th class="num">Cost</th></tr></thead>
    <tbody>${items.length === 0 ? empty(7, "No sessions in this window.") : null}${items.map(
      (s) => html`<tr data-session="${s.session_id}">
        <td><a href="${UI_PATHS.session(s.session_id)}">${s.session_id}</a>${s.error_count > 0 ? html` <span class="err">${s.error_count} errors</span>` : null}</td>
        <td>${s.tool}</td>
        <td>${s.worktree === null ? html`<span class="muted">none</span>` : html`<a href="${UI_PATHS.worktree(s.worktree)}">${s.worktree}</a>`}</td>
        <td>${time(s.started_at, now)}</td>
        <td class="num">${formatDuration(s.duration_ms)}</td>
        <td>${tokens(s.totals)}</td>
        <td class="num">${formatUsd(s.totals.cost_usd)}</td>
      </tr>`,
    )}</tbody>
  </table>`;
}

function requestsTable(items: readonly RequestListItem[], now: Date): Html {
  return html`<table class="requests">
    <thead><tr><th>When</th><th>Worktree / service</th><th>Unit</th><th class="num">Status</th><th class="num">Duration</th><th>Error</th></tr></thead>
    <tbody>${items.length === 0 ? empty(6, "No requests or jobs in this window.") : null}${items.map(
      (r) => html`<tr data-trace="${r.trace_id ?? ""}" class="${r.outcome}">
        <td>${time(r.at, now)}</td>
        <td><a href="${UI_PATHS.worktree(r.worktree)}">${r.worktree}</a> / ${r.service}</td>
        <td>${r.trace_id === null ? r.unit_name : html`<a href="${UI_PATHS.trace(r.trace_id)}">${r.method === null ? "" : `${r.method} `}${r.unit_name}</a>`} <span class="muted">${r.unit_kind}</span></td>
        <td class="num">${r.status_code ?? r.outcome}</td>
        <td class="num">${formatDuration(r.duration_ms)}</td>
        <td>${r.error_type === null ? null : html`<span class="err">${r.error_type}</span> ${r.error_message ?? ""}`}</td>
      </tr>`,
    )}</tbody>
  </table>`;
}

function timelineTable(entries: readonly TimelineEntry[]): Html {
  return html`<table class="timeline">
    <thead><tr><th>Time</th><th>Step</th><th>Detail</th><th class="num">Duration</th></tr></thead>
    <tbody>${entries.length === 0 ? empty(4, "No entries.") : null}${entries.map(
      (e) => html`<tr data-entry="${e.type}" class="${e.success === false ? "error" : ""}">
        <td>${formatTime(e.at)}</td>
        <td>${e.type.replace("_", " ")} <span class="muted">${e.name}</span></td>
        <td>${e.model === null ? null : html`<span class="tag">${e.model}</span> `}${e.tool_name === null ? null : html`<span class="tag">${e.tool_name}</span> `}${e.tokens === null ? null : html`<span class="muted">${tokens(e.tokens)}</span> `}${e.text === null ? null : html`<pre>${e.text}</pre>`}</td>
        <td class="num">${e.duration_ms === null ? "" : formatDuration(e.duration_ms)}</td>
      </tr>`,
    )}</tbody>
  </table>`;
}

function spendTable(title: string, out: TokenSpendOutput, keyLink?: (key: string) => string | null): Html {
  return html`<section class="panel" data-spend="${out.group_by}">
    <h2>${title}</h2>
    <table>
      <thead><tr><th>${out.group_by}</th><th class="num">Sessions</th><th class="num">Requests</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache read / write</th><th class="num">Cost</th></tr></thead>
      <tbody>${out.rows.length === 0 ? empty(7, "No spend in this window.") : null}${out.rows.map((r) => {
        const link = keyLink?.(r.key) ?? null;
        return html`<tr data-key="${r.key}"><td>${link === null ? r.key : html`<a href="${link}">${r.key}</a>`}</td><td class="num">${formatCount(r.sessions)}</td><td class="num">${formatCount(r.requests)}</td><td class="num">${formatCount(r.input_tokens)}</td><td class="num">${formatCount(r.output_tokens)}</td><td class="num">${formatCount(r.cache_read_tokens)} / ${formatCount(r.cache_write_tokens)}</td><td class="num" title="${r.cost_source}">${formatUsd(r.cost_usd)}${r.cost_source === "unknown" ? "?" : ""}</td></tr>`;
      })}</tbody>
      <tfoot><tr><th>Total</th><td></td><td class="num">${formatCount(out.totals.requests)}</td><td class="num">${formatCount(out.totals.input_tokens)}</td><td class="num">${formatCount(out.totals.output_tokens)}</td><td class="num">${formatCount(out.totals.cache_read_tokens)} / ${formatCount(out.totals.cache_write_tokens)}</td><td class="num" data-total-cost="${out.totals.cost_usd}">${formatUsd(out.totals.cost_usd)}</td></tr></tfoot>
    </table>
  </section>`;
}

/** JSON.stringify replacer: hides credentials when the config is shown on screen. */
export function redactSecrets(key: string, value: unknown): unknown {
  return /secret|password/i.test(key) && typeof value === "string" ? "••••" : value;
}

function dl(rows: readonly [string, Html | string | number | null][]): Html {
  return html`<dl>${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v ?? "–"}</dd>`)}</dl>`;
}

// ---------------------------------------------------------------- screens

export function renderScreen(d: ScreenData, now: Date, notice: string | null = null): Html {
  const note = notice === null ? null : html`<p class="notice" data-notice>${notice}</p>`;
  switch (d.screen) {
    case "overview":
      return renderOverview(d.overview, now);
    case "worktree": {
      const { entry: e, row: r, decision, env_file: env, database: db } = d.detail;
      const keptUntil = e.keep_until !== null && new Date(e.keep_until) > now ? e.keep_until : null;
      return html`<h1 data-screen-title>Worktree ${e.id}</h1>
        ${note}
        <div class="actions">
          <button type="button" data-action="keep" data-id="${e.id}">Keep 24 h</button>
          ${keptUntil === null ? null : html`<button type="button" data-action="unkeep" data-id="${e.id}">Clear keep</button>`}
          <button type="button" data-action="reap-preview" data-id="${e.id}" ${e.is_primary ? raw("disabled") : ""}>Reap (dry run)</button>
          ${decision?.decision === "reap" ? html`<button type="button" class="danger" data-action="reap" data-id="${e.id}">Reap now</button>` : null}
        </div>
        <div class="grid">
          <section class="panel">
            <h2>Worktree</h2>
            ${dl([
              ["Status", statusCell(r)],
              ["Repo / branch", `${e.repo} / ${e.branch}`],
              ["Pull request", prText(r)],
              ["Path", html`<code>${e.path}</code>`],
              ["Ports", e.port_base === null ? "freed" : `${e.port_base}–${e.port_base + 9}`],
              ["Kept until", keptUntil],
              ["Flags", e.flags.join(", ") || null],
              ["Last activity", time(e.last_activity_at, now)],
            ])}
            ${warnings(r.warnings)}
          </section>
          <section class="panel">
            <h2>Services</h2>
            <table><thead><tr><th>Service</th><th class="num">Port</th><th>Listening</th><th>Last telemetry</th></tr></thead><tbody>
              ${r.services.map((s) => html`<tr data-service="${s.name}"><td>${s.name}</td><td class="num" data-port="${s.port}">${s.port}</td><td>${s.listening ? (s.foreign_listener ? "foreign process" : "yes") : "no"}</td><td>${time(s.last_telemetry_at, now)}</td></tr>`)}
            </tbody></table>
            ${dl([
              ["Database", html`<code>${db.name}</code> ${db.exists ? bytes(db.bytes) : html`<span class="err">missing</span>`}`],
              ["Env file", html`<code>${env.path}</code> ${env.present ? (env.matches_registry ? "matches the registry" : html`<span class="err">differs from the registry</span>`) : html`<span class="err">missing</span>`}`],
              ["App logs", bytes(r.storage.app_log_bytes)],
              ["Last log", time(r.last_log_at, now, "data-last-log")],
            ])}
          </section>
          <section class="panel">
            <h2>Reaper</h2>
            ${decision === null
              ? html`<p class="muted">No decision yet.</p>`
              : dl([
                  ["Decision", html`<span data-decision="${decision.decision}">${decision.decision}</span>`],
                  ["Why", decision.explanation],
                  ["Idle", formatDuration(decision.facts.idle_hours * 3_600_000)],
                  ["Clean / pushed", `${decision.facts.clean ? "clean" : "dirty"} / ${decision.facts.pushed ? "pushed" : "unpushed"}`],
                ])}
          </section>
        </div>
        <section class="panel"><h2>Recent requests and errors</h2>${requestsTable(d.requests, now)}</section>
        <section class="panel"><h2>Agent sessions</h2>${sessionsTable(d.sessions, now)}</section>`;
    }
    case "sessions":
      return html`<h1 data-screen-title>Sessions</h1><p class="muted">Agent sessions from the last 7 days.</p>${sessionsTable(d.items, now)}`;
    case "session": {
      const s = d.summary;
      return html`<h1 data-screen-title>Session ${d.id}</h1>
        ${s === null
          ? html`<p class="muted">No summary for this session.</p>`
          : html`<section class="panel">${dl([
              ["Tool", s.tool],
              ["Worktree", s.worktree === null ? null : html`<a href="${UI_PATHS.worktree(s.worktree)}">${s.worktree}</a>`],
              ["Started", formatTime(s.started_at)],
              ["Duration", formatDuration(new Date(s.last_seen_at).getTime() - new Date(s.started_at).getTime())],
              ["Prompts / tool calls / errors", `${s.prompt_count} / ${s.tool_call_count} / ${s.error_count}`],
              ["Tokens", tokens(s.totals)],
              ["Cost", formatUsd(s.totals.cost_usd)],
              ["Models", Object.keys(s.by_model).join(", ")],
            ])}</section>`}
        <section class="panel"><h2>Timeline</h2>${timelineTable(d.timeline)}</section>`;
    }
    case "appLogs":
      return html`<h1 data-screen-title>App logs</h1><p class="muted">Requests and jobs from the last 24 hours, by worktree and service.</p>${requestsTable(d.items, now)}`;
    case "trace":
      return html`<h1 data-screen-title>Trace ${d.id}</h1>
        <section class="panel"><h2>Canonical lines</h2>${requestsTable(d.canonical, now)}</section>
        <section class="panel"><h2>Spans</h2><table><thead><tr><th>Span</th><th>Service</th><th>Start</th><th class="num">Duration</th><th>Status</th></tr></thead><tbody>
          ${d.spans.length === 0 ? empty(5, "No spans.") : null}
          ${d.spans.map((s) => html`<tr data-span="${s.span_id}" class="${s.status}"><td>${s.parent_span_id === null ? null : html`<span class="muted">↳ </span>`}${s.name}</td><td>${s.service}</td><td>${formatTime(s.start)}</td><td class="num">${formatDuration(s.duration_ms)}</td><td>${s.status}</td></tr>`)}
        </tbody></table></section>
        <section class="panel"><h2>Log lines</h2>${timelineTable(d.timeline)}</section>`;
    case "spend":
      return html`<h1 data-screen-title>Spend</h1><p class="muted">Tokens and cost since ${formatTime(d.from)}.</p>
        ${spendTable("By day", d.byDay)}
        ${spendTable("By tool", d.byTool)}
        ${spendTable("By model", d.byModel)}
        ${spendTable("By worktree", d.byWorktree, (k) => (k === "(none)" ? null : UI_PATHS.worktree(k)))}`;
    case "system": {
      const i = d.info;
      return html`<h1 data-screen-title>System</h1>
        <section class="panel">${dl([
          ["Version", i.version],
          ["State directory", html`<code>${i.state_dir}</code>`],
        ])}</section>
        <section class="panel"><h2>Pinned versions</h2><table><tbody>${Object.entries(i.images).map(([k, v]) => html`<tr data-image="${k}"><th>${k}</th><td><code>${v}</code></td></tr>`)}</tbody></table></section>
        <section class="panel"><h2>Reaper log</h2><table><thead><tr><th>When</th><th>Mode</th><th>Action</th><th>Worktree</th><th>Reason</th><th>Error</th></tr></thead><tbody>
          ${i.reaper_log.length === 0 ? empty(6, "No reaper runs yet.") : null}
          ${i.reaper_log.map((e) => html`<tr data-reaper-entry><td>${formatTime(e.at)}</td><td>${e.mode}</td><td>${e.action}</td><td>${e.worktree ?? ""}</td><td>${e.reason ?? ""}</td><td>${e.error ?? ""}</td></tr>`)}
        </tbody></table></section>
        <section class="panel"><h2>Audit trail</h2><table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>OK</th></tr></thead><tbody>
          ${i.audit.length === 0 ? empty(5, "No audited calls yet.") : null}
          ${i.audit.map((e) => html`<tr data-audit-entry><td>${formatTime(e.at)}</td><td>${e.actor}</td><td>${e.action}</td><td>${e.target ?? ""}</td><td>${e.ok ? "yes" : html`<span class="err">no</span>`}</td></tr>`)}
        </tbody></table></section>
        <section class="panel"><h2>Config</h2><pre class="config">${JSON.stringify(i.config, redactSecrets, 2)}</pre></section>`;
    }
    case "review":
      return html`<h1 data-screen-title>Review</h1><p class="muted">Reserved for the eval station.</p>`;
    case "not_found":
      return html`<h1 data-screen-title>Not found</h1><p>No screen at <code>${d.path}</code>. <a href="${UI_PATHS.overview}">Back to the overview</a>.</p>`;
  }
}

export function renderError(message: string): Html {
  return html`<h1 data-screen-title>Something went wrong</h1><p class="error" data-error>${message}</p>`;
}
