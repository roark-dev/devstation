import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { SETTING_PATHS, UI_PATHS, defaultConfig, type ConfigView } from "@devstation/contracts";
import { createApiClient, type ApiClient } from "../src/api.ts";
import { createMock, EXAMPLE_NOW, type Mock } from "../src/mock/data.ts";
import { parseUiPath } from "../src/routes.ts";
import { EMPTY_DRAFT, draftSet, loadScreen, POLL_MS, purgeInput, refreshDue, SESSIONS_REFRESH_MS, runPurge, runWorktreeAction, saveSettings, type ScreenData } from "../src/screens.ts";
import { renderDashboard } from "../src/dashboard.ts";
import { renderBanner, renderScreen, renderToasts } from "../src/views.ts";

const NOW = new Date(EXAMPLE_NOW);

/** An API client wired straight to the mock's dispatcher: no sockets. */
function inProcess(mock: Mock): ApiClient {
  return createApiClient(async (url, init) => {
    const r = await mock.handle(init.method, new URL(url, "http://mock").pathname, init.body ?? "");
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }, "");
}

function attr(markup: string, name: string): string[] {
  return [...markup.matchAll(new RegExp(`${name}="([^"]*)"`, "g"))].map((m) => m[1] ?? "");
}

async function sum(mock: Mock, prefix: string): Promise<number> {
  return (await mock.store.list(prefix)).reduce((n, o) => n + o.size, 0);
}

const PAGES = [
  UI_PATHS.overview,
  UI_PATHS.worktree("fixture-main-e205"),
  UI_PATHS.worktree("fixture-feat-x-1a2b"),
  UI_PATHS.sessions,
  UI_PATHS.session("e6a551c0-feac-4778-9ffa-e98f64eec6c2"),
  UI_PATHS.appLogs,
  UI_PATHS.trace("98f17c43a2a2efe1080f4be8f7c34381"),
  UI_PATHS.spend,
  UI_PATHS.settings,
  UI_PATHS.review,
];

describe("screens on mock data (logic level)", () => {
  it("every screen loads through the contract routes and renders", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    for (const p of PAGES) {
      const data = await loadScreen(api, parseUiPath(p), NOW);
      const out = renderScreen(data, NOW).value;
      expect(out, p).toContain("data-screen-title");
      expect(out, p).not.toContain("data-error");
    }
  });

  it("the overview shows storage figures equal to direct sums of object sizes per prefix", async () => {
    const mock = await createMock({ now: NOW });
    const out = renderScreen(await loadScreen(inProcess(mock), { screen: "overview" }, NOW), NOW).value;
    const figure = (name: string): number => {
      const m = new RegExp(`data-figure="${name}" data-bytes="(\\d+)"`).exec(out);
      if (m === null) throw new Error(`no figure ${name}`);
      return Number(m[1]);
    };
    expect(figure("agent")).toBe(await sum(mock, "agent/"));
    expect(figure("app")).toBe(await sum(mock, "app/"));
    expect(figure("index")).toBe(await sum(mock, "index/"));
    expect(figure("agent:claude-code")).toBe(await sum(mock, "agent/claude-code/"));
    expect(figure("agent:codex")).toBe(await sum(mock, "agent/codex/"));
    expect(figure("app:fixture-main-e205")).toBe(await sum(mock, "app/fixture-main-e205/"));
    expect(figure("app:_unassigned")).toBe(await sum(mock, "app/_unassigned/"));
  });

  it("the worktree stack lists every worktree with its ports and last log time", async () => {
    const mock = await createMock({ now: NOW });
    const o = await mock.overview();
    const out = renderScreen({ screen: "overview", overview: o }, NOW).value;
    expect(attr(out, "data-worktree")).toEqual(o.worktrees.map((r) => r.id));
    for (const r of o.worktrees) {
      const rowStart = out.indexOf(`data-worktree="${r.id}"`);
      const rowEnd = out.indexOf("</tr>", rowStart);
      const rowHtml = out.slice(rowStart, rowEnd);
      expect(attr(rowHtml, "data-port")).toEqual(r.services.map((s) => String(s.port)));
      expect(attr(rowHtml, "data-last-log")).toEqual([r.last_log_at ?? ""]);
    }
  });

  it("worktree actions go through the keep and remove routes", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    expect(await runWorktreeAction(api, "keep", "fixture-main-e205")).toMatch(/^Kept until /);
    expect(mock.registry.worktrees.find((w) => w.id === "fixture-main-e205")?.keep_until).not.toBeNull();
    expect(await runWorktreeAction(api, "unkeep", "fixture-main-e205")).toMatch(/Keep cleared/);
    expect(await runWorktreeAction(api, "reap-preview", "fixture-feat-x-1a2b")).toMatch(/^Dry run: flag/);
    await expect(runWorktreeAction(api, "reap", "fixture-feat-x-1a2b")).rejects.toThrow(/refusing/);
  });

  it("the session page shows the prompt text, and the tool and duration of tool steps", () => {
    const base = { duration_ms: null, model: null, tool_name: null, success: null, tokens: null, text: null, trace_id: null, span_id: null, source_key: "agent/claude-code/logs/k" };
    const prompt = "Run the shell command 'echo <b>devstation-fixture</b>' with the Bash tool";
    const out = renderScreen(
      {
        screen: "session",
        id: "s1",
        summary: null,
        timeline: [
          { ...base, at: EXAMPLE_NOW, type: "user_prompt", name: "claude_code.user_prompt", text: prompt },
          { ...base, at: EXAMPLE_NOW, type: "span", name: "claude_code.tool", tool_name: "Bash", duration_ms: 886 },
        ],
      },
      NOW,
    ).value;
    const row = (type: string): string => {
      const start = out.indexOf(`data-entry="${type}"`);
      return out.slice(start, out.indexOf("</tr>", start));
    };
    // Escaped, inside the prompt row.
    expect(row("user_prompt")).toContain("<pre>Run the shell command &#39;echo &lt;b&gt;devstation-fixture&lt;/b&gt;&#39; with the Bash tool</pre>");
    expect(row("span")).toContain('<span class="tag">Bash</span>');
    expect(row("span")).toMatch(/886 ms|0\.9 s/);
  });

  it("the session page shows the insights: cost split, cache, latency, errors by kind and the costliest turns", async () => {
    const mock = await createMock({ now: NOW });
    const data = await loadScreen(inProcess(mock), { screen: "session", id: "e6a551c0-feac-4778-9ffa-e98f64eec6c2" }, NOW);
    if (data.screen !== "session" || data.summary === null) throw new Error("expected a session summary");
    const out = renderScreen(data, NOW).value;
    const panel = out.slice(out.indexOf("data-insights"), out.indexOf("</section>", out.indexOf("data-insights")));
    for (const label of ["Cost main / subagent / side", "Cache hit rate", "Time to first token p50 / p90", "Tool failure rate", "Errors by kind", "Compactions"]) expect(panel).toContain(label);
    expect(panel).toContain(`data-turn="${data.summary.turns.top[0]?.turn_id ?? ""}"`);
    expect(panel).toContain(`of ${data.summary.turns.count} turns`);
  });

  it("sessions show repo, worktree and branch, and filter by a set of repos; repo links open that one repo; the session page names them and their source", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const all = await loadScreen(api, parseUiPath(UI_PATHS.sessions), NOW);
    if (all.screen !== "sessions") throw new Error("expected sessions");
    expect(all.repos).toEqual(["fixture", "scaffold"]);
    expect(all.selected).toEqual([]);
    const out = renderScreen(all, NOW).value;
    expect(out).toContain("<h1 data-screen-title>Coding Sessions</h1>");
    expect(out).toContain("<th>Repo</th>");
    expect(out).toContain("<th>Branch</th>");
    expect(out).toContain(`href="${UI_PATHS.sessions}?repo=fixture"`);
    expect(attr(out, "data-repo")).toEqual(all.items.map((i) => i.repo ?? ""));
    const one = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}?repo=fixture`), NOW);
    if (one.screen !== "sessions") throw new Error("expected sessions");
    expect(one.selected).toEqual(["fixture"]);
    expect(one.repos).toEqual(all.repos); // the options stay every repo in the window
    expect(one.items.map((i) => i.repo)).toEqual(["fixture"]);
    const both = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}?repo=scaffold&repo=fixture`), NOW);
    if (both.screen !== "sessions") throw new Error("expected sessions");
    expect(both.selected).toEqual(["fixture", "scaffold"]);
    expect(both.items.map((i) => i.session_id).toSorted()).toEqual(all.items.map((i) => i.session_id).toSorted());
    const none = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}?repo=other`), NOW);
    if (none.screen !== "sessions") throw new Error("expected sessions");
    expect(none.items).toEqual([]);
    const noneOut = renderScreen(none, NOW).value;
    expect(noneOut).toContain("No sessions in this window.");
    expect(noneOut).toContain("No agent activity in this window.");
    // A selected repo that is not in the window can still be unticked.
    expect(noneOut).toContain('<input type="checkbox" name="repo" value="other" checked>');
    const page = renderScreen(await loadScreen(api, parseUiPath(UI_PATHS.session("e6a551c0-feac-4778-9ffa-e98f64eec6c2")), NOW), NOW).value;
    expect(page).toContain("<dt>Branch</dt><dd>main</dd>");
    expect(page).toContain("OTel tags (Devstation shell hook)");
    expect(page).toContain(`href="${UI_PATHS.sessions}?repo=fixture"`);
  });

  it("the selectors sit under the heading: an agent dropdown and a repo multiselect whose summary says All, the name, or N repos; no subtitle (the selectors say it)", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const render = async (q: string): Promise<string> => renderScreen(await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}${q}`), NOW), NOW).value;
    const all = await render("");
    expect(all).not.toContain("data-subtitle");
    expect(all).not.toContain("Agent activity in the last");
    expect(all).toContain("<summary>Repos: All</summary>");
    expect(all).toContain('<input type="checkbox" data-repo-all checked> All');
    const filters = all.slice(all.indexOf("data-filters"), all.indexOf("</details>"));
    expect(attr(filters, "value")).toEqual(["1", "7", "30", "90", "365", "", "claude-code", "codex", "fixture", "scaffold"]);
    expect(all).toContain('<option value="" selected>All agents</option>');
    const order = ["data-screen-title", "data-filters", 'data-panel="cache"'].map((m) => all.indexOf(m));
    expect(order).toEqual(order.toSorted((x, y) => x - y));
    const one = await render("?tool=claude-code&repo=fixture");
    expect(one).toContain("<summary>Repos: fixture</summary>");
    expect(one).toContain('<input type="checkbox" data-repo-all > All');
    expect(one).toContain('<input type="checkbox" name="repo" value="fixture" checked>');
    expect(one).toContain('<input type="checkbox" name="repo" value="scaffold" >');
    expect(one).toContain('<option value="claude-code" selected>Claude Code</option>');
    const two = await render("?tool=codex&repo=fixture&repo=scaffold");
    expect(two).toContain("<summary>Repos: 2 repos</summary>");
    expect(two).toMatch(/<details class="dropdown" data-repo-filter data-keep-open="repos">/);
  });

  it("a window selector (default last 30 days) sets the screen's window for the list and the dashboard, and the selector shows it", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const def = await loadScreen(api, parseUiPath(UI_PATHS.sessions), NOW);
    if (def.screen !== "sessions") throw new Error("expected sessions");
    expect(def.days).toBe(30);
    expect(def.insights.from).toBe(new Date(NOW.getTime() - 30 * 86_400_000).toISOString());
    const defOut = renderScreen(def, NOW).value;
    expect(attr(defOut.slice(defOut.indexOf("data-window-select"), defOut.indexOf("</select>", defOut.indexOf("data-window-select"))), "value")).toEqual(["1", "7", "30", "90", "365"]);
    expect(defOut).toContain('<option value="30" selected>Last 30 days</option>');
    for (const [days, text] of [[1, "24 hours"], [7, "7 days"], [90, "90 days"], [365, "year"]] as const) {
      const d = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}?tool=codex&days=${days}`), NOW);
      if (d.screen !== "sessions") throw new Error("expected sessions");
      expect(d.days).toBe(days);
      expect(d.insights.from).toBe(new Date(NOW.getTime() - days * 86_400_000).toISOString());
      const out = renderScreen(d, NOW).value;
      expect(out).not.toContain("data-subtitle");
      expect(out).toContain(`<option value="${days}" selected>Last ${text}</option>`);
    }
  });

  it("Coding Sessions is a dashboard of one set of figures for the selection: agent_insights' overall cache, tokens, tools and skills; sessions collapsed at the bottom", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const from = new Date(NOW.getTime() - 30 * 86_400_000).toISOString();
    for (const [q, tool] of [["", null], ["?tool=claude-code", "claude-code"], ["?tool=codex", "codex"]] as const) {
      const d = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}${q}`), NOW);
      if (d.screen !== "sessions") throw new Error("expected sessions");
      expect(d.tool).toBe(tool);
      const out = renderScreen(d, NOW).value;
      // The same numbers agent_insights serves for the window and agent.
      const ins = await api.call("agentInsights", { body: { from, to: NOW.toISOString(), ...(tool === null ? {} : { tool }) } });
      const i = ins.overall.insights;
      expect(attr(out, "data-cache"), q).toEqual([tool ?? "all"]);
      expect(attr(out, "data-hit-rate"), q).toEqual([String(i.cache.hit_rate ?? "")]);
      expect(attr(out, "data-split"), q).toEqual(["main", "subagent", ...i.subagents.tokens_by_type.map((t) => `subagent:${t.type}`), "side"]);
      expect(attr(out, "data-tool"), q).toEqual(i.tools.map((t) => t.name));
      expect(out, q).not.toContain('class="segment"');
      expect(attr(out, "data-session").length, q).toBe(d.items.length);
      expect(d.items.every((s) => tool === null || s.tool === tool), q).toBe(true);
      if (tool === "codex") {
        expect(out).toContain('<p class="muted" data-no-skills>Codex telemetry does not identify skill use.</p>');
        expect(out).not.toContain('data-table="skill"');
      } else expect(out).toContain('data-table="skill"');
      // Panels first, the sessions table last and collapsed.
      const order = ['data-panel="cache"', 'data-panel="tokens"', 'data-panel="tools"', 'data-panel="skills"', 'data-panel="storage"', "data-sessions-list"].map((m) => out.indexOf(m));
      expect(order.every((n) => n >= 0)).toBe(true);
      expect(order).toEqual(order.toSorted((x, y) => x - y));
      expect(out).toMatch(new RegExp(`<details class="panel sessions-list" data-sessions-list data-keep-open="sessions"><summary>Show sessions \\(${d.items.length}\\)</summary>`));
    }
    const all = await loadScreen(api, parseUiPath(UI_PATHS.sessions), NOW);
    if (all.screen !== "sessions") throw new Error("expected sessions");
    expect(all.items.length).toBe(2);
    const out = renderScreen(all, NOW).value;
    expect(out).toContain('data-tool="Bash"');
    expect(out).toContain('data-tool="exec_command"');
    expect(out).toContain(`href="${UI_PATHS.session("e6a551c0-feac-4778-9ffa-e98f64eec6c2")}"`);
  });

  it("the dashboard shows subagent types, skills and the hit rate as agent_insights' overall gives them", async () => {
    const mock = await createMock({ now: NOW });
    const ins = await inProcess(mock).call("agentInsights", { body: { tool: "claude-code" } });
    const skill = { name: "pdf", calls: 4, failures: 1, rejections: 0, failure_rate: 0.25, total_ms: 9000, p50_ms: 2000, p90_ms: 3000, mean_input_bytes: 120, mean_result_bytes: 4000 };
    const i = ins.overall.insights;
    const ci = {
      ...i,
      cache: { ...i.cache, hit_rate: 0.8123, read_tokens: 8123, write_tokens: 77 },
      subagents: { ...i.subagents, tokens_by_type: [{ type: "Explore", requests: 2, input_tokens: 11, output_tokens: 22, cache_read_tokens: 33, cache_write_tokens: 44, cost_usd: 0.5 }] },
      skills: [skill],
    };
    const out = renderDashboard({ ...ins, overall: { ...ins.overall, insights: ci } }, "claude-code").value;
    expect(out).toContain('<div class="stat" data-cache="claude-code"><div class="stat-value" data-hit-rate="0.8123">81.2%</div></div>');
    expect(out).not.toContain("read 8,123");
    expect(out).toContain('<tr class="sub" data-split="subagent:Explore"><td>Explore</td><td class="num">11</td><td class="num">22</td><td class="num">33</td><td class="num">44</td><td class="num">$0.50</td></tr>');
    expect(out).toContain('data-skill="pdf"><td>pdf</td><td class="num">4</td><td class="num">75.0%</td><td class="num">25.0%</td>');
    expect(out).not.toContain("No skill use recorded yet.");
    expect(out).not.toContain("Codex reports no subagent split.");
    const allOut = renderDashboard(ins, null).value;
    expect(allOut).toContain('<div class="stat" data-cache="all"><div class="stat-value"');
    expect(allOut).not.toContain('<div class="stat-label">All agents</div>');
    expect(allOut).toContain("A tool name both agents report (an MCP tool, say) is one row.");
  });

  it("Coding Sessions shows one top-line agent storage figure, unfiltered, with its as-of time, and the purge form", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const st = await api.call("storage");
    for (const q of ["", "?tool=codex&repo=fixture"]) {
      const d = await loadScreen(api, parseUiPath(`${UI_PATHS.sessions}${q}`), NOW);
      if (d.screen !== "sessions") throw new Error("expected sessions");
      const out = renderScreen(d, NOW).value;
      const panel = out.slice(out.indexOf('data-panel="storage"'), out.indexOf("data-sessions-list"));
      expect(attr(panel, "data-bytes"), q).toEqual([String(st.agent.bytes)]);
      expect(panel).toContain(`data-figure="agent" data-bytes="${st.agent.bytes}"`);
      expect(panel).toContain(st.taken_at === null ? "Not accounted yet." : "As of ");
      expect(panel).not.toContain("data-storage-tool");
      expect(panel).not.toContain("<table");
      expect(panel).toContain("data-purge-form");
      expect(panel).not.toContain("data-purge-preview");
    }
  });

  it("the purge preview lists areas and asks for an explicit confirm; nothing to delete offers no delete button; a bad day count shows an error", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const d = await loadScreen(api, parseUiPath(UI_PATHS.sessions), NOW);
    if (d.screen !== "sessions") throw new Error("expected sessions");
    const preview = await api.call("agentPurgePreview", { body: { older_than_days: 30 } });
    const out = renderScreen({ ...d, purge: { days: "30", tool: "", preview, error: null } }, NOW).value;
    expect(out).toContain(`data-preview-objects="${preview.total.objects}"`);
    expect(attr(out, "data-preview-area")).toEqual(preview.areas.map((a) => a.area));
    expect(out).toMatch(/<button type="button" class="danger" data-action="confirm-purge">Delete [\d,]+ objects/);
    expect(out).toContain(`dated before ${preview.keep_from}`);
    expect(out).toContain('value="30"');
    const none = await api.call("agentPurgePreview", { body: { older_than_days: 30, tool: "claude-code" } });
    const out2 = renderScreen({ ...d, purge: { days: "30", tool: "claude-code", preview: none, error: null } }, NOW).value;
    expect(out2).toContain("Nothing is older than 30 days.");
    expect(out2).not.toContain("confirm-purge");
    expect(out2).toContain('<option value="claude-code" selected>');
    expect(purgeInput("0", "")).toEqual({ ok: false, error: "Enter a whole number of days, 1 or more." });
    expect(purgeInput("", "codex").ok).toBe(false);
    expect(purgeInput("7", "codex")).toEqual({ ok: true, input: { older_than_days: 7, tool: "codex" } });
    const out3 = renderScreen({ ...d, purge: { days: "0", tool: "", preview: null, error: "Enter a whole number of days, 1 or more." } }, NOW).value;
    expect(out3).toContain('<span class="err" data-purge-error>Enter a whole number of days, 1 or more.</span>');
    // The confirmed purge deletes and reports counts and the rebuild.
    expect(await runPurge(api, { older_than_days: 30 })).toMatch(new RegExp(`^Deleted ${preview.total.objects.toLocaleString("en-US")} objects .* dated before ${preview.keep_from}; index rebuilt`));
  });

  it("an unknown worktree is a not_found API error, surfaced to the page", async () => {
    const mock = await createMock({ now: NOW });
    await expect(loadScreen(inProcess(mock), { screen: "worktree", id: "nope" }, NOW)).rejects.toThrow(/unknown worktree/);
  });
});

describe("refresh budget", () => {
  it("a missed event still shows within 60 s: daemon health interval plus the UI poll", () => {
    expect(defaultConfig().jobs.health_seconds * 1000 + POLL_MS).toBeLessThan(60_000);
  });
});

describe("background refresh", () => {
  const screens = ["overview", "sessions", "appLogs", "spend", "settings", "review", "worktree", "session", "trace", "not_found"] as const;

  it("never reloads a hidden page; reloads the overview every poll and Coding Sessions once its data is a minute old", async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...screens), fc.boolean(), fc.nat({ max: 10 * SESSIONS_REFRESH_MS }), (screen, visible, since) => {
        const due = refreshDue(screen, visible, since);
        if (!visible) expect(due).toBe(false);
        else if (screen === "overview") expect(due).toBe(true);
        else if (screen === "sessions") expect(due).toBe(since >= SESSIONS_REFRESH_MS);
        else expect(due).toBe(false);
      }),
    );
  });

  it("Coding Sessions is at most one poll late: new telemetry shows within indexer + refresh + poll", () => {
    expect(defaultConfig().jobs.indexer_seconds * 1000 + SESSIONS_REFRESH_MS + POLL_MS).toBeLessThanOrEqual(105_000);
  });
});

describe("layout", () => {
  it("banners name each failed check and a lost stream", () => {
    const out = renderBanner([{ name: "collector", ok: false, checked_at: EXAMPLE_NOW, detail: "refused" }, { name: "store", ok: true, checked_at: EXAMPLE_NOW, detail: null }], "lost").value;
    expect(attr(out, "data-check")).toEqual(["collector"]);
    expect(out).toContain('data-banner="connection"');
    expect(renderBanner([], "open").value.trim()).toBe("");
  });

  it("a queue port held by another project's container shows as a queue banner naming the holder", () => {
    const detail = "port 9324 (queue.endpoint) is held by container preview-photo-queue-1 (Compose project preview, service photo-queue), not devstation's elasticmq";
    const out = renderBanner([{ name: "queue", ok: false, checked_at: EXAMPLE_NOW, detail }], "open").value;
    expect(attr(out, "data-check")).toEqual(["queue"]);
    expect(out).toContain(`Queue (ElasticMQ) is down: ${detail.replace("'", "&#39;")}`);
  });

  it("toasts link to the notification's UI path", () => {
    const out = renderToasts([{ id: "n1", at: EXAMPLE_NOW, level: "warning", title: "t", body: "b", link: "/worktrees/x" }]).value;
    expect(out).toContain('href="/worktrees/x"');
  });

});

async function settingsData(mock?: Mock): Promise<Extract<ScreenData, { screen: "settings" }>> {
  const d = await loadScreen(inProcess(mock ?? (await createMock({ now: NOW }))), { screen: "settings" }, NOW);
  if (d.screen !== "settings") throw new Error("not settings");
  return d;
}

describe("Settings screen", () => {

  it("shows a form field per setting with its default, live/restart, and no pinned versions", async () => {
    const d = await settingsData();
    const out = renderScreen(d, NOW).value;
    expect(out).toContain('data-screen-title>Settings</h1>');
    expect(attr(out, "data-setting")).toEqual([...SETTING_PATHS]);
    expect(out).not.toContain("Pinned versions");
    expect(out).not.toContain("data-image");
    // defaults are shown, nothing is marked changed, credentials never appear
    expect(out).toContain('data-default="365"');
    expect(attr(out, "data-changed").every((v) => v === "false")).toBe(true);
    expect(out).not.toContain(defaultConfig().store.secret_access_key);
    // the notifications switch is a checkbox, off
    expect(out).toMatch(/<input[^>]*type="checkbox"[^>]*name="notifications.enabled"(?![^>]*checked)[^>]*>/);
    // version, state dir, reaper log and audit trail stay
    expect(out).toContain("State directory");
    expect(out).toContain("Reaper log");
    expect(out).toContain("Audit trail");
  });

  it("marks changed values and offers reset-to-default on them only", async () => {
    const d = await settingsData();
    const config: ConfigView = { ...d.config, saved: { ...d.config.saved, retention: { ...d.config.saved.retention, app_days: 30 } } };
    const out = renderScreen({ ...d, config }, NOW).value;
    const row = out.slice(out.indexOf('data-setting="retention.app_days"'), out.indexOf('data-setting="retention.tombstone_days"'));
    expect(row).toContain('data-changed="true"');
    expect(row).toMatch(/data-action="reset-field" data-field="retention.app_days"(?! disabled)/);
    expect(out).toMatch(/data-action="reset-field" data-field="retention.agent_days" disabled/);
  });

  it("form values become a typed patch of only what changed (empty store endpoint = AWS S3)", async () => {
    const d = await settingsData();
    expect(draftSet(d.config, { "retention.agent_days": "365", "retention.app_days": " 30 ", "notifications.enabled": true, "store.endpoint": "", "warnings.bucket_gb": "x" })).toEqual({
      "retention.app_days": 30,
      "notifications.enabled": true,
      "store.endpoint": null,
      "warnings.bucket_gb": "x",
    });
  });

  it("save: a shorter retention first returns the preview, then saves with confirmation", async () => {
    const mock = await createMock({ now: NOW });
    const api = inProcess(mock);
    const first = await saveSettings(api, { "retention.app_days": 1 }, false);
    expect(first.kind).toBe("preview");
    if (first.kind !== "preview") return;
    const d = await settingsData(mock);
    const out = renderScreen({ ...d, draft: { ...EMPTY_DRAFT, set: { "retention.app_days": 1 }, preview: first.preview } }, NOW).value;
    expect(out).toContain("data-retention-preview");
    expect(out).toContain('data-action="confirm-save"');
    const saved = await saveSettings(api, { "retention.app_days": 1 }, true);
    expect(saved.kind).toBe("saved");
    expect((await settingsData(mock)).config.saved.retention.app_days).toBe(1);
  });

  it("save: invalid values come back as field errors shown next to their fields", async () => {
    const mock = await createMock({ now: NOW });
    const r = await saveSettings(inProcess(mock), { "retention.agent_days": -1 }, false);
    expect(r.kind).toBe("invalid");
    if (r.kind !== "invalid") return;
    expect(Object.keys(r.errors)).toEqual(["retention.agent_days"]);
    const d = await settingsData(mock);
    const out = renderScreen({ ...d, draft: { ...EMPTY_DRAFT, errors: r.errors, values: { "retention.agent_days": "-1" } } }, NOW).value;
    expect(out).toContain('data-field-error="retention.agent_days"');
    expect(out).toMatch(/name="retention.agent_days"[^>]*value="-1"/);
  });

  it("a saved port change shows the pending restart, with the button only under the LaunchAgent", async () => {
    const d = await settingsData();
    const pending = [{ path: "ports.daemon" as const, from: 4700, to: 4710, apply: "restart" as const }];
    const unsupervised = renderScreen({ ...d, config: { ...d.config, restart_pending: pending, supervised: false } }, NOW).value;
    expect(unsupervised).toContain("data-restart-pending");
    expect(unsupervised).not.toContain('data-action="restart-daemon"');
    expect(unsupervised).toMatch(/not running under its LaunchAgent/);
    const supervised = renderScreen({ ...d, config: { ...d.config, restart_pending: pending, supervised: true } }, NOW).value;
    expect(supervised).toContain('data-action="restart-daemon"');
  });
});
