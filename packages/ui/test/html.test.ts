import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { escapeHtml, html, raw } from "../src/html.ts";
import { formatAge, formatBytes, formatDuration, formatUsd } from "../src/format.ts";

function unescape(s: string): string {
  return s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

describe("html", () => {
  it("escapes every interpolated string and the escape is lossless", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary" }), (s) => {
        const out = escapeHtml(s);
        expect(out).not.toMatch(/[<>"']/);
        expect(unescape(out)).toBe(s);
        expect(html`<p title="${s}">${s}</p>`.value).toBe(`<p title="${out}">${out}</p>`);
      }),
    );
  });

  it("nests fragments and arrays without double escaping; drops null and false", () => {
    const inner = html`<b>${"<x>"}</b>`;
    const out = html`<div>${inner}${[html`<i>1</i>`, "<2>"]}${null}${false}${undefined}${3}</div>`;
    expect(out.value).toBe("<div><b>&lt;x&gt;</b><i>1</i>&lt;2&gt;3</div>");
    expect(html`${raw("<br>")}`.value).toBe("<br>");
  });
});

describe("format", () => {
  it("formats bytes in decimal units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(4000)).toBe("4.0 KB");
    expect(formatBytes(306000)).toBe("306 KB");
    expect(formatBytes(7_800_000)).toBe("7.8 MB");
    expect(formatBytes(120_000_000_000)).toBe("120 GB");
    expect(formatBytes(null)).toBe("–");
  });

  it("formats ages relative to now, never negative", () => {
    const now = new Date("2026-12-18T04:20:00Z");
    expect(formatAge("2026-12-18T04:19:30Z", now)).toBe("30s ago");
    expect(formatAge("2026-12-18T04:15:59Z", now)).toBe("4m ago");
    expect(formatAge("2026-12-18T01:20:00Z", now)).toBe("3h ago");
    expect(formatAge("2026-12-15T04:20:00Z", now)).toBe("3d ago");
    expect(formatAge("2026-12-18T04:25:00Z", now)).toBe("just now");
    expect(formatAge(null, now)).toBe("never");
  });

  it("formats durations and dollars", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(850)).toBe("850 ms");
    expect(formatDuration(4200)).toBe("4.2 s");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
    expect(formatUsd(0.00200119)).toBe("$0.0020");
    expect(formatUsd(12.5)).toBe("$12.50");
    expect(formatUsd(0)).toBe("$0.00");
  });
});
