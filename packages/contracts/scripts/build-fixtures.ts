/**
 * Turns raw captures (gitignored `.capture/<source>/<signal>.jsonl`, written by a throwaway
 * collector's file exporter) into committed fixtures under `fixtures/otlp/<source>/`.
 *
 * Only identifying values are rewritten; structure, event names, attribute keys, ids,
 * timestamps and token counts stay exactly as captured. The capture's own probe record
 * (service.name=probe) is dropped. Usage: node scripts/build-fixtures.ts <capture dir>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VALUE_BY_KEY: Record<string, string> = {
  "user.email": "dev@example.com",
  "user.account_uuid": "00000000-0000-4000-8000-000000000001",
  "user.account_id": "user_fixture",
  "organization.id": "00000000-0000-4000-8000-000000000002",
  "user.id": "fixture-user-id",
  "host.name": "fixture-host.local",
};

function scrub(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(scrub);
  if (node !== null && typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.key === "string" && obj.key in VALUE_BY_KEY && obj.value !== null && typeof obj.value === "object") {
      return { key: obj.key, value: { stringValue: VALUE_BY_KEY[obj.key] } };
    }
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, scrub(v)]));
  }
  if (typeof node === "string") {
    let s = node;
    for (const [re, rep] of STRING_REPLACEMENTS) s = s.replace(re, rep);
    return s;
  }
  return node;
}

function isProbe(resource: unknown): boolean {
  const attrs = (resource as { attributes?: { key: string; value?: { stringValue?: string } }[] } | undefined)?.attributes ?? [];
  return attrs.some((a) => a.key === "service.name" && a.value?.stringValue === "probe");
}

const RESOURCE_ARRAYS = ["resourceLogs", "resourceSpans", "resourceMetrics"] as const;

function processLine(line: string): string | null {
  const doc = JSON.parse(line) as Record<string, unknown>;
  for (const k of RESOURCE_ARRAYS) {
    const arr = doc[k];
    if (Array.isArray(arr)) {
      const kept = arr.filter((r: { resource?: unknown }) => !isProbe(r.resource));
      if (kept.length === 0) return null;
      doc[k] = kept;
    }
  }
  return JSON.stringify(scrub(doc));
}

const captureDir = process.argv[2];
if (!captureDir) {
  console.error("usage: build-fixtures.ts <capture dir>");
  process.exit(2);
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Optional `<capture dir>/scrub-names.json` (gitignored with the capture), mapping names that
 * must not reach the fixtures, such as private MCP server names, to neutral ones.
 */
function localNames(dir: string): [RegExp, string][] {
  const file = path.join(dir, "scrub-names.json");
  if (!fs.existsSync(file)) return [];
  const names = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
  return Object.entries(names).map(([name, rep]): [RegExp, string] => [new RegExp(`\\b${escapeRegExp(name)}\\b`, "g"), rep]);
}

// No personal values live in this file: the machine's own hostname and home come from the OS,
// any email address is replaced, and private names come from the capture directory.
const STRING_REPLACEMENTS: [RegExp, string][] = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "dev@example.com"],
  [new RegExp(escapeRegExp(os.hostname()), "g"), "fixture-host.local"],
  [/\/private\/tmp\/claude-[0-9]+\/s\/[0-9]+\/scratchpad\/[a-z-]+/g, "/tmp/devstation-fixture"],
  [new RegExp(`${escapeRegExp(os.homedir())}\\b`, "g"), "/Users/dev"],
  ...localNames(captureDir),
];

const outRoot = path.join(import.meta.dirname, "..", "fixtures", "otlp");
for (const source of ["claude-code", "codex", "app"]) {
  const srcDir = path.join(captureDir, source === "claude-code" ? "cc" : source);
  for (const signal of ["logs", "traces", "metrics"]) {
    const file = path.join(srcDir, `${signal}.jsonl`);
    if (!fs.existsSync(file)) continue;
    const lines = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map(processLine)
      .filter((l): l is string => l !== null);
    if (lines.length === 0) continue;
    fs.mkdirSync(path.join(outRoot, source), { recursive: true });
    fs.writeFileSync(path.join(outRoot, source, `${signal}.jsonl`), `${lines.join("\n")}\n`);
    console.log(`${source}/${signal}.jsonl: ${lines.length} export requests`);
  }
}
