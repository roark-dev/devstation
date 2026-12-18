/**
 * M3 "Agent telemetry" with the live tools. Spends real tokens, so it runs only with
 * DEVSTATION_LIVE_AGENTS=1.
 *
 * Telemetry is turned on per command only, from what `agentsSetup` wrote into a temporary HOME:
 * Claude Code gets that `env` block through `--settings` (user settings excluded with
 * `--setting-sources project`, no MCP servers with `--strict-mcp-config`); Codex gets that
 * `[otel]` table through `-c otel.*=` with `--ignore-user-config`. Each command runs in zsh with
 * the `shell-init` hook inside a registered worktree (a directory with `.env.devstation`), so the
 * worktree tag comes from the hook exactly as it would for a developer. The user's real config
 * files are never read or written.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { parse as parseToml } from "smol-toml";
import { renderEnvFile, type JsValue, type StoreClient } from "@devstation/contracts";
import { loadFixture } from "@devstation/contracts/fixtures";
import { agentsSetup } from "../src/agents.ts";
import { createIngestModule } from "../src/module.ts";
import { shellInit } from "../src/shell.ts";
import { storedLogs, storedSpans, testStack, waitFor, type StoredLog, type TestStack } from "./helpers.ts";

const LIVE = process.env.DEVSTATION_LIVE_AGENTS === "1";
const WORKTREE = "m3-live-wt-0001";
const REPO = "m3";
const CAPTURE_DIR = path.join(import.meta.dirname, "..", ".capture", "m3");

let s: TestStack;
let wt: string;
let hook: string;

const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

/** TOML inline value for `codex -c key=value`. */
function tomlInline(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlInline).join(", ")}]`;
  if (typeof v === "object" && v !== null) {
    return `{ ${Object.entries(v).map(([k, x]) => `${tomlKey(k)} = ${tomlInline(x)}`).join(", ")} }`;
  }
  throw new Error(`no TOML form for ${String(v)}`);
}

const q = (a: string): string => `'${a.replaceAll("'", `'\\''`)}'`;

/** Runs a command in zsh with the shell hook, from inside the registered worktree. */
function inWorktree(argv: readonly string[], timeoutMs = 240_000): Promise<{ code: number; stdout: string; stderr: string }> {
  const script = `source ${q(hook)}\ncd ${q(wt)}\n_devstation_hook\nexec ${argv.map(q).join(" ")} < /dev/null`;
  // No inherited OTEL_* or trace context: everything the tools export comes from the per-command settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OTEL_") && k !== "TRACEPARENT" && k !== "TRACESTATE"));
  return new Promise((resolve) => {
    execFile("zsh", ["-f", "-c", script], { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : typeof err.code === "number" ? err.code : 1, stdout, stderr });
    });
  });
}

const str = (v: JsValue | undefined): string => (typeof v === "string" ? v : "");
const eventName = (r: StoredLog): string => str(r.attributes["event.name"]);
const num = (v: JsValue | undefined): number => Number(v ?? Number.NaN);

/** Saves the raw stored export requests per signal as JSONL, the layout build-fixtures.ts reads. */
async function saveCapture(store: StoreClient, source: "claude-code" | "codex"): Promise<void> {
  for (const signal of ["logs", "traces", "metrics"] as const) {
    const lines: string[] = [];
    for (const o of await store.list(`agent/${source}/${signal}/`)) {
      const bytes = await store.get(o.key);
      if (bytes !== null) lines.push(zlib.gunzipSync(bytes).toString("utf8").trim());
    }
    fs.mkdirSync(path.join(CAPTURE_DIR, source), { recursive: true });
    fs.writeFileSync(path.join(CAPTURE_DIR, source, `${signal}.jsonl`), `${lines.join("\n")}\n`);
  }
}

/** Token, cost and model attribute keys on the committed fixture records that match. */
function fixtureKeys(source: "claude-code" | "codex", match: (attrs: Record<string, JsValue>) => boolean): Set<string> {
  const keys = new Set<string>();
  for (const req of loadFixture(source, "logs")) {
    for (const rl of (req.resourceLogs ?? []) as { scopeLogs?: { logRecords?: { attributes?: { key: string; value?: { stringValue?: string } }[] }[] }[] }[]) {
      for (const sl of rl.scopeLogs ?? []) {
        for (const lr of sl.logRecords ?? []) {
          const attrs = Object.fromEntries((lr.attributes ?? []).map((a) => [a.key, a.value?.stringValue ?? null]));
          if (match(attrs)) for (const k of Object.keys(attrs)) if (/token|cost|model/.test(k)) keys.add(k);
        }
      }
    }
  }
  return keys;
}
/** Attribute keys on the live records that match. */
async function liveKeys(source: "claude-code" | "codex", match: (l: StoredLog) => boolean): Promise<Set<string>> {
  return new Set((await storedLogs(s.store, `agent/${source}/logs/`)).filter(match).flatMap((l) => Object.keys(l.attributes)));
}


describe.skipIf(!LIVE)("M3. Agent telemetry (live)", () => {
  beforeAll(async () => {
    s = await testStack();
    await createIngestModule(s.deps, { project: s.project, home: s.home }).up();
    await agentsSetup({ home: s.home, dryRun: false, config: s.config });
    wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ingest-m3-wt-")));
    fs.writeFileSync(
      path.join(wt, ".env.devstation"),
      renderEnvFile({
        worktree: WORKTREE,
        repo: REPO,
        services: ["api"],
        portBase: 41000,
        databaseUrl: "postgres://devstation:devstation@localhost:5432/wt",
        otlpEndpoint: `http://localhost:${s.config.ports.otlp_http}`,
      }),
    );
    hook = path.join(s.home, "hook.zsh");
    fs.writeFileSync(hook, shellInit("zsh"));
  }, 300_000);

  afterAll(async () => {
    await s.cleanup();
    fs.rmSync(wt, { recursive: true, force: true });
  }, 120_000);

  it("after agents setup, one Claude Code prompt produces user_prompt and api_request records and at least one span, tagged with the worktree", async () => {
    const settings = JSON.parse(fs.readFileSync(path.join(s.home, ".claude", "settings.json"), "utf8")) as { env: Record<string, string> };
    const r = await inWorktree([
      "claude",
      "-p",
      "Reply with exactly the word ok.",
      "--model",
      "claude-haiku-5-5",
      "--settings",
      JSON.stringify({ env: settings.env }),
      "--setting-sources",
      "project",
      "--strict-mcp-config",
    ]);
    expect(r.code, r.stderr).toBe(0);

    const logs = await waitFor(
      "Claude Code user_prompt and api_request",
      async () => {
        const all = await storedLogs(s.store, "agent/claude-code/logs/");
        const names = new Set(all.map(eventName));
        return names.has("user_prompt") && names.has("api_request") ? all : null;
      },
      60_000,
    );
    const prompt = logs.find((l) => eventName(l) === "user_prompt");
    const api = logs.find((l) => eventName(l) === "api_request");
    expect(prompt?.body).toBe("claude_code.user_prompt");
    expect(api?.body).toBe("claude_code.api_request");
    expect(num(api?.attributes.output_tokens)).toBeGreaterThan(0);
    for (const k of ["input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens", "cost_usd", "model", "session.id", "prompt.id"]) {
      expect(api?.attributes, k).toHaveProperty([k]);
    }
    // M3: a session started inside a registered worktree carries devstation.worktree.
    expect(prompt?.resource["devstation.worktree"]).toBe(WORKTREE);
    expect(prompt?.resource["devstation.repo"]).toBe(REPO);
    expect(api?.attributes["devstation.worktree"]).toBe(WORKTREE);

    const spans = await waitFor(
      "a Claude Code span",
      async () => {
        const sp = await storedSpans(s.store, "agent/claude-code/traces/");
        return sp.length > 0 ? sp : null;
      },
      60_000,
    );
    expect(spans.map((x) => x.name)).toContain("claude_code.interaction");
    expect(spans[0]?.resource["devstation.worktree"]).toBe(WORKTREE);
    await saveCapture(s.store, "claude-code");
  }, 360_000);

  it("one Codex prompt produces codex.* log records, including a codex.sse_event with token counts, tagged with the worktree", async () => {
    const codexConfig = parseToml(fs.readFileSync(path.join(s.home, ".codex", "config.toml"), "utf8")) as { otel: Record<string, unknown> };
    const overrides = Object.entries(codexConfig.otel).flatMap(([k, v]) => ["-c", `otel.${k}=${tomlInline(v)}`]);
    const r = await inWorktree([
      "codex",
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "-s",
      "read-only",
      ...overrides,
      "Reply with exactly the word ok. Do not run any commands.",
    ]);
    expect(r.code, r.stderr.slice(-2000)).toBe(0);

    const logs = await waitFor(
      "a codex.sse_event response.completed record",
      async () => {
        const all = await storedLogs(s.store, "agent/codex/logs/");
        return all.some((l) => eventName(l) === "codex.sse_event" && l.attributes["event.kind"] === "response.completed") ? all : null;
      },
      60_000,
    );
    // Codex also exports a few internal log lines without an event name; every named event is codex.*.
    const named = logs.map(eventName).filter((n) => n !== "");
    expect(named.filter((n) => !n.startsWith("codex."))).toEqual([]);
    expect(named).toEqual(expect.arrayContaining(["codex.user_prompt", "codex.sse_event"]));
    const done = logs.find((l) => eventName(l) === "codex.sse_event" && l.attributes["event.kind"] === "response.completed");
    for (const k of ["input_token_count", "output_token_count", "cached_token_count", "reasoning_token_count", "tool_token_count"]) {
      expect(done?.attributes, k).toHaveProperty([k]);
    }
    expect(num(done?.attributes.output_token_count)).toBeGreaterThan(0);
    expect(typeof done?.attributes["conversation.id"]).toBe("string");
    expect(str(done?.resource["service.name"])).toMatch(/^codex/);
    expect(done?.resource["devstation.worktree"]).toBe(WORKTREE);
    await saveCapture(s.store, "codex");
  }, 360_000);

  it("the live records keep the token fields the committed fixtures were built from", async () => {
    const claudeFixture = fixtureKeys("claude-code", (a) => a["event.name"] === "api_request");
    const claudeLive = await liveKeys("claude-code", (l) => eventName(l) === "api_request");
    expect([...claudeFixture].filter((k) => !claudeLive.has(k))).toEqual([]);
    const codexFixture = fixtureKeys("codex", (a) => a["event.kind"] === "response.completed");
    const codexLive = await liveKeys("codex", (l) => l.attributes["event.kind"] === "response.completed");
    expect([...codexFixture].filter((k) => !codexLive.has(k))).toEqual([]);
    expect(fs.existsSync(path.join(CAPTURE_DIR, "claude-code", "logs.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(CAPTURE_DIR, "codex", "logs.jsonl"))).toBe(true);
  }, 60_000);
});
