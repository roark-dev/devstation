import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import fs from "node:fs";
import path from "node:path";
import { OverviewSchema, type ServiceCheck } from "@devstation/contracts";
import { applyHealth, createSseParser, failingChecks, parseServerEvent } from "../src/events.ts";

const overview = OverviewSchema.parse(
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../../contracts/examples/overview.json"), "utf8")),
);

describe("SSE parser", () => {
  it("yields every data payload in order however the stream is chunked", async () => {
    const payload = fc.string({ unit: "grapheme" }).map((s) => s.replace(/[\r\n]/g, " "));
    await fc.assert(
      fc.property(fc.array(payload, { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 10 }), fc.boolean(), (datas, cuts, crlf) => {
        const nl = crlf ? "\r\n" : "\n";
        const stream = datas.map((d) => `: comment${nl}event: message${nl}data: ${d}${nl}${nl}`).join("");
        const got: string[] = [];
        const feed = createSseParser((d) => got.push(d));
        const points = [...new Set(cuts.map((c) => c % (stream.length + 1)))].toSorted((a, b) => a - b);
        let last = 0;
        for (const p of [...points, stream.length]) {
          feed(stream.slice(last, p));
          last = p;
        }
        expect(got).toEqual(datas);
      }),
    );
  });

  it("joins multi-line data with newlines", () => {
    const got: string[] = [];
    createSseParser((d) => got.push(d))("data: a\ndata:b\n\n");
    expect(got).toEqual(["a\nb"]);
  });
});

describe("server events", () => {
  it("parses contract events and rejects anything else", () => {
    expect(parseServerEvent('{"type":"hello","at":"2026-12-18T04:20:00Z","version":"0.1.0"}')?.type).toBe("hello");
    expect(parseServerEvent('{"type":"nope"}')).toBeNull();
    expect(parseServerEvent("not json")).toBeNull();
  });

  it("applyHealth replaces matching checks, keeps the rest, and never mutates its input", async () => {
    const name = fc.constantFrom("collector", "store", "postgres", "daemon");
    const check = fc.record({
      name,
      ok: fc.boolean(),
      checked_at: fc.constant("2026-12-18T04:21:00.000Z"),
      detail: fc.option(fc.string(), { nil: null }),
    }) as fc.Arbitrary<ServiceCheck>;
    await fc.assert(
      fc.property(fc.uniqueArray(check, { selector: (c) => c.name }), (checks) => {
        const before = JSON.stringify(overview);
        const next = applyHealth(overview, checks);
        expect(JSON.stringify(overview)).toBe(before);
        for (const c of checks) expect(next.pipeline.checks.find((x) => x.name === c.name)).toEqual(c);
        for (const old of overview.pipeline.checks) {
          if (!checks.some((c) => c.name === old.name)) expect(next.pipeline.checks).toContainEqual(old);
        }
      }),
    );
  });

  it("failingChecks lists only failed checks", () => {
    const down = applyHealth(overview, [{ name: "collector", ok: false, checked_at: "2026-12-18T04:21:00.000Z", detail: "connection refused" }]);
    expect(failingChecks(down.pipeline.checks).map((c) => c.name)).toEqual(["collector"]);
    expect(failingChecks(overview.pipeline.checks)).toEqual([]);
  });
});
