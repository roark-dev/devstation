import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { UI_PATHS } from "@devstation/contracts";
import { DEFAULT_SESSION_DAYS, NAV, SESSION_WINDOW_DAYS, canonicalPath, parseDeepLink, parseUiPath, uiPathOf, type UiRoute } from "../src/routes.ts";

// Ids are opaque strings; "." and ".." are excluded because URL parsers resolve them as dot segments.
const id = fc.string({ unit: "grapheme", minLength: 1, maxLength: 40 }).filter((s) => s !== "." && s !== "..");

const route: fc.Arbitrary<UiRoute> = fc.oneof(
  fc.constant<UiRoute>({ screen: "overview" }),
  fc.constant<UiRoute>({ screen: "sessions" }),
  fc
    .record({
      repos: fc.uniqueArray(id, { minLength: 1, maxLength: 4 }),
      tool: fc.option(fc.constantFrom("claude-code" as const, "codex" as const), { nil: undefined }),
      days: fc.option(fc.constantFrom(...SESSION_WINDOW_DAYS.filter((d) => d !== DEFAULT_SESSION_DAYS)), { nil: undefined }),
    })
    .map(({ repos, tool, days }): UiRoute => ({ screen: "sessions", repos: repos.toSorted(), ...(tool === undefined ? {} : { tool }), ...(days === undefined ? {} : { days }) })),
  fc.constantFrom("claude-code" as const, "codex" as const).map((tool): UiRoute => ({ screen: "sessions", tool })),
  fc.constant<UiRoute>({ screen: "appLogs" }),
  fc.constant<UiRoute>({ screen: "spend" }),
  fc.constant<UiRoute>({ screen: "settings" }),
  fc.constant<UiRoute>({ screen: "review" }),
  id.map((v): UiRoute => ({ screen: "worktree", id: v })),
  id.map((v): UiRoute => ({ screen: "session", id: v })),
  id.map((v): UiRoute => ({ screen: "trace", id: v })),
);

describe("UI paths", () => {
  it("uses the contract's UI_PATHS", () => {
    expect(uiPathOf({ screen: "overview" })).toBe(UI_PATHS.overview);
    expect(uiPathOf({ screen: "worktree", id: "a/b c" })).toBe(UI_PATHS.worktree("a/b c"));
    expect(uiPathOf({ screen: "session", id: "s1" })).toBe(UI_PATHS.session("s1"));
    expect(uiPathOf({ screen: "trace", id: "t1" })).toBe(UI_PATHS.trace("t1"));
    expect(uiPathOf({ screen: "appLogs" })).toBe(UI_PATHS.appLogs);
    expect(uiPathOf({ screen: "review" })).toBe(UI_PATHS.review);
  });

  it("every route round-trips through its path", async () => {
    await fc.assert(
      fc.property(route, (r) => {
        expect(parseUiPath(uiPathOf(r))).toEqual(r);
      }),
    );
  });

  it("tolerates a trailing slash and returns not_found for unknown paths", () => {
    expect(parseUiPath("/sessions/")).toEqual({ screen: "sessions" });
    expect(parseUiPath("/sessions?repo=")).toEqual({ screen: "sessions" });
    expect(parseUiPath("/nope")).toEqual({ screen: "not_found", path: "/nope" });
    expect(parseUiPath("/worktrees/")).toEqual({ screen: "not_found", path: "/worktrees/" });
    expect(parseUiPath("/worktrees/%E0%A4%A")).toEqual({ screen: "not_found", path: "/worktrees/%E0%A4%A" });
  });

  it("Coding Sessions filters: repeated `repo` (sorted, deduplicated, blanks dropped) and `tool`; an unknown tool means all agents", () => {
    expect(parseUiPath("/sessions?repo=alpha")).toEqual({ screen: "sessions", repos: ["alpha"] });
    expect(parseUiPath("/sessions?repo=beta&repo=alpha&repo=beta&repo=")).toEqual({ screen: "sessions", repos: ["alpha", "beta"] });
    expect(parseUiPath("/sessions?tool=codex&repo=alpha")).toEqual({ screen: "sessions", repos: ["alpha"], tool: "codex" });
    expect(parseUiPath("/sessions?tool=claude-code")).toEqual({ screen: "sessions", tool: "claude-code" });
    expect(parseUiPath("/sessions?tool=other")).toEqual({ screen: "sessions" });
    expect(uiPathOf({ screen: "sessions", repos: ["a b", "c&d"], tool: "codex" })).toBe("/sessions?tool=codex&repo=a+b&repo=c%26d");
    expect(uiPathOf({ screen: "sessions", repos: [] })).toBe("/sessions");
  });

  it("Coding Sessions window: `days` is one of the offered windows; the 30-day default and unknown values are left out of the URL", () => {
    expect(DEFAULT_SESSION_DAYS).toBe(30);
    expect(SESSION_WINDOW_DAYS).toEqual([1, 7, 30, 90, 365]);
    expect(parseUiPath("/sessions?days=7")).toEqual({ screen: "sessions", days: 7 });
    expect(parseUiPath("/sessions?days=30")).toEqual({ screen: "sessions" });
    expect(parseUiPath("/sessions?days=12")).toEqual({ screen: "sessions" });
    expect(parseUiPath("/sessions?days=abc")).toEqual({ screen: "sessions" });
    expect(uiPathOf({ screen: "sessions", tool: "codex", repos: ["a"], days: 90 })).toBe("/sessions?tool=codex&repo=a&days=90");
    expect(uiPathOf({ screen: "sessions", days: 30 })).toBe("/sessions");
  });

  it("has seven nav slots, Review last", () => {
    expect(NAV.map((n) => n.label)).toEqual(["Overview", "Worktrees", "Coding Sessions", "App logs", "Spend", "Settings", "Review"]);
  });

  it("System is now Settings: the old path opens Settings and names its canonical path", () => {
    expect(UI_PATHS.settings).toBe("/settings");
    expect(parseUiPath("/settings")).toEqual({ screen: "settings" });
    expect(parseUiPath("/system")).toEqual({ screen: "settings" });
    expect(parseUiPath("/system/")).toEqual({ screen: "settings" });
    expect(canonicalPath("/system")).toBe("/settings");
    expect(canonicalPath("/system/")).toBe("/settings");
    expect(canonicalPath("/sessions")).toBe("/sessions");
  });
});

describe("devstation:// deep links", () => {
  it("every UI path round-trips through a deep link, with two or three slashes", async () => {
    await fc.assert(
      fc.property(route, (r) => {
        const p = uiPathOf(r);
        expect(parseDeepLink(`devstation://${p.slice(1)}`)).toBe(p);
        expect(parseDeepLink(`devstation://${p}`)).toBe(p);
      }),
    );
  });

  it("an old devstation://system link opens Settings", () => {
    expect(parseDeepLink("devstation://system")).toBe("/settings");
    expect(parseDeepLink("devstation:///system?x=1")).toBe("/settings?x=1");
  });

  it("keeps a query string and drops a fragment", () => {
    expect(parseDeepLink("devstation://sessions?tool=codex#x")).toBe("/sessions?tool=codex");
  });

  it("rejects other schemes and unknown paths", () => {
    expect(parseDeepLink("https://worktrees/x")).toBeNull();
    expect(parseDeepLink("devstation://nope")).toBeNull();
    expect(parseDeepLink("devstation://worktrees/")).toBeNull();
  });

  it("never throws on arbitrary input", async () => {
    await fc.assert(
      fc.property(fc.string(), (s) => {
        const out = parseDeepLink(s);
        expect(out === null || out.startsWith("/")).toBe(true);
      }),
    );
  });
});
