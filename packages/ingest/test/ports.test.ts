/** Which container publishes a host port (`docker ps`), for the doctor and health ownership checks. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { parsePublishedPorts } from "../src/docker.ts";

/** One `docker ps` Ports entry for a host port range `lo..lo+n` published from container ports `c..c+n`. */
const fmt = (h: string, lo: number, n: number, c: number): string => (n === 0 ? `${h}:${lo}->${c}/tcp` : `${h}:${lo}-${lo + n}->${c}-${c + n}/tcp`);

describe("parsePublishedPorts", () => {
  it("maps host TCP ports to containers, with Compose project and service when labelled", () => {
    const stdout = [
      "preview-photo-queue-1\tpreview\tphoto-queue\t127.0.0.1:9324->9324/tcp, 9325/tcp",
      "devstation-collector-1\tdevstation\tcollector\t127.0.0.1:4317-4318->4317-4318/tcp, 55679/tcp, 127.0.0.1:32768->8888/tcp",
      "bookbuilder-postgres-1\tbookbuilder\tpostgres\t0.0.0.0:5442->5432/tcp, [::]:5442->5432/tcp",
      "bb-corner-1221\t\t\t127.0.0.1:55461->5432/tcp",
      "old-style\t\t\t:::7000->7000/tcp, 0.0.0.0:7001->7001/udp",
      "buildkit\t\t\t",
      "",
    ].join("\n");
    const m = parsePublishedPorts(stdout);
    expect(m.get(9324)).toEqual([{ container: "preview-photo-queue-1", project: "preview", service: "photo-queue" }]);
    expect(m.get(4317)).toEqual([{ container: "devstation-collector-1", project: "devstation", service: "collector" }]);
    expect(m.get(4318)).toEqual(m.get(4317));
    expect(m.get(32768)?.[0]?.service).toBe("collector");
    // Published on IPv4 and IPv6: one entry. Container-side ports and exposed-only ports are not host ports.
    expect(m.get(5442)).toEqual([{ container: "bookbuilder-postgres-1", project: "bookbuilder", service: "postgres" }]);
    expect(m.has(5432)).toBe(false);
    expect(m.has(9325)).toBe(false);
    expect(m.get(55461)).toEqual([{ container: "bb-corner-1221", project: null, service: null }]);
    expect(m.get(7000)?.[0]?.container).toBe("old-style");
    expect(m.has(7001)).toBe(false);
  });

  it("property: every published host port range reads back to its container", async () => {
    const name = fc.stringMatching(/^[a-z][a-z0-9_-]{0,20}$/);
    const host = fc.constantFrom("127.0.0.1", "0.0.0.0", "[::]", "::", "[::1]");
    const range = fc.tuple(host, fc.integer({ min: 1, max: 65_000 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 65_000 }));
    const row = fc.record({ container: name, project: fc.option(name, { nil: null }), service: fc.option(name, { nil: null }), ranges: fc.array(range, { maxLength: 4 }) });
    await fc.assert(
      fc.property(fc.uniqueArray(row, { selector: (r) => r.container, maxLength: 5 }), (rows) => {
        const stdout = rows
          .map((r) => [r.container, r.project ?? "", r.service ?? "", r.ranges.map(([h, lo, n, c]) => fmt(h, lo, n, c)).join(", ")].join("\t"))
          .join("\n");
        const m = parsePublishedPorts(stdout);
        for (const r of rows) {
          for (const [, lo, n] of r.ranges) {
            for (let p = lo; p <= lo + n; p++) {
              expect(m.get(p)).toContainEqual({ container: r.container, project: r.project, service: r.service });
            }
          }
        }
        for (const [port, who] of m) {
          for (const w of who) {
            const r = rows.find((x) => x.container === w.container);
            expect(r?.ranges.some(([, lo, n]) => port >= lo && port <= lo + n)).toBe(true);
          }
          expect(new Set(who.map((w) => w.container)).size).toBe(who.length);
        }
      }),
    );
  });
});
