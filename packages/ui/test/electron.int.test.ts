/**
 * M6 desktop shell in real Electron: the bundled shell (`buildShell`) launched with the
 * installed Electron binary through Playwright's `_electron` launcher, against the mock
 * daemon on an ephemeral port. A window opens on screen while this runs (Electron has no
 * headless mode). Native notifications are recorded instead of shown: the test replaces
 * `Notification.prototype.show` in the main process and fires the real object's `click`.
 *
 * Every process this file starts carries its private `--user-data-dir`; afterAll checks none
 * is left running and only ever signals those.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { EVENTS_PATH, UI_PATHS, type ServerEvent } from "@devstation/contracts";
import { buildShell, buildWeb } from "../src/build.ts";
import { startMockServer, type MockServer } from "../src/mock/server.ts";
import { subscribeEvents } from "../src/shell/sse.ts";

const SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const FLAGGED = "fixture-feat-x-1a2b";

/** The Electron binary path, as the `electron` package exports it (downloads it if missing). */
function electronBinary(): string {
  const p: unknown = createRequire(import.meta.url)("electron");
  if (typeof p !== "string") throw new Error("the electron package did not export a binary path");
  return p;
}

/** PIDs of live processes whose command line mentions `marker` (our private user-data dir). */
function processesWith(marker: string): number[] {
  const out = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(marker))
    .map((l) => Number(l.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

let tmp = "";
let userData = "";
let shellFile = "";
let server: MockServer;
let app: ElectronApplication | null = null;
let streamsBefore = 0;

function running(): ElectronApplication {
  if (app === null) throw new Error("electron is not running");
  return app;
}

/** The URL paths of the shell's open windows, read in the main process. */
async function windowPaths(): Promise<string[]> {
  const urls = await running().evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()));
  return urls.map((u) => new URL(u).pathname);
}

function lastWindow(): Page {
  const w = running().windows().at(-1);
  if (w === undefined) throw new Error("no window");
  return w;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-electron-int-"));
  userData = path.join(tmp, "user-data");
  await buildWeb(path.join(tmp, "web"));
  shellFile = (await buildShell(path.join(tmp, "shell"))).file;
  server = await startMockServer({ port: 0, uiDir: path.join(tmp, "web") });
  streamsBefore = server.streams();
  app = await _electron.launch({
    executablePath: electronBinary(),
    args: [`--user-data-dir=${userData}`, shellFile],
    env: { ...process.env, DEVSTATION_URL: server.url, DEVSTATION_HOME: path.join(tmp, "home") },
    timeout: 60_000,
  });
});

afterAll(async () => {
  if (app !== null) await app.close().catch(() => undefined);
  // Only processes carrying our private user-data dir are ours to stop.
  for (const pid of processesWith(userData)) process.kill(pid, "SIGKILL");
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("M6 desktop shell in real Electron", () => {
  it("runs the installed Electron with our private user-data dir", async () => {
    const info = await running().evaluate(({ app: a }) => ({ version: process.versions.electron, userData: a.getPath("userData") }));
    expect(info.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(fs.realpathSync(info.userData)).toBe(fs.realpathSync(userData));
  });

  it("the app window loads the overview from the daemon", async () => {
    const page = await running().firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.waitForSelector(`[data-worktree="${FLAGGED}"]`, { timeout: 30_000 });
    expect(new URL(page.url()).origin).toBe(server.url);
    expect(new URL(page.url()).pathname).toBe(UI_PATHS.overview);
    expect(await page.title()).toMatch(/devstation/i);
    expect(await page.locator("[data-error]").count()).toBe(0);
    expect(errors).toEqual([]);
    expect(await windowPaths()).toEqual([UI_PATHS.overview]);
  });

  it("registers itself as the devstation:// handler", async () => {
    expect(await running().evaluate(({ app: a }) => a.isDefaultProtocolClient("devstation"))).toBe(true);
  });

  it("a devstation:// link opens the matching page in the same window", async () => {
    await running().evaluate(({ app: a }, url) => {
      a.emit("open-url", { preventDefault: () => undefined }, url);
    }, `devstation://sessions/${SESSION}`);
    const page = lastWindow();
    await page.waitForSelector('[data-entry="api_request"]', { timeout: 30_000 });
    expect(await windowPaths()).toEqual([UI_PATHS.session(SESSION)]);
  });

  it("a second launch with a devstation:// link exits and the running app opens the page", async () => {
    const second = spawn(electronBinary(), [`--user-data-dir=${userData}`, shellFile, "devstation://spend"], {
      env: { ...process.env, DEVSTATION_URL: server.url },
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) => second.once("exit", resolve));
    const timer = setTimeout(() => second.kill("SIGKILL"), 30_000);
    expect(await exited).toBe(0);
    clearTimeout(timer);
    const page = lastWindow();
    await page.waitForSelector('[data-spend="tool"]', { timeout: 30_000 });
    expect(await windowPaths()).toEqual([UI_PATHS.spend]);
  });

  it("a flagged worktree's native notification opens its page, also after the window was closed", async () => {
    // Record notifications instead of showing them; the shell's own Notification objects are kept.
    await running().evaluate(({ Notification }) => {
      const shown: unknown[] = [];
      (globalThis as unknown as { devstationShown: unknown[] }).devstationShown = shown;
      Notification.prototype.show = function show(this: unknown) {
        shown.push(this);
      };
    });
    // The shell's main-process stream and the window's stream are both open.
    await waitFor(() => server.streams() >= streamsBefore + 2, 30_000);
    server.mock.notifyFlagged(FLAGGED);
    await waitFor(
      () => running().evaluate(() => ((globalThis as unknown as { devstationShown: unknown[] }).devstationShown.length > 0)),
      30_000,
    );
    const shown = await running().evaluate(({ Notification }) => {
      const list = (globalThis as unknown as { devstationShown: unknown[] }).devstationShown;
      return list.map((n) => (n instanceof Notification ? { title: n.title, body: n.body } : null));
    });
    expect(shown).toEqual([{ title: expect.stringContaining("flagged") as unknown, body: expect.any(String) as unknown }]);

    // The user closes the window (the app stays in the dock), then clicks the notification.
    await running().evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) w.close();
    });
    await waitFor(async () => (await windowPaths()).length === 0, 10_000);
    const opened = running().waitForEvent("window", { timeout: 30_000 });
    await running().evaluate(({ Notification }) => {
      const n = (globalThis as unknown as { devstationShown: unknown[] }).devstationShown[0];
      if (n instanceof Notification) n.emit("click");
    });
    const page = await opened;
    await page.waitForSelector(`text=Worktree ${FLAGGED}`, { timeout: 30_000 });
    expect(await page.locator(".status.flagged").count()).toBeGreaterThan(0);
    expect(await windowPaths()).toEqual([UI_PATHS.worktree(FLAGGED)]);
  });

  it("closing the window keeps the app running; the dock icon reopens the overview", async () => {
    await running().evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) w.close();
    });
    await waitFor(async () => (await windowPaths()).length === 0, 10_000);
    expect(running().process().exitCode).toBeNull();
    const opened = running().waitForEvent("window", { timeout: 30_000 });
    await running().evaluate(({ app: a }) => {
      a.emit("activate");
    });
    const page = await opened;
    await page.waitForSelector(`[data-worktree="${FLAGGED}"]`, { timeout: 30_000 });
    expect(await windowPaths()).toEqual([UI_PATHS.overview]);
  });

  it("quitting the app does not affect the daemon", async () => {
    const child = running().process();
    expect(processesWith(userData).length).toBeGreaterThan(0);
    await running().close();
    app = null;
    expect(child.exitCode ?? child.signalCode).not.toBeNull();
    // Main and helper processes are all gone, and the shell's streams are closed.
    await waitFor(() => processesWith(userData).length === 0, 30_000);
    await waitFor(() => server.streams() === streamsBefore, 30_000);
    // The daemon keeps serving and streaming.
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    const got: ServerEvent[] = [];
    const off = subscribeEvents(server.url + EVENTS_PATH, (e) => got.push(e), { retryMs: 100 });
    await waitFor(() => got.some((e) => e.type === "hello"), 10_000);
    off();
  });
});
