import { describe, expect, it } from "vitest";
import { UI_PATHS, defaultConfig } from "@devstation/contracts";
import { createApiClient, type ApiClient } from "../src/api.ts";
import { createMock, EXAMPLE_NOW, type Mock } from "../src/mock/data.ts";
import { parseUiPath } from "../src/routes.ts";
import { loadScreen, POLL_MS, runWorktreeAction } from "../src/screens.ts";
import { redactSecrets, renderBanner, renderScreen, renderToasts } from "../src/views.ts";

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
  UI_PATHS.system,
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

  it("redacts credentials when showing config", () => {
    expect(JSON.parse(JSON.stringify({ store: { secret_access_key: "s", bucket: "b" }, postgres: { password: "p" } }, redactSecrets))).toEqual({
      store: { secret_access_key: "••••", bucket: "b" },
      postgres: { password: "••••" },
    });
  });
});
