/**
 * Writes JSON Schema files for every contract into packages/contracts/schemas/.
 * `node scripts/gen-schemas.ts --check` exits 1 if a committed file is stale.
 * The zod sources in src/ are the source of truth; the JSON files serve non-TypeScript
 * consumers (the scaffold repo, editors via `$schema`).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import * as c from "../src/index.ts";

const outDir = path.join(import.meta.dirname, "..", "schemas");

type Io = "input" | "output";
const one = (schema: z.ZodType, io: Io, title: string): unknown => ({
  title,
  ...z.toJSONSchema(schema, { io, unrepresentable: "any", target: "draft-2020-12" }),
});

export function buildSchemas(): Record<string, unknown> {
  const files: Record<string, unknown> = {
    "manifest.schema.json": one(c.ManifestSchema, "input", "devstation.json repo manifest"),
    "config.schema.json": one(c.ConfigSchema, "input", "~/.devstation/config.json"),
    "registry.schema.json": one(c.RegistrySchema, "input", "~/.devstation/registry.json"),
    "registry-entry.schema.json": one(c.WorktreeEntrySchema, "input", "Worktree registry entry"),
    "env-file.schema.json": one(c.EnvFileSchema, "input", ".env.devstation variables (parsed)"),
    "canonical-attributes.schema.json": one(c.CanonicalAttributesSchema, "input", "Canonical log line attributes"),
    "session-summary.schema.json": one(c.SessionSummarySchema, "output", "index/agent/... session summary"),
    "spend-rollup.schema.json": one(c.SpendRollupSchema, "output", "index/spend/... daily rollup"),
    "checkpoint.schema.json": one(c.CheckpointSchema, "output", "index/_checkpoint.json"),
    "session-detail.schema.json": one(c.SessionDetailSchema, "output", "index/session/<tool>/<session>.json session detail"),
    "trace-map.schema.json": one(c.TraceMapSchema, "output", "index/_traces.json"),
    "storage-snapshot.schema.json": one(c.StorageSnapshotSchema, "output", "index/storage/... snapshot"),
    "normalized-token-row.schema.json": one(c.NormalizedTokenRowSchema, "output", "Normalized token row"),
    "reaper-log-entry.schema.json": one(c.ReaperLogEntrySchema, "output", "reaper.log line"),
    "audit-entry.schema.json": one(c.AuditEntrySchema, "output", "audit.log line"),
    "server-event.schema.json": one(c.ServerEventSchema, "output", "/api/events SSE payload"),
  };
  files["mcp-tools.json"] = Object.fromEntries(
    Object.entries(c.MCP_TOOLS).map(([name, t]) => [
      name,
      { description: t.description, inputSchema: one(t.input, "input", `${name} input`), outputSchema: one(t.output, "output", `${name} output`) },
    ]),
  );
  files["api.json"] = Object.fromEntries(
    Object.entries(c.ROUTES).map(([name, r]) => [
      name,
      {
        method: r.method,
        path: r.path,
        module: r.module,
        mutates: r.mutates,
        guarded: "guarded" in r && r.guarded,
        request: r.request === null ? null : one(r.request, "input", `${name} request`),
        response: one(r.response, "output", `${name} response`),
      },
    ]),
  );
  return files;
}

function render(v: unknown): string {
  return `${JSON.stringify(v, null, 2)}\n`;
}

const check = process.argv.includes("--check");
if (import.meta.main) {
  fs.mkdirSync(outDir, { recursive: true });
  const stale: string[] = [];
  for (const [file, schema] of Object.entries(buildSchemas())) {
    const p = path.join(outDir, file);
    const text = render(schema);
    const current = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    if (current !== text) {
      if (check) stale.push(file);
      else fs.writeFileSync(p, text);
    }
  }
  if (stale.length > 0) {
    console.error(`stale schemas (run pnpm schemas): ${stale.join(", ")}`);
    process.exit(1);
  }
}

export { render };
