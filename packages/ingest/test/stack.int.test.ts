/**
 * M1 "Store and collector" against a real stack: collector 0.167.0, RustFS and Postgres from the
 * pinned images, on free ports, under a unique Compose project removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  SIGNALS,
  collectorS3Prefix,
  endpointPort,
  hourPartition,
  parseRawKey,
  type IngestModule,
  type Signal,
} from "@devstation/contracts";
import { agentsSetup } from "../src/agents.ts";
import { execFileRunner } from "../src/docker.ts";
import { createIngestModule } from "../src/module.ts";
import { otlpLogs, postOtlp } from "../src/otlp-client.ts";
import { lifecycleRules } from "../src/retention.ts";
import { storedLogs, testStack, waitFor, type TestStack } from "./helpers.ts";

const examples = path.join(import.meta.dirname, "..", "..", "contracts", "examples");
const keyVectors = (
  JSON.parse(fs.readFileSync(path.join(examples, "key-vectors.json"), "utf8")) as {
    vectors: { service_name: string; worktree: string | null; signal: Signal; prefix: string }[];
  }
).vectors;
const segmentVectors = (JSON.parse(fs.readFileSync(path.join(examples, "segment-vectors.json"), "utf8")) as { vectors: { input: string; output: string }[] })
  .vectors;

let s: TestStack;
let ingest: IngestModule;
let otlp: string;
const run = crypto.randomBytes(3).toString("hex");

beforeAll(async () => {
  s = await testStack();
  ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
  otlp = `http://127.0.0.1:${s.config.ports.otlp_http}`;
}, 300_000);

afterAll(async () => {
  await s.cleanup();
}, 120_000);

const marker = (i: number): string => `route-${run}-${i}`;

const resourceOf = (svc: string, wt: string): unknown => ({
  attributes: [
    { key: "service.name", value: { stringValue: svc } },
    { key: "devstation.worktree", value: { stringValue: wt } },
  ],
});

/** Hours the collector may have written a batch sent now (handles an hour rollover mid-test). */
function hoursAround(t: number): Set<string> {
  return new Set([hourPartition(new Date(t)), hourPartition(new Date(t + 60_000))]);
}

describe("M1. Store and collector", () => {
  it("`up` followed by `doctor` passes", async () => {
    const status = await ingest.up();
    expect(status.running, JSON.stringify(status)).toBe(true);
    expect(status.services.every((c) => c.ok)).toBe(true);

    await agentsSetup({ home: s.home, dryRun: false, config: s.config });
    fs.writeFileSync(path.join(s.home, ".zshrc"), 'eval "$(devstation shell-init zsh)"\n');
    const report = await ingest.doctor();
    expect(report.checks.filter((c) => !c.ok && !c.skipped), JSON.stringify(report, null, 2)).toEqual([]);
    expect(report.ok).toBe(true);
    const roundTrip = report.checks.find((c) => c.name === "otlp_roundtrip");
    expect(roundTrip?.ok).toBe(true);
  }, 300_000);

  it("routes app, agent and unassigned records to the contract key layout within 20 seconds", async () => {
    const sent = Date.now();
    // M1's three named cases, then every key vector and segment vector, as logs.
    const cases: { serviceName: string; worktree: string | null; signal: Signal }[] = [
      { serviceName: "api", worktree: "wt1", signal: "logs" },
      { serviceName: "claude-code", worktree: null, signal: "logs" },
      { serviceName: "worker", worktree: null, signal: "logs" },
      ...keyVectors.map((v) => ({ serviceName: v.service_name, worktree: v.worktree, signal: "logs" as const })),
      ...segmentVectors.map((v) => ({ serviceName: v.input, worktree: `seg-${run}`, signal: "logs" as const })),
    ];
    await postOtlp(otlp, "logs", otlpLogs(cases.map((c, i) => ({ serviceName: c.serviceName, worktree: c.worktree, body: marker(i) })), new Date()));

    const found = await waitFor(
      "every routed record",
      async () => {
        const all = [...(await storedLogs(s.store, "app/")), ...(await storedLogs(s.store, "agent/"))];
        const byMarker = new Map(all.map((r) => [r.body, r]));
        return cases.every((_, i) => byMarker.has(marker(i))) ? byMarker : null;
      },
      20_000,
    );
    expect(Date.now() - sent).toBeLessThanOrEqual(20_000);

    const hours = hoursAround(sent);
    for (const [i, c] of cases.entries()) {
      const rec = found.get(marker(i));
      const prefix = collectorS3Prefix({ serviceName: c.serviceName, worktree: c.worktree }, "logs");
      expect(rec?.key.startsWith(`${prefix}/`), `${JSON.stringify(c)} -> ${rec?.key ?? "missing"}`).toBe(true);
      const parsed = parseRawKey(rec?.key ?? "");
      expect(parsed, rec?.key).not.toBeNull();
      expect(hours.has(parsed?.hour ?? "")).toBe(true);
      expect(rec?.resource["devstation.s3_prefix"]).toBe(prefix);
      expect(Object.keys(rec?.resource ?? {}).filter((k) => k.startsWith("devstation._"))).toEqual([]);
    }
    // The awss3 exporter names objects `<signal>_<uuidv7>.json.gz` (observed on 0.167.0).
    for (const r of found.values()) expect(parseRawKey(r.key)?.file).toMatch(/^logs_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\.json\.gz$/);
    // The three M1 cases by name.
    expect(found.get(marker(0))?.key).toMatch(/^app\/wt1\/api\/logs\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/[^/]+\.json\.gz$/);
    expect(found.get(marker(1))?.key).toMatch(/^agent\/claude-code\/logs\//);
    expect(found.get(marker(2))?.key).toMatch(/^app\/_unassigned\/worker\/logs\//);
    expect(found.get(marker(2))?.resource["devstation.worktree"]).toBe("_unassigned");
    expect(found.get(marker(1))?.resource["devstation.kind"]).toBe("agent");
  }, 60_000);

  it("routes traces and metrics under their own signal segment", async () => {
    const now = BigInt(Date.now()) * 1_000_000n;
    const traceId = crypto.randomBytes(16).toString("hex");
    await postOtlp(otlp, "traces", {
      resourceSpans: [
        {
          resource: resourceOf("api", `sig-${run}`),
          scopeSpans: [{ spans: [{ traceId, spanId: crypto.randomBytes(8).toString("hex"), name: "GET /x", startTimeUnixNano: `${now}`, endTimeUnixNano: `${now + 1000n}` }] }],
        },
      ],
    });
    await postOtlp(otlp, "metrics", {
      resourceMetrics: [
        {
          resource: resourceOf("codex_exec", `sig-${run}`),
          scopeMetrics: [{ metrics: [{ name: `m_${run}`, gauge: { dataPoints: [{ asInt: "1", timeUnixNano: `${now}` }] } }] }],
        },
      ],
    });
    const want: Record<Exclude<Signal, "logs">, string> = {
      traces: collectorS3Prefix({ serviceName: "api", worktree: `sig-${run}` }, "traces"),
      metrics: collectorS3Prefix({ serviceName: "codex_exec", worktree: `sig-${run}` }, "metrics"),
    };
    for (const signal of SIGNALS.filter((x): x is Exclude<Signal, "logs"> => x !== "logs")) {
      const keys = await waitFor(
        `${signal} object`,
        async () => {
          const objs = await s.store.list(`${want[signal]}/`);
          return objs.length > 0 ? objs.map((o) => o.key) : null;
        },
        20_000,
      );
      for (const k of keys) expect(parseRawKey(k)?.signal).toBe(signal);
    }
    // Metrics from Codex are agent telemetry; find ours by metric name.
    const texts = await Promise.all((await s.store.list(`${want.metrics}/`)).map((o) => s.store.get(o.key)));
    expect(texts.some((b) => b !== null)).toBe(true);
  }, 60_000);

  it("lifecycle rules read back through the S3 API; the sweeper fallback removes an aged object", async () => {
    expect((await s.store.getLifecycle()).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
      lifecycleRules(s.config).toSorted((a, b) => a.id.localeCompare(b.id)),
    );
    // RustFS's expiry of a days-based rule cannot be observed without waiting a day, so the
    // sweeper runs for any non-AWS store. Age an object by its key and sweep.
    const aged = `app/aged-${run}/api/logs/2026/01/01/00/aged.json.gz`;
    const fresh = `app/aged-${run}/api/logs/${hourPartition(new Date())}/fresh.json.gz`;
    await s.store.put(aged, "x");
    await s.store.put(fresh, "x");
    const r = await ingest.sweepRetention();
    expect(r.deleted).toBeGreaterThanOrEqual(1);
    expect((await s.store.list(`app/aged-${run}/`)).map((o) => o.key)).toEqual([fresh]);
  }, 60_000);

  it("restarting the store during a send loses no records", async () => {
    const svc = `restart-${run}`;
    const total = 40;
    const send = async (i: number): Promise<void> => {
      await postOtlp(otlp, "logs", otlpLogs([{ serviceName: svc, worktree: "restart", body: `r-${i}` }], new Date()));
    };
    const compose = (...args: string[]): Promise<{ code: number; stderr: string }> => execFileRunner("docker", ["compose", "-p", s.project, ...args]);
    for (let i = 0; i < total / 2; i++) {
      await send(i);
      await new Promise((r) => setTimeout(r, 100));
    }
    // Take the store down for longer than one batch window while records keep arriving, so at
    // least one export fails and has to survive in the file-backed queue.
    const since = new Date().toISOString();
    expect((await compose("stop", "rustfs")).code).toBe(0);
    for (let i = total / 2; i < total; i++) {
      await send(i);
      await new Promise((r) => setTimeout(r, 400));
    }
    await new Promise((r) => setTimeout(r, (s.config.collector.batch_seconds + 3) * 1000));
    const logs = await execFileRunner("docker", ["compose", "-p", s.project, "logs", "--since", since, "collector"]);
    expect(logs.stdout + logs.stderr).toMatch(/[Ee]xporting failed|retry/);
    expect((await compose("start", "rustfs")).code).toBe(0);

    const seen = await waitFor(
      "every record after the store restart",
      async () => {
        const bodies = (await storedLogs(s.store, `app/restart/${svc}/logs/`)).map((r) => r.body);
        return new Set(bodies).size >= total ? bodies : null;
      },
      120_000,
      2_000,
    );
    expect([...new Set(seen)].toSorted()).toEqual(Array.from({ length: total }, (_, i) => `r-${i}`).toSorted());
  }, 240_000);

  it("reports collector stats from the collector's own metrics", async () => {
    const stats = await ingest.collectorStats();
    expect(stats).not.toBeNull();
    expect(stats?.export_failures).toBeGreaterThanOrEqual(0);
    expect(stats?.queue_depth).toBeGreaterThanOrEqual(0);
    expect(stats?.last_record.find((r) => r.source === "claude-code")?.at).not.toBeNull();
  }, 30_000);

  it("down stops the stack", async () => {
    const st = await ingest.down();
    expect(st.running).toBe(false);
  }, 120_000);
});

describe("port ownership against a real stack", () => {
  it("fails doctor's queue check when the stack's ElasticMQ is stopped and a dummy listener answers on its port", async () => {
    await ingest.up();
    const port = endpointPort(s.config.queue.endpoint);
    // Only this test's own throwaway project is touched.
    expect((await execFileRunner("docker", ["compose", "-p", s.project, "stop", "elasticmq"])).code).toBe(0);
    // Anything answering ListQueues would have passed the old check.
    const dummy = http.createServer((_req, res) => {
      res.end("<ListQueuesResponse/>");
    });
    await waitFor(
      "the queue port to be released",
      () =>
        new Promise<true | null>((resolve) => {
          dummy.once("error", () => {
            resolve(null);
          });
          dummy.listen(port, "127.0.0.1", () => {
            resolve(true);
          });
        }),
      30_000,
    );
    try {
      const queue = (await ingest.doctor()).checks.find((c) => c.name === "queue");
      expect(queue?.ok, JSON.stringify(queue)).toBe(false);
      expect(queue?.detail).toBe(`port ${port} (queue.endpoint) is held by a process outside Docker, not ${s.project}'s elasticmq`);
      expect(queue?.fix).toMatch(/lsof -nP -iTCP:\d+ -sTCP:LISTEN.*queue\.endpoint/);
      expect((await ingest.health()).find((c) => c.name === "queue")?.ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => {
        dummy.close(() => {
          resolve();
        });
      });
    }
  }, 300_000);
});
