/**
 * M6 on live data: the built web UI served by a real devstationd, in the installed Google Chrome
 * (Playwright `channel: "chrome"`, headless, no browser download). The station is the one
 * `devstation e2e --replay` builds; the checks run after its seven steps, before teardown, so
 * the UI shows two worktrees' requests (one since reaped) and both agent sessions.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { UI_PATHS } from "@devstation/contracts";
import { buildWeb } from "@devstation/ui/build";
import { mcpList, poll, runE2e, type E2eState } from "../src/e2e.ts";
import type { Station } from "../src/station.ts";

const SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
/** The fixture session's prompt (`packages/contracts/fixtures/otlp/claude-code/logs.jsonl`). */
const CLAUDE_PROMPT = "Run the shell command 'echo devstation-fixture' with the Bash tool, then reply with exactly: DONE";

let uiDir = "";
let browser: Browser;

beforeAll(async () => {
  uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-ui-live-"));
  await buildWeb(uiDir);
  browser = await chromium.launch({ channel: "chrome", headless: true });
}, 120_000);

afterAll(async () => {
  await browser.close();
  fs.rmSync(uiDir, { recursive: true, force: true });
});

async function openPage(s: Station, p: string): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(s.url + p);
  await page.waitForSelector("[data-screen-title]");
  return { page, errors };
}

async function sum(s: Station, prefix: string): Promise<number> {
  return (await s.store.list(prefix)).reduce((n, o) => n + o.size, 0);
}

async function checkUi(s: Station, st: E2eState): Promise<void> {
  const apps = await mcpList(s, { kind: "app", worktree: st.a.id });
  const trace = apps.kind === "app" ? (apps.items.find((i) => i.trace_id !== null)?.trace_id ?? "") : "";
  expect(trace).not.toBe("");

  // Each screen loads from live data, with no error state and no console errors.
  const screens: [string, string][] = [
    [UI_PATHS.overview, `[data-worktree="${st.a.id}"]`],
    [UI_PATHS.worktree(st.a.id), '[data-service="api"] [data-port]'],
    [UI_PATHS.sessions, '[data-panel="cache"] [data-cache="overall"]'],
    [UI_PATHS.session(SESSION), '[data-entry="api_request"]'],
    [UI_PATHS.appLogs, `[data-trace="${trace}"]`],
    [UI_PATHS.trace(trace), "[data-span]"],
    [UI_PATHS.spend, '[data-spend="tool"] [data-key="codex"]'],
    [UI_PATHS.settings, '[data-setting="retention.agent_days"]'],
    [UI_PATHS.review, "[data-screen-title]"],
  ];
  for (const [p, selector] of screens) {
    const { page, errors } = await openPage(s, p);
    await page.waitForSelector(selector, { timeout: 30_000 });
    // Coding Sessions: the session sits in the collapsed table at the bottom.
    if (p === UI_PATHS.sessions) await page.waitForSelector(`[data-session="${SESSION}"]`, { state: "attached", timeout: 30_000 });
    expect(await page.locator("[data-error]").count(), p).toBe(0);
    expect(errors, p).toEqual([]);
    await page.close();
  }

  // The session timeline shows the recorded prompt text, and the tool of each tool step.
  {
    const { page } = await openPage(s, UI_PATHS.session(SESSION));
    const prompt = page.locator('[data-entry="user_prompt"] pre');
    await prompt.first().waitFor({ timeout: 30_000 });
    expect(await prompt.allTextContents()).toEqual([CLAUDE_PROMPT]);
    const toolSpan = page.locator('[data-entry="span"]', { hasText: "claude_code.tool.execution" });
    expect(await toolSpan.locator(".tag").allTextContents()).toEqual(["Bash"]);
    expect(await page.locator('[data-entry="tool_result"] .tag').allTextContents()).toEqual(["Bash"]);
    await page.close();
  }

  // Storage figures equal a direct sum of object sizes per prefix. Accounting is periodic, so
  // retry until a page load and the bucket agree.
  await poll(
    "the overview's storage figures to equal the bucket's per-prefix sums",
    async () => {
      const { page } = await openPage(s, UI_PATHS.overview);
      try {
        const figure = async (name: string): Promise<number> => Number(await page.getAttribute(`[data-figure="${name}"]`, "data-bytes"));
        const pairs: [string, number, number][] = [
          ["agent", await figure("agent"), await sum(s, "agent/")],
          ["app", await figure("app"), await sum(s, "app/")],
          ["agent:claude-code", await figure("agent:claude-code"), await sum(s, "agent/claude-code/")],
          ["agent:codex", await figure("agent:codex"), await sum(s, "agent/codex/")],
          [`app:${st.a.id}`, await figure(`app:${st.a.id}`), await sum(s, `app/${st.a.id}/`)],
        ];
        return pairs.every(([, ui, direct]) => ui === direct && direct > 0) ? pairs : null;
      } finally {
        await page.close();
      }
    },
    60_000,
    2_000,
  );

  // The worktree stack lists every registered worktree with its listening ports and last log time.
  {
    const { page } = await openPage(s, UI_PATHS.overview);
    const overview = await s.api("overview");
    const live = (await s.api("worktreesList")).filter((w) => w.status !== "reaped");
    const ids = await page.$$eval("[data-worktree]", (rows) => rows.map((r) => r.getAttribute("data-worktree")));
    expect(ids.toSorted()).toEqual(live.map((w) => w.id).toSorted());
    for (const w of live) {
      const row = page.locator(`[data-worktree="${w.id}"]`);
      const ports = await row.locator("[data-port]").evaluateAll((els) => els.map((e) => [e.getAttribute("data-service"), Number(e.getAttribute("data-port")), e.classList.contains("up")]));
      const expected = overview.worktrees.find((r) => r.id === w.id)?.services.map((x) => [x.name, x.port, x.listening]);
      expect(ports).toEqual(expected);
      const lastLog = await row.locator("[data-last-log]").getAttribute("data-last-log");
      expect(lastLog).toBe(overview.worktrees.find((r) => r.id === w.id)?.last_log_at ?? "");
      if (w.id === st.a.id) {
        // the worktree whose apps run: ports up and a recent log
        expect(ports.some((p) => p[2] === true)).toBe(true);
        expect(Date.now() - Date.parse(lastLog ?? "")).toBeLessThan(15 * 60_000);
      }
    }
    await page.close();
  }

  // Stopping the collector shows on the overview within 60 seconds.
  {
    const { page } = await openPage(s, UI_PATHS.overview);
    const t0 = Date.now();
    await s.compose(["stop", "collector"]);
    try {
      await page.waitForSelector('#pipeline [data-check="collector"][data-ok="false"]', { timeout: 60_000 });
      await page.waitForSelector('[data-banner="check"][data-check="collector"]', { timeout: Math.max(1_000, 60_000 - (Date.now() - t0)) });
      expect(Date.now() - t0).toBeLessThan(60_000);
    } finally {
      await s.compose(["start", "collector"]);
    }
    await page.waitForSelector('[data-banner="check"]', { state: "detached", timeout: 90_000 });
    await page.close();
  }
}

describe("M6 on live data in Chrome", () => {
  it("the UI served by a real daemon: every screen loads, storage matches the bucket, the stack lists ports and log times, a stopped collector shows", async () => {
    const out: string[] = [];
    const ok = await runE2e({ replay: true, uiDir, out: (l) => out.push(l), inspect: checkUi });
    expect(out.filter((l) => l.startsWith("FAIL")), out.join("\n")).toEqual([]);
    expect(ok).toBe(true);
  }, 600_000);
});
