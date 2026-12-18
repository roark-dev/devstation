/**
 * Electron main process: adapts Electron to `ShellHost` and starts the shell. Everything with
 * behaviour lives in core.ts. Built by `node packages/ui/scripts/build.ts --shell` into
 * packages/ui/shell/dist/main.mjs; never part of the web bundle.
 */
import fs from "node:fs";
import os from "node:os";
import { app, BrowserWindow, Notification, shell } from "electron";
import { findDeepLink, resolveDaemonUrl, startShell, type ShellWindow } from "./core.ts";
import { subscribeEvents } from "./sse.ts";

const baseUrl = resolveDaemonUrl(process.env, (p) => fs.readFileSync(p, "utf8"), os.homedir());

function createWindow(): ShellWindow {
  const w = new BrowserWindow({
    width: 1320,
    height: 880,
    title: "Devstation",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // Links off the daemon's origin open in the default browser, never inside the shell.
  w.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (ev, url) => {
    if (new URL(url).origin !== new URL(baseUrl).origin) {
      ev.preventDefault();
      void shell.openExternal(url);
    }
  });
  return {
    loadURL: (url) => w.loadURL(url),
    show: () => {
      w.show();
    },
    focus: () => {
      w.focus();
    },
    isDestroyed: () => w.isDestroyed(),
    onClosed: (fn) => {
      w.on("closed", fn);
    },
  };
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAsDefaultProtocolClient("devstation");
  const urlHandlers: ((url: string) => void)[] = [];
  let launchUrl = findDeepLink(process.argv);
  const deliver = (url: string): void => {
    if (urlHandlers.length === 0) launchUrl = url;
    for (const h of urlHandlers) h(url);
  };
  app.on("open-url", (ev, url) => {
    ev.preventDefault();
    deliver(url);
  });
  app.on("second-instance", (_ev, argv) => {
    deliver(findDeepLink(argv) ?? "devstation://");
  });
  // The shell stays in the dock with no window, as macOS apps do; quitting it leaves the daemon running.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  void app.whenReady().then(() => {
    startShell(
      {
        createWindow,
        showNotification: (n) => {
          const native = new Notification({ title: n.title, body: n.body });
          native.on("click", n.onClick);
          native.show();
        },
        onOpenUrl: (fn) => {
          urlHandlers.push(fn);
        },
        onActivate: (fn) => {
          app.on("activate", fn);
        },
        onBeforeQuit: (fn) => {
          app.on("before-quit", fn);
        },
        subscribe: (url, onEvent) => subscribeEvents(url, onEvent),
      },
      { baseUrl, initialUrl: launchUrl },
    );
  });
}
