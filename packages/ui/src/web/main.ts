/**
 * Browser entry: client-side routing over the stable UI paths, screen loading through the
 * contract routes, and live updates from /api/events (health, notifications, refreshes).
 * The overview is also polled (POLL_MS, 15 s) so a missed event still shows within a minute, and
 * Coding Sessions reloads itself every SESSIONS_REFRESH_MS; neither runs while the page is hidden.
 */
import { AgentToolSchema, EVENTS_PATH, SETTING_PATHS, TOKEN_META, type Notification, type ServerEvent, type ServiceCheck } from "@devstation/contracts";
import { createApiClient } from "../api.ts";
import { applyHealth, parseServerEvent } from "../events.ts";
import { DEFAULT_SESSION_DAYS, SESSION_WINDOW_DAYS, canonicalPath, parseUiPath, sessionsPath, type UiRoute } from "../routes.ts";
import {
  EMPTY_DRAFT,
  draftSet,
  isWorktreeAction,
  loadScreen,
  POLL_MS,
  purgeInput,
  refreshDue,
  restartDaemon,
  runPurge,
  runWorktreeAction,
  saveSettings,
  type FormValues,
  type ScreenData,
  type SettingsDraft,
} from "../screens.ts";
import { EMPTY_PURGE, type PurgeState } from "../storage-view.ts";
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
// The daemon puts its per-daemon token in the page; settings writes need it.
const token = document.querySelector(`meta[name="${TOKEN_META}"]`)?.getAttribute("content") ?? null;
const api = createApiClient((url, init) => fetch(url, init), "", token);

// An old path (/system) shows its new URL.
if (canonicalPath(location.pathname) !== location.pathname) history.replaceState(null, "", canonicalPath(location.pathname) + location.search + location.hash);

let route: UiRoute = parseUiPath(location.pathname + location.search);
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
  // A repaint (background refresh) keeps the disclosures the user opened.
  const open = new Set([...mainEl.querySelectorAll<HTMLDetailsElement>("details[data-keep-open]")].filter((d) => d.open).map((d) => d.dataset.keepOpen));
  mainEl.innerHTML = renderScreen(data, new Date(), notice).value;
  for (const d of mainEl.querySelectorAll<HTMLDetailsElement>("details[data-keep-open]")) if (open.has(d.dataset.keepOpen)) d.open = true;
  document.title = `${mainEl.querySelector("h1")?.textContent ?? ""} · Devstation`;
}

function scrollToHash(): void {
  if (location.hash.length > 1) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
}

/**
 * `quiet`: a background refresh (keeps the page on failure, no scrolling). `inPlace`: repaint over
 * the current page instead of a loading placeholder, keeping open disclosures (filter changes).
 */
let loadedAt = 0;
async function load(quiet: boolean, inPlace = quiet): Promise<void> {
  const seq = ++loadSeq;
  if (!inPlace) mainEl.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const loaded = await loadScreen(api, route, new Date());
    if (seq !== loadSeq) return;
    // A refresh or filter change keeps the purge form and a preview awaiting confirmation.
    const d = inPlace && loaded.screen === "sessions" && data?.screen === "sessions" ? { ...loaded, purge: data.purge } : loaded;
    data = d;
    loadedAt = Date.now();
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

function onLocation(inPlace = false): void {
  const next = parseUiPath(location.pathname + location.search);
  const samePage = data !== null && JSON.stringify(next) === JSON.stringify(route);
  route = next;
  paintChrome();
  if (samePage) {
    scrollToHash();
    return;
  }
  notice = null;
  void load(false, inPlace);
}

function navigate(href: string, inPlace = false): void {
  const u = new URL(href, location.href);
  history.pushState(null, "", u.pathname + u.search + u.hash);
  onLocation(inPlace);
}

// ---------------------------------------------------------------- Coding Sessions filters

/** The URL the window, agent and repo selectors now describe. Ticking "All" clears the repo selection. */
function filterPath(changed: Element): string {
  const tool = AgentToolSchema.safeParse(mainEl.querySelector<HTMLSelectElement>("[data-tool-select]")?.value);
  const windowValue = mainEl.querySelector<HTMLSelectElement>("[data-window-select]")?.value;
  const days = SESSION_WINDOW_DAYS.find((d) => String(d) === windowValue) ?? DEFAULT_SESSION_DAYS;
  const repos = changed.hasAttribute("data-repo-all")
    ? []
    : [...mainEl.querySelectorAll<HTMLInputElement>('[data-repo-filter] input[name="repo"]')].filter((b) => b.checked).map((b) => b.value);
  return sessionsPath(repos.toSorted(), tool.success ? tool.data : null, days);
}

/** A click outside an open dropdown closes it. */
function closeDropdowns(target: Element): void {
  for (const d of document.querySelectorAll<HTMLDetailsElement>("details.dropdown[open]")) if (!d.contains(target)) d.open = false;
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

const visible = (): boolean => document.visibilityState !== "hidden";

async function poll(): Promise<void> {
  if (!visible()) return;
  if (refreshDue(route.screen, true, Date.now() - loadedAt)) {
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

// ---------------------------------------------------------------- agent telemetry purge

function purgeFormValues(form: Element): { days: string; tool: PurgeState["tool"] } {
  const days = form.querySelector<HTMLInputElement>('input[name="older_than_days"]')?.value ?? "";
  const t = form.querySelector<HTMLSelectElement>('select[name="tool"]')?.value ?? "";
  return { days, tool: t === "claude-code" || t === "codex" ? t : "" };
}

function setPurge(purge: PurgeState): void {
  if (data?.screen !== "sessions") return;
  data = { ...data, purge };
  paintMain();
}

async function previewPurge(form: Element): Promise<void> {
  const { days, tool } = purgeFormValues(form);
  const parsed = purgeInput(days, tool);
  if (!parsed.ok) {
    setPurge({ days, tool, preview: null, error: parsed.error });
    return;
  }
  try {
    const preview = await api.call("agentPurgePreview", { body: parsed.input });
    setPurge({ days, tool, preview, error: null });
    document.querySelector("[data-purge-preview]")?.scrollIntoView();
  } catch (err) {
    setPurge({ days, tool, preview: null, error: `Preview failed: ${message(err)}` });
  }
}

async function confirmPurge(): Promise<void> {
  if (data?.screen !== "sessions" || data.purge.preview === null) return;
  const p = data.purge.preview;
  try {
    notice = await runPurge(api, p.tool === null ? { older_than_days: p.older_than_days } : { older_than_days: p.older_than_days, tool: p.tool });
    setPurge(EMPTY_PURGE);
    await load(true);
  } catch (err) {
    notice = `Purge failed: ${message(err)}`;
    setPurge({ ...data.purge, preview: null });
  }
}

// ---------------------------------------------------------------- settings

function readForm(): FormValues {
  const values: FormValues = {};
  for (const p of SETTING_PATHS) {
    const el = document.querySelector<HTMLInputElement>(`[data-settings-form] input[name="${p}"]`);
    if (el === null) continue;
    values[p] = el.type === "checkbox" ? el.checked : el.value;
  }
  return values;
}

function setDraft(draft: SettingsDraft): void {
  if (data?.screen !== "settings") return;
  data = { ...data, draft };
  paintMain();
}

async function save(confirmed: boolean): Promise<void> {
  if (data?.screen !== "settings") return;
  const values = confirmed ? data.draft.values : readForm();
  const set = confirmed ? data.draft.set : draftSet(data.config, values);
  try {
    const out = await saveSettings(api, set, confirmed);
    switch (out.kind) {
      case "nothing":
        notice = "Nothing changed.";
        setDraft(EMPTY_DRAFT);
        return;
      case "preview":
        notice = null;
        setDraft({ values, errors: {}, set, preview: out.preview });
        document.querySelector("[data-retention-preview]")?.scrollIntoView();
        return;
      case "invalid":
        notice = out.message;
        setDraft({ values, errors: out.errors, set: {}, preview: null });
        return;
      case "saved":
        notice = out.message;
        await load(true);
        return;
    }
  } catch (err) {
    notice = `Failed: ${message(err)}`;
    setDraft({ values, errors: {}, set: {}, preview: null });
  }
}

function resetField(button: HTMLElement): void {
  const input = document.querySelector<HTMLInputElement>(`[data-settings-form] input[name="${button.dataset.field ?? ""}"]`);
  if (input === null) return;
  const def = button.dataset.defaultValue ?? "";
  if (input.type === "checkbox") input.checked = def === "true";
  else input.value = def;
  input.closest(".setting")?.classList.add("edited");
}

async function restart(): Promise<void> {
  try {
    const r = await restartDaemon(api);
    notice = r.message;
    paintMain();
    if (!r.restarting) return;
    // Reload once the new process answers (a changed daemon port means a new address: the notice says so).
    const before = (await api.call("health").catch(() => null))?.pid;
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      const h = await api.call("health").catch(() => null);
      if (h !== null && h.pid !== before) {
        location.reload();
        return;
      }
    }
    notice = "The daemon has not answered here for a minute. If its port changed, open the new address.";
    paintMain();
  } catch (err) {
    notice = `Failed: ${message(err)}`;
    paintMain();
  }
}

async function settingsAction(action: string, button: HTMLElement): Promise<boolean> {
  switch (action) {
    case "reset-field":
      resetField(button);
      return true;
    case "confirm-save":
      await save(true);
      return true;
    case "cancel-save":
      notice = "Not saved.";
      setDraft(EMPTY_DRAFT);
      return true;
    case "confirm-purge":
      await confirmPurge();
      return true;
    case "cancel-purge":
      if (data?.screen === "sessions") setPurge({ ...data.purge, preview: null });
      return true;
    case "restart-daemon":
      if (confirm("Restart devstationd now? Collection pauses for a few seconds.")) await restart();
      return true;
    default:
      return false;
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
  closeDropdowns(t);
  const dismiss = t.closest<HTMLElement>("[data-dismiss]");
  if (dismiss !== null) {
    toasts = toasts.filter((n) => n.id !== dismiss.dataset.dismiss);
    paintChrome();
    return;
  }
  const button = t.closest<HTMLButtonElement>("button[data-action]");
  if (button !== null && button.type !== "submit") {
    const action = button.dataset.action ?? "";
    void settingsAction(action, button).then((handled) => (handled ? undefined : act(action, button.dataset.id ?? "")));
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

document.addEventListener("submit", (ev) => {
  if (!(ev.target instanceof HTMLFormElement)) return;
  if (ev.target.hasAttribute("data-purge-form")) {
    ev.preventDefault();
    void previewPurge(ev.target);
    return;
  }
  if (!ev.target.hasAttribute("data-settings-form")) return;
  ev.preventDefault();
  void save(false);
});

document.addEventListener("input", (ev) => {
  // Keep what is typed in the purge form across background repaints (no repaint here).
  const purgeForm = ev.target instanceof Element ? ev.target.closest("[data-purge-form]") : null;
  if (purgeForm !== null && data?.screen === "sessions") data = { ...data, purge: { ...data.purge, ...purgeFormValues(purgeForm) } };
  if (ev.target instanceof HTMLInputElement) ev.target.closest(".setting")?.classList.add("edited");
});

document.addEventListener("change", (ev) => {
  const t = ev.target;
  if (!(t instanceof Element) || t.closest("[data-filters]") === null) return;
  navigate(filterPath(t), true);
});

window.addEventListener("popstate", () => {
  onLocation();
});
setInterval(() => void poll(), POLL_MS);
document.addEventListener("visibilitychange", () => {
  if (data !== null && refreshDue(route.screen, visible(), Date.now() - loadedAt)) void load(true);
});
paintChrome();
connect();
void load(false);
