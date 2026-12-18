import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { EVENTS_PATH, UI_PATHS, type ServerEvent } from "@devstation/contracts";
import { findDeepLink, resolveDaemonUrl, startShell, toUiPath, type ShellHost, type ShellNotification } from "../src/shell/core.ts";

const BASE = "http://127.0.0.1:4700";

/** Electron replaced by a recording fake: windows, notifications and app events. */
function fakeHost() {
  const windows: { urls: string[]; shown: number; destroyed: boolean; closed: (() => void)[] }[] = [];
  const notifications: ShellNotification[] = [];
  const subs: { url: string; onEvent: (e: ServerEvent) => void; off: boolean }[] = [];
  const openUrl: ((u: string) => void)[] = [];
  const activate: (() => void)[] = [];
  const beforeQuit: (() => void)[] = [];
  const host: ShellHost = {
    createWindow() {
      const w = { urls: [] as string[], shown: 0, destroyed: false, closed: [] as (() => void)[] };
      windows.push(w);
      return {
        loadURL: (u) => {
          w.urls.push(u);
          return Promise.resolve();
        },
        show: () => {
          w.shown++;
        },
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
    onActivate: (fn) => {
      activate.push(fn);
    },
    onBeforeQuit: (fn) => {
      beforeQuit.push(fn);
    },
    subscribe: (url, onEvent) => {
      const s = { url, onEvent, off: false };
      subs.push(s);
      return () => {
        s.off = true;
      };
    },
  };
  const closeWindow = (i: number): void => {
    const w = windows[i];
    if (w === undefined) throw new Error("no window");
    w.destroyed = true;
    for (const fn of w.closed) fn();
  };
  const emit = (e: ServerEvent): void => {
    for (const s of subs) if (!s.off) s.onEvent(e);
  };
  return { host, windows, notifications, subs, openUrl, activate, beforeQuit, closeWindow, emit };
}

const flagged: ServerEvent = {
  type: "notification",
  notification: { id: "n1", at: "2026-12-18T04:20:00.000Z", level: "warning", title: "Worktree feat/x is flagged", body: "dirty", link: UI_PATHS.worktree("fixture-feat-x-1a2b") },
};

describe("desktop shell (Electron mocked)", () => {
  it("opens one window on the daemon and subscribes to the event stream", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    expect(f.windows).toHaveLength(1);
    expect(f.windows[0]?.urls).toEqual([`${BASE}/`]);
    expect(f.subs.map((s) => s.url)).toEqual([`${BASE}${EVENTS_PATH}`]);
  });

  it("a flagged worktree's notification opens the worktree's page", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    f.emit(flagged);
    expect(f.notifications.map((n) => n.title)).toEqual(["Worktree feat/x is flagged"]);
    f.notifications[0]?.onClick();
    expect(f.windows).toHaveLength(1);
    expect(f.windows[0]?.urls.at(-1)).toBe(`${BASE}/worktrees/fixture-feat-x-1a2b`);
    expect(f.windows[0]?.shown).toBe(2);
  });

  it("other events raise no notification", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    f.emit({ type: "health", at: "2026-12-18T04:20:00.000Z", checks: [] });
    f.emit({ type: "overview.updated", at: "2026-12-18T04:20:00.000Z" });
    expect(f.notifications).toEqual([]);
  });

  it("a notification clicked after the window was closed opens a new window", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    f.closeWindow(0);
    f.emit(flagged);
    f.notifications[0]?.onClick();
    expect(f.windows).toHaveLength(2);
    expect(f.windows[1]?.urls).toEqual([`${BASE}/worktrees/fixture-feat-x-1a2b`]);
  });

  it("closing the window keeps the event stream; quitting only unsubscribes it", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    f.closeWindow(0);
    expect(f.subs[0]?.off).toBe(false);
    for (const fn of f.beforeQuit) fn();
    expect(f.subs[0]?.off).toBe(true);
  });

  it("devstation:// links open the matching page; unknown links open the overview", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE, initialUrl: "devstation://sessions/abc" });
    expect(f.windows[0]?.urls).toEqual([`${BASE}/sessions/abc`]);
    for (const fn of f.openUrl) fn("devstation://worktrees/fixture-main-e205");
    for (const fn of f.openUrl) fn("devstation://nope");
    expect(f.windows[0]?.urls.slice(1)).toEqual([`${BASE}/worktrees/fixture-main-e205`, `${BASE}/`]);
  });

  it("the dock icon reopens a window only when none is open", () => {
    const f = fakeHost();
    startShell(f.host, { baseUrl: BASE });
    for (const fn of f.activate) fn();
    expect(f.windows).toHaveLength(1);
    f.closeWindow(0);
    for (const fn of f.activate) fn();
    expect(f.windows).toHaveLength(2);
  });

  it("notification links never leave the daemon's origin", async () => {
    expect(toUiPath("//evil.example/x")).toBe("/");
    expect(toUiPath("https://evil.example/")).toBe("/");
    expect(toUiPath(null)).toBe("/");
    expect(toUiPath("/nope")).toBe("/");
    expect(toUiPath("/sessions?tool=codex")).toBe("/sessions?tool=codex");
    await fc.assert(
      fc.property(fc.string(), (s) => {
        const p = toUiPath(s);
        expect(new URL(p, BASE).origin).toBe(BASE);
      }),
    );
  });
});

function read(files: Record<string, string>): (p: string) => string {
  return (p) => {
    const v = files[p];
    if (v === undefined) throw new Error("ENOENT");
    return v;
  };
}

describe("shell configuration", () => {
  it("finds the daemon: DEVSTATION_URL, then config.json's daemon port, then 4700", () => {
    expect(resolveDaemonUrl({ DEVSTATION_URL: "http://127.0.0.1:5000/" }, read({}), "/home/u")).toBe("http://127.0.0.1:5000");
    expect(resolveDaemonUrl({}, read({ "/home/u/.devstation/config.json": '{"ports":{"daemon":4800}}' }), "/home/u")).toBe("http://127.0.0.1:4800");
    expect(resolveDaemonUrl({ DEVSTATION_HOME: "/s" }, read({ "/s/config.json": '{"ports":{"daemon":4900}}' }), "/home/u")).toBe("http://127.0.0.1:4900");
    expect(resolveDaemonUrl({}, read({ "/home/u/.devstation/config.json": "not json" }), "/home/u")).toBe("http://127.0.0.1:4700");
    expect(resolveDaemonUrl({}, read({}), "/home/u")).toBe("http://127.0.0.1:4700");
  });

  it("finds a deep link among process arguments", () => {
    expect(findDeepLink(["/Applications/Devstation", "--flag", "devstation://worktrees/x"])).toBe("devstation://worktrees/x");
    expect(findDeepLink(["electron", "main.mjs"])).toBeNull();
  });
});
