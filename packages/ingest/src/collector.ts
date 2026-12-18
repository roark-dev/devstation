/**
 * Collector config, rendered from `config.json` (DESIGN.md "Collector pipeline").
 * Checked against otel/opentelemetry-collector-contrib 0.167.0 by `test/stack.int.test.ts`.
 */
import { stringify } from "yaml";
import { SIGNALS, UNROUTED_PREFIX, type DevstationConfig, type Signal } from "@devstation/contracts";
import { renderOttl, routingSteps } from "./routing.ts";

/** Ports and paths inside the Compose network. Host ports come from config. */
export const CONTAINER = {
  otlpHttp: 4318,
  otlpGrpc: 4317,
  metrics: 8888,
  store: 9000,
  storeConsole: 9001,
  postgres: 5432,
  queueDir: "/var/lib/otelcol/queue",
  configPath: "/etc/otelcol-contrib/config.yaml",
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when `store.endpoint` names this machine, i.e. the stack's own RustFS. */
export function usesLocalStore(config: DevstationConfig): boolean {
  if (config.store.endpoint === null) return false;
  return LOCAL_HOSTS.has(new URL(config.store.endpoint).hostname);
}

/** The S3 endpoint as the collector sees it, or null for the SDK default (AWS S3). */
export function collectorStoreEndpoint(config: DevstationConfig): string | null {
  if (config.store.endpoint === null) return null;
  return usesLocalStore(config) ? `http://rustfs:${CONTAINER.store}` : config.store.endpoint;
}

const STATEMENTS_KEY: Record<Signal, string> = { logs: "log_statements", traces: "trace_statements", metrics: "metric_statements" };

export function collectorConfigObject(config: DevstationConfig): Record<string, unknown> {
  const endpoint = collectorStoreEndpoint(config);
  const uploader: Record<string, unknown> = {
    region: config.store.region,
    s3_bucket: config.store.bucket,
    s3_prefix: UNROUTED_PREFIX.replace(/\/$/, ""),
    s3_partition_format: "%Y/%m/%d/%H",
    s3_partition_timezone: "UTC",
    compression: "gzip",
    unique_key_func_name: "uuidv7",
  };
  if (endpoint !== null) {
    uploader.endpoint = endpoint;
    uploader.s3_force_path_style = config.store.force_path_style;
    uploader.disable_ssl = endpoint.startsWith("http://");
    uploader.access_key = "${env:AWS_ACCESS_KEY_ID}";
    uploader.secret_key = "${env:AWS_SECRET_ACCESS_KEY}";
  }

  const processors: Record<string, unknown> = {};
  const pipelines: Record<string, unknown> = {};
  for (const signal of SIGNALS) {
    const name = `transform/route_${signal}`;
    processors[name] = {
      error_mode: "ignore",
      [STATEMENTS_KEY[signal]]: [
        { context: "resource", statements: routingSteps(config.collector.agent_service_patterns, signal).map(renderOttl) },
      ],
    };
    pipelines[signal] = { receivers: ["otlp"], processors: [name], exporters: ["awss3"] };
  }

  return {
    extensions: {
      "file_storage/queue": {
        directory: CONTAINER.queueDir,
        create_directory: true,
        compaction: { on_start: true, on_rebound: true, directory: CONTAINER.queueDir },
      },
    },
    receivers: {
      otlp: {
        protocols: {
          grpc: { endpoint: `0.0.0.0:${CONTAINER.otlpGrpc}` },
          http: { endpoint: `0.0.0.0:${CONTAINER.otlpHttp}` },
        },
      },
    },
    processors,
    exporters: {
      awss3: {
        s3uploader: uploader,
        marshaler: "otlp_json",
        resource_attrs_to_s3: { s3_prefix: "devstation.s3_prefix" },
        timeout: "30s",
        sending_queue: {
          enabled: true,
          storage: "file_storage/queue",
          batch: { flush_timeout: `${config.collector.batch_seconds}s` },
        },
        // Retry until the store is back: with a file-backed queue a store outage loses nothing.
        retry_on_failure: { enabled: true, initial_interval: "1s", max_interval: "30s", max_elapsed_time: "0s" },
      },
    },
    service: {
      extensions: ["file_storage/queue"],
      pipelines,
      telemetry: {
        metrics: { level: "normal", readers: [{ pull: { exporter: { prometheus: { host: "0.0.0.0", port: CONTAINER.metrics } } } }] },
      },
    },
  };
}

export function renderCollectorConfig(config: DevstationConfig): string {
  return stringify(collectorConfigObject(config), { lineWidth: 0 });
}
