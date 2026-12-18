import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { parse } from "yaml";
import { ConfigSchema, IMAGES, defaultConfig, type DevstationConfig, type DevstationConfigInput } from "@devstation/contracts";
import { renderCollectorConfig } from "../src/collector.ts";
import { renderCompose } from "../src/compose.ts";
import { renderOttl, routingSteps } from "../src/routing.ts";

type Obj = Record<string, unknown>;
const cfg = (input: DevstationConfigInput = {}): DevstationConfig => ConfigSchema.parse(input);

function get(o: unknown, ...keys: string[]): unknown {
  let cur = o;
  for (const k of keys) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Obj)[k];
  }
  return cur;
}

describe("renderCollectorConfig", () => {
  const doc = parse(renderCollectorConfig(defaultConfig())) as Obj;

  it("receives OTLP on 4318 and 4317 inside the container", () => {
    expect(get(doc, "receivers", "otlp", "protocols", "http", "endpoint")).toBe("0.0.0.0:4318");
    expect(get(doc, "receivers", "otlp", "protocols", "grpc", "endpoint")).toBe("0.0.0.0:4317");
  });

  it("writes gzipped OTLP JSON with the DESIGN.md uploader settings and routes by resource attribute", () => {
    const s3 = get(doc, "exporters", "awss3") as Obj;
    expect(s3.marshaler).toBe("otlp_json");
    expect(s3.resource_attrs_to_s3).toEqual({ s3_prefix: "devstation.s3_prefix" });
    expect(s3.s3uploader).toMatchObject({
      region: "us-east-1",
      s3_bucket: "devstation-telemetry",
      s3_prefix: "unrouted",
      s3_partition_format: "%Y/%m/%d/%H",
      s3_partition_timezone: "UTC",
      compression: "gzip",
      unique_key_func_name: "uuidv7",
      endpoint: "http://rustfs:9000",
      s3_force_path_style: true,
      disable_ssl: true,
      access_key: "${env:AWS_ACCESS_KEY_ID}",
      secret_key: "${env:AWS_SECRET_ACCESS_KEY}",
    });
  });

  it("batches for collector.batch_seconds in a file-backed sending queue that retries without a deadline", () => {
    const d = parse(renderCollectorConfig(cfg({ collector: { batch_seconds: 3 } }))) as Obj;
    const q = get(d, "exporters", "awss3", "sending_queue") as Obj;
    expect(q.enabled).toBe(true);
    expect(q.storage).toBe("file_storage/queue");
    expect(get(q, "batch", "flush_timeout")).toBe("3s");
    expect(get(d, "exporters", "awss3", "retry_on_failure", "max_elapsed_time")).toBe("0s");
    expect(get(d, "extensions", "file_storage/queue", "directory")).toBe("/var/lib/otelcol/queue");
    expect(get(d, "service", "extensions")).toContain("file_storage/queue");
  });

  it("emits endpoint, s3_force_path_style and disable_ssl only when store.endpoint is set", () => {
    const aws = parse(renderCollectorConfig(cfg({ store: { endpoint: null } }))) as Obj;
    const up = get(aws, "exporters", "awss3", "s3uploader") as Obj;
    for (const k of ["endpoint", "s3_force_path_style", "disable_ssl", "access_key", "secret_key"]) expect(up).not.toHaveProperty(k);
    const remote = parse(renderCollectorConfig(cfg({ store: { endpoint: "https://s3.example.com" } }))) as Obj;
    expect(get(remote, "exporters", "awss3", "s3uploader")).toMatchObject({ endpoint: "https://s3.example.com", disable_ssl: false });
  });

  it("has one transform processor per signal, with the routing statements for that signal", () => {
    for (const [signal, key] of [
      ["logs", "log_statements"],
      ["traces", "trace_statements"],
      ["metrics", "metric_statements"],
    ] as const) {
      const p = get(doc, "processors", `transform/route_${signal}`) as Obj;
      expect(p.error_mode).toBe("ignore");
      expect(p[key]).toEqual([
        { context: "resource", statements: routingSteps(defaultConfig().collector.agent_service_patterns, signal).map(renderOttl) },
      ]);
      expect(get(doc, "service", "pipelines", signal)).toEqual({
        receivers: ["otlp"],
        processors: [`transform/route_${signal}`],
        exporters: ["awss3"],
      });
    }
  });

  it("exposes internal metrics for collectorStats on 8888", () => {
    expect(get(doc, "service", "telemetry", "metrics", "readers")).toEqual([
      { pull: { exporter: { prometheus: { host: "0.0.0.0", port: 8888 } } } },
    ]);
  });
});

describe("renderCompose", () => {
  const project = "devstation-test";

  it("pins the contract images and binds every published port to 127.0.0.1 from config", () => {
    const c = cfg({
      ports: { otlp_http: 14318, otlp_grpc: 14317, postgres: 15432, store_console: 19001 },
      store: { endpoint: "http://localhost:19000" },
      queue: { endpoint: "http://localhost:19324" },
    });
    const doc = parse(renderCompose(c, project)) as Obj;
    expect(doc.name).toBe(project);
    expect(get(doc, "services", "collector", "image")).toBe(IMAGES.collector);
    expect(get(doc, "services", "rustfs", "image")).toBe(IMAGES.rustfs);
    expect(get(doc, "services", "postgres", "image")).toBe(IMAGES.postgres);
    expect(get(doc, "services", "collector", "ports")).toEqual(["127.0.0.1:14318:4318", "127.0.0.1:14317:4317", "127.0.0.1::8888"]);
    expect(get(doc, "services", "rustfs", "ports")).toEqual(["127.0.0.1:19000:9000", "127.0.0.1:19001:9001"]);
    expect(get(doc, "services", "postgres", "ports")).toEqual(["127.0.0.1:15432:5432"]);
    expect(get(doc, "services", "elasticmq", "ports")).toEqual(["127.0.0.1:19324:9324"]);
  });

  it("property: published ports always follow config and never bind beyond loopback", async () => {
    const port = fc.integer({ min: 1024, max: 65535 });
    await fc.assert(
      fc.property(fc.record({ otlp_http: port, otlp_grpc: port, postgres: port, store_console: port }), port, port, (ports, store, queue) => {
        const doc = parse(
          renderCompose(cfg({ ports, store: { endpoint: `http://localhost:${store}` }, queue: { endpoint: `http://127.0.0.1:${queue}` } }), project),
        ) as Obj;
        const published = Object.values(get(doc, "services") as Obj).flatMap((s) => (get(s, "ports") ?? []) as string[]);
        for (const p of published) expect(p.startsWith("127.0.0.1:")).toBe(true);
        expect(published).toContain(`127.0.0.1:${ports.otlp_http}:4318`);
        expect(published).toContain(`127.0.0.1:${ports.postgres}:5432`);
        expect(published).toContain(`127.0.0.1:${store}:9000`);
        expect(published).toContain(`127.0.0.1:${queue}:9324`);
      }),
    );
  });

  it("uses named volumes only (colima cannot write host paths) and inlines the collector config", () => {
    const doc = parse(renderCompose(defaultConfig(), project)) as Obj;
    expect(Object.keys(get(doc, "volumes") as Obj).toSorted()).toEqual(["collector-queue", "elasticmq-data", "postgres-data", "rustfs-data"]);
    const mounts = Object.values(get(doc, "services") as Obj).flatMap((s) => (get(s, "volumes") ?? []) as string[]);
    for (const m of mounts) expect(m).toMatch(/^[a-z-]+:\//);
    expect(get(doc, "services", "postgres", "volumes")).toEqual(["postgres-data:/var/lib/postgresql"]);
    // Compose interpolates `$`, so the inline content escapes it as `$$`.
    const content = get(doc, "configs", "collector", "content") as string;
    expect(content.replaceAll("$$", "$")).toBe(renderCollectorConfig(defaultConfig()));
    expect(get(doc, "services", "collector", "configs")).toEqual([{ source: "collector", target: "/etc/otelcol-contrib/config.yaml" }]);
  });

  it("passes store credentials to RustFS and the collector, and Postgres credentials from config", () => {
    const c = cfg({ store: { access_key_id: "k$1", secret_access_key: "s" }, postgres: { user: "u", password: "p" } });
    const doc = parse(renderCompose(c, project)) as Obj;
    expect(get(doc, "services", "rustfs", "environment")).toMatchObject({ RUSTFS_ACCESS_KEY: "k$$1", RUSTFS_SECRET_KEY: "s" });
    expect(get(doc, "services", "collector", "environment")).toMatchObject({ AWS_ACCESS_KEY_ID: "k$$1", AWS_SECRET_ACCESS_KEY: "s" });
    expect(get(doc, "services", "postgres", "environment")).toMatchObject({ POSTGRES_USER: "u", POSTGRES_PASSWORD: "p" });
  });

  it("runs the shared ElasticMQ when the queue endpoint is local: pinned, loopback on the endpoint's port, named volume, health check, inline config", () => {
    const c = cfg({ queue: { endpoint: "http://localhost:19324" } });
    const doc = parse(renderCompose(c, project)) as Obj;
    expect(get(doc, "services", "elasticmq", "image")).toBe(IMAGES.elasticmq);
    expect(get(doc, "services", "elasticmq", "ports")).toEqual(["127.0.0.1:19324:9324"]);
    expect(get(doc, "services", "elasticmq", "volumes")).toEqual(["elasticmq-data:/data"]);
    expect(get(doc, "services", "elasticmq", "configs")).toEqual([{ source: "elasticmq", target: "/opt/elasticmq.conf" }]);
    expect(JSON.stringify(get(doc, "services", "elasticmq", "healthcheck", "test"))).toContain("Action=ListQueues");
    const conf = (get(doc, "configs", "elasticmq", "content") as string).replaceAll("$$", "$");
    expect(conf).toContain('include classpath("application.conf")');
    // queue URLs are advertised on the host-side endpoint, and queues and messages survive a restart
    expect(conf).toMatch(/node-address \{[^}]*host = "localhost", port = 19324/);
    expect(conf).toContain("messages-storage.enabled = true");
    expect(conf).toMatch(/queues-storage \{ enabled = true, path = "\/data\/queues.conf" \}/);
  });

  it("runs no ElasticMQ when the queue endpoint is remote", () => {
    const doc = parse(renderCompose(cfg({ queue: { endpoint: "https://sqs.us-east-1.amazonaws.com" } }), project)) as Obj;
    expect(get(doc, "services", "elasticmq")).toBeUndefined();
  });

  it("runs RustFS only when the store endpoint is the local one", () => {
    const aws = parse(renderCompose(cfg({ store: { endpoint: null } }), project)) as Obj;
    expect(get(aws, "services", "rustfs")).toBeUndefined();
    expect(get(aws, "services", "collector", "depends_on")).toBeUndefined();
    const local = parse(renderCompose(defaultConfig(), project)) as Obj;
    expect(get(local, "services", "collector", "depends_on")).toEqual({ rustfs: { condition: "service_healthy" } });
  });
});
