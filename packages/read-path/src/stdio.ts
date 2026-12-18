/**
 * Stdio MCP entry point (DESIGN.md "Transport and deployment": the package also has a stdio entry).
 *
 *   node packages/read-path/src/stdio.ts
 *
 * Read-only: it serves the four tools over the bucket and never indexes. Store settings come from
 * `$DEVSTATION_HOME/config.json` (default `~/.devstation`), overridable per variable:
 * `DEVSTATION_STORE_ENDPOINT` (`none` = AWS S3 with default SDK resolution), `DEVSTATION_STORE_BUCKET`,
 * `DEVSTATION_STORE_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`. Logs go to stderr.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ConfigSchema, STATE_FILES, type DevstationConfig, type Logger } from "@devstation/contracts";
import { S3Store } from "@devstation/store";
import { buildMcpServer } from "./mcp.ts";
import { Queries } from "./queries.ts";

export function loadStdioConfig(env: NodeJS.ProcessEnv): DevstationConfig {
  const home = env.DEVSTATION_HOME ?? path.join(os.homedir(), ".devstation");
  const file = path.join(home, STATE_FILES.config);
  const raw: unknown = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const cfg = ConfigSchema.parse(raw);
  const endpoint = env.DEVSTATION_STORE_ENDPOINT;
  return {
    ...cfg,
    store: {
      ...cfg.store,
      endpoint: endpoint === undefined ? cfg.store.endpoint : endpoint === "none" ? null : endpoint,
      bucket: env.DEVSTATION_STORE_BUCKET ?? cfg.store.bucket,
      region: env.DEVSTATION_STORE_REGION ?? cfg.store.region,
      access_key_id: env.AWS_ACCESS_KEY_ID ?? cfg.store.access_key_id,
      secret_access_key: env.AWS_SECRET_ACCESS_KEY ?? cfg.store.secret_access_key,
    },
  };
}

const stderrLog: Logger = {
  info: (msg, fields) => process.stderr.write(`${JSON.stringify({ level: "info", msg, ...fields })}\n`),
  warn: (msg, fields) => process.stderr.write(`${JSON.stringify({ level: "warn", msg, ...fields })}\n`),
  error: (msg, fields) => process.stderr.write(`${JSON.stringify({ level: "error", msg, ...fields })}\n`),
};

export function main(): void {
  const config = loadStdioConfig(process.env);
  const queries = new Queries({ store: new S3Store(config.store), clock: { now: () => new Date() }, config, log: stderrLog });
  const handle = serveStdio(() => buildMcpServer(queries, config.mcp.response_cap_bytes, stderrLog));
  const stop = (): void => {
    void handle.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  stderrLog.info("devstation MCP server on stdio", { bucket: config.store.bucket, endpoint: config.store.endpoint });
}

if (import.meta.main) main();
