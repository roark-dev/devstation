/**
 * MCP server (DESIGN.md "MCP server", "Transport and deployment"): the read-only tools of
 * `MCP_TOOLS`, served over streamable HTTP (`mcpHandler`) and stdio (`stdio.ts`), built on the
 * official TypeScript SDK v2 (`@modelcontextprotocol/server`).
 *
 * Size cap: a tool result carries the output twice (structuredContent and its JSON text block),
 * so the output is built against a smaller inner cap until the whole JSON-RPC response fits.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer, createMcpHandler, type CallToolResult } from "@modelcontextprotocol/server";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { MCP_SERVER_NAME, MCP_TOOLS, NotFoundError, type Logger } from "@devstation/contracts";
import { z } from "zod";
import { jsonBytes } from "./cap.ts";
import type { Queries } from "./queries.ts";
import { IndexOutdatedError } from "./store-json.ts";

export const SERVER_VERSION = "0.1.0";
/** Room for the JSON-RPC envelope around a tool result. */
const ENVELOPE_BYTES = 256;

function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Runs `run` with an inner cap small enough that the full tool result fits in `cap` bytes. */
export async function cappedResult(cap: number, run: (innerCap: number) => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  let inner = Math.max(1024, Math.floor((cap - ENVELOPE_BYTES) / 2.2));
  for (let attempt = 0; attempt < 6; attempt++) {
    const out = await run(inner);
    const result: CallToolResult = { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    const size = jsonBytes(result) + ENVELOPE_BYTES;
    if (size <= cap) return result;
    inner = Math.max(256, Math.floor((inner * cap) / size) - 64);
  }
  return toolError(`result does not fit in ${cap} bytes; narrow the query`);
}

async function guarded(log: Logger, tool: string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof NotFoundError || err instanceof IndexOutdatedError) return toolError(err.message);
    if (err instanceof z.ZodError) return toolError(`invalid input: ${err.issues.map((i) => i.message).join("; ")}`);
    log.error("mcp tool failed", { tool, error: String(err) });
    return toolError(`${tool} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A fresh McpServer with the tools registered (one per request or connection). */
export function buildMcpServer(queries: Queries, cap: number, log: Logger): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: SERVER_VERSION });
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const t = MCP_TOOLS;
  server.registerTool(
    "telemetry_list",
    { description: t.telemetry_list.description, inputSchema: t.telemetry_list.input, outputSchema: t.telemetry_list.output, annotations },
    (input) => guarded(log, "telemetry_list", () => cappedResult(cap, (c) => queries.list(input, c))),
  );
  server.registerTool(
    "telemetry_get",
    { description: t.telemetry_get.description, inputSchema: t.telemetry_get.input, outputSchema: t.telemetry_get.output, annotations },
    (input) => guarded(log, "telemetry_get", () => cappedResult(cap, (c) => queries.get(input, c))),
  );
  server.registerTool(
    "telemetry_search",
    { description: t.telemetry_search.description, inputSchema: t.telemetry_search.input, outputSchema: t.telemetry_search.output, annotations },
    (input) => guarded(log, "telemetry_search", () => cappedResult(cap, (c) => queries.search(input, c))),
  );
  server.registerTool(
    "token_spend",
    { description: t.token_spend.description, inputSchema: t.token_spend.input, outputSchema: t.token_spend.output, annotations },
    (input) => guarded(log, "token_spend", () => cappedResult(cap, (c) => queries.spend(input, c))),
  );
  server.registerTool(
    "agent_insights",
    { description: t.agent_insights.description, inputSchema: t.agent_insights.input, outputSchema: t.agent_insights.output, annotations },
    (input) => guarded(log, "agent_insights", () => cappedResult(cap, (c) => queries.insights(input, c))),
  );
  return server;
}

/**
 * Node http handler for streamable-HTTP MCP. Stateless: a new McpServer per request. Host and
 * Origin are checked against localhost (DNS-rebinding protection); the daemon binds 127.0.0.1.
 */
export function createMcpHttpHandler(queries: Queries, cap: () => number, log: Logger): (req: IncomingMessage, res: ServerResponse) => void {
  // `cap` is read per request: the response cap is a live setting.
  const handler = createMcpHandler(() => buildMcpServer(queries, cap(), log));
  const node = toNodeHandler(handler, {
    onerror: (err) => {
      log.error("mcp transport error", { error: err.message });
    },
  });
  const validHost = localhostHostValidation();
  const validOrigin = localhostOriginValidation();
  return (req, res) => {
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    node(req, res).catch((err: unknown) => {
      log.error("mcp request failed", { error: String(err) });
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null }));
      }
    });
  };
}
