/**
 * Browser entry: client-side routing over the stable UI paths, screen loading through the
 * contract routes, and live updates from /api/events (health, notifications, refreshes).
 * The overview is also polled every 30 seconds so a missed event still shows within a minute.
 */
import { EVENTS_PATH, type Notification, type ServerEvent, type ServiceCheck } from "@devstation/contracts";
import { createApiClient } from "../api.ts";
import { applyHealth, parseServerEvent } from "../events.ts";
import { parseUiPath, type UiRoute } from "../routes.ts";
import { loadScreen, POLL_MS, runWorktreeAction, isWorktreeAction, type ScreenData } from "../screens.ts";
import { renderBanner, renderError, renderNav, renderScreen, renderToasts, type Connection } from "../views.ts";

function byId(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`missing #${id}`);
  return el;
}

const navEl = byId("nav");
const bannerEl = byId("banner");
const mainEl = byId("main");
const toastsEl = byId("toasts");
const api = createApiClient((url, init) => fetch(url, init), "");

let route: UiRoute = parseUiPath(location.pathname);
let data: ScreenData | null = null;
let checks: ServiceCheck[] = [];
let connection: Connection = "connecting";
let toasts: Notification[] = [];
let notice: string | null = null;
let loadSeq = 0;

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function paintChrome(): void {
  navEl.innerHTML = renderNav(route).value;
  bannerEl.innerHTML = renderBanner(checks, connection).value;
  toastsEl.innerHTML = renderToasts(toasts).value;
}

function paintMain(): void {
  if (data === null) return;
  mainEl.innerHTML = renderScreen(data, new Date(), notice).value;
  document.title = `${mainEl.querySelector("h1")?.textContent ?? ""} · Devstation`;
}

function scrollToHash(): void {
  if (location.hash.length > 1) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
}

async function load(quiet: boolean): Promise<void> {
  const seq = ++loadSeq;
  if (!quiet) mainEl.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const d = await loadScreen(api, route, new Date());
    if (seq !== loadSeq) return;
    data = d;
    if (d.screen === "overview") checks = d.overview.pipeline.checks;
    paintMain();
    paintChrome();
    if (!quiet) scrollToHash();
  } catch (err) {
    if (seq !== loadSeq || quiet) return; // a failed background refresh keeps the last good page
    data = null;
    mainEl.innerHTML = renderError(message(err)).value;
  }
}

function onLocation(): void {
  const next = parseUiPath(location.pathname);
  const samePage = data !== null && JSON.stringify(next) === JSON.stringify(route);
  route = next;
  paintChrome();
  if (samePage) {
    scrollToHash();
    return;
  }
  notice = null;
  void load(false);
}

function navigate(href: string): void {
  const u = new URL(href, location.href);
  history.pushState(null, "", u.pathname + u.search + u.hash);
  onLocation();
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRefresh(): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void load(true), 250);
}

function onEvent(e: ServerEvent): void {
  switch (e.type) {
    case "hello":
      connection = "open";
      paintChrome();
      return;
    case "health":
      checks = e.checks;
      if (data?.screen === "overview") {
        data = { ...data, overview: applyHealth(data.overview, e.checks) };
        paintMain();
      }
      paintChrome();
      return;
    case "notification":
      toasts = [e.notification, ...toasts.filter((t) => t.id !== e.notification.id)].slice(0, 5);
      paintChrome();
      return;
    case "overview.updated":
      if (route.screen === "overview") scheduleRefresh();
      return;
    case "worktree.updated":
      if (route.screen === "worktree" && route.id === e.id) scheduleRefresh();
      return;
  }
}

function connect(): void {
  const es = new EventSource(EVENTS_PATH);
  es.addEventListener("open", () => {
    connection = "open";
    paintChrome();
  });
  es.addEventListener("error", () => {
    connection = "lost"; // EventSource reconnects by itself
    paintChrome();
  });
  es.addEventListener("message", (m: MessageEvent<string>) => {
    const e = parseServerEvent(m.data);
    if (e !== null) onEvent(e);
  });
}

async function poll(): Promise<void> {
  if (route.screen === "overview") {
    await load(true);
    return;
  }
  try {
    checks = (await api.call("stackStatus")).services;
    paintChrome();
  } catch {
    // The connection banner covers an unreachable daemon.
  }
}

async function act(action: string, id: string): Promise<void> {
  if (!isWorktreeAction(action)) return;
  if (action === "reap" && !confirm(`Remove worktree ${id}? This deletes its checkout, branch, database and app logs.`)) return;
  try {
    notice = await runWorktreeAction(api, action, id);
  } catch (err) {
    notice = `Failed: ${message(err)}`;
  }
  await load(true);
}

document.addEventListener("click", (ev) => {
  const t = ev.target;
  if (!(t instanceof Element)) return;
  const dismiss = t.closest<HTMLElement>("[data-dismiss]");
  if (dismiss !== null) {
    toasts = toasts.filter((n) => n.id !== dismiss.dataset.dismiss);
    paintChrome();
    return;
  }
  const button = t.closest<HTMLButtonElement>("button[data-action]");
  if (button !== null) {
    void act(button.dataset.action ?? "", button.dataset.id ?? "");
    return;
  }
  const a = t.closest("a");
  if (a === null || ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || a.target !== "") return;
  const u = new URL(a.href);
  if (u.origin !== location.origin) return;
  ev.preventDefault();
  const toast = a.closest<HTMLElement>("[data-notification]");
  if (toast !== null) toasts = toasts.filter((n) => n.id !== toast.dataset.notification);
  navigate(u.href);
});

window.addEventListener("popstate", onLocation);
setInterval(() => void poll(), POLL_MS);
paintChrome();
connect();
void load(false);
