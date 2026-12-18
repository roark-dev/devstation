/**
 * Node-only helpers over the recorded fixtures (`fixtures/otlp/<source>/<signal>.jsonl`).
 *
 * `fixtureObjects()` simulates the collector's routing so tracks that read the store
 * (read path, UI mocks) can load realistic objects without the ingest track: each export
 * request is split per resource, keyed with `collectorS3Prefix` + the UTC hour, and gzipped,
 * as the awss3 exporter does. The exact file-name format of the real exporter is the ingest
 * track's to confirm; readers must accept any `<name>.json.gz` segment.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { collectorS3Prefix, hourPartition, type Signal } from "./keys.ts";
import { attrsToRecord, type KeyValue } from "./otlp.ts";

export const FIXTURES_DIR = path.join(import.meta.dirname, "..", "fixtures");
export const FIXTURE_SOURCES = ["claude-code", "codex", "app"] as const;
export type FixtureSource = (typeof FIXTURE_SOURCES)[number];

/** Worktree id used by every fixture (worktreeId("fixture", "main", "/tmp/devstation-fixture")). */
export const FIXTURE_WORKTREE = "fixture-main-e205";
export const FIXTURE_REPO = "fixture";

type ExportRequest = Record<string, unknown>;

/** The export requests of one fixture file, in capture order. */
export function loadFixture(source: FixtureSource, signal: Signal): ExportRequest[] {
  const file = path.join(FIXTURES_DIR, "otlp", source, `${signal}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as ExportRequest);
}

/** Manual counts over the raw fixtures (fixtures/expected.json). */
export function expectedCounts(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "expected.json"), "utf8")) as Record<string, unknown>;
}

const RESOURCE_KEY: Record<Signal, string> = { logs: "resourceLogs", traces: "resourceSpans", metrics: "resourceMetrics" };

export interface FixtureObject {
  key: string;
  /** gzipped OTLP JSON, one ExportRequest with a single resource. */
  body: Uint8Array;
  json: ExportRequest;
}

export interface FixtureObjectsOptions {
  /** Hour the simulated collector "wrote" the batches. Default: now. */
  at?: Date;
  sources?: readonly FixtureSource[];
  /** Override the worktree tag on app resources (e.g. to simulate two worktrees). */
  appWorktree?: string | null;
}

/** Store objects the collector would write for the fixtures. Deterministic keys for a given `at`. */
export function fixtureObjects(opts: FixtureObjectsOptions = {}): FixtureObject[] {
  const at = opts.at ?? new Date();
  const out: FixtureObject[] = [];
  let seq = 0;
  for (const source of opts.sources ?? FIXTURE_SOURCES) {
    for (const signal of ["logs", "traces", "metrics"] as const) {
      for (const req of loadFixture(source, signal)) {
        const resources = (req[RESOURCE_KEY[signal]] ?? []) as { resource?: { attributes?: KeyValue[] } }[];
        for (const r of resources) {
          const attrs = r.resource?.attributes ?? [];
          let resource = r;
          if (source === "app" && opts.appWorktree !== undefined) {
            const filtered = attrs.filter((a) => a.key !== "devstation.worktree");
            if (opts.appWorktree !== null) filtered.push({ key: "devstation.worktree", value: { stringValue: opts.appWorktree } });
            resource = { ...r, resource: { ...r.resource, attributes: filtered } };
          }
          const rec = attrsToRecord(resource.resource?.attributes);
          const prefix = collectorS3Prefix(
            {
              serviceName: typeof rec["service.name"] === "string" ? rec["service.name"] : "unknown_service",
              worktree: typeof rec["devstation.worktree"] === "string" ? rec["devstation.worktree"] : null,
            },
            signal,
          );
          seq += 1;
          const file = `${signal}_${at.getTime().toString(16)}${seq.toString(16).padStart(6, "0")}.json.gz`;
          const json = { [RESOURCE_KEY[signal]]: [resource] };
          out.push({ key: `${prefix}/${hourPartition(at)}/${file}`, body: zlib.gzipSync(JSON.stringify(json)), json });
        }
      }
    }
  }
  return out;
}
