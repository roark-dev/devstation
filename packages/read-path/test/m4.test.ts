/**
 * M4 "Index and MCP server" checks over the recorded fixtures in a MemoryStore, through the module
 * and through a real MCP client over streamable HTTP. The real-bucket check is m4-real-bucket.int.test.ts.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  ConfigSchema,
  MCP_PATH,
  MCP_TOOLS,
  NotFoundError,
  TelemetryGetOutputSchema,
  TelemetryListOutputSchema,
  TelemetrySearchOutputSchema,
  TokenSpendOutputSchema,
  type DevstationConfig,
  type TimelineEntry,
} from "@devstation/contracts";
import { expectedCounts, fixtureObjects } from "@devstation/contracts/fixtures";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { FixedClock, makeDeps, memStore, putAll, synthObject } from "./helpers.ts";

const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const NOW = "2026-12-18T05:00:00Z";
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const CODEX_SESSION = "01a2875c-bfa6-7751-859e-61812950c835";

interface Expected {
  "claude-code": { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_creation_tokens: number; cost_usd: number; requests: number };
  codex: { input_token_count: number; output_token_count: number; cached_token_count: number; cache_write_token_count: number; reasoning_token_count: number; tool_token_count: number; requests: number };
  app: { worktree: string; requests: { unit_name: string; outcome: string; status: number; trace_id: string; error_message?: string }[] };
}
const expected = expectedCounts() as unknown as Expected;

async function setup(capBytes?: number): Promise<{ rp: ReadPath; clock: FixedClock; store: ReturnType<typeof memStore>; config: DevstationConfig }> {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, fixtureObjects({ at: WRITE_AT }));
  // A second worktree with the same app requests, written a minute later.
  await putAll(store, fixtureObjects({ at: new Date(WRITE_AT.getTime() + 60_000), sources: ["app"], appWorktree: "other-wt-1a2b" }));
  const config = ConfigSchema.parse(capBytes === undefined ? {} : { mcp: { response_cap_bytes: capBytes } });
  const rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return { rp, clock, store, config };
}

describe("M4 checks (module API, fixtures in a MemoryStore)", () => {
  it("telemetry_list kind agent returns the M3 sessions with token totals", async () => {
    const { rp } = await setup();
    const out = TelemetryListOutputSchema.parse(await rp.list({ kind: "agent" }));
    expect(out.kind).toBe("agent");
    if (out.kind !== "agent") return;
    const byId = new Map(out.items.map((i) => [i.session_id, i]));
    const claude = byId.get(CLAUDE_SESSION);
    const codex = byId.get(CODEX_SESSION);
    expect(claude?.tool).toBe("claude-code");
    expect(claude?.worktree).toBe("fixture-main-e205");
    expect(claude?.totals.requests).toBe(expected["claude-code"].requests);
    expect(claude?.totals.input_tokens).toBe(expected["claude-code"].input_tokens);
    expect(claude?.totals.cost_usd).toBeCloseTo(expected["claude-code"].cost_usd, 12);
    expect(codex?.tool).toBe("codex");
    expect(codex?.worktree).toBe("fixture-main-e205");
    expect(codex?.totals.output_tokens).toBe(expected.codex.output_token_count);
    expect(codex?.source_keys[0]).toMatch(/^index\/agent\/2026\/12\/18\/codex\//);
    // Filters stack.
    const filtered = await rp.list({ kind: "agent", tool: "codex", worktree: "fixture-main-e205" });
    expect(filtered.items.map((i) => ("session_id" in i ? i.session_id : ""))).toEqual([CODEX_SESSION]);
    expect((await rp.list({ kind: "agent", worktree: "nope" })).items).toEqual([]);
  });

  it("telemetry_list kind app with a worktree returns only that worktree's requests", async () => {
    const { rp } = await setup();
    const all = await rp.list({ kind: "app" });
    expect(all.items).toHaveLength(4);
    const out = TelemetryListOutputSchema.parse(await rp.list({ kind: "app", worktree: "fixture-main-e205" }));
    if (out.kind !== "app") throw new Error("expected app");
    expect(out.items).toHaveLength(2);
    expect(out.items.every((i) => i.worktree === "fixture-main-e205" && i.source_keys.every((k) => k.startsWith("app/fixture-main-e205/")))).toBe(true);
    expect(new Set(out.items.map((i) => i.trace_id))).toEqual(new Set(expected.app.requests.map((r) => r.trace_id)));
    const fail = out.items.find((i) => i.unit_name === "/fail");
    expect(fail).toMatchObject({ outcome: "error", status_code: 500, error_type: "FixtureFailure", error_message: "fixture failure requested", service: "api", method: "GET" });
    const errorsOnly = await rp.list({ kind: "app", worktree: "other-wt-1a2b", service: "api", status: "error" });
    expect(errorsOnly.items).toHaveLength(1);
    expect(errorsOnly.items[0]).toMatchObject({ worktree: "other-wt-1a2b", unit_name: "/fail" });
  });

  it("telemetry_get returns a session timeline in order, under the size cap, with a cursor for the rest", async () => {
    const cap = 3_000;
    const { rp } = await setup();
    const pages: TimelineEntry[][] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const out = TelemetryGetOutputSchema.parse(await rp.queries.get({ kind: "agent", id: CLAUDE_SESSION, view: "timeline", ...(cursor === undefined ? {} : { cursor }) }, cap));
      expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(cap);
      if (out.view !== "timeline") throw new Error("expected timeline");
      pages.push(out.entries);
      if (out.next_cursor === null) break;
      cursor = out.next_cursor;
    }
    expect(pages.length).toBeGreaterThan(1);
    const entries = pages.flat();
    const times = entries.map((e) => e.at);
    expect(times).toEqual(times.toSorted());
    // The whole session is there once: 1 prompt, 2 model calls with tokens, 1 tool decision and result, 1 response.
    const types = entries.map((e) => e.type);
    expect(types.filter((t) => t === "user_prompt")).toHaveLength(1);
    expect(types.filter((t) => t === "api_request")).toHaveLength(2);
    expect(types.indexOf("user_prompt")).toBeLessThan(types.indexOf("api_request"));
    expect(types.lastIndexOf("assistant_response")).toBeGreaterThan(types.indexOf("tool_result"));
    const tokens = entries.filter((e) => e.tokens !== null).reduce((s, e) => s + (e.tokens?.output_tokens ?? 0), 0);
    expect(tokens).toBe(expected["claude-code"].output_tokens);
    expect(entries.some((e) => e.type === "span")).toBe(true);
  });

  it("telemetry_get summary, raw and an app trace; unknown ids are NotFound", async () => {
    const { rp } = await setup();
    const summary = await rp.get({ kind: "agent", id: CODEX_SESSION });
    expect(summary.view).toBe("summary");
    if (summary.view === "summary") expect(summary.session?.totals.requests).toBe(2);
    const raw = await rp.get({ kind: "agent", id: CLAUDE_SESSION, view: "raw" });
    if (raw.view !== "raw") throw new Error("expected raw");
    expect(raw.records.length).toBeGreaterThan(0);
    const failTrace = expected.app.requests.find((r) => r.outcome === "error")?.trace_id ?? "";
    const trace = TelemetryGetOutputSchema.parse(await rp.get({ kind: "app", id: failTrace }));
    if (trace.view !== "summary") throw new Error("expected summary");
    expect(trace.canonical.map((c) => c.unit_name)).toEqual(["/fail", "/fail"]);
    expect(trace.spans.map((s) => s.name)).toEqual(["GET /fail", "GET /fail"]);
    const tl = await rp.get({ kind: "app", id: failTrace, view: "timeline" });
    if (tl.view !== "timeline") throw new Error("expected timeline");
    expect(tl.entries.map((e) => e.type).toSorted()).toEqual(["canonical", "canonical", "span", "span"]);
    await expect(rp.get({ kind: "agent", id: "no-such-session" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(rp.get({ kind: "app", id: "0".repeat(32) })).rejects.toBeInstanceOf(NotFoundError);
    await expect(rp.get({ kind: "agent", id: CLAUDE_SESSION, view: "timeline", cursor: "garbage!" })).rejects.toThrow(/invalid cursor/);
  });

  it("telemetry_search finds a known error string from the last hour", async () => {
    const { rp, clock } = await setup();
    const from = new Date(clock.now().getTime() - 3_600_000).toISOString();
    const out = TelemetrySearchOutputSchema.parse(await rp.search({ kind: "app", query: "FIXTURE FAILURE requested", from, worktree: "fixture-main-e205" }));
    expect(out.matches.length).toBeGreaterThanOrEqual(1);
    expect(out.matches.every((m) => m.worktree === "fixture-main-e205" && m.snippet.toLowerCase().includes("fixture failure requested"))).toBe(true);
    expect(out.matches[0]?.trace_id).toBe(expected.app.requests.find((r) => r.outcome === "error")?.trace_id);
    // Attribute search over agent records.
    const agent = await rp.search({ kind: "agent", attributes: { "event.name": "api_request", model: "claude-haiku-5-5" } });
    expect(agent.matches).toHaveLength(2);
    expect(agent.matches.every((m) => m.session_id === CLAUDE_SESSION && m.name === "claude_code.api_request")).toBe(true);
    // Outside the window: nothing.
    const old = await rp.search({ kind: "app", query: "fixture failure requested", from: "2026-12-10T00:00:00Z", to: "2026-12-11T00:00:00Z" });
    expect(old.matches).toEqual([]);
    // A window over 7 days is cut to 7 days and reported as truncated.
    const wide = await rp.search({ kind: "app", query: "fixture failure requested", from: "2026-11-01T00:00:00Z" });
    expect(wide.truncated).toBe(true);
  });

  it("token_spend grouped by tool matches a manual count over the fixtures", async () => {
    const { rp } = await setup();
    const out = TokenSpendOutputSchema.parse(await rp.spend({ group_by: "tool" }));
    const claude = out.rows.find((r) => r.key === "claude-code");
    const codex = out.rows.find((r) => r.key === "codex");
    const e = expected;
    expect(claude).toMatchObject({
      requests: e["claude-code"].requests,
      input_tokens: e["claude-code"].input_tokens,
      output_tokens: e["claude-code"].output_tokens,
      cache_read_tokens: e["claude-code"].cache_read_tokens,
      cache_write_tokens: e["claude-code"].cache_creation_tokens,
      sessions: 1,
      cost_source: "reported",
    });
    expect(claude?.cost_usd).toBeCloseTo(e["claude-code"].cost_usd, 12);
    expect(codex).toMatchObject({
      requests: e.codex.requests,
      input_tokens: e.codex.input_token_count - e.codex.cached_token_count,
      output_tokens: e.codex.output_token_count,
      cache_read_tokens: e.codex.cached_token_count,
      cache_write_tokens: e.codex.cache_write_token_count,
      reasoning_tokens: e.codex.reasoning_token_count,
      tool_tokens: e.codex.tool_token_count,
      sessions: 1,
      cost_source: "computed",
    });
    expect(out.totals.requests).toBe(e["claude-code"].requests + e.codex.requests);
    // The default window (the last 24 hours) cuts 2026-12-18 part way, so the day comes from the session details.
    expect(out.source_keys).toContain("index/spend/2026/12/18.json");
    expect(out.source_keys.filter((k) => k.startsWith("index/session/"))).toHaveLength(2);
    const byWorktree = await rp.spend({ group_by: "worktree" });
    expect(byWorktree.rows.map((r) => r.key)).toEqual(["fixture-main-e205"]);
    const byDay = await rp.spend({ group_by: "day", tool: "codex" });
    expect(byDay.rows.map((r) => [r.key, r.requests])).toEqual([["2026-12-18", 2]]);
  });

  it("rebuildIndex reproduces the same answers", async () => {
    const { rp } = await setup();
    const before = [await rp.list({ kind: "agent" }), await rp.spend({ group_by: "session" })];
    const res = await rp.rebuildIndex();
    expect(res).toMatchObject({ sessions_written: 2, rollups_written: 1 });
    expect([await rp.list({ kind: "agent" }), await rp.spend({ group_by: "session" })]).toEqual(before);
  });

  it("indexerLag reports the checkpoint age", async () => {
    const { rp, clock } = await setup();
    clock.advance(90_000);
    const lag = await rp.indexerLag();
    expect(lag.lag_seconds).toBe(90);
    expect(lag.checkpoint_at).toBe(new Date(NOW).toISOString());
  });
});

const resultBytes = (r: unknown): number => Buffer.byteLength(JSON.stringify(r));

describe("MCP server over streamable HTTP (official SDK client)", () => {
  let server: http.Server;
  let client: Client;
  let rp: ReadPath;
  let config: DevstationConfig;
  const CAP = 8_192;
  const size = async (): Promise<number> => resultBytes(await client.callTool({ name: "telemetry_list", arguments: { kind: "agent" } }));

  beforeAll(async () => {
    ({ rp, config } = await setup(CAP));
    const handler = rp.mcpHandler();
    server = http.createServer((req, res) => {
      if ((req.url ?? "").startsWith(MCP_PATH)) handler(req, res);
      else res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    client = new Client({ name: "m4-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MCP_PATH}`)));
  });

  afterAll(async () => {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  });

  it("lists exactly the four contract tools, read-only", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).toSorted()).toEqual(Object.keys(MCP_TOOLS).toSorted());
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it("answers each tool with contract-valid structured content under the cap", async () => {
    const calls: [string, Record<string, unknown>, { parse: (v: unknown) => unknown }][] = [
      ["telemetry_list", { kind: "agent" }, TelemetryListOutputSchema],
      ["telemetry_list", { kind: "app", worktree: "fixture-main-e205" }, TelemetryListOutputSchema],
      ["telemetry_get", { kind: "agent", id: CLAUDE_SESSION, view: "timeline" }, TelemetryGetOutputSchema],
      ["telemetry_get", { kind: "agent", id: CODEX_SESSION, view: "raw" }, TelemetryGetOutputSchema],
      ["telemetry_search", { kind: "app", query: "fixture failure requested" }, TelemetrySearchOutputSchema],
      ["token_spend", { group_by: "tool" }, TokenSpendOutputSchema],
    ];
    for (const [name, args, schema] of calls) {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError ?? false).toBe(false);
      schema.parse(res.structuredContent);
      expect(Buffer.byteLength(JSON.stringify(res))).toBeLessThanOrEqual(CAP);
    }
  });

  it("uses a cap changed live on the running config (Settings), without a new handler", async () => {
    const full = await size();
    config.mcp.response_cap_bytes = 2_000;
    try {
      expect(await size()).toBeLessThanOrEqual(2_000);
      expect(await size()).toBeLessThan(full);
    } finally {
      config.mcp.response_cap_bytes = CAP;
    }
  });

  it("reports unknown ids and bad input as tool errors", async () => {
    const missing = await client.callTool({ name: "telemetry_get", arguments: { kind: "agent", id: "nope" } });
    expect(missing.isError).toBe(true);
    const bad = await client.callTool({ name: "telemetry_search", arguments: { kind: "app" } });
    expect(bad.isError).toBe(true);
  });

  it("rejects a non-localhost Host header (DNS rebinding)", async () => {
    const { port } = server.address() as AddressInfo;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: MCP_PATH, method: "POST", headers: { host: "evil.example.com", "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end("{}");
    });
    expect(status).toBe(403);
  });
});

describe("large sessions page under the cap", () => {
  it("a 300-call session pages through telemetry_get raw without loss", async () => {
    const clock = new FixedClock("2026-12-18T12:00:00Z");
    const store = memStore(clock);
    const t0 = Date.parse("2026-12-18T10:00:00Z");
    const objs = Array.from({ length: 30 }, (_, i) =>
      synthObject(
        Array.from({ length: 10 }, (_unused, j) => ({ tool: "claude-code" as const, session: "big", model: "m", at: t0 + (i * 10 + j) * 1000, input: 1, output: 2, cached: 3, worktree: "wt", prompt: "x".repeat(3000) })),
        t0 + i * 10_000 + 20_000,
        `logs_${i.toString().padStart(4, "0")}`,
      ),
    );
    await putAll(store, objs);
    const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({ mcp: { response_cap_bytes: 20_000 } })), { indexer: { settleMs: 0 } });
    await rp.indexOnce();
    let cursor: string | undefined;
    let n = 0;
    for (let i = 0; i < 1000; i++) {
      const out = await rp.get({ kind: "agent", id: "big", view: "raw", ...(cursor === undefined ? {} : { cursor }) });
      expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(20_000);
      if (out.view !== "raw") throw new Error("expected raw");
      n += out.records.length;
      if (out.next_cursor === null) break;
      cursor = out.next_cursor;
    }
    expect(n).toBe(600);
  });
});
