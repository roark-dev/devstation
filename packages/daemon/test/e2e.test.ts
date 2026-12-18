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
    await fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 18n }), (shift) => {
        for (const req of reqs) {
          const before = new Map(leaves(req));
          const after = leaves(rebaseRequest(req, shift, "wt-x", "repo-x"));
          const exempt = new Set(
            [...before].filter(([p, v]) => p.endsWith("/key") && typeof v === "string" && /^(event\.timestamp|devstation\.)/.test(v)).map(([p]) => p.replace(/\/key$/, "/value/stringValue")),
          );
          for (const [p, v] of after) {
            const key = p.split("/").at(-1) ?? "";
            const old = before.get(p);
            if (TIME_KEYS.has(key) && typeof old === "string" && old !== "0") expect(BigInt(String(v)) - BigInt(old)).toBe(shift);
            else if (!exempt.has(p)) expect(v, p).toEqual(old);
          }
          const ts = attrValues(req, "event.timestamp");
          const ts2 = attrValues(rebaseRequest(req, shift, "wt-x", "repo-x"), "event.timestamp");
          ts.forEach((t, i) => {
            const a = Date.parse((t as { stringValue: string }).stringValue);
            const b = Date.parse((ts2[i] as { stringValue: string }).stringValue);
            expect(b - a).toBe(Number(shift / 1_000_000n));
          });
        }
        return Promise.resolve();
      }),
      { numRuns: 20 },
    );
  });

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
