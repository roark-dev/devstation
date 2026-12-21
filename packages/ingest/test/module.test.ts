import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  ConfigSchema,
  ConflictError,
  STATE_FILES,
  hourPartition,
  type DevstationConfigInput,
  type ModuleDeps,
  type Notification,
} from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { agentsSetup } from "../src/agents.ts";
import type { Exec } from "../src/docker.ts";
import { createIngestModule, parsePrometheus, type IngestOptions } from "../src/module.ts";
import { renderCollectorConfig } from "../src/collector.ts";
import { renderCompose } from "../src/compose.ts";
import { lifecycleRules } from "../src/retention.ts";

const NOW = new Date("2026-12-17T12:00:00Z");

interface Harness {
  deps: ModuleDeps;
  store: MemoryStore;
  calls: string[][];
  notes: Omit<Notification, "id" | "at">[];
  running: Set<string>;
  collectorUp: { value: boolean };
  /** Containers of other projects publishing host ports (`docker ps`). */
  foreign: { container: string; project: string; service: string; port: number }[];
  /** Host ports held by a process outside Docker. */
  nonDocker: Set<number>;
  opts: IngestOptions;
}

let dir: string;
let home: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-mod-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-home-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function harness(configInput: DevstationConfigInput = {}, over: Partial<IngestOptions> = {}): Harness {
  const config = ConfigSchema.parse(configInput);
  const store = new MemoryStore(config.store.bucket, () => NOW);
  const calls: string[][] = [];
  const notes: Omit<Notification, "id" | "at">[] = [];
  const running = new Set<string>();
  const collectorUp = { value: true };
  const foreign: Harness["foreign"] = [];
  const nonDocker = new Set<number>();
  const ownPorts = (svc: string): number[] =>
    ({
      collector: [config.ports.otlp_http, config.ports.otlp_grpc],
      postgres: [config.ports.postgres],
      rustfs: [Number(new URL(config.store.endpoint ?? "http://x:1").port), config.ports.store_console],
      elasticmq: [Number(new URL(config.queue.endpoint).port)],
    })[svc] ?? [];
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(" ");
    if (cmd === "docker" && args[0] === "ps") {
      const rows = [
        ...[...running].map((svc) => `ds-unit-${svc}-1\tds-unit\t${svc}\t${ownPorts(svc).map((p) => `127.0.0.1:${p}->${p}/tcp`).join(", ")}`),
        ...foreign.map((f) => `${f.container}\t${f.project}\t${f.service}\t127.0.0.1:${f.port}->${f.port}/tcp`),
      ];
      return Promise.resolve({ code: 0, stdout: rows.join("\n"), stderr: "" });
    }
    if (cmd === "docker" && a.includes(" ps --all")) {
      const rows = [...running].map((s) => JSON.stringify({ Service: s, State: "running", Health: "healthy" }));
      return Promise.resolve({ code: 0, stdout: rows.join("\n"), stderr: "" });
    }
    if (cmd === "docker" && a.includes(" up -d")) {
      const named = args.slice(args.indexOf("--wait-timeout") + 2);
      for (const s of named.length > 0 ? named : ["rustfs", "postgres", "elasticmq", "collector"]) running.add(s);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (cmd === "docker" && a.includes(" down")) {
      running.clear();
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (cmd === "docker" && a.includes("pg_isready")) return Promise.resolve({ code: running.has("postgres") ? 0 : 1, stdout: "", stderr: "" });
    if (cmd === "docker" && a.includes(" port collector 8888")) return Promise.resolve({ code: 0, stdout: "127.0.0.1:55888\n", stderr: "" });
    return Promise.resolve({ code: 0, stdout: "ok", stderr: "" });
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.includes("Action=ListQueues")) {
      // Anything on the port answers ListQueues, e.g. another project's ElasticMQ.
      const port = Number(new URL(url).port);
      if (!running.has("elasticmq") && !foreign.some((f) => f.port === port) && !nonDocker.has(port)) throw new TypeError("fetch failed");
      return new Response("<ListQueuesResponse/>", { status: 200 });
    }
    if (url.endsWith("/metrics")) {
      return new Response(
        [
          '# TYPE otelcol_exporter_send_failed_log_records_total counter',
          'otelcol_exporter_send_failed_log_records_total{exporter="awss3",otel_scope_name="x"} 2',
          'otelcol_exporter_send_failed_spans_total{exporter="awss3"} 1',
          'otelcol_exporter_send_failed_spans_total{exporter="other"} 50',
          'otelcol_exporter_queue_size{data_type="logs",exporter="awss3"} 7',
        ].join("\n"),
      );
    }
    const foreignCollector = foreign.some((f) => f.port === config.ports.otlp_http);
    if (!foreignCollector && (!collectorUp.value || !running.has("collector"))) throw new TypeError("fetch failed");
    // The fake collector writes what it receives, as the awss3 exporter would.
    const body = typeof init?.body === "string" ? init.body : "";
    const doc = JSON.parse(body) as { resourceLogs: { resource: { attributes: { key: string; value: { stringValue: string } }[] } }[] };
    for (const rl of doc.resourceLogs) {
      const attrs = new Map(rl.resource.attributes.map((a) => [a.key, a.value.stringValue]));
      const key = `app/${attrs.get("devstation.worktree") ?? "_unassigned"}/${attrs.get("service.name") ?? ""}/logs/${hourPartition(NOW)}/logs_1.json.gz`;
      await store.put(key, zlib.gzipSync(JSON.stringify({ resourceLogs: [rl] })));
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const deps: ModuleDeps = {
    config,
    stateDir: dir,
    store,
    clock: { now: () => NOW },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notify: (n) => notes.push(n),
    emit: () => undefined,
  };
  const opts: IngestOptions = {
    project: "ds-unit",
    home,
    exec,
    fetch: fakeFetch,
    isPortFree: (port) => Promise.resolve(!nonDocker.has(port) && !foreign.some((f) => f.port === port) && ![...running].some((svc) => ownPorts(svc).includes(port))),
    pollMs: 1,
    upTimeoutMs: 2_000,
    probeTimeoutMs: 500,
    ...over,
  };
  return { deps, store, calls, notes, running, collectorUp, foreign, nonDocker, opts };
}

const composeCalls = (h: Harness): string[] => h.calls.filter((c) => c[1] === "compose").map((c) => c.slice(2).join(" "));

describe("renderers", () => {
  it("render from the module's config", () => {
    const h = harness({ ports: { otlp_http: 14318 } });
    const m = createIngestModule(h.deps, h.opts);
    expect(m.renderCollectorConfig()).toBe(renderCollectorConfig(h.deps.config));
    expect(m.renderCompose()).toBe(renderCompose(h.deps.config, "ds-unit"));
  });
});

describe("up", () => {
  it("writes the stack files, starts store and Postgres, ensures bucket and lifecycle, then starts the collector", async () => {
    const h = harness();
    const status = await createIngestModule(h.deps, h.opts).up();
    expect(fs.readFileSync(path.join(dir, STATE_FILES.compose), "utf8")).toBe(renderCompose(h.deps.config, "ds-unit"));
    expect(fs.readFileSync(path.join(dir, STATE_FILES.collectorConfig), "utf8")).toBe(renderCollectorConfig(h.deps.config));
    const ups = composeCalls(h).filter((c) => c.includes("up -d"));
    expect(ups).toHaveLength(2);
    expect(ups[0]).toMatch(/up -d --wait --wait-timeout \d+ rustfs postgres elasticmq$/);
    expect(ups[1]).toMatch(/up -d --wait --wait-timeout \d+$/);
    expect(await h.store.getLifecycle()).toEqual(lifecycleRules(h.deps.config));
    expect(status.running).toBe(true);
    expect(status.services.map((s) => [s.name, s.ok])).toEqual([
      ["collector", true],
      ["store", true],
      ["postgres", true],
      ["queue", true],
    ]);
  });

  it("refuses to start when a configured port is taken by something else, naming the port and config key", async () => {
    const h = harness({ ports: { otlp_http: 4318 } }, { isPortFree: (p) => Promise.resolve(p !== 4318) });
    const err = await createIngestModule(h.deps, h.opts)
      .up()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/4318.*ports\.otlp_http/);
    expect(composeCalls(h).some((c) => c.includes("up -d"))).toBe(false);
  });

  it("refuses to start when the queue endpoint's port is taken, naming queue.endpoint", async () => {
    const h = harness({}, { isPortFree: (p) => Promise.resolve(p !== 9324) });
    const err = await createIngestModule(h.deps, h.opts)
      .up()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/9324.*queue\.endpoint/);
  });

  it("does not check ports already held by the stack's own running services", async () => {
    const checked: number[] = [];
    const h = harness({}, { isPortFree: (p) => (checked.push(p), Promise.resolve(true)) });
    h.running.add("collector");
    await createIngestModule(h.deps, h.opts).up();
    expect(checked).not.toContain(4318);
    expect(checked).toContain(9000);
  });

  it("recreates the collector when its rendered config changed since the last up", async () => {
    const h = harness();
    await createIngestModule(h.deps, h.opts).up();
    const changed = { ...h.deps, config: ConfigSchema.parse({ collector: { batch_seconds: 5 } }) };
    await createIngestModule(changed, h.opts).up();
    expect(composeCalls(h).filter((c) => c.includes("--force-recreate collector"))).toHaveLength(1);
  });
});

describe("down and status", () => {
  it("down stops the stack without removing volumes", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const s = await m.down();
    // Whole arguments only: the temp dir in `-f` is random and can contain "-v".
    const down = h.calls.find((c) => c[1] === "compose" && c.includes("down")) ?? [];
    expect(down).toContain("down");
    expect(down.filter((a) => a === "-v" || a === "--volumes")).toEqual([]);
    expect(s.running).toBe(false);
  });
});

describe("health", () => {
  it("raises one notification when the collector goes down, and none while it stays down", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.collectorUp.value = false;
    const checks = await m.health();
    expect(checks.find((c) => c.name === "collector")).toMatchObject({ ok: false, checked_at: NOW.toISOString() });
    await m.health();
    expect(h.notes.filter((n) => n.title.includes("ollector"))).toHaveLength(1);
    expect(h.notes[0]).toMatchObject({ level: "error", link: "/settings" });
  });
});

describe("port ownership (doctor and health)", () => {
  const PREVIEW = { container: "preview-photo-queue-1", project: "preview", service: "photo-queue", port: 9324 };

  it("fails the queue check, naming the holder, when another project's ElasticMQ answers on the queue port", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    // The live state: devstation's elasticmq exited, another project's container took 9324 and answers ListQueues.
    h.running.delete("elasticmq");
    h.foreign.push(PREVIEW);
    const r = await m.doctor();
    const queue = r.checks.filter((c) => c.name === "queue");
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ ok: false, skipped: false });
    expect(queue[0]?.detail).toMatch(/port 9324 \(queue\.endpoint\) is held by container preview-photo-queue-1 \(Compose project preview, service photo-queue\), not ds-unit's elasticmq/);
    expect(queue[0]?.fix).toBe("stop it (docker stop preview-photo-queue-1), then devstation up; or set queue.endpoint in config.json to another port");
    expect(r.ok).toBe(false);
    // The pipeline panel reads the same health checks.
    const checks = await m.health();
    expect(checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, detail: expect.stringContaining("preview-photo-queue-1") as unknown });
  });

  it("passes the queue check only when the stack's own elasticmq publishes the port", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const r = await m.doctor();
    expect(r.checks.find((c) => c.name === "queue")).toMatchObject({ ok: true, detail: "ds-unit's elasticmq publishes 9324 and answers at http://localhost:9324" });
  });

  it("names a process outside Docker holding a port, with an lsof hint", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.running.delete("elasticmq");
    h.nonDocker.add(9324);
    const queue = (await m.doctor()).checks.find((c) => c.name === "queue");
    expect(queue).toMatchObject({ ok: false });
    expect(queue?.detail).toMatch(/port 9324 \(queue\.endpoint\) is held by a process outside Docker, not ds-unit's elasticmq/);
    expect(queue?.fix).toMatch(/lsof -nP -iTCP:9324 -sTCP:LISTEN.*queue\.endpoint/);
  });

  it("applies to the collector, store and Postgres ports too", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.running.delete("collector");
    h.foreign.push({ container: "agent-tracing-jaeger-1", project: "agent-tracing", service: "jaeger", port: 4318 });
    h.running.delete("postgres");
    h.nonDocker.add(5432);
    const checks = await m.health();
    expect(checks.find((c) => c.name === "collector")?.detail).toMatch(/port 4318 \(ports\.otlp_http\) is held by container agent-tracing-jaeger-1/);
    expect(checks.find((c) => c.name === "collector")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "postgres")?.detail).toMatch(/port 5432 \(ports\.postgres\) is held by a process outside Docker/);
    expect(checks.find((c) => c.name === "store")?.ok).toBe(true);
    const doctor = await m.doctor();
    expect(doctor.checks.find((c) => c.name === "collector")?.fix).toMatch(/docker stop agent-tracing-jaeger-1.*ports\.otlp_http/);
  });

  it("does not judge ownership when Docker cannot be asked", async () => {
    const h = harness();
    const exec = h.opts.exec;
    const m = createIngestModule(h.deps, {
      ...h.opts,
      exec: (cmd, args, o) => (cmd === "docker" && args[0] === "ps" ? Promise.resolve({ code: 1, stdout: "", stderr: "Cannot connect" }) : (exec ?? (() => Promise.reject(new Error("no exec"))))(cmd, args, o)),
    });
    await m.up();
    expect((await m.health()).every((c) => c.ok)).toBe(true);
  });

  it("refuses to start naming the container that holds a port", async () => {
    const h = harness();
    h.foreign.push(PREVIEW);
    const err = await createIngestModule(h.deps, h.opts).up().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/port 9324 \(queue\.endpoint\) is held by container preview-photo-queue-1 \(Compose project preview, service photo-queue\)/);
  });
});

describe("health after down", () => {
  it("does not notify for a stack that was stopped on purpose, and notifies again after the next up", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    await m.down();
    await m.health();
    expect(h.notes).toEqual([]);
    await m.up();
    h.collectorUp.value = false;
    await m.health();
    expect(h.notes).toHaveLength(1);
  });
});

describe("sweepRetention", () => {
  const old = new Date(NOW.getTime() - 30 * 86_400_000);

  it("sweeps expired day prefixes when the store is the local RustFS", async () => {
    const h = harness();
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    await h.store.put(`agent/codex/logs/${hourPartition(old)}/b.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 1 });
    expect((await h.store.list("")).map((o) => o.key)).toEqual([`agent/codex/logs/${hourPartition(old)}/b.json.gz`]);
  });

  it("is a no-op on AWS S3 once the lifecycle rules read back", async () => {
    const h = harness({ store: { endpoint: null } });
    await h.store.putLifecycle(lifecycleRules(h.deps.config));
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 0 });
  });

  it("falls back to sweeping on AWS S3 when the rules do not read back", async () => {
    const h = harness({ store: { endpoint: null } });
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 1 });
  });
});

describe("applyRetention (a live settings change)", () => {
  const DAY = 86_400_000;

  it("re-renders the rules from the running config, puts them on the bucket, and the sweeper uses the new days", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const key = `agent/codex/logs/${hourPartition(new Date(NOW.getTime() - 20 * DAY))}/a.json.gz`;
    await h.store.put(key, "x");
    expect(await m.sweepRetention()).toEqual({ deleted: 0 });
    // The daemon updates live settings in place on the shared config object.
    h.deps.config.retention.agent_days = 10;
    expect(await m.applyRetention()).toEqual({ applied: true, read_back: true, error: null });
    expect(await h.store.getLifecycle()).toEqual(lifecycleRules(ConfigSchema.parse({ retention: { agent_days: 10 } })));
    expect(await m.sweepRetention()).toEqual({ deleted: 1 });
    expect(await h.store.list("agent/")).toEqual([]);
  });

  it("reports a store that refuses the rules instead of throwing", async () => {
    const h = harness();
    h.store.putLifecycle = () => Promise.reject(new Error("store down"));
    expect(await createIngestModule(h.deps, h.opts).applyRetention()).toEqual({ applied: false, read_back: false, error: "store down" });
  });
});

describe("doctor", () => {
  it("passes after up, agents setup and the shell hook, and cleans up its probe record", async () => {
    const h = harness();
    await agentsSetup({ home, dryRun: false, config: h.deps.config });
    fs.writeFileSync(path.join(home, ".zshrc"), 'eval "$(devstation shell-init zsh)"\n');
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const r = await m.doctor();
    expect(r.checks.filter((c) => !c.ok && !c.skipped)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual([
      "docker",
      "collector",
      "store",
      "postgres",
      "queue",
      "retention",
      "otlp_roundtrip",
      "claude_code_settings",
      "codex_settings",
      "shell_hook",
      "gh_auth",
      "data_location",
    ]);
    expect(await h.store.list("app/_doctor/")).toEqual([]);
  });

  it("fails with a fix for each missing piece", async () => {
    const h = harness();
    h.collectorUp.value = false;
    const r = await createIngestModule(h.deps, h.opts).doctor();
    expect(r.ok).toBe(false);
    const failed = Object.fromEntries(r.checks.filter((c) => !c.ok && !c.skipped).map((c) => [c.name, c.fix]));
    expect(Object.keys(failed)).toEqual(
      expect.arrayContaining(["collector", "otlp_roundtrip", "claude_code_settings", "codex_settings", "shell_hook"]),
    );
    expect(failed.claude_code_settings).toBe("devstation agents setup");
    expect(failed.shell_hook).toMatch(/shell-init/);
  });

  it("fails the queue check with a fix when ElasticMQ is down, and skips it for a remote queue endpoint", async () => {
    const h = harness();
    const r = await createIngestModule(h.deps, h.opts).doctor();
    expect(r.checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, skipped: false, fix: "devstation up" });
    const remote = harness({ queue: { endpoint: "https://sqs.us-east-1.amazonaws.com" } });
    const r2 = await createIngestModule(remote.deps, remote.opts).doctor();
    expect(r2.checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, skipped: true });
  });

  it("skips the Codex check when Codex is not installed", async () => {
    const h = harness();
    const exec = h.opts.exec;
    const r = await createIngestModule(h.deps, {
      ...h.opts,
      exec: (cmd, args, o) => (cmd === "sh" && args.join(" ").includes("codex") ? Promise.resolve({ code: 1, stdout: "", stderr: "" }) : (exec ?? (() => Promise.reject(new Error("no exec"))))(cmd, args, o)),
    }).doctor();
    expect(r.checks.find((c) => c.name === "codex_settings")).toMatchObject({ skipped: true });
  });
});

describe("collectorStats", () => {
  it("reads export failures and queue depth for the awss3 exporter from the collector's metrics", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    await h.store.put(`agent/codex/logs/${hourPartition(NOW)}/x.json.gz`, "x");
    const s = await m.collectorStats();
    expect(s).toMatchObject({ export_failures: 3, queue_depth: 7 });
    expect(s?.last_record).toEqual([
      { source: "claude-code", at: null },
      { source: "codex", at: NOW.toISOString() },
    ]);
  });

  it("parses Prometheus text with labels", () => {
    expect(parsePrometheus('a_total{x="1",y="a,b"} 3\n# c\nb 4.5\n')).toEqual([
      { name: "a_total", labels: { x: "1", y: "a,b" }, value: 3 },
      { name: "b", labels: {}, value: 4.5 },
    ]);
  });
});
