/**
 * M6 on mock data, in a real browser: the installed Google Chrome (Playwright `channel:
 * "chrome"`, headless; no browser download) against the built UI served by the mock daemon
 * on an ephemeral port. The desktop shell runs with Electron replaced by a recording host,
 * but with the real SSE client against the same mock daemon.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { EVENTS_PATH, UI_PATHS, type ServerEvent } from "@devstation/contracts";
import { buildWeb } from "../src/build.ts";
import { startMockServer, type MockServer } from "../src/mock/server.ts";
import { startShell, type ShellHost, type ShellNotification } from "../src/shell/core.ts";
import { subscribeEvents } from "../src/shell/sse.ts";

const SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const TRACE = "98f17c43a2a2efe1080f4be8f7c34381";
const FLAGGED = "fixture-feat-x-1a2b";

let tmp = "";
let server: MockServer;
let browser: Browser;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-ui-int-"));
  await buildWeb(tmp);
  server = await startMockServer({ port: 0, uiDir: tmp });
  browser = await chromium.launch({ channel: "chrome", headless: true });
});

afterAll(async () => {
  await browser.close();
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function openPage(p: string): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(server.url + p);
  await page.waitForSelector("[data-screen-title]");
  return { page, errors };
}

async function sum(prefix: string): Promise<number> {
  return (await server.mock.store.list(prefix)).reduce((n, o) => n + o.size, 0);
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("M6 in Chrome", () => {
  it("each screen loads from the API, by URL and through the navigation", async () => {
    const screens: [string, string][] = [
      [UI_PATHS.overview, `[data-worktree="${FLAGGED}"]`],
      [UI_PATHS.worktree("fixture-main-e205"), '[data-service="api"] [data-port="41000"]'],
      [UI_PATHS.sessions, `[data-panel="cache"] [data-cache="all"]`],
      [UI_PATHS.session(SESSION), '[data-entry="api_request"]'],
      [UI_PATHS.appLogs, `[data-trace="${TRACE}"]`],
      [UI_PATHS.trace(TRACE), "[data-span]"],
      [UI_PATHS.spend, '[data-spend="tool"] [data-key="codex"]'],
      [UI_PATHS.settings, '[data-setting="retention.agent_days"]'],
      [UI_PATHS.review, "[data-screen-title]"],
    ];
    for (const [p, selector] of screens) {
      const { page, errors } = await openPage(p);
      expect(await page.locator(selector).count(), p).toBeGreaterThan(0);
      expect(await page.locator("[data-error]").count(), p).toBe(0);
      expect(errors, p).toEqual([]);
      await page.close();
    }

    // Client-side navigation: the nav and in-page links change the URL without a reload.
    const { page } = await openPage(UI_PATHS.overview);
    await page.evaluate(() => {
      (window as unknown as { marker: number }).marker = 1;
    });
    await page.click('nav a[href="/sessions"]');
    // The dashboard comes first; the sessions table is collapsed until opened.
    await page.waitForSelector('[data-panel="tools"]');
    expect(await page.locator(`[data-session="${SESSION}"]`).isVisible()).toBe(false);
    await page.click("[data-sessions-list] > summary");
    await page.waitForSelector(`[data-session="${SESSION}"]`);
    await page.click(`a[href="${UI_PATHS.session(SESSION)}"]`);
    await page.waitForSelector('[data-entry="user_prompt"]');
    expect(new URL(page.url()).pathname).toBe(UI_PATHS.session(SESSION));
    expect(await page.evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(1);
    await page.goBack();
    await page.waitForSelector(`[data-session="${SESSION}"]`, { state: "attached" });
    await page.close();
  });

  it("the overview's agent and app storage figures equal a direct sum of the object sizes per prefix", async () => {
    const { page } = await openPage(UI_PATHS.overview);
    const figure = async (name: string): Promise<number> => Number(await page.getAttribute(`[data-figure="${name}"]`, "data-bytes"));
    expect(await figure("agent")).toBe(await sum("agent/"));
    expect(await figure("app")).toBe(await sum("app/"));
    expect(await figure("index")).toBe(await sum("index/"));
    for (const tool of ["claude-code", "codex"]) expect(await figure(`agent:${tool}`)).toBe(await sum(`agent/${tool}/`));
    const worktrees = new Set((await server.mock.store.list("app/")).map((o) => o.key.split("/")[1] ?? ""));
    expect(worktrees.size).toBeGreaterThanOrEqual(3);
    for (const w of worktrees) expect(await figure(`app:${w}`)).toBe(await sum(`app/${w}/`));
    await page.close();
  });

  it("the worktree stack lists every registered worktree with its listening ports and last log time", async () => {
    const { page } = await openPage(UI_PATHS.overview);
    const live = server.mock.registry.worktrees.filter((w) => w.status !== "reaped");
    const ids = await page.$$eval("[data-worktree]", (rows) => rows.map((r) => r.getAttribute("data-worktree")));
    expect(ids.toSorted()).toEqual(live.map((w) => w.id).toSorted());
    expect(ids[0]).toBe(FLAGGED); // flagged first
    const overview = await server.mock.overview();
    for (const w of live) {
      const row = page.locator(`[data-worktree="${w.id}"]`);
      const services = server.mock.registry.repos.find((r) => r.name === w.repo)?.manifest.services ?? [];
      const ports = await row.locator("[data-port]").evaluateAll((els) => els.map((e) => [e.getAttribute("data-service"), Number(e.getAttribute("data-port")), e.classList.contains("up")]));
      const expected = overview.worktrees.find((r) => r.id === w.id)?.services.map((s) => [s.name, s.port, s.listening]);
      expect(ports).toEqual(expected);
      expect(ports.map((p) => p[1])).toEqual(services.map((_s, i) => (w.port_base ?? 0) + i));
      const lastLog = row.locator("[data-last-log]");
      expect(await lastLog.getAttribute("data-last-log")).toBe(overview.worktrees.find((r) => r.id === w.id)?.last_log_at ?? "");
      expect((await lastLog.textContent())?.trim()).toMatch(/ago$|^never$|^just now$/);
    }
    await page.close();
  });

  it("a collector-down health event shows on the overview within 60 seconds", async () => {
    const { page } = await openPage(UI_PATHS.overview);
    await page.waitForFunction(() => document.querySelector("#banner") !== null);
    const t0 = Date.now();
    server.mock.setHealth("collector", false, "connection refused");
    await page.waitForSelector('#pipeline [data-check="collector"][data-ok="false"]', { timeout: 60_000 });
    await page.waitForSelector('[data-banner="check"][data-check="collector"]', { timeout: 60_000 });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(60_000);
    // The banner shows on other screens too.
    await page.click('nav a[href="/spend"]');
    await page.waitForSelector('[data-spend="tool"]');
    expect(await page.locator('[data-banner="check"][data-check="collector"]').count()).toBe(1);
    server.mock.setHealth("collector", true);
    await page.waitForSelector('[data-banner="check"]', { state: "detached", timeout: 60_000 });
    await page.close();
  });

  it("collector down shows within 60 seconds even when no event arrives (15-second poll)", async () => {
    const { page } = await openPage(UI_PATHS.overview);
    const t0 = Date.now();
    server.mock.setHealthSilently("collector", false, "connection refused");
    await page.waitForSelector('#pipeline [data-check="collector"][data-ok="false"]', { timeout: 60_000 });
    expect(Date.now() - t0).toBeLessThan(60_000);
    server.mock.setHealth("collector", true);
    await page.close();
  }, 90_000);

  it("a flagged worktree's notification links to the worktree's page (in-page toast)", async () => {
    const { page } = await openPage(UI_PATHS.sessions);
    await page.waitForFunction(() => document.querySelector("#toasts") !== null);
    // Wait for the stream to be open before emitting.
    await waitFor(() => server.streams() > 0, 10_000);
    server.mock.notifyFlagged(FLAGGED);
    await page.click(`[data-notification] a[href="${UI_PATHS.worktree(FLAGGED)}"]`);
    await page.waitForSelector(`text=Worktree ${FLAGGED}`);
    expect(new URL(page.url()).pathname).toBe(UI_PATHS.worktree(FLAGGED));
    expect(await page.locator(".status.flagged").count()).toBeGreaterThan(0);
    await page.close();
  });

  it("worktree actions: keep, and a reap dry run that explains a flagged worktree", async () => {
    const { page } = await openPage(UI_PATHS.worktree(FLAGGED));
    await page.click('button[data-action="keep"]');
    await page.waitForSelector("[data-notice]");
    expect(await page.textContent("[data-notice]")).toMatch(/^Kept until /);
    await page.click('button[data-action="reap-preview"]');
    await page.waitForFunction(() => document.querySelector("[data-notice]")?.textContent.startsWith("Dry run") === true);
    expect(await page.textContent("[data-notice]")).toMatch(/^Dry run: flag\./);
    await page.close();
  });

  it("Coding Sessions filters: the agent dropdown and the repo multiselect change the URL and the whole screen in place; All clears; Back restores", async () => {
    const { page, errors } = await openPage(UI_PATHS.sessions);
    await page.waitForSelector('[data-cache="all"]');
    const url = (): string => {
      const u = new URL(page.url());
      return u.pathname + u.search;
    };
    expect(await page.locator('[data-panel="storage"] [data-bytes]').count()).toBe(1);
    await page.selectOption("[data-tool-select]", "codex");
    await page.waitForSelector('[data-cache="codex"]');
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex`);
    expect(await page.textContent("[data-subtitle]")).toBe("Agent activity in the last 30 days · Codex.");
    expect(await page.locator("[data-no-skills]").count()).toBe(1);
    expect(await page.locator('[data-tool="Bash"]').count()).toBe(0);
    expect(await page.locator("[data-session]").evaluateAll((rows) => rows.map((r) => r.querySelector("td:nth-child(2)")?.textContent))).toEqual(["codex"]);

    // The repo multiselect stays open while ticking; the summary counts the selection.
    await page.click("[data-repo-filter] > summary");
    await page.check('[data-repo-filter] input[value="fixture"]');
    await page.waitForFunction(() => document.querySelector("[data-repo-filter] > summary")?.textContent === "Repos: fixture");
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex&repo=fixture`);
    expect(await page.locator("[data-session]").count()).toBe(0);
    expect(await page.locator("[data-repo-filter][open]").count()).toBe(1);
    await page.check('[data-repo-filter] input[value="scaffold"]');
    await page.waitForFunction(() => document.querySelector("[data-repo-filter] > summary")?.textContent === "Repos: 2 repos");
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex&repo=fixture&repo=scaffold`);
    expect(await page.textContent("[data-subtitle]")).toBe("Agent activity in the last 30 days · Codex · 2 repos.");
    expect(await page.locator("[data-session]").count()).toBe(1);
    await page.check("[data-repo-filter] input[data-repo-all]");
    await page.waitForFunction(() => document.querySelector("[data-repo-filter] > summary")?.textContent === "Repos: All");
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex`);
    // The window selector keeps the agent and repos and changes the window.
    await page.selectOption("[data-window-select]", "7");
    await page.waitForFunction(() => document.querySelector("[data-subtitle]")?.textContent === "Agent activity in the last 7 days · Codex.");
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex&days=7`);
    await page.selectOption("[data-window-select]", "30");
    await page.waitForFunction(() => document.querySelector("[data-subtitle]")?.textContent === "Agent activity in the last 30 days · Codex.");
    expect(url()).toBe(`${UI_PATHS.sessions}?tool=codex`);
    // A click elsewhere closes the dropdown.
    await page.click("h1");
    expect(await page.locator("[data-repo-filter][open]").count()).toBe(0);
    // Back restores the earlier window, then the earlier repo selection.
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("[data-subtitle]")?.textContent === "Agent activity in the last 7 days · Codex.");
    expect(await page.$eval("[data-window-select]", (el) => (el instanceof HTMLSelectElement ? el.value : null))).toBe("7");
    await page.goBack();
    await page.goBack();
    await page.waitForFunction(() => document.querySelector("[data-repo-filter] > summary")?.textContent === "Repos: 2 repos");
    expect(await page.$eval("[data-tool-select]", (el) => (el instanceof HTMLSelectElement ? el.value : null))).toBe("codex");
    // The session table's repo link opens that one repo, all agents.
    await page.selectOption("[data-tool-select]", "");
    await page.waitForSelector('[data-cache="all"]');
    await page.click("[data-sessions-list] > summary");
    await page.click('[data-session] a[href="/sessions?repo=fixture"]');
    await page.waitForFunction(() => document.querySelector("[data-repo-filter] > summary")?.textContent === "Repos: fixture");
    expect(url()).toBe(`${UI_PATHS.sessions}?repo=fixture`);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("Coding Sessions: the one agent storage figure equals the direct sum; the purge previews, deletes only on confirm, the figure follows, and the refresh keeps the filters and open disclosures", async () => {
    const { page, errors } = await openPage(`${UI_PATHS.sessions}?tool=claude-code&repo=fixture`);
    await page.waitForSelector('[data-panel="storage"]');
    const figure = async (name: string): Promise<number> => Number(await page.getAttribute(`[data-panel="storage"] [data-figure="${name}"]`, "data-bytes"));
    expect(await figure("agent")).toBe(await sum("agent/"));
    await page.click("[data-sessions-list] > summary");
    const before = (await server.mock.store.list("agent/")).length;

    // A bad value is refused in the page (the input's min=1 blocks the submit); nothing is sent.
    await page.fill('[data-purge-form] input[name="older_than_days"]', "0");
    await page.click('[data-purge-form] button[type="submit"]');
    expect(await page.$eval('[data-purge-form] input[name="older_than_days"]', (el) => (el instanceof HTMLInputElement ? el.validity.valid : null))).toBe(false);
    expect(await page.locator("[data-purge-preview]").count()).toBe(0);
    expect((await server.mock.store.list("agent/")).length).toBe(before);

    await page.fill('[data-purge-form] input[name="older_than_days"]', "30");
    await page.click('[data-purge-form] button[type="submit"]');
    await page.waitForSelector("[data-purge-preview]");
    const previewed = Number(await page.getAttribute("[data-purge-preview]", "data-preview-objects"));
    expect(previewed).toBeGreaterThan(0);
    expect((await server.mock.store.list("agent/")).length).toBe(before); // a preview deletes nothing

    await page.click('button[data-action="confirm-purge"]');
    await page.waitForFunction(() => document.querySelector("[data-notice]")?.textContent.startsWith("Deleted") === true);
    expect((await server.mock.store.list("agent/")).length).toBe(before - previewed);
    await page.waitForSelector("[data-purge-form]");
    expect(await page.locator("[data-purge-preview]").count()).toBe(0);
    expect(await figure("agent")).toBe(await sum("agent/"));
    // The refresh after the purge kept the selection and what was open.
    expect(new URL(page.url()).search).toBe("?tool=claude-code&repo=fixture");
    expect(await page.$eval("[data-tool-select]", (el) => (el instanceof HTMLSelectElement ? el.value : null))).toBe("claude-code");
    expect(await page.isChecked('[data-repo-filter] input[value="fixture"]')).toBe(true);
    expect(await page.locator("[data-sessions-list][open]").count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("refuses a fixed port that is already in use (checked before binding)", async () => {
    await expect(startMockServer({ port: server.port })).rejects.toThrow(/in use/);
  });

  it("closing the browser window does not affect the daemon", async () => {
    const { page } = await openPage(UI_PATHS.overview);
    await waitFor(() => server.streams() > 0, 10_000);
    const before = server.streams();
    await page.close();
    await waitFor(() => server.streams() < before, 10_000);
    const res = await fetch(`${server.url}/api/health`);
    expect(res.status).toBe(200);
  });
});

describe("M6 desktop shell (Electron mocked, real event stream)", () => {
  it("a flagged worktree's native notification opens its page; quitting leaves the daemon serving", async () => {
    const requests: string[] = [];
    const notifications: ShellNotification[] = [];
    const windows: { urls: string[]; destroyed: boolean; closed: (() => void)[] }[] = [];
    const beforeQuit: (() => void)[] = [];
    const openUrl: ((u: string) => void)[] = [];
    const host: ShellHost = {
      createWindow() {
        const w = { urls: [] as string[], destroyed: false, closed: [] as (() => void)[] };
        windows.push(w);
        return {
          loadURL: (u) => {
            w.urls.push(u);
            return Promise.resolve();
          },
          show: () => undefined,
          focus: () => undefined,
          isDestroyed: () => w.destroyed,
          onClosed: (fn) => {
            w.closed.push(fn);
          },
        };
      },
      showNotification: (n) => {
        notifications.push(n);
      },
      onOpenUrl: (fn) => {
        openUrl.push(fn);
      },
      onActivate: () => undefined,
      onBeforeQuit: (fn) => {
        beforeQuit.push(fn);
      },
      subscribe: (url, onEvent) =>
        subscribeEvents(url, onEvent, {
          retryMs: 100,
          fetch: (u, init) => {
            requests.push(`GET ${new URL(u).pathname}`);
            return fetch(u, init);
          },
        }),
    };

    const streamsBefore = server.streams();
    startShell(host, { baseUrl: server.url });
    await waitFor(() => server.streams() > streamsBefore, 10_000);
    server.mock.notifyFlagged(FLAGGED);
    await waitFor(() => notifications.length > 0, 10_000);
    expect(notifications[0]?.title).toContain("flagged");

    // The user closes the window, then clicks the notification: a window opens on the worktree's page.
    const first = windows[0];
    if (first === undefined) throw new Error("no window");
    first.destroyed = true;
    for (const fn of first.closed) fn();
    notifications[0]?.onClick();
    const target = windows.at(-1)?.urls.at(-1) ?? "";
    expect(target).toBe(`${server.url}${UI_PATHS.worktree(FLAGGED)}`);

    // That URL is the worktree's page in a real browser.
    const page = await browser.newPage();
    await page.goto(target);
    await page.waitForSelector(`text=Worktree ${FLAGGED}`);
    expect(await page.locator(".status.flagged").count()).toBeGreaterThan(0);
    await page.close();

    // A devstation:// link opens the matching page.
    for (const fn of openUrl) fn(`devstation://sessions/${SESSION}`);
    expect(windows.at(-1)?.urls.at(-1)).toBe(`${server.url}${UI_PATHS.session(SESSION)}`);

    // Quitting the shell only drops its event stream; the daemon keeps serving and streaming.
    for (const fn of beforeQuit) fn();
    await waitFor(() => server.streams() === streamsBefore, 10_000);
    expect(new Set(requests)).toEqual(new Set([`GET ${EVENTS_PATH}`]));
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    const got: ServerEvent[] = [];
    const off = subscribeEvents(server.url + EVENTS_PATH, (e) => got.push(e), { retryMs: 100 });
    await waitFor(() => got.some((e) => e.type === "hello"), 10_000);
    off();
  });
});
