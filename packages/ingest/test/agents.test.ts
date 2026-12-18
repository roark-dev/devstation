import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigSchema, defaultConfig } from "@devstation/contracts";
import {
  agentsSetup,
  checkClaude,
  checkCodex,
  claudeEnv,
  codexOtel,
  mcpUrl,
  mergeClaudeJson,
  mergeClaudeSettings,
  mergeCodexConfig,
} from "../src/agents.ts";

type Obj = Record<string, unknown>;
const config = defaultConfig();

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-agents-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const read = (rel: string): string => fs.readFileSync(path.join(home, rel), "utf8");
const json = (rel: string): Obj => JSON.parse(read(rel)) as Obj;

// JSON-safe values that survive a JSON round trip, for "preserves other keys" properties.
const jsonValue = fc.jsonValue({ maxDepth: 2 }).map((v) => JSON.parse(JSON.stringify(v)) as unknown);
const userKey = fc.string({ minLength: 1, maxLength: 8 }).filter((k) => !["__proto__", "constructor", "prototype"].includes(k));

describe("Claude Code settings", () => {
  it("env block is the DESIGN.md block with the configured OTLP port and no resource attributes", () => {
    const env = claudeEnv(ConfigSchema.parse({ ports: { otlp_http: 14318 } }));
    expect(env).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:14318",
      OTEL_LOG_USER_PROMPTS: "1",
      OTEL_LOG_TOOL_DETAILS: "1",
      OTEL_LOG_TOOL_CONTENT: "1",
    });
  });

  it("property: merging keeps every unrelated top-level key and env var, and is idempotent", async () => {
    await fc.assert(
      fc.property(fc.dictionary(userKey, jsonValue), fc.dictionary(fc.stringMatching(/^[A-Z][A-Z_]{0,8}$/), fc.string()), (top, env) => {
        const original = { ...top, env };
        const first = mergeClaudeSettings(JSON.stringify(original), config);
        const merged = JSON.parse(first.content) as Obj;
        for (const [k, v] of Object.entries(top)) if (k !== "env") expect(merged[k]).toEqual(v);
        const mergedEnv = merged.env as Record<string, string>;
        for (const [k, v] of Object.entries(env)) {
          if (k in claudeEnv(config) || first.removed.includes(k)) continue;
          expect(mergedEnv[k]).toBe(v);
        }
        expect(mergedEnv).toMatchObject(claudeEnv(config));
        expect(mergeClaudeSettings(first.content, config).changed).toBe(false);
      }),
    );
  });

  it("removes env keys that would override the shell hook or redirect a signal, and reports them", () => {
    const r = mergeClaudeSettings(
      JSON.stringify({ env: { OTEL_RESOURCE_ATTRIBUTES: "a=b", OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://x", KEEP: "1" } }),
      config,
    );
    expect(r.removed.toSorted()).toEqual(["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_RESOURCE_ATTRIBUTES"]);
    const env = (JSON.parse(r.content) as { env: Obj }).env;
    expect(env).not.toHaveProperty("OTEL_RESOURCE_ATTRIBUTES");
    expect(env.KEEP).toBe("1");
  });

  it("registers the daemon MCP endpoint as a user-scoped HTTP server in ~/.claude.json, keeping other servers", () => {
    const r = mergeClaudeJson(JSON.stringify({ numStartups: 3, mcpServers: { other: { type: "stdio", command: "x" } } }), config);
    expect(JSON.parse(r.content)).toEqual({
      numStartups: 3,
      mcpServers: { other: { type: "stdio", command: "x" }, devstation: { type: "http", url: "http://127.0.0.1:4700/mcp" } },
    });
    expect(mergeClaudeJson(r.content, config).changed).toBe(false);
  });

  it("rejects a settings file that is not a JSON object rather than overwriting it", () => {
    expect(() => mergeClaudeSettings("{ nope", config)).toThrow(/settings/);
    expect(() => mergeClaudeSettings("[]", config)).toThrow(/object/);
  });
});

describe("Codex config", () => {
  it("writes the DESIGN.md [otel] tables, one exporter table per signal with its full path, and the MCP server", () => {
    const c = ConfigSchema.parse({ ports: { otlp_http: 14318, daemon: 14700 } });
    const doc = parseToml(mergeCodexConfig(null, c).content) as Obj;
    expect(doc.otel).toEqual({
      environment: "local",
      log_user_prompt: true,
      exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/logs", protocol: "binary" } },
      trace_exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/traces", protocol: "binary" } },
      metrics_exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/metrics", protocol: "binary" } },
    });
    expect(doc.mcp_servers).toEqual({ devstation: { url: "http://127.0.0.1:14700/mcp" } });
    expect(codexOtel(c)).toEqual(doc.otel);
    expect(mcpUrl(c)).toBe("http://127.0.0.1:14700/mcp");
  });

  it("replaces a conflicting exporter but keeps the user's other otel keys and MCP servers", () => {
    const original = [
      'model = "gpt"',
      "[otel]",
      'exporter = { otlp-grpc = { endpoint = "http://x:4317" } }',
      "log_sse_deltas = false",
      "[mcp_servers.figma]",
      'url = "https://figma"',
      "[projects.\"/a b\"]",
      'trust_level = "trusted"',
    ].join("\n");
    const doc = parseToml(mergeCodexConfig(original, config).content) as Obj;
    expect(doc.model).toBe("gpt");
    expect((doc.otel as Obj).log_sse_deltas).toBe(false);
    expect((doc.otel as Obj).exporter).toEqual({ "otlp-http": { endpoint: "http://localhost:4318/v1/logs", protocol: "binary" } });
    expect((doc.mcp_servers as Obj).figma).toEqual({ url: "https://figma" });
    expect(doc.projects).toEqual({ "/a b": { trust_level: "trusted" } });
  });

  it("property: merging keeps every unrelated key and is idempotent", async () => {
    const tomlValue = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.array(fc.integer(), { maxLength: 3 }));
    await fc.assert(
      fc.property(fc.dictionary(userKey, fc.oneof(tomlValue, fc.dictionary(userKey, tomlValue))), (top) => {
        const original = stringifyToml(top);
        const first = mergeCodexConfig(original, config);
        const merged = parseToml(first.content) as Obj;
        for (const [k, v] of Object.entries(top)) {
          if (k === "otel" || k === "mcp_servers") continue;
          expect(merged[k]).toEqual(v);
        }
        expect(mergeCodexConfig(first.content, config).changed).toBe(false);
      }),
    );
  });
});

describe("agentsSetup", () => {
  it("dry run writes nothing and reports what it would create", async () => {
    const r = await agentsSetup({ home, dryRun: true, config });
    expect(r.changes.map((c) => [path.relative(home, c.file), c.action])).toEqual([
      [".claude/settings.json", "create"],
      [".claude.json", "create"],
      [".codex/config.toml", "create"],
    ]);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("writes all three files, backs up the originals once, and is idempotent", async () => {
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "1" } }));
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), '# my comment\nmodel = "gpt"\n');

    const first = await agentsSetup({ home, dryRun: false, config, now: () => new Date("2026-12-17T10:00:00Z") });
    expect(first.changes.map((c) => c.action)).toEqual(["update", "create", "update"]);
    const settings = json(".claude/settings.json");
    expect(settings.model).toBe("opus");
    expect((settings.env as Obj).FOO).toBe("1");
    expect((json(".claude.json").mcpServers as Obj).devstation).toEqual({ type: "http", url: "http://127.0.0.1:4700/mcp" });
    expect((parseToml(read(".codex/config.toml")) as Obj).model).toBe("gpt");

    const backups = first.changes.map((c) => c.backup).filter((b): b is string => b !== null);
    expect(backups).toHaveLength(2);
    expect(fs.readFileSync(backups[1] ?? "", "utf8")).toBe('# my comment\nmodel = "gpt"\n');

    const second = await agentsSetup({ home, dryRun: false, config });
    expect(second.changes.map((c) => c.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(second.changes.every((c) => c.backup === null)).toBe(true);
    expect(fs.readdirSync(path.join(home, ".claude")).filter((f) => f.includes("devstation-backup"))).toHaveLength(1);
  });

  it("checks report present settings only after setup", async () => {
    expect(checkClaude(home, config).ok).toBe(false);
    expect(checkCodex(home, config).ok).toBe(false);
    await agentsSetup({ home, dryRun: false, config });
    expect(checkClaude(home, config)).toMatchObject({ ok: true });
    expect(checkCodex(home, config)).toMatchObject({ ok: true });
    expect(checkClaude(home, ConfigSchema.parse({ ports: { otlp_http: 1 } })).ok).toBe(false);
  });
});
