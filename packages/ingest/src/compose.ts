/**
 * Compose stack (DESIGN.md "Architecture"): collector, RustFS and Postgres, pinned images,
 * ports from config, bound to 127.0.0.1 only.
 *
 * Colima shares only `/tmp/colima` and `~/Documents/projects` with containers, so data lives in
 * named volumes (owner approved) and the collector config is inlined with `configs: content:`.
 */
import { stringify } from "yaml";
import { IMAGES, type DevstationConfig } from "@devstation/contracts";
import { CONTAINER, renderCollectorConfig, usesLocalStore } from "./collector.ts";

export const DEFAULT_PROJECT = "devstation";

export const SERVICES = { collector: "collector", store: "rustfs", postgres: "postgres" } as const;

export const VOLUMES = { store: "rustfs-data", postgres: "postgres-data", queue: "collector-queue" } as const;

/** Compose interpolates `$` in every string; `$$` is a literal dollar. */
function escapeDollars(v: unknown): unknown {
  if (typeof v === "string") return v.replaceAll("$", () => "$$");
  if (Array.isArray(v)) return v.map(escapeDollars);
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escapeDollars(x)]));
  return v;
}

const loopback = (host: number, container: number): string => `127.0.0.1:${host}:${container}`;

export function composeObject(config: DevstationConfig, project: string): Record<string, unknown> {
  const { ports, store, postgres } = config;
  const local = usesLocalStore(config);
  const services: Record<string, unknown> = {};

  if (local) {
    services[SERVICES.store] = {
      image: IMAGES.rustfs,
      restart: "unless-stopped",
      environment: {
        RUSTFS_ACCESS_KEY: store.access_key_id,
        RUSTFS_SECRET_KEY: store.secret_access_key,
        RUSTFS_CONSOLE_ENABLE: "true",
      },
      ports: [loopback(ports.store, CONTAINER.store), loopback(ports.store_console, CONTAINER.storeConsole)],
      volumes: [`${VOLUMES.store}:/data`],
      healthcheck: {
        test: ["CMD", "curl", "-fsS", `http://127.0.0.1:${CONTAINER.store}/health`],
        interval: "2s",
        timeout: "3s",
        retries: 30,
      },
    };
  }

  services[SERVICES.postgres] = {
    image: IMAGES.postgres,
    restart: "unless-stopped",
    environment: { POSTGRES_USER: postgres.user, POSTGRES_PASSWORD: postgres.password, POSTGRES_DB: "postgres" },
    ports: [loopback(ports.postgres, CONTAINER.postgres)],
    // Postgres 18 images keep PGDATA under /var/lib/postgresql/<major>/docker.
    volumes: [`${VOLUMES.postgres}:/var/lib/postgresql`],
    healthcheck: {
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", postgres.user, "-d", "postgres"],
      interval: "2s",
      timeout: "3s",
      retries: 30,
    },
  };

  const collector: Record<string, unknown> = {
    image: IMAGES.collector,
    restart: "unless-stopped",
    // The image runs as uid 10001; a fresh named volume is root-owned, so the queue needs root.
    user: "0:0",
    command: ["--config", CONTAINER.configPath],
    configs: [{ source: "collector", target: CONTAINER.configPath }],
    ports: [loopback(ports.otlp_http, CONTAINER.otlpHttp), loopback(ports.otlp_grpc, CONTAINER.otlpGrpc), `127.0.0.1::${CONTAINER.metrics}`],
    volumes: [`${VOLUMES.queue}:${CONTAINER.queueDir}`],
  };
  if (store.endpoint !== null) {
    collector.environment = { AWS_ACCESS_KEY_ID: store.access_key_id, AWS_SECRET_ACCESS_KEY: store.secret_access_key };
  }
  if (local) collector.depends_on = { [SERVICES.store]: { condition: "service_healthy" } };
  services[SERVICES.collector] = collector;

  return escapeDollars({
    name: project,
    services,
    configs: { collector: { content: renderCollectorConfig(config) } },
    volumes: { [VOLUMES.store]: {}, [VOLUMES.postgres]: {}, [VOLUMES.queue]: {} },
  }) as Record<string, unknown>;
}

export function renderCompose(config: DevstationConfig, project: string = DEFAULT_PROJECT): string {
  return stringify(composeObject(config, project), { lineWidth: 0 });
}
