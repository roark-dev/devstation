/**
 * Screen data loaders. Each screen's data comes only from contract routes through the
 * typed client; rendering lives in views.ts and is pure.
 */
import type {
  Overview,
  RequestListItem,
  SessionListItem,
  SessionSummary,
  TimelineEntry,
  TokenSpendOutput,
  WorktreeDetail,
} from "@devstation/contracts";
import type { z } from "zod";
import type { ROUTES } from "@devstation/contracts";
import type { ApiClient } from "./api.ts";
import type { UiRoute } from "./routes.ts";

export type SystemInfo = z.output<(typeof ROUTES)["system"]["response"]>;
export type SpanSummary = Extract<z.output<(typeof ROUTES)["telemetryGet"]["response"]>, { view: "summary" }>["spans"][number];

export type ScreenData =
  | { screen: "overview"; overview: Overview }
  | { screen: "worktree"; detail: WorktreeDetail; sessions: SessionListItem[]; requests: RequestListItem[] }
  | { screen: "sessions"; items: SessionListItem[] }
  | { screen: "session"; id: string; summary: SessionSummary | null; timeline: TimelineEntry[] }
  | { screen: "appLogs"; items: RequestListItem[] }
  | { screen: "trace"; id: string; canonical: RequestListItem[]; spans: SpanSummary[]; timeline: TimelineEntry[] }
  | { screen: "spend"; from: string; byDay: TokenSpendOutput; byTool: TokenSpendOutput; byModel: TokenSpendOutput; byWorktree: TokenSpendOutput }
  | { screen: "system"; info: SystemInfo }
  | { screen: "review" }
  | { screen: "not_found"; path: string };

const DAY_MS = 86_400_000;

export const WINDOWS = { sessionsDays: 7, appLogsDays: 1, spendDays: 30 } as const;

/**
 * How often the overview refetches even without events. The daemon's health job runs every
 * 30 s, so a missed event still shows within 30 + 15 = 45 s, inside the 60-second check.
 */
export const POLL_MS = 15_000;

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
      const out = await api.call("telemetryList", { body: { kind: "agent", from: daysBefore(now, WINDOWS.sessionsDays), limit: 200 } });
      return { screen: "sessions", items: out.kind === "agent" ? out.items : [] };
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
    case "system":
      return { screen: "system", info: await api.call("system") };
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
