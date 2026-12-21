/**
 * M4 "The MCP server runs against a real S3 bucket with only the endpoint setting changed".
 *
 * Starts a throwaway RustFS (`IMAGES.rustfs`) container on a free loopback port with a unique name
 * and its own named volume, removes both afterwards, and never touches any other container.
 * Credentials are the config defaults, so the only setting that differs from `defaultConfig()` is
 * `store.endpoint`. Runs the M4 checks through the module and the stdio entry point.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { AgentInsightsOutputSchema, ConfigSchema, IMAGES, TokenSpendOutputSchema, TelemetryListOutputSchema, defaultConfig, type DevstationConfig } from "@devstation/contracts";
import { expectedCounts, fixtureObjects } from "@devstation/contracts/fixtures";
import { S3Store } from "@devstation/store";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { indexSnapshot, makeDeps } from "./helpers.ts";

const NAME = `devstation-readpath-int-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const WINDOW = { from: "2026-12-17T00:00:00Z", to: "2026-12-19T00:00:00Z" };
const PKG_DIR = path.resolve(import.meta.dirname, "..");

let started = false;
let volumeCreated = false;
let port = 0;
let config: DevstationConfig;
let store: S3Store;
let rp: ReadPath;
let home = "";

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => {
        resolve(p);
      });
    });
  });
}

async function waitForStore(s: S3Store, deadlineMs: number): Promise<void> {
  let last: unknown;
  while (Date.now() < deadlineMs) {
    try {
      await s.ensureBucket();
      return;
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`RustFS did not become ready: ${String(last)}`);
}

beforeAll(async () => {
  port = await freePort();
  const defaults = defaultConfig();
  docker("volume", "create", NAME);
  volumeCreated = true;
  docker(
    "run", "-d", "--name", NAME,
    "-p", `127.0.0.1:${port}:9000`,
    "-v", `${NAME}:/data`,
    "-e", `RUSTFS_ACCESS_KEY=${defaults.store.access_key_id}`,
    "-e", `RUSTFS_SECRET_KEY=${defaults.store.secret_access_key}`,
    IMAGES.rustfs,
  );
  started = true;
  // Only the endpoint differs from the defaults.
  config = ConfigSchema.parse({ store: { endpoint: `http://127.0.0.1:${port}` } });
  expect({ ...config, store: { ...config.store, endpoint: defaults.store.endpoint } }).toEqual(defaults);
  store = new S3Store(config.store);
  await waitForStore(store, Date.now() + 90_000);
  for (const o of fixtureObjects({ at: WRITE_AT })) await store.put(o.key, o.body, "application/json");
  for (const o of fixtureObjects({ at: new Date(WRITE_AT.getTime() + 60_000), sources: ["app"], appWorktree: "other-wt-1a2b" })) {
    await store.put(o.key, o.body, "application/json");
  }
  const clock = { now: () => new Date("2026-12-18T05:00:00Z") };
  rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-readpath-int-"));
});

afterAll(() => {
  if (started) docker("rm", "-f", NAME);
  if (volumeCreated) docker("volume", "rm", NAME);
  if (home !== "") fs.rmSync(home, { recursive: true, force: true });
});

interface Expected {
  "claude-code": { requests: number; input_tokens: number; output_tokens: number; cost_usd: number };
  codex: { requests: number; output_token_count: number };
}
const expected = expectedCounts() as unknown as Expected;

describe("M4 against a real S3 bucket (RustFS)", () => {
  it("indexes the fixtures and answers list, get, search and spend", async () => {
    const agents = TelemetryListOutputSchema.parse(await rp.list({ kind: "agent", ...WINDOW }));
    expect(agents.items).toHaveLength(2);
    const app = await rp.list({ kind: "app", worktree: "other-wt-1a2b", ...WINDOW });
    expect(app.items).toHaveLength(2);
    expect(app.items.every((i) => "worktree" in i && i.worktree === "other-wt-1a2b")).toBe(true);
    const tl = await rp.get({ kind: "agent", id: CLAUDE_SESSION, view: "timeline" });
    if (tl.view !== "timeline") throw new Error("expected timeline");
    expect(tl.entries.map((e) => e.at)).toEqual(tl.entries.map((e) => e.at).toSorted());
    const found = await rp.search({ kind: "app", query: "fixture failure requested", from: "2026-12-18T04:00:00Z" });
    expect(found.matches.length).toBeGreaterThan(0);
    const spend = await rp.spend({ group_by: "tool", ...WINDOW });
    expect(spend.rows.find((r) => r.key === "claude-code")?.input_tokens).toBe(expected["claude-code"].input_tokens);
    expect(spend.rows.find((r) => r.key === "codex")?.requests).toBe(expected.codex.requests);
  });

  it("rebuildIndex reproduces the same index objects on the real bucket", async () => {
    const before = await indexSnapshot(store);
    await rp.rebuildIndex();
    expect(await indexSnapshot(store)).toEqual(before);
  });

  it("storage accounting lists the real bucket", async () => {
    const panel = await rp.accountStorage({ full: true });
    expect(panel.agent.bytes).toBeGreaterThan(0);
    expect(panel.app.by_worktree.map((w) => w.worktree).toSorted()).toEqual(["fixture-main-e205", "other-wt-1a2b"]);
  });

  it("the stdio MCP entry point serves the bucket with only the endpoint set", async () => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, DEVSTATION_HOME: home, DEVSTATION_STORE_ENDPOINT: `http://127.0.0.1:${port}` };
    const client = new Client({ name: "m4-int", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(PKG_DIR, "src", "stdio.ts")], env, cwd: PKG_DIR, stderr: "ignore" }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).toSorted()).toEqual(["agent_insights", "telemetry_get", "telemetry_list", "telemetry_search", "token_spend"]);
      const spend = await client.callTool({ name: "token_spend", arguments: { group_by: "tool", ...WINDOW } });
      expect(spend.isError ?? false).toBe(false);
      const out = TokenSpendOutputSchema.parse(spend.structuredContent);
      expect(out.rows.find((r) => r.key === "claude-code")?.cost_usd).toBeCloseTo(expected["claude-code"].cost_usd, 12);
      const list = await client.callTool({ name: "telemetry_list", arguments: { kind: "agent", ...WINDOW } });
      const items = TelemetryListOutputSchema.parse(list.structuredContent).items;
      expect(items.map((i) => ("session_id" in i ? i.session_id : "")).toSorted()).toEqual([CLAUDE_SESSION, "01a2875c-bfa6-7751-859e-61812950c835"].toSorted());
      expect(Buffer.byteLength(JSON.stringify(list))).toBeLessThanOrEqual(config.mcp.response_cap_bytes);
      const insights = await client.callTool({ name: "agent_insights", arguments: { group_by: "tool", ...WINDOW } });
      expect(insights.isError ?? false).toBe(false);
      const ins = AgentInsightsOutputSchema.parse(insights.structuredContent);
      expect(ins.overall.totals.cost_usd).toBeCloseTo(out.totals.cost_usd, 12);
      expect(Buffer.byteLength(JSON.stringify(insights))).toBeLessThanOrEqual(config.mcp.response_cap_bytes);
      const summary = await client.callTool({ name: "telemetry_get", arguments: { kind: "agent", id: CLAUDE_SESSION } });
      expect(summary.isError ?? false).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(config.mcp.response_cap_bytes);
    } finally {
      await client.close();
    }
  });
});
