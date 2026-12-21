/**
 * DESIGN.md "Failure tests", at daemon level: each runs against a real devstationd on an isolated
 * station and observes the result through the daemon (HTTP API and the SSE event stream), as the
 * UI does. The ingest package covers the store restart at module level (stack.int.test.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flattenLogs, type LogsData, type TokenTotals } from "@devstation/contracts";
import { otlpLogs, postOtlp, readObjectText } from "@devstation/ingest";
import { poll, replayAgentFixtures } from "../src/e2e.ts";
import { startStation, type Station } from "../src/station.ts";
import { collectEvents } from "./helpers/sse.ts";

const CHILD = path.join(import.meta.dirname, "helpers", "child-daemon.ts");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function bodiesUnder(s: Station, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (const o of await s.store.list(prefix)) {
    const text = await readObjectText(s.store, o.key);
    if (text === null) continue;
    const doc = JSON.parse(text) as Partial<LogsData>;
    if (doc.resourceLogs === undefined) continue;
    for (const r of flattenLogs(doc as LogsData)) out.push(r.record.body?.stringValue ?? "");
  }
  return out;
}

describe("failure tests against an in-process daemon", () => {
  let s: Station;
  beforeAll(async () => {
    // Notifications are off by default (Settings); these checks are about them, so turn them on.
    s = await startStation({ config: { notifications: { enabled: true } } });
    await s.waitReady();
  }, 300_000);
  afterAll(async () => {
    await s.teardown();
  }, 120_000);

  it("stop the store during a send: the daemon notifies, and no records are lost after it restarts", async () => {
    const otlp = `http://127.0.0.1:${s.config.ports.otlp_http}`;
    const events = await collectEvents(s.url);
    const total = 40;
    const send = (i: number): Promise<void> => postOtlp(otlp, "logs", otlpLogs([{ serviceName: "api", worktree: "storedown", body: `r-${i}` }], new Date()));
    try {
      for (let i = 0; i < total / 2; i++) {
        await send(i);
        await sleep(100);
      }
      await s.compose(["stop", "rustfs"]);
      for (let i = total / 2; i < total; i++) {
        await send(i);
        await sleep(400);
      }
      // longer than a batch window, so at least one export fails and waits in the file-backed queue
      await sleep((s.config.collector.batch_seconds + 3) * 1000);
      const note = await poll(
        "a store-down notification on /api/events",
        () => Promise.resolve(events.events.find((e) => e.type === "notification" && /store/i.test(`${e.notification.title} ${e.notification.body}`)) ?? null),
        60_000,
      );
      expect(note.type).toBe("notification");
      const down = await s.api("overview");
      expect(down.pipeline.warnings.map((w) => w.code)).toContain("check_failed:store");
      await s.compose(["start", "rustfs"]);
      const seen = await poll(
        "every record after the store restart",
        async () => {
          const b = await bodiesUnder(s, "app/storedown/api/logs/");
          return new Set(b).size >= total ? b : null;
        },
        120_000,
        2_000,
      );
      expect([...new Set(seen)].toSorted()).toEqual(Array.from({ length: total }, (_, i) => `r-${i}`).toSorted());
      await poll("the overview to show the store healthy again", async () => (await s.api("overview")).pipeline.checks.every((c) => c.ok) || null, 60_000, 1_000);
    } finally {
      events.close();
    }
  }, 300_000);

  it("stop the collector: the overview shows it within 60 seconds and a notification fires", async () => {
    const events = await collectEvents(s.url);
    try {
      await s.compose(["stop", "collector"]);
      const t0 = Date.now();
      const o = await poll(
        "the overview to show the collector down",
        async () => {
          const ov = await s.api("overview");
          return ov.pipeline.checks.find((c) => c.name === "collector")?.ok === false ? ov : null;
        },
        60_000,
        1_000,
      );
      const shownAfter = Date.now() - t0;
      expect(shownAfter).toBeLessThan(60_000);
      expect(o.pipeline.warnings.map((w) => w.code)).toContain("check_failed:collector");
      const note = await poll(
        "a collector-down notification on /api/events",
        () => Promise.resolve(events.events.find((e) => e.type === "notification" && /collector/i.test(`${e.notification.title} ${e.notification.body}`)) ?? null),
        Math.max(1_000, 60_000 - (Date.now() - t0)),
      );
      expect(note.type).toBe("notification");
      expect(events.events.some((e) => e.type === "health" && e.checks.some((c) => c.name === "collector" && !c.ok))).toBe(true);
    } finally {
      events.close();
      await s.compose(["start", "collector"]);
    }
    await poll("the collector to be healthy again", async () => (await s.api("overview")).pipeline.checks.every((c) => c.ok) || null, 60_000, 1_000);
  }, 180_000);
});

describe("restart the daemon during indexing", () => {
  let s: Station;
  beforeAll(async () => {
    // One object per indexer pass, so the daemon can be killed part-way through.
    s = await startStation({ child: { entry: CHILD, env: { DEVSTATION_TEST_SETTLE_MS: "2000", DEVSTATION_TEST_MAX_OBJECTS: "1" } } });
    await s.waitReady();
  }, 300_000);
  afterAll(async () => {
    await s.teardown();
  }, 120_000);

  it("the indexer resumes from its checkpoint and token totals show no double counting", async () => {
    const example = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "..", "contracts", "examples", "spend-rollup.json"), "utf8")) as {
      rows: TokenTotals[];
    };
    type Counted = Pick<TokenTotals, "requests" | "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">;
    const pick = (t: Counted): Counted => ({
      requests: t.requests,
      input_tokens: t.input_tokens,
      output_tokens: t.output_tokens,
      cache_read_tokens: t.cache_read_tokens,
      cache_write_tokens: t.cache_write_tokens,
    });
    const sum = (k: keyof Counted): number => example.rows.reduce((n, r) => n + r[k], 0);
    const expected: Counted = {
      requests: sum("requests"),
      input_tokens: sum("input_tokens"),
      output_tokens: sum("output_tokens"),
      cache_read_tokens: sum("cache_read_tokens"),
      cache_write_tokens: sum("cache_write_tokens"),
    };
    const spend = async (): Promise<Counted> => pick((await s.api("tokenSpend", {}, { group_by: "tool" })).totals);

    await replayAgentFixtures(`http://127.0.0.1:${s.config.ports.otlp_http}`, "restart-wt", "restart");
    // Kill as soon as the first pass has counted something, while later objects are still unindexed.
    const partial = await poll("the indexer's first pass", async () => {
      const t = await spend();
      return t.requests > 0 ? t : null;
    }, 90_000, 200);
    await s.killDaemon();
    expect(partial).not.toEqual(expected);

    await s.startDaemonAgain({ DEVSTATION_TEST_MAX_OBJECTS: "1" });
    await poll("token totals to reach the fixtures' totals", async () => {
      const t = await spend();
      return JSON.stringify(t) === JSON.stringify(expected) ? t : null;
    }, 120_000, 1_000);
    // a few more passes change nothing: nothing was counted twice
    await sleep(s.config.jobs.indexer_seconds * 1000 * 4);
    expect(await spend()).toEqual(expected);
  }, 400_000);
});
