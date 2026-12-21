/**
 * `~/.devstation/config.json` (DESIGN.md "Architecture", "Defaults to confirm").
 *
 * Every field has a default, so an empty file (or no file) is a valid config.
 * `DEVSTATION_HOME` overrides the `~/.devstation` location; tests always set it.
 */
import { z } from "zod";
import { AGENT_TOOLS, DEFAULT_AGENT_PATTERNS, DEFAULT_BUCKET } from "./keys.ts";

/** Smallest allowed `mcp.response_cap_bytes`. */
export const MIN_RESPONSE_CAP_BYTES = 8 * 1024;

const port = z.number().int().min(1).max(65535);

function compileRegex(s: string): RegExp | null {
  try {
    return new RegExp(s);
  } catch {
    return null;
  }
}

export const ConfigSchema = z
  .object({
    ports: z
      .object({
        otlp_http: port.default(4318),
        otlp_grpc: port.default(4317),
        daemon: port.default(4700),
        postgres: port.default(5432),
        store_console: port.default(9001),
      })
      // Strict: the store and queue ports live in their endpoints; a leftover `ports.store` must not be ignored.
      .strict()
      .prefault({}),
    store: z
      .object({
        /**
         * S3 endpoint as seen from the host. null means AWS S3 with default SDK resolution. A local
         * endpoint (localhost) means the stack runs RustFS and publishes it on this endpoint's port.
         */
        endpoint: z.url().nullable().default("http://localhost:9000"),
        bucket: z.string().min(3).default(DEFAULT_BUCKET),
        region: z.string().default("us-east-1"),
        access_key_id: z.string().default("devstation"),
        secret_access_key: z.string().default("devstation-local-secret"),
        force_path_style: z.boolean().default(true),
      })
      .prefault({}),
    /**
     * Shared local SQS endpoint (ElasticMQ). A local endpoint means the stack runs ElasticMQ and
     * publishes it on this endpoint's port. ElasticMQ ignores credentials; the SDK still needs some.
     */
    queue: z
      .object({
        endpoint: z.url().default("http://localhost:9324"),
        region: z.string().default("us-east-1"),
        access_key_id: z.string().default("local"),
        secret_access_key: z.string().default("local"),
      })
      .prefault({}),
    postgres: z
      .object({
        host: z.string().default("localhost"),
        user: z.string().default("devstation"),
        password: z.string().default("devstation"),
      })
      .prefault({}),
    collector: z
      .object({
        batch_seconds: z.number().positive().default(10),
        /**
         * `service.name` regexes, each mapped to a known agent tool; a match makes the resource
         * `agent` telemetry of that tool, keyed `agent/<tool>/`. First match wins. Another coding
         * agent's service name can only be mapped to an existing tool (see `AgentPattern`).
         */
        agent_service_patterns: z
          .array(z.object({ pattern: z.string().min(1).refine((s) => compileRegex(s) !== null, "pattern: not a valid regular expression"), tool: z.enum(AGENT_TOOLS) }).strict())
          .default(() => DEFAULT_AGENT_PATTERNS.map((p) => ({ ...p }))),
      })
      .prefault({}),
    retention: z
      .object({
        agent_days: z.number().int().positive().default(365),
        index_days: z.number().int().positive().default(365),
        app_days: z.number().int().positive().default(14),
        tombstone_days: z.number().int().positive().default(30),
      })
      .prefault({}),
    reaper: z
      .object({
        /** false = report-only mode: decide, log and notify, delete nothing. */
        enabled: z.boolean().default(false),
        idle_hours: z.number().positive().default(48),
        quiet_minutes: z.number().nonnegative().default(15),
        orphan_grace_minutes: z.number().nonnegative().default(60),
        interval_minutes: z.number().positive().default(60),
      })
      .prefault({}),
    jobs: z
      .object({
        indexer_seconds: z.number().positive().default(30),
        health_seconds: z.number().positive().default(30),
        storage_accounting_minutes: z.number().positive().default(5),
        reconcile_minutes: z.number().positive().default(5),
        template_check_minutes: z.number().positive().default(5),
      })
      .prefault({}),
    worktree_ports: z
      .object({
        start: port.default(41000),
        end: port.default(41999),
        block_size: z.number().int().positive().default(10),
      })
      .prefault({}),
    warnings: z
      .object({
        bucket_gb: z.number().positive().default(20),
        free_disk_gb: z.number().positive().default(10),
        indexer_lag_minutes: z.number().positive().default(5),
        reaper_stale_hours: z.number().positive().default(2),
        silent_service_minutes: z.number().positive().default(5),
      })
      .prefault({}),
    mcp: z
      .object({
        /** At least 8 KB: a compact session summary with insights must fit, twice, in one MCP result. */
        response_cap_bytes: z.number().int().min(MIN_RESPONSE_CAP_BYTES).default(50 * 1024),
        default_window_hours: z.number().positive().default(24),
        max_search_window_days: z.number().positive().default(7),
      })
      .prefault({}),
    /**
     * In-app toasts and macOS notification banners for new warnings. Off by default (owner
     * decision, a deviation from DESIGN.md): warnings always show on the overview.
     */
    notifications: z
      .object({
        enabled: z.boolean().default(false),
      })
      .prefault({}),
  })
  .strict();

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when an endpoint URL names this machine, i.e. a service of the local Compose stack. */
export function isLocalEndpoint(endpoint: string): boolean {
  return LOCAL_HOSTS.has(new URL(endpoint).hostname);
}

/**
 * The port an endpoint dials. For a local endpoint this is also the port the Compose stack
 * publishes on 127.0.0.1: the endpoint is the single setting for the store and queue ports.
 */
export function endpointPort(endpoint: string): number {
  const u = new URL(endpoint);
  if (u.port !== "") return Number(u.port);
  return u.protocol === "https:" ? 443 : 80;
}

export type DevstationConfig = z.infer<typeof ConfigSchema>;
export type DevstationConfigInput = z.input<typeof ConfigSchema>;

export function defaultConfig(): DevstationConfig {
  return ConfigSchema.parse({});
}

/** Layout of the state directory, relative to `DEVSTATION_HOME` (default `~/.devstation`). */
export const STATE_FILES = {
  config: "config.json",
  registry: "registry.json",
  reaperLog: "reaper.log",
  auditLog: "audit.log",
  daemonLog: "devstationd.log",
  compose: "compose/compose.yaml",
  collectorConfig: "compose/collector.yaml",
  rustfsData: "data/rustfs",
  postgresData: "data/postgres",
  collectorQueue: "data/collector-queue",
} as const;
