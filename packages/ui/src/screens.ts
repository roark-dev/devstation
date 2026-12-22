/**
 * Screen data loaders. Each screen's data comes only from contract routes through the
 * typed client; rendering lives in views.ts and is pure.
 */
import { AgentPurgeInputSchema, FieldErrorsSchema, SETTING_FIELDS, SETTING_PATHS, getPath, type AgentPurgeInput } from "@devstation/contracts";
import { formatBytes } from "./format.ts";
import type {
  AgentInsightsOutput,
  AgentTool,
  ConfigPreview,
  ConfigView,
  Overview,
  RequestListItem,
  SessionListItem,
  SessionView,
  TimelineEntry,
  TokenSpendOutput,
  SettingPath,
  SettingValue,
  StoragePanel,
  WorktreeDetail,
} from "@devstation/contracts";
import type { z } from "zod";
import type { ROUTES } from "@devstation/contracts";
import { ApiCallError, type ApiClient } from "./api.ts";
import { DEFAULT_SESSION_DAYS, type SessionDays, type UiRoute } from "./routes.ts";
import { EMPTY_PURGE, type PurgeState } from "./storage-view.ts";

export type SystemInfo = z.output<(typeof ROUTES)["system"]["response"]>;
export type SpanSummary = Extract<z.output<(typeof ROUTES)["telemetryGet"]["response"]>, { view: "summary" }>["spans"][number];

export type ScreenData =
  | { screen: "overview"; overview: Overview }
  | { screen: "worktree"; detail: WorktreeDetail; sessions: SessionListItem[]; requests: RequestListItem[] }
  /**
   * Filters in effect: `selected` repos (empty: all) and `tool` (null: all agents). `repos`: every
   * repo seen in the window, whatever the filters. `items` and `insights` (agent_insights; the
   * dashboard shows its overall figures) follow the filters; `storage` does not.
   */
  | { screen: "sessions"; items: SessionListItem[]; selected: string[]; tool: AgentTool | null; days: SessionDays; repos: string[]; insights: AgentInsightsOutput; storage: StoragePanel; purge: PurgeState }
  | { screen: "session"; id: string; summary: SessionView | null; timeline: TimelineEntry[] }
  | { screen: "appLogs"; items: RequestListItem[] }
  | { screen: "trace"; id: string; canonical: RequestListItem[]; spans: SpanSummary[]; timeline: TimelineEntry[] }
  | { screen: "spend"; from: string; byDay: TokenSpendOutput; byTool: TokenSpendOutput; byModel: TokenSpendOutput; byWorktree: TokenSpendOutput }
  | { screen: "settings"; info: SystemInfo; config: ConfigView; draft: SettingsDraft }
  | { screen: "review" }
  | { screen: "not_found"; path: string };

const DAY_MS = 86_400_000;

export const WINDOWS = { sessionsDays: 7, appLogsDays: 1, spendDays: 30 } as const;

/**
 * How often the overview refetches even without events. The daemon's health job runs every
 * 30 s, so a missed event still shows within 30 + 15 = 45 s, inside the 60-second check.
 */
export const POLL_MS = 15_000;

/**
 * Coding Sessions reloads itself this often while the page is visible. The indexer picks up new
 * telemetry every 30 s (`jobs.indexer_seconds`); a warm reload costs the daemon about 0.2 s.
 */
export const SESSIONS_REFRESH_MS = 60_000;

/**
 * Whether a background poll reloads the current screen. Nothing reloads while the page is hidden
 * (a minimised window, a background tab); returning to it reloads a stale page at once.
 */
export function refreshDue(screen: UiRoute["screen"], visible: boolean, sinceLoadMs: number): boolean {
  if (!visible) return false;
  if (screen === "overview") return true;
  if (screen === "sessions") return sinceLoadMs >= SESSIONS_REFRESH_MS;
  return false;
}

function daysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY_MS).toISOString();
}

export async function loadScreen(api: ApiClient, route: UiRoute, now: Date): Promise<ScreenData> {
  switch (route.screen) {
    case "overview":
      return { screen: "overview", overview: await api.call("overview") };
    case "worktree": {
      const from = daysBefore(now, WINDOWS.sessionsDays);
      const [detail, sessions, requests] = await Promise.all([
        api.call("worktreeGet", { params: { id: route.id } }),
        api.call("telemetryList", { body: { kind: "agent", worktree: route.id, from, limit: 20 } }),
        api.call("telemetryList", { body: { kind: "app", worktree: route.id, from: daysBefore(now, WINDOWS.appLogsDays), limit: 20 } }),
      ]);
      return {
        screen: "worktree",
        detail,
        sessions: sessions.kind === "agent" ? sessions.items : [],
        requests: requests.kind === "app" ? requests.items : [],
      };
    }
    case "sessions": {
      const days = route.days ?? DEFAULT_SESSION_DAYS;
      const from = daysBefore(now, days);
      const to = now.toISOString();
      const selected = route.repos ?? [];
      const tool = route.tool ?? null;
      const filter = { ...(selected.length === 0 ? {} : { repo: selected }), ...(tool === null ? {} : { tool }) };
      const filtered = selected.length > 0 || tool !== null;
      const [all, insights, storage, picked] = await Promise.all([
        api.call("telemetryList", { body: { kind: "agent", from, to, limit: 200 } }),
        api.call("agentInsights", { body: { from, to, ...filter } }),
        api.call("storage"),
        filtered ? api.call("telemetryList", { body: { kind: "agent", from, to, limit: 200, ...filter } }) : null,
      ]);
      const allItems = all.kind === "agent" ? all.items : [];
      const repos = [...new Set(allItems.flatMap((i) => (i.repo === null ? [] : [i.repo])))].toSorted();
      const items = picked === null ? allItems : picked.kind === "agent" ? picked.items : [];
      return { screen: "sessions", items, selected, tool, days, repos, insights, storage, purge: EMPTY_PURGE };
    }
    case "session": {
      const [summary, timeline] = await Promise.all([
        api.call("telemetryGet", { body: { kind: "agent", id: route.id, view: "summary" } }),
        api.call("telemetryGet", { body: { kind: "agent", id: route.id, view: "timeline" } }),
      ]);
      return {
        screen: "session",
        id: route.id,
        summary: summary.view === "summary" ? summary.session : null,
        timeline: timeline.view === "timeline" ? timeline.entries : [],
      };
    }
    case "appLogs": {
      const out = await api.call("telemetryList", { body: { kind: "app", from: daysBefore(now, WINDOWS.appLogsDays), limit: 200 } });
      return { screen: "appLogs", items: out.kind === "app" ? out.items : [] };
    }
    case "trace": {
      const [summary, timeline] = await Promise.all([
        api.call("telemetryGet", { body: { kind: "app", id: route.id, view: "summary" } }),
        api.call("telemetryGet", { body: { kind: "app", id: route.id, view: "timeline" } }),
      ]);
      return {
        screen: "trace",
        id: route.id,
        canonical: summary.view === "summary" ? summary.canonical : [],
        spans: summary.view === "summary" ? summary.spans : [],
        timeline: timeline.view === "timeline" ? timeline.entries : [],
      };
    }
    case "spend": {
      const from = daysBefore(now, WINDOWS.spendDays);
      const to = now.toISOString();
      const [byDay, byTool, byModel, byWorktree] = await Promise.all(
        (["day", "tool", "model", "worktree"] as const).map((group_by) => api.call("tokenSpend", { body: { group_by, from, to } })),
      );
      if (byDay === undefined || byTool === undefined || byModel === undefined || byWorktree === undefined) throw new Error("spend: missing response");
      return { screen: "spend", from, byDay, byTool, byModel, byWorktree };
    }
    case "settings": {
      const [info, config] = await Promise.all([api.call("system"), api.call("configGet")]);
      return { screen: "settings", info, config, draft: EMPTY_DRAFT };
    }
    case "review":
      return { screen: "review" };
    case "not_found":
      return { screen: "not_found", path: route.path };
  }
}

const WORKTREE_ACTIONS = ["keep", "unkeep", "reap-preview", "reap"] as const;
export type WorktreeAction = (typeof WORKTREE_ACTIONS)[number];

export function isWorktreeAction(s: string): s is WorktreeAction {
  return (WORKTREE_ACTIONS as readonly string[]).includes(s);
}

/** Runs a worktree action and returns a one-line result for the page. Errors propagate. */
export async function runWorktreeAction(api: ApiClient, action: WorktreeAction, id: string): Promise<string> {
  switch (action) {
    case "keep": {
      const e = await api.call("worktreeKeep", { params: { id }, body: { hours: 24 } });
      return `Kept until ${e.keep_until ?? "further notice"}.`;
    }
    case "unkeep":
      await api.call("worktreeKeep", { params: { id }, body: { hours: null } });
      return "Keep cleared; the reaper's normal rules apply.";
    case "reap-preview": {
      const r = await api.call("worktreeRemove", { params: { id }, body: { dry_run: true } });
      return `Dry run: ${r.decision.decision}. ${r.decision.explanation}`;
    }
    case "reap": {
      const r = await api.call("worktreeRemove", { params: { id }, body: { dry_run: false } });
      return r.removed ? "Removed." : `Not removed: ${r.decision.explanation}`;
    }
  }
}

// ---------------------------------------------------------------- settings

/** Raw form values by setting: text for number and endpoint fields, a boolean for switches. */
export type FormValues = Partial<Record<SettingPath, string | boolean>>;

/** The Settings form between a save attempt and its outcome: entered values, errors, a pending preview. */
export interface SettingsDraft {
  values: FormValues;
  errors: Record<string, string>;
  /** The patch awaiting confirmation, and what it would delete. */
  set: Partial<Record<SettingPath, SettingValue>>;
  preview: ConfigPreview | null;
}

export const EMPTY_DRAFT: SettingsDraft = { values: {}, errors: {}, set: {}, preview: null };

/** One form value as the setting's type; text that is not a number stays text, so the daemon names the error. */
function typed(path: SettingPath, raw: string | boolean): SettingValue {
  if (typeof raw === "boolean") return raw;
  const text = raw.trim();
  const { kind } = SETTING_FIELDS[path];
  if (kind === "endpoint_or_aws") return text === "" ? null : text;
  if (kind === "endpoint" || kind === "boolean") return text;
  return text !== "" && Number.isFinite(Number(text)) ? Number(text) : text;
}

/** The patch for a form: every field whose value differs from the saved config. */
export function draftSet(view: ConfigView, values: FormValues): Partial<Record<SettingPath, SettingValue>> {
  const set: Partial<Record<SettingPath, SettingValue>> = {};
  for (const p of SETTING_PATHS) {
    const raw = values[p];
    if (raw === undefined) continue;
    const v = typed(p, raw);
    if (JSON.stringify(v) !== JSON.stringify(getPath(view.saved, p))) set[p] = v;
  }
  return set;
}

export type SaveOutcome =
  | { kind: "nothing" }
  | { kind: "preview"; preview: ConfigPreview }
  | { kind: "invalid"; errors: Record<string, string>; message: string }
  | { kind: "saved"; message: string };

/**
 * Saves a settings patch. Without `confirm`, a patch that shortens retention returns its preview
 * instead of saving; refused values come back as field errors. Other failures propagate.
 */
export async function saveSettings(api: ApiClient, set: Partial<Record<SettingPath, SettingValue>>, confirm: boolean): Promise<SaveOutcome> {
  if (Object.keys(set).length === 0) return { kind: "nothing" };
  try {
    if (!confirm) {
      const p = await api.call("configPreview", { body: { set } });
      if (p.needs_confirmation) return { kind: "preview", preview: p };
    }
    const r = await api.call("configPatch", { body: { set, confirm_retention_decrease: confirm } });
    const parts = [`Saved ${r.changes.length} change${r.changes.length === 1 ? "" : "s"}.`];
    if (r.lifecycle !== null) parts.push(r.lifecycle.applied ? "Bucket lifecycle rules re-applied." : `Lifecycle rules not applied (${r.lifecycle.error ?? "unknown"}); the daily sweeper uses the new days.`);
    if (r.restart_required) parts.push("Ports and endpoints take effect after a daemon restart.");
    return { kind: "saved", message: parts.join(" ") };
  } catch (err) {
    if (err instanceof ApiCallError && err.status === 400) {
      const d = FieldErrorsSchema.safeParse(err.details);
      if (d.success) return { kind: "invalid", errors: d.data.fields, message: "Some values were refused; see the fields marked below." };
    }
    throw err;
  }
}

/** Asks the daemon to restart; returns its message for the page. */
export async function restartDaemon(api: ApiClient): Promise<{ restarting: boolean; message: string }> {
  const r = await api.call("daemonRestart", { body: {} });
  return { restarting: r.restarting, message: r.message };
}

/** What the purge form asks for, or a message saying why it cannot be sent. */
export function purgeInput(days: string, tool: string): { ok: true; input: AgentPurgeInput } | { ok: false; error: string } {
  const r = AgentPurgeInputSchema.safeParse({ older_than_days: days.trim() === "" ? Number.NaN : Number(days), ...(tool === "" ? {} : { tool }) });
  return r.success ? { ok: true, input: r.data } : { ok: false, error: "Enter a whole number of days, 1 or more." };
}

/** The confirmed purge; returns the notice to show. */
export async function runPurge(api: ApiClient, input: AgentPurgeInput): Promise<string> {
  const r = await api.call("agentPurge", { body: input });
  const d = r.deleted;
  return `Deleted ${d.total.objects.toLocaleString("en-US")} objects (${formatBytes(d.total.bytes)}) of ${d.tool ?? "agent"} telemetry dated before ${d.keep_from}; index rebuilt (${r.index.sessions_written} sessions, ${r.index.rollups_written} days of spend).`;
}
