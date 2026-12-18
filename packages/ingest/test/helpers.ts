/** Shared helpers for the stack integration tests (not a test file). */
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  ConfigSchema,
  flattenLogs,
  flattenSpans,
  type DevstationConfig,
  type DevstationConfigInput,
  type JsValue,
  type LogsData,
  type ModuleDeps,
  type StoreClient,
  type TracesData,
} from "@devstation/contracts";
import { S3Store } from "@devstation/store";
import { execFileRunner, isPortFree } from "../src/docker.ts";
import { readObjectText } from "../src/otlp-client.ts";

export async function freePort(taken: Set<number>): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        srv.close(() => {
          resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
        });
      });
    });
    if (port > 0 && !taken.has(port) && (await isPortFree(port))) {
      taken.add(port);
      return port;
    }
  }
}

export interface TestStack {
  project: string;
  stateDir: string;
  home: string;
  config: DevstationConfig;
  store: S3Store;
  deps: ModuleDeps;
  cleanup(): Promise<void>;
}

/** Free ports, a unique Compose project, a temp state dir and a temp HOME. Never the canonical ports. */
export async function testStack(extra: DevstationConfigInput = {}): Promise<TestStack> {
  const taken = new Set<number>();
  const ports = {
    otlp_http: await freePort(taken),
    otlp_grpc: await freePort(taken),
    postgres: await freePort(taken),
    store_console: await freePort(taken),
    daemon: await freePort(taken),
  };
  const storePort = await freePort(taken);
  const queuePort = await freePort(taken);
  const config = ConfigSchema.parse({
    ...extra,
    ports,
    store: { endpoint: `http://127.0.0.1:${storePort}` },
    queue: { endpoint: `http://127.0.0.1:${queuePort}` },
  });
  const project = `ds-ingest-test-${crypto.randomBytes(4).toString("hex")}`;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-state-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-home-"));
  const store = new S3Store(config.store);
  const deps: ModuleDeps = {
    config,
    stateDir,
    store,
    clock: { now: () => new Date() },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notify: () => undefined,
    emit: () => undefined,
  };
  return {
    project,
    stateDir,
    home,
    config,
    store,
    deps,
    async cleanup() {
      // Removes only what this test created: its own project's containers, network and volumes.
      await execFileRunner("docker", ["compose", "-p", project, "down", "-v", "--remove-orphans", "--timeout", "5"]);
      store.client.destroy();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | null>, timeoutMs: number, intervalMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export interface StoredLog {
  key: string;
  resource: Record<string, JsValue>;
  attributes: Record<string, JsValue>;
  body: JsValue;
}

/** Every log record stored under a prefix, with the key of its object. */
export async function storedLogs(store: StoreClient, prefix: string): Promise<StoredLog[]> {
  const out: StoredLog[] = [];
  for (const o of await store.list(prefix)) {
    const text = await readObjectText(store, o.key);
    if (text === null) continue;
    const doc = JSON.parse(text) as Partial<LogsData>;
    if (doc.resourceLogs === undefined) continue;
    for (const r of flattenLogs(doc as LogsData)) {
      const body = r.record.body?.stringValue ?? null;
      out.push({ key: o.key, resource: r.resource, attributes: r.attributes, body });
    }
  }
  return out;
}

export async function storedSpans(store: StoreClient, prefix: string): Promise<{ key: string; name: string; resource: Record<string, JsValue> }[]> {
  const out: { key: string; name: string; resource: Record<string, JsValue> }[] = [];
  for (const o of await store.list(prefix)) {
    const text = await readObjectText(store, o.key);
    if (text === null) continue;
    const doc = JSON.parse(text) as Partial<TracesData>;
    if (doc.resourceSpans === undefined) continue;
    for (const s of flattenSpans(doc as TracesData)) out.push({ key: o.key, name: s.span.name, resource: s.resource });
  }
  return out;
}
