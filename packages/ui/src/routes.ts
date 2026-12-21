/**
 * Client routes. Paths come from the contract's UI_PATHS; parsing is the inverse, so every
 * stable URL (and `devstation://<path>` deep link) maps to exactly one screen.
 */
import { AgentToolSchema, LEGACY_UI_PATHS, UI_PATHS, matchPath, type AgentTool } from "@devstation/contracts";

/** The Coding Sessions windows offered, in days; the default is the last 30 days. */
export const SESSION_WINDOW_DAYS = [1, 7, 30, 90, 365] as const;
export type SessionDays = (typeof SESSION_WINDOW_DAYS)[number];
export const DEFAULT_SESSION_DAYS: SessionDays = 30;

function sessionDaysOf(v: string | null): SessionDays | null {
  return SESSION_WINDOW_DAYS.find((d) => String(d) === v) ?? null;
}

export type UiRoute =
  | { screen: "overview" | "appLogs" | "spend" | "settings" | "review" }
  /**
   * Coding Sessions filters. `repos`: only sessions of these repos (`?repo=a&repo=b`; sorted, never
   * empty: absent means every repo). `tool`: one agent (`?tool=codex`; absent means all agents).
   * `days`: the window (`?days=7`), one of SESSION_WINDOW_DAYS; absent means DEFAULT_SESSION_DAYS.
   */
  | { screen: "sessions"; repos?: string[]; tool?: AgentTool; days?: SessionDays }
  | { screen: "worktree" | "session" | "trace"; id: string }
  | { screen: "not_found"; path: string };

export function uiPathOf(r: UiRoute): string {
  switch (r.screen) {
    case "overview":
      return UI_PATHS.overview;
    case "sessions":
      return sessionsPath(r.repos ?? [], r.tool ?? null, r.days ?? DEFAULT_SESSION_DAYS);
    case "appLogs":
      return UI_PATHS.appLogs;
    case "spend":
      return UI_PATHS.spend;
    case "settings":
      return UI_PATHS.settings;
    case "review":
      return UI_PATHS.review;
    case "worktree":
      return UI_PATHS.worktree(r.id);
    case "session":
      return UI_PATHS.session(r.id);
    case "trace":
      return UI_PATHS.trace(r.id);
    case "not_found":
      return r.path;
  }
}

/** The Coding Sessions URL for a filter: `?tool=`, one `repo=` per repo, then `days=` unless the default. */
export function sessionsPath(repos: readonly string[], tool: AgentTool | null, days: SessionDays = DEFAULT_SESSION_DAYS): string {
  const q = new URLSearchParams();
  if (tool !== null) q.append("tool", tool);
  for (const r of repos) q.append("repo", r);
  if (days !== DEFAULT_SESSION_DAYS) q.append("days", String(days));
  const query = q.toString();
  return query === "" ? UI_PATHS.sessions : `${UI_PATHS.sessions}?${query}`;
}

function sessionsRoute(query: string): UiRoute {
  const q = new URLSearchParams(query);
  const repos = [...new Set(q.getAll("repo").filter((r) => r !== ""))].toSorted();
  const tool = AgentToolSchema.safeParse(q.get("tool"));
  const days = sessionDaysOf(q.get("days"));
  return {
    screen: "sessions",
    ...(repos.length === 0 ? {} : { repos }),
    ...(tool.success ? { tool: tool.data } : {}),
    ...(days === null || days === DEFAULT_SESSION_DAYS ? {} : { days }),
  };
}

const STATIC: Record<string, UiRoute> = {
  [UI_PATHS.overview]: { screen: "overview" },
  [UI_PATHS.sessions]: { screen: "sessions" },
  [UI_PATHS.appLogs]: { screen: "appLogs" },
  [UI_PATHS.spend]: { screen: "spend" },
  [UI_PATHS.settings]: { screen: "settings" },
  [UI_PATHS.review]: { screen: "review" },
};

/** `UI_PATHS.worktree` etc. encode their argument, so build the `:id` pattern from a placeholder. */
function patternOf(fn: (id: string) => string): string {
  return fn("~").replace(/~$/, ":id");
}

const WITH_ID: { pattern: string; screen: "worktree" | "session" | "trace" }[] = [
  { pattern: patternOf(UI_PATHS.worktree), screen: "worktree" },
  { pattern: patternOf(UI_PATHS.session), screen: "session" },
  { pattern: patternOf(UI_PATHS.trace), screen: "trace" },
];

function safeMatch(pattern: string, path: string): Record<string, string> | null {
  try {
    return matchPath(pattern, path);
  } catch {
    return null; // malformed percent-encoding
  }
}

const trimSlash = (pathname: string): string => (pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname);

/** An old UI path's new home (`/system` → `/settings`); any other path unchanged. */
export function canonicalPath(pathname: string): string {
  return LEGACY_UI_PATHS[trimSlash(pathname)] ?? pathname;
}

/** Parses a URL pathname, with or without its query, into a route. Old paths open their new screen. */
export function parseUiPath(pathAndQuery: string): UiRoute {
  const q = pathAndQuery.indexOf("?");
  const pathname = q >= 0 ? pathAndQuery.slice(0, q) : pathAndQuery;
  const path = trimSlash(canonicalPath(pathname));
  const s = STATIC[path];
  if (s?.screen === "sessions") return sessionsRoute(q >= 0 ? pathAndQuery.slice(q + 1) : "");
  if (s !== undefined) return s;
  for (const { pattern, screen } of WITH_ID) {
    const id = safeMatch(pattern, path)?.id;
    if (id !== undefined && id !== "") return { screen, id };
  }
  return { screen: "not_found", path: pathname };
}

export const DEEP_LINK_SCHEME = "devstation:";

/**
 * `devstation://worktrees/<id>` (or `devstation:///worktrees/<id>`) to the UI path
 * `/worktrees/<id>`, keeping any query. Null for other schemes or unknown paths.
 */
export function parseDeepLink(url: string): string | null {
  if (!url.toLowerCase().startsWith(DEEP_LINK_SCHEME)) return null;
  let rest = url.slice(DEEP_LINK_SCHEME.length).replace(/^\/+/, "");
  const hash = rest.indexOf("#");
  if (hash >= 0) rest = rest.slice(0, hash);
  const q = rest.indexOf("?");
  const pathname = canonicalPath(`/${q >= 0 ? rest.slice(0, q) : rest}`);
  const query = q >= 0 ? rest.slice(q) : "";
  if (parseUiPath(pathname).screen === "not_found") return null;
  return pathname + query;
}

/** Navigation: six screens plus the reserved Review slot. Worktrees opens the overview's stack. */
export const NAV: readonly { label: string; path: string; screens: readonly UiRoute["screen"][] }[] = [
  { label: "Overview", path: UI_PATHS.overview, screens: ["overview"] },
  { label: "Worktrees", path: `${UI_PATHS.overview}#worktrees`, screens: ["worktree"] },
  { label: "Coding Sessions", path: UI_PATHS.sessions, screens: ["sessions", "session"] },
  { label: "App logs", path: UI_PATHS.appLogs, screens: ["appLogs", "trace"] },
  { label: "Spend", path: UI_PATHS.spend, screens: ["spend"] },
  { label: "Settings", path: UI_PATHS.settings, screens: ["settings"] },
  { label: "Review", path: UI_PATHS.review, screens: ["review"] },
];
