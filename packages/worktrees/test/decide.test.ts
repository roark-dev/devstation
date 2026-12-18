import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ReapDecisionSchema, type ReapFacts } from "@devstation/contracts";
import { decide, type DecideContext } from "../src/decide.ts";

const IDLE = 48;

const factsArb: fc.Arbitrary<ReapFacts> = fc.record({
  primary: fc.boolean(),
  merged: fc.option(fc.boolean(), { nil: null }),
  clean: fc.boolean(),
  pushed: fc.boolean(),
  idle_hours: fc.double({ min: 0, max: 500, noNaN: true }),
  quiet: fc.boolean(),
  kept: fc.boolean(),
  head_sha: fc.option(fc.stringMatching(/^[0-9a-f]{40}$/), { nil: null }),
});

const ctxArb: fc.Arbitrary<DecideContext> = fc.record({
  idleHours: fc.constant(IDLE),
  defaultBranch: fc.boolean(),
  missing: fc.boolean(),
  manual: fc.boolean(),
});

function base(over: Partial<ReapFacts> = {}): ReapFacts {
  return { primary: false, merged: false, clean: true, pushed: true, idle_hours: 1, quiet: true, kept: false, head_sha: "a".repeat(40), ...over };
}
const auto: DecideContext = { idleHours: IDLE, defaultBranch: false, missing: false, manual: false };

describe("decide (DESIGN Reaper → Decision)", () => {
  it("never reaps dirty, unpushed, primary, default-branch or missing worktrees, nor kept ones automatically", async () => {
    await fc.assert(
      fc.property(factsArb, ctxArb, (facts, ctx) => {
        const d = decide("wt", facts, ctx);
        ReapDecisionSchema.parse(d);
        if (d.decision === "reap") {
          expect(facts.clean).toBe(true);
          expect(facts.pushed).toBe(true);
          expect(facts.primary).toBe(false);
          expect(ctx.defaultBranch).toBe(false);
          if (!ctx.manual) {
            expect(ctx.missing).toBe(false);
            expect(facts.kept).toBe(false);
            expect(facts.quiet).toBe(true);
          }
        }
      }),
    );
  });

  it("primary checkout and default branch are never reaped, even by hand", async () => {
    await fc.assert(
      fc.property(factsArb, ctxArb, (facts, ctx) => {
        if (facts.primary || ctx.defaultBranch) expect(decide("wt", facts, ctx).decision).toBe("never");
      }),
    );
  });

  it("dirty or unpushed work is flagged when it would otherwise qualify, with the right flags", async () => {
    await fc.assert(
      fc.property(factsArb, (facts) => {
        const f = { ...facts, primary: false, kept: false };
        const d = decide("wt", f, auto);
        const qualifies = f.merged === true || f.idle_hours >= IDLE;
        if (qualifies && (!f.clean || !f.pushed)) {
          expect(d.decision).toBe("flag");
          expect(d.flags.includes("dirty")).toBe(!f.clean);
          expect(d.flags.includes("unpushed")).toBe(!f.pushed);
        }
        if (d.decision !== "flag") expect(d.flags).toEqual([]);
      }),
    );
  });

  it("a merged, clean, pushed, quiet worktree is reaped for reason merged", async () => {
    await fc.assert(
      fc.property(fc.double({ min: 0, max: 500, noNaN: true }), (idle) => {
        const d = decide("wt", base({ merged: true, idle_hours: idle }), auto);
        expect(d).toMatchObject({ decision: "reap", reason: "merged" });
      }),
    );
  });

  it("the decision is a pure function of its inputs", async () => {
    await fc.assert(
      fc.property(factsArb, ctxArb, (facts, ctx) => {
        expect(decide("wt", facts, ctx)).toEqual(decide("wt", facts, ctx));
      }),
    );
  });

  // The six M5 dry-run cases, plus the waits.
  it.each([
    ["merged and clean", base({ merged: true }), "reap", "merged", []],
    ["merged and dirty", base({ merged: true, clean: false }), "flag", null, ["dirty"]],
    ["merged, clean, not quiet", base({ merged: true, quiet: false }), "wait_quiet", "merged", []],
    ["idle and pushed", base({ idle_hours: 49 }), "reap", "idle", []],
    ["idle and unpushed", base({ idle_hours: 49, pushed: false }), "flag", null, ["unpushed"]],
    ["idle, gh unavailable", base({ idle_hours: 49, merged: null }), "reap", "idle", []],
    ["active", base({ idle_hours: 2 }), "keep", null, []],
    ["active and dirty", base({ idle_hours: 2, clean: false }), "keep", null, []],
    ["primary", base({ primary: true, merged: true, idle_hours: 100 }), "never", null, []],
    ["kept", base({ merged: true, kept: true }), "keep", null, []],
  ] as const)("%s → %s", (_name, facts, decision, reason, flags) => {
    const d = decide("wt", facts, auto);
    expect(d.decision).toBe(decision);
    expect(d.reason).toBe(reason);
    expect(d.flags).toEqual(flags);
    expect(d.explanation.length).toBeGreaterThan(0);
  });

  it("reports seconds until an active, clean worktree becomes reapable", () => {
    expect(decide("wt", base({ idle_hours: 47 }), auto).reap_in_seconds).toBe(3600);
    expect(decide("wt", base({ idle_hours: 47, clean: false }), auto).reap_in_seconds).toBeNull();
  });

  it("a missing worktree is flagged, not reaped", () => {
    expect(decide("wt", base({ merged: true }), { ...auto, missing: true })).toMatchObject({ decision: "flag", flags: ["missing"] });
  });

  it("manual removal of a missing worktree is allowed when its branch is pushed", () => {
    const manual = { ...auto, manual: true, missing: true };
    expect(decide("wt", base(), manual)).toMatchObject({ decision: "reap", reason: "manual" });
    expect(decide("wt", base({ pushed: false }), manual)).toMatchObject({ decision: "flag", flags: ["unpushed"] });
  });

  it("manual removal ignores idle, quiet and keep but keeps the work guardrails", () => {
    const manual = { ...auto, manual: true };
    expect(decide("wt", base({ quiet: false, kept: true }), manual)).toMatchObject({ decision: "reap", reason: "manual" });
    expect(decide("wt", base({ merged: true }), manual)).toMatchObject({ decision: "reap", reason: "merged" });
    expect(decide("wt", base({ clean: false }), manual)).toMatchObject({ decision: "flag", flags: ["dirty"] });
  });
});
