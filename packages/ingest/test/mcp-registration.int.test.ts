/**
 * DESIGN.md "To verify": the MCP registration steps for Claude Code and Codex. After
 * `agentsSetup` into a temporary HOME, each CLI lists the devstation server as a user-level
 * streamable-HTTP server at the daemon's /mcp URL. No prompt is sent, so no tokens are spent.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigSchema } from "@devstation/contracts";
import { agentsSetup } from "../src/agents.ts";
import { execFileRunner } from "../src/docker.ts";

const config = ConfigSchema.parse({ ports: { daemon: 47999 } });
const url = "http://127.0.0.1:47999/mcp";
let home: string;

const has = async (bin: string): Promise<boolean> => (await execFileRunner("sh", ["-c", `command -v ${bin}`])).code === 0;
const claude = await has("claude");
const codex = await has("codex");

/** The CLI's environment, pointed at the temporary HOME only. */
function env(): NodeJS.ProcessEnv {
  const e = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CLAUDE_CONFIG_DIR" && k !== "CODEX_HOME"));
  return { ...e, HOME: home, CODEX_HOME: path.join(home, ".codex") };
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-mcp-"));
  await agentsSetup({ home, dryRun: false, config });
});
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("MCP registration", () => {
  it.skipIf(!claude)("Claude Code reads devstation as a user-scoped HTTP server", async () => {
    const r = await execFileRunner("claude", ["mcp", "get", "devstation"], { env: env(), timeoutMs: 60_000 });
    expect(r.stdout).toMatch(/Scope: User config/);
    expect(r.stdout).toMatch(/Type: http/);
    expect(r.stdout).toContain(`URL: ${url}`);
  }, 90_000);

  it.skipIf(!codex)("Codex reads devstation as an enabled streamable-HTTP server", async () => {
    const r = await execFileRunner("codex", ["mcp", "get", "devstation"], { env: env(), timeoutMs: 60_000 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/enabled: true/);
    expect(r.stdout).toMatch(/transport: streamable_http/);
    expect(r.stdout).toContain(`url: ${url}`);
  }, 90_000);
});
