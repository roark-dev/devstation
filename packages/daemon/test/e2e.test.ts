import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SIGNALS } from "@devstation/contracts";
import { loadFixture } from "@devstation/contracts/fixtures";
import { rebaseRequest } from "../src/e2e.ts";

const TIME_KEYS = new Set(["timeUnixNano", "observedTimeUnixNano", "startTimeUnixNano", "endTimeUnixNano"]);

/** Every [path, value] leaf of a JSON value. */
function leaves(v: unknown, at = ""): [string, unknown][] {
  if (Array.isArray(v)) return v.flatMap((x, i) => leaves(x, `${at}/${i}`));
  if (typeof v === "object" && v !== null) return Object.entries(v).flatMap(([k, x]) => leaves(x, `${at}/${k}`));
  return [[at, v]];
}

function attrValues(v: unknown, key: string): unknown[] {
  if (Array.isArray(v)) return v.flatMap((x) => attrValues(x, key));
  if (typeof v !== "object" || v === null) return [];
  const o = v as Record<string, unknown>;
  if (o.key === key) return [o.value];
  return Object.values(o).flatMap((x) => attrValues(x, key));
}

describe("replayed fixtures", () => {
  it("shift every OTLP time field by the same amount, and only those; event.timestamp follows", async () => {
    const reqs = (["claude-code", "codex"] as const).flatMap((s) => SIGNALS.flatMap((sig) => loadFixture(s, sig)));
    // Precomputed once: each request's leaves, and the attribute values the rebase may rewrite.
    const prepared = reqs.map((req) => {
      const before = new Map(leaves(req));
      const exempt = new Set(
        [...before].filter(([p, v]) => p.endsWith("/key") && typeof v === "string" && /^(event\.timestamp|devstation\.)/.test(v)).map(([p]) => p.replace(/\/key$/, "/value/stringValue")),
      );
      const stamps = attrValues(req, "event.timestamp").map((t) => Date.parse((t as { stringValue: string }).stringValue));
      return { req, before, exempt, stamps };
    });
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 18n }), (shift) => {
        const wrong: string[] = [];
        for (const { req, before, exempt, stamps } of prepared) {
          const out = rebaseRequest(req, shift, "wt-x", "repo-x");
          for (const [p, v] of leaves(out)) {
            const key = p.split("/").at(-1) ?? "";
            const old = before.get(p);
            if (TIME_KEYS.has(key) && typeof old === "string" && old !== "0") {
              if (BigInt(String(v)) - BigInt(old) !== shift) wrong.push(p);
            } else if (!exempt.has(p) && v !== old) wrong.push(p);
          }
          const after = attrValues(out, "event.timestamp").map((t) => Date.parse((t as { stringValue: string }).stringValue));
          stamps.forEach((a, i) => {
            if ((after[i] ?? Number.NaN) - a !== Number(shift / 1_000_000n)) wrong.push(`event.timestamp #${i}`);
          });
        }
        expect(wrong).toEqual([]);
        return Promise.resolve();
      }),
      { numRuns: 20 },
    );
  }, 30_000);

  it("tag every record with the given worktree and repo, as the shell hook would", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,30}$/), (wt) => {
        for (const sig of SIGNALS) {
          for (const req of loadFixture("claude-code", sig)) {
            const out = rebaseRequest(req, 0n, wt, "r");
            const tags = attrValues(out, "devstation.worktree");
            expect(tags.length).toBe(attrValues(req, "devstation.worktree").length);
            for (const t of tags) expect(t).toEqual({ stringValue: wt });
            for (const t of attrValues(out, "devstation.repo")) expect(t).toEqual({ stringValue: "r" });
          }
        }
      }),
      { numRuns: 20 },
    );
  });
});
