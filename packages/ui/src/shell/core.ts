/**
 * The desktop shell's behaviour with Electron injected (`ShellHost`), so it can be tested
 * without a window. It holds no state beyond the current window: one window on the daemon's
 * web UI, native notifications from /api/events, and devstation:// links. It never starts
 * or stops the daemon, so closing the window or quitting cannot interrupt collection.
 */
import path from "node:path";
import { EVENTS_PATH, UI_PATHS, type ServerEvent } from "@devstation/contracts";
import { DEEP_LINK_SCHEME, parseDeepLink, parseUiPath } from "../routes.ts";

export interface ShellWindow {
  loadURL(url: string): Promise<void>;
  show(): void;
  focus(): void;
  isDestroyed(): boolean;
  onClosed(fn: () => void): void;
}

export interface ShellNotification {
  title: string;
  body: string;
  onClick: () => void;
}

export interface ShellHost {
  createWindow(): ShellWindow;
  showNotification(n: ShellNotification): void;
  /** devstation:// links: macOS `open-url`, or a second instance's argv. */
  onOpenUrl(fn: (url: string) => void): void;
  /** Dock icon clicked. */
  onActivate(fn: () => void): void;
  onBeforeQuit(fn: () => void): void;
  /** Subscribes to the SSE stream at `url`; returns an unsubscribe function. */
  subscribe(url: string, onEvent: (e: ServerEvent) => void): () => void;
}

export interface ShellOptions {
  baseUrl: string;
  /** A devstation:// link the app was launched with. */
  initialUrl?: string | null;
  /** Retry delay when the daemon is not answering yet. */
  retryMs?: number;
}

/** A notification's link as a same-origin UI path; anything else opens the overview. */
export function toUiPath(link: string | null): string {
  if (link === null || !link.startsWith("/") || link.startsWith("//") || link.includes("\\")) return UI_PATHS.overview;
  const pathname = link.split(/[?#]/)[0] ?? "";
  return parseUiPath(pathname).screen === "not_found" ? UI_PATHS.overview : link;
}

function fromDeepLink(url: string): string {
  return parseDeepLink(url) ?? UI_PATHS.overview;
}

export function startShell(host: ShellHost, opts: ShellOptions): { open(uiPath: string): void } {
  const retryMs = opts.retryMs ?? 3000;
  let win: ShellWindow | null = null;

  const load = (w: ShellWindow, url: string): void => {
    w.loadURL(url).catch(() => {
      // Daemon not up yet (or restarting): try again while the window is open.
      setTimeout(() => {
        if (!w.isDestroyed()) load(w, url);
      }, retryMs);
    });
  };

  const open = (uiPath: string): void => {
    if (win === null || win.isDestroyed()) {
      const w = host.createWindow();
      w.onClosed(() => {
        if (win === w) win = null;
      });
      win = w;
    }
    load(win, new URL(uiPath, opts.baseUrl).toString());
    win.show();
    win.focus();
  };

  open(opts.initialUrl == null ? UI_PATHS.overview : fromDeepLink(opts.initialUrl));
  const unsubscribe = host.subscribe(opts.baseUrl + EVENTS_PATH, (e) => {
    if (e.type !== "notification") return;
    const n = e.notification;
    host.showNotification({ title: n.title, body: n.body, onClick: () => { open(toUiPath(n.link)); } });
  });
  host.onOpenUrl((url) => {
    open(fromDeepLink(url));
  });
  host.onActivate(() => {
    if (win === null || win.isDestroyed()) open(UI_PATHS.overview);
  });
  host.onBeforeQuit(unsubscribe);
  return { open };
}

/** DEVSTATION_URL, else `ports.daemon` from `$DEVSTATION_HOME/config.json` (default `~/.devstation`), else 4700. */
export function resolveDaemonUrl(env: Record<string, string | undefined>, readFile: (p: string) => string, home: string): string {
  const explicit = env.DEVSTATION_URL;
  if (explicit !== undefined && explicit !== "") return explicit.replace(/\/+$/, "");
  let port = 4700;
  try {
    const cfg = JSON.parse(readFile(path.join(env.DEVSTATION_HOME ?? path.join(home, ".devstation"), "config.json"))) as { ports?: { daemon?: unknown } };
    const p = cfg.ports?.daemon;
    if (typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536) port = p;
  } catch {
    // No or unreadable config: the default port applies.
  }
  return `http://127.0.0.1:${port}`;
}

export function findDeepLink(argv: readonly string[]): string | null {
  return argv.find((a) => a.toLowerCase().startsWith(DEEP_LINK_SCHEME)) ?? null;
}
