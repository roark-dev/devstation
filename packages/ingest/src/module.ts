/**
 * `createIngestModule` (contract `modules.ts`, IngestModule): the Compose stack, health, doctor,
 * collector stats and retention. Store access goes through `deps.store` only (S3 API).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_TOOLS,
  ConflictError,
  SIGNALS,
  STATE_FILES,
  agentSignalPrefix,
  appSignalPrefix,
  endpointPort,
  hourPrefix,
  type CollectorStats,
  type DevstationConfig,
  type DoctorReport,
  type IngestModule,
  type ModuleDeps,
  type ServiceCheck,
  type StackStatus,
} from "@devstation/contracts";
import { checkClaude, checkCodex } from "./agents.ts";
import { CONTAINER, renderCollectorConfig, usesLocalStore } from "./collector.ts";
import { Compose, DEFAULT_COMPOSE_PROJECT_ENV, execFileRunner, isPortFree, type Exec } from "./docker.ts";
import { DEFAULT_PROJECT, SERVICES, VOLUMES, renderCompose, usesLocalQueue } from "./compose.ts";
import { otlpLogs, postOtlp, readObjectText } from "./otlp-client.ts";
import { lifecycleMatches, lifecycleRules, sweep } from "./retention.ts";
import { hookInstalled, rcLine } from "./shell.ts";

export interface IngestOptions {
  /** Compose project name. Default: `$DEVSTATION_COMPOSE_PROJECT` or `devstation`. Tests use a unique one. */
  project?: string;
  /** Home directory whose agent settings and shell rc files `doctor` checks. Default: `os.homedir()`. */
  home?: string;
  exec?: Exec;
  fetch?: typeof fetch;
  isPortFree?: (port: number) => Promise<boolean>;
  /** Budget for `up` to get every service healthy. Default 180 s. */
  upTimeoutMs?: number;
  /** `doctor` round-trip budget (DESIGN.md: 20 seconds). */
  probeTimeoutMs?: number;
  pollMs?: number;
}

type CheckName = ServiceCheck["name"];
type DoctorCheck = DoctorReport["checks"][number];

/** Where `doctor`'s probe record lands; deleted after the check. */
export const PROBE = { service: "devstation-doctor", worktree: "_doctor" } as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} timed out after ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** Parses the Prometheus text exposition format (enough for the collector's own metrics). */
export function parsePrometheus(text: string): PromSample[] {
  const out: PromSample[] = [];
  for (const line of text.split("\n")) {
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/.exec(line.trim());
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? "").matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[l[1] ?? ""] = l[2] ?? "";
    out.push({ name: m[1] ?? "", labels, value: Number(m[3]) });
  }
  return out;
}

function roundTripFailed(detail: string): DoctorCheck {
  return { name: "otlp_roundtrip", ok: false, skipped: false, detail, fix: "devstation up" };
}

export function createIngestModule(deps: ModuleDeps, opts: IngestOptions = {}): IngestModule {
  const config: DevstationConfig = deps.config;
  const project = opts.project ?? (process.env[DEFAULT_COMPOSE_PROJECT_ENV] || DEFAULT_PROJECT);
  const home = opts.home ?? os.homedir();
  const exec = opts.exec ?? execFileRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const portFree = opts.isPortFree ?? isPortFree;
  const upTimeoutMs = opts.upTimeoutMs ?? 180_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 20_000;
  const pollMs = opts.pollMs ?? 500;
  const composeFile = path.join(deps.stateDir, STATE_FILES.compose);
  const collectorFile = path.join(deps.stateDir, STATE_FILES.collectorConfig);
  const compose = new Compose(exec, project, composeFile);
  const local = usesLocalStore(config);
  const localQueue = usesLocalQueue(config);
  const otlpBase = `http://127.0.0.1:${config.ports.otlp_http}`;
  const rules = lifecycleRules(config);
  const expected: string[] = [...(local ? [SERVICES.store] : []), SERVICES.postgres, ...(localQueue ? [SERVICES.queue] : []), SERVICES.collector];

  /** Lifecycle rules read back and the store is AWS S3: no sweeper needed. Null until checked. */
  let lifecycleTrusted: boolean | null = null;
  const lastOk = new Map<CheckName, boolean>();
  /** Set by `down()`: a stack stopped on purpose is not an outage. Cleared by `up()`. */
  let stopped = false;

  const published = (): { port: number; key: string; service: string }[] => [
    { port: config.ports.otlp_http, key: "ports.otlp_http", service: SERVICES.collector },
    { port: config.ports.otlp_grpc, key: "ports.otlp_grpc", service: SERVICES.collector },
    { port: config.ports.postgres, key: "ports.postgres", service: SERVICES.postgres },
    ...(config.store.endpoint !== null && local
      ? [
          { port: endpointPort(config.store.endpoint), key: "store.endpoint", service: SERVICES.store },
          { port: config.ports.store_console, key: "ports.store_console", service: SERVICES.store },
        ]
      : []),
    ...(localQueue ? [{ port: endpointPort(config.queue.endpoint), key: "queue.endpoint", service: SERVICES.queue }] : []),
  ];

  async function runningServices(): Promise<Set<string>> {
    try {
      return new Set((await compose.ps()).filter((s) => s.state === "running").map((s) => s.service));
    } catch {
      return new Set();
    }
  }

  async function applyLifecycle(): Promise<boolean> {
    let readBack = false;
    try {
      await deps.store.putLifecycle(rules);
      readBack = lifecycleMatches(rules, await deps.store.getLifecycle());
    } catch (err) {
      deps.log.warn("lifecycle rules could not be applied", { error: errText(err) });
    }
    // RustFS (or any S3-compatible store) is not trusted to expire objects until proven, so the
    // sweeper runs alongside it; it only deletes what the rules would delete anyway.
    lifecycleTrusted = readBack && config.store.endpoint === null;
    if (!readBack) deps.log.warn("lifecycle rules did not read back; retention sweeper on");
    return readBack;
  }

  async function lifecycleState(): Promise<{ readBack: boolean; trusted: boolean }> {
    let readBack = false;
    try {
      readBack = lifecycleMatches(rules, await deps.store.getLifecycle());
    } catch {
      readBack = false;
    }
    lifecycleTrusted = readBack && config.store.endpoint === null;
    return { readBack, trusted: lifecycleTrusted };
  }

  async function checkCollector(): Promise<string | null> {
    try {
      await postOtlp(otlpBase, "logs", { resourceLogs: [] }, fetchImpl, 3_000);
      return null;
    } catch (err) {
      return `OTLP/HTTP receiver at ${otlpBase} not answering: ${errText(err)}`;
    }
  }

  async function checkStore(): Promise<string | null> {
    try {
      await withTimeout(deps.store.list("index/", { limit: 1 }), 5_000, "store list");
      return null;
    } catch (err) {
      return `bucket ${deps.store.bucket} not reachable: ${errText(err)}`;
    }
  }

  /** The shared ElasticMQ answers an SQS ListQueues (it accepts unsigned requests). */
  async function checkQueue(): Promise<string | null> {
    const url = `${config.queue.endpoint.replace(/\/$/, "")}/?Action=ListQueues`;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(3_000) });
      return res.ok ? null : `ListQueues at ${config.queue.endpoint} answered HTTP ${res.status}`;
    } catch (err) {
      return `SQS endpoint ${config.queue.endpoint} not answering: ${errText(err)}`;
    }
  }

  async function checkPostgres(): Promise<string | null> {
    const r = await compose.run(["exec", "-T", SERVICES.postgres, "pg_isready", "-h", "127.0.0.1", "-U", config.postgres.user, "-d", "postgres"], 10_000);
    return r.code === 0 ? null : `pg_isready failed (${r.code}): ${(r.stderr || r.stdout).trim()}`;
  }

  async function health(): Promise<ServiceCheck[]> {
    const at = deps.clock.now().toISOString();
    const results = await Promise.all([checkCollector(), checkStore(), checkPostgres()]);
    const names: CheckName[] = ["collector", "store", "postgres"];
    const checks = names.map((name, i): ServiceCheck => ({ name, ok: results[i] === null, checked_at: at, detail: results[i] ?? null }));
    for (const c of checks) {
      const before = lastOk.get(c.name) ?? true;
      if (before && !c.ok && !stopped && c.name !== "postgres") {
        deps.notify({
          level: "error",
          title: c.name === "collector" ? "Collector is down" : "Telemetry store is down",
          body: `${c.detail ?? ""}. Telemetry sent now is lost once the agents' retry buffers fill. Run \`devstation up\`.`,
          link: "/system",
        });
      }
      lastOk.set(c.name, c.ok);
    }
    return checks;
  }

  async function status(): Promise<StackStatus> {
    const running = await runningServices();
    return { running: expected.every((s) => running.has(s)), services: await health() };
  }

  async function waitHealthy(deadline: number): Promise<void> {
    for (;;) {
      const checks = await health();
      const bad = checks.filter((c) => !c.ok);
      if (bad.length === 0) return;
      if (Date.now() > deadline) throw new Error(`stack not healthy: ${bad.map((c) => `${c.name}: ${c.detail ?? ""}`).join("; ")}`);
      await sleep(pollMs);
    }
  }

  async function ensureBucket(deadline: number): Promise<void> {
    for (;;) {
      try {
        await deps.store.ensureBucket();
        return;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`could not create bucket ${deps.store.bucket}: ${errText(err)}`, { cause: err });
        await sleep(pollMs);
      }
    }
  }

  async function up(): Promise<StackStatus> {
    const deadline = Date.now() + upTimeoutMs;
    stopped = false;
    const waitSecs = String(Math.ceil(upTimeoutMs / 1000));
    const running = await runningServices();
    for (const p of published()) {
      if (running.has(p.service)) continue;
      if (!(await portFree(p.port))) {
        throw new ConflictError(`port ${p.port} (${p.key}) is in use by another process; free it or set ${p.key} in config.json`);
      }
    }
    const collectorYaml = renderCollectorConfig(config);
    const previous = fs.existsSync(collectorFile) ? fs.readFileSync(collectorFile, "utf8") : null;
    fs.mkdirSync(path.dirname(composeFile), { recursive: true });
    fs.writeFileSync(composeFile, renderCompose(config, project));
    fs.writeFileSync(collectorFile, collectorYaml);

    // Store and Postgres first, so the bucket exists before the collector's first upload.
    const infra = expected.filter((s) => s !== SERVICES.collector);
    await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs, ...infra], upTimeoutMs);
    await ensureBucket(deadline);
    await applyLifecycle();
    await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs], upTimeoutMs);
    if (previous !== null && previous !== collectorYaml && running.has(SERVICES.collector)) {
      await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs, "--force-recreate", SERVICES.collector], upTimeoutMs);
    }
    await waitHealthy(deadline);
    deps.log.info("stack up", { project });
    return status();
  }

  async function down(): Promise<StackStatus> {
    stopped = true;
    const r = fs.existsSync(composeFile) ? await compose.run(["down"]) : await exec("docker", ["compose", "-p", project, "down"]);
    if (r.code !== 0) throw new Error(`docker compose down failed (${r.code}): ${r.stderr.trim()}`);
    return status();
  }

  async function roundTrip(): Promise<DoctorCheck> {
    const marker = `devstation-doctor-${crypto.randomUUID()}`;
    const started = Date.now();
    try {
      await postOtlp(otlpBase, "logs", otlpLogs([{ serviceName: PROBE.service, worktree: PROBE.worktree, body: marker }], deps.clock.now()), fetchImpl);
    } catch (err) {
      return roundTripFailed(`could not send a test record: ${errText(err)}`);
    }
    const prefix = appSignalPrefix(PROBE.worktree, PROBE.service, "logs");
    const seen = new Set<string>();
    while (Date.now() - started <= probeTimeoutMs) {
      for (const o of await deps.store.list(prefix)) {
        if (seen.has(o.key)) continue;
        seen.add(o.key);
        if ((await readObjectText(deps.store, o.key))?.includes(marker) === true) {
          // Only the daemon deletes from the store; the probe's own objects are its to remove.
          await deps.store.delete([...seen]);
          return { name: "otlp_roundtrip", ok: true, skipped: false, detail: `test record landed under ${prefix} in ${Date.now() - started} ms`, fix: null };
        }
      }
      await sleep(pollMs);
    }
    return roundTripFailed(`test record did not land under ${prefix} within ${probeTimeoutMs / 1000} s`);
  }

  async function onPath(bin: string): Promise<boolean> {
    return (await exec("sh", ["-c", `command -v ${bin}`])).code === 0;
  }

  async function doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const add = (name: string, ok: boolean, detail: string, fix: string | null, skipped = false): void => {
      checks.push({ name, ok, skipped, detail, fix: ok || skipped ? null : fix });
    };

    const docker = await exec("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
    add("docker", docker.code === 0, docker.code === 0 ? `Docker ${docker.stdout.trim()}` : `Docker not reachable: ${docker.stderr.trim()}`, "start Docker (colima start)");

    for (const c of await health()) add(c.name, c.ok, c.detail ?? "healthy", "devstation up");
    if (localQueue) {
      const q = await checkQueue();
      add("queue", q === null, q ?? `shared ElasticMQ answers at ${config.queue.endpoint}`, "devstation up");
    } else {
      add("queue", false, `queue endpoint ${config.queue.endpoint} is not local; not checked`, null, true);
    }

    const lc = await lifecycleState();
    add(
      "retention",
      true,
      lc.trusted
        ? "bucket lifecycle rules read back through the S3 API"
        : `${lc.readBack ? "lifecycle rules read back" : "lifecycle rules missing or unsupported"}; daily retention sweeper on`,
      null,
    );

    checks.push(await roundTrip());

    const claude = checkClaude(home, config);
    add("claude_code_settings", claude.ok, claude.detail, "devstation agents setup");
    const codexInstalled = (await onPath("codex")) || fs.existsSync(path.join(home, ".codex"));
    if (codexInstalled) {
      const codex = checkCodex(home, config);
      add("codex_settings", codex.ok, codex.detail, "devstation agents setup");
    } else {
      add("codex_settings", false, "Codex not installed", null, true);
    }

    const hook = hookInstalled(home);
    add("shell_hook", hook, hook ? "shell rc evaluates devstation shell-init" : "no shell rc file evaluates devstation shell-init", `add \`${rcLine("zsh")}\` to ~/.zshrc`);

    const gh = await exec("gh", ["auth", "status"], { timeoutMs: 15_000 });
    add("gh_auth", gh.code === 0, gh.code === 0 ? "gh is authenticated" : `gh auth status failed: ${(gh.stderr || gh.stdout).trim().split("\n")[0] ?? ""}`, "gh auth login");

    add(
      "data_location",
      true,
      `data lives in Docker named volumes ${Object.values(VOLUMES)
        .map((v) => `${project}_${v}`)
        .join(", ")} inside the Docker VM (colima); \`colima delete\` or \`docker volume rm\` wipes it`,
      null,
    );

    return { ok: checks.every((c) => c.ok || c.skipped), checks };
  }

  async function collectorStats(): Promise<CollectorStats | null> {
    const addr = await compose.port(SERVICES.collector, CONTAINER.metrics);
    if (addr === null) return null;
    let samples: PromSample[];
    try {
      const res = await fetchImpl(`http://${addr}/metrics`, { signal: AbortSignal.timeout(3_000) });
      if (!res.ok) return null;
      samples = parsePrometheus(await res.text());
    } catch {
      return null;
    }
    const ours = samples.filter((s) => s.labels.exporter === "awss3");
    const sum = (re: RegExp): number => ours.filter((s) => re.test(s.name)).reduce((a, s) => a + s.value, 0);
    const now = deps.clock.now();
    const hours = [now, new Date(now.getTime() - 3_600_000)];
    const last_record: CollectorStats["last_record"] = [];
    for (const tool of AGENT_TOOLS) {
      let newest: Date | null = null;
      for (const signal of SIGNALS) {
        for (const h of hours) {
          for (const o of await deps.store.list(hourPrefix(agentSignalPrefix(tool, signal), h))) {
            if (newest === null || o.lastModified > newest) newest = o.lastModified;
          }
        }
      }
      last_record.push({ source: tool, at: newest?.toISOString() ?? null });
    }
    return {
      export_failures: sum(/^otelcol_exporter_send_failed_/),
      queue_depth: sum(/^otelcol_exporter_queue_size/),
      last_record,
    };
  }

  async function sweepRetention(): Promise<{ deleted: number }> {
    const trusted = lifecycleTrusted ?? (await lifecycleState()).trusted;
    if (trusted) return { deleted: 0 };
    const deleted = await sweep(deps.store, rules, deps.clock.now());
    if (deleted > 0) deps.log.info("retention sweep", { deleted });
    return { deleted };
  }

  return {
    up,
    down,
    status,
    health,
    doctor,
    renderCollectorConfig: () => renderCollectorConfig(config),
    renderCompose: () => renderCompose(config, project),
    collectorStats,
    sweepRetention,
  };
}
