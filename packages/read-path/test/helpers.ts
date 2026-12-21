import zlib from "node:zlib";
import {
  defaultConfig,
  hourPartition,
  type Clock,
  type DevstationConfig,
  type ListOptions,
  type Logger,
  type ModuleDeps,
  type StoreClient,
  type StoreObject,
  type LifecycleRule,
} from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { parseObjectJson } from "../src/decode.ts";

export class FixedClock implements Clock {
  t: number;
  constructor(at: string | number | Date) {
    this.t = new Date(at).getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(at: string | number | Date): void {
    this.t = new Date(at).getTime();
  }
}

export const quietLog: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export function memStore(clock: Clock): MemoryStore {
  return new MemoryStore("devstation-telemetry", () => clock.now());
}

export function makeDeps(store: StoreClient, clock: Clock, config: DevstationConfig = defaultConfig()): ModuleDeps {
  return {
    config,
    stateDir: "/nonexistent-devstation-test-state",
    store,
    clock,
    log: quietLog,
    notify: () => undefined,
    emit: () => undefined,
  };
}

export async function putAll(store: StoreClient, objs: readonly { key: string; body: Uint8Array }[]): Promise<void> {
  for (const o of objs) await store.put(o.key, o.body);
}

/** Every summary and rollup under index/, parsed, without the `updated_at` timestamps. */
export async function indexSnapshot(store: StoreClient): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const prefix of ["index/agent/", "index/spend/"]) {
    for (const o of await store.list(prefix)) {
      const bytes = await store.get(o.key);
      if (bytes === null) continue;
      const json = parseObjectJson(bytes) as Record<string, unknown>;
      delete json.updated_at;
      out[o.key] = json;
    }
  }
  return out;
}

/** Thrown by CrashingStore to simulate the daemon dying mid-pass. */
export class Crash extends Error {}

/** Delegates to an inner store; the n-th mutation (put or delete) throws, simulating a crash. */
export class CrashingStore implements StoreClient {
  readonly inner: StoreClient;
  mutationsLeft: number;
  constructor(inner: StoreClient, mutationsBeforeCrash: number) {
    this.inner = inner;
    this.mutationsLeft = mutationsBeforeCrash;
  }
  get bucket(): string {
    return this.inner.bucket;
  }
  private tick(): void {
    if (this.mutationsLeft <= 0) throw new Crash("simulated crash");
    this.mutationsLeft -= 1;
  }
  put(key: string, body: Uint8Array | string, contentType?: string): Promise<void> {
    this.tick();
    return this.inner.put(key, body, contentType);
  }
  get(key: string): Promise<Uint8Array | null> {
    return this.inner.get(key);
  }
  list(prefix: string, opts?: ListOptions): Promise<StoreObject[]> {
    return this.inner.list(prefix, opts);
  }
  delete(keys: readonly string[]): Promise<void> {
    this.tick();
    return this.inner.delete(keys);
  }
  deletePrefix(prefix: string): Promise<number> {
    this.tick();
    return this.inner.deletePrefix(prefix);
  }
  ensureBucket(): Promise<void> {
    return this.inner.ensureBucket();
  }
  putLifecycle(rules: readonly LifecycleRule[]): Promise<void> {
    return this.inner.putLifecycle(rules);
  }
  getLifecycle(): Promise<LifecycleRule[]> {
    return this.inner.getLifecycle();
  }
}

// ---------------------------------------------------------------- synthetic agent telemetry

export interface SynthCall {
  tool: "claude-code" | "codex";
  session: string;
  model: string;
  /** Event time, epoch ms. */
  at: number;
  input: number;
  output: number;
  cached: number;
  worktree: string | null;
  /** Adds a user prompt event to the same object. */
  prompt?: string;
  /** Prompt attributes instead of `prompt` (e.g. Claude Code's `prompt_text`). */
  promptAttrs?: Record<string, string>;
  /** Adds a failed tool_result event to the same object. */
  failedTool?: boolean;
}

function kv(key: string, v: string | number): { key: string; value: { stringValue: string } | { intValue: string } } {
  return typeof v === "number" ? { key, value: { intValue: String(v) } } : { key, value: { stringValue: v } };
}

/** One gzipped OTLP logs object, keyed as the collector would write it at `writeAt`. */
export function synthObject(calls: readonly SynthCall[], writeAt: number, file: string): { key: string; body: Uint8Array } {
  const tool = calls[0]?.tool ?? "claude-code";
  const records = calls.flatMap((c) => {
    const nanos = `${BigInt(c.at) * 1_000_000n}`;
    const base = tool === "claude-code" ? [kv("session.id", c.session)] : [kv("conversation.id", c.session)];
    if (c.worktree !== null) base.push(kv("devstation.worktree", c.worktree));
    const out: Record<string, unknown>[] = [];
    if (c.prompt !== undefined || c.promptAttrs !== undefined) {
      out.push({
        timeUnixNano: nanos,
        body: { stringValue: tool === "claude-code" ? "claude_code.user_prompt" : "" },
        attributes: [
          ...base,
          kv("event.name", tool === "claude-code" ? "user_prompt" : "codex.user_prompt"),
          ...Object.entries(c.promptAttrs ?? { prompt: c.prompt ?? "" }).map(([k, v]) => kv(k, v)),
        ],
      });
    }
    if (c.failedTool === true) {
      out.push({
        timeUnixNano: nanos,
        attributes: [...base, kv("event.name", tool === "claude-code" ? "tool_result" : "codex.tool_result"), kv("tool_name", "Bash"), kv("success", "false")],
      });
    }
    out.push(
      tool === "claude-code"
        ? {
            timeUnixNano: nanos,
            body: { stringValue: "claude_code.api_request" },
            attributes: [
              ...base,
              kv("event.name", "api_request"),
              kv("model", c.model),
              kv("input_tokens", c.input),
              kv("output_tokens", c.output),
              kv("cache_read_tokens", c.cached),
              kv("cache_creation_tokens", 0),
              { key: "cost_usd", value: { doubleValue: (c.input * 3 + c.output * 15) / 1e6 } },
            ],
          }
        : {
            observedTimeUnixNano: nanos,
            body: {},
            attributes: [
              ...base,
              kv("event.name", "codex.sse_event"),
              kv("event.kind", "response.completed"),
              kv("model", c.model),
              kv("input_token_count", c.input + c.cached),
              kv("output_token_count", c.output),
              kv("cached_token_count", c.cached),
              kv("cache_write_token_count", 0),
              kv("reasoning_token_count", 0),
              kv("tool_token_count", c.input + c.cached + c.output),
            ],
          },
    );
    return out;
  });
  const json = {
    resourceLogs: [
      {
        resource: { attributes: [kv("service.name", tool === "claude-code" ? "claude-code" : "codex_exec")] },
        scopeLogs: [{ scope: { name: "synthetic" }, logRecords: records }],
      },
    ],
  };
  return { key: `agent/${tool}/logs/${hourPartition(new Date(writeAt))}/${file}.json.gz`, body: zlib.gzipSync(JSON.stringify(json)) };
}
