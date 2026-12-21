import fs from "node:fs";
import path from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CanonicalAttributesSchema,
  CheckpointSchema,
  ConfigSchema,
  EnvFileSchema,
  ManifestSchema,
  MCP_TOOLS,
  repoMatches,
  OverviewSchema,
  RegistrySchema,
  SEGMENT_PATTERN,
  SessionDetailSchema,
  SessionSummarySchema,
  SessionViewSchema,
  SpendRollupSchema,
  StorageSnapshotSchema,
  WorktreeEntrySchema,
  DEFAULT_PORT_RANGE,
  blockPorts,
  WORKTREE_ID_PATTERN,
  blockBase,
  blockCount,
  blockIndex,
  collectorS3Prefix,
  agentToolFor,
  isLocalEndpoint,
  endpointPort,
  DEFAULT_AGENT_PATTERNS,
  databaseUrl,
  envFileVars,
  flattenLogs,
  LogsDataSchema,
  parseEnvFile,
  parseRawKey,
  SIGNALS,
  rawKey,
  renderEnvFile,
  sanitizeSegment,
  worktreeDatabase,
  worktreeId,
  type RawKey,
} from "../src/index.ts";
import { FIXTURE_WORKTREE, fixtureObjects, loadFixture } from "../src/fixtures.ts";
import { buildSchemas, render } from "../scripts/gen-schemas.ts";

const root = path.join(import.meta.dirname, "..");
const example = (f: string): unknown => JSON.parse(fs.readFileSync(path.join(root, "examples", f), "utf8"));
const exampleText = (f: string): string => fs.readFileSync(path.join(root, "examples", f), "utf8");

describe("M0: manifest schema", () => {
  it("validates the DESIGN.md example manifest", () => {
    expect(ManifestSchema.safeParse(example("manifest.json")).success).toBe(true);
  });

  it("validates the fixture app's manifest", () => {
    const m = JSON.parse(fs.readFileSync(path.join(root, "..", "fixture-app", "devstation.json"), "utf8")) as unknown;
    expect(ManifestSchema.parse(m).services).toEqual(["api", "worker"]);
  });

  it.each([
    ["duplicate services", { services: ["api", "api"] }],
    ["more than 10 services", { services: Array.from({ length: 11 }, (_, i) => `s${i}`) }],
    ["uppercase repo name", { name: "Acme" }],
    ["unknown key", { extra: true }],
    ["missing migrate", { commands: { seed: "x" } }],
  ])("rejects %s", (_label, patch) => {
    const m = { ...(example("manifest.json") as object), ...patch };
    expect(ManifestSchema.safeParse(m).success).toBe(false);
  });
});

describe("env file", () => {
  const input = {
    worktree: "acme-feat-billing-3f2a",
    repo: "acme",
    services: ["api", "worker", "agent"],
    portBase: 41020,
    databaseUrl: databaseUrl({ user: "devstation", password: "devstation", host: "localhost", port: 5432 }, "wt_acme_feat_billing_3f2a"),
    otlpEndpoint: "http://localhost:4318",
  };

  it("renders exactly the DESIGN.md example after the header line", () => {
    const rendered = renderEnvFile(input).split("\n").slice(1).join("\n");
    expect(rendered).toBe(exampleText("env-file.env"));
  });

  it("parses the DESIGN.md example into a valid env file", () => {
    expect(EnvFileSchema.safeParse(parseEnvFile(exampleText("env-file.env"))).success).toBe(true);
  });

  it("round-trips render and parse for any port base and services", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), { minLength: 1, maxLength: 10 }),
        fc.integer({ min: 0, max: 99 }),
        (services, block) => {
          const i = { ...input, services, portBase: 41000 + block * 10 };
          const parsed = parseEnvFile(renderEnvFile(i));
          expect(Object.entries(parsed)).toEqual(envFileVars(i));
          expect(EnvFileSchema.safeParse(parsed).success).toBe(true);
        },
      ),
    );
  });

  it("rejects malformed lines", () => {
    expect(() => parseEnvFile("NOT A PAIR\n")).toThrow(/line 1/);
    expect(() => parseEnvFile("lower=1\n")).toThrow(/invalid key/);
  });
});

describe("key layout", () => {
  it("sanitizes segments per the shared vectors", () => {
    const { vectors } = example("segment-vectors.json") as { vectors: { input: string; output: string }[] };
    for (const v of vectors) expect(sanitizeSegment(v.input)).toBe(v.output);
  });

  it("sanitized segments are valid and idempotent", async () => {
    await fc.assert(
      fc.property(fc.string(), (s) => {
        const out = sanitizeSegment(s);
        expect(out).toMatch(SEGMENT_PATTERN);
        expect(sanitizeSegment(out)).toBe(out);
      }),
    );
  });

  it("routes resources to prefixes per the shared vectors", () => {
    const { vectors } = example("key-vectors.json") as {
      vectors: { service_name: string; worktree: string | null; signal: "logs" | "traces" | "metrics"; prefix: string }[];
    };
    for (const v of vectors) {
      expect(collectorS3Prefix({ serviceName: v.service_name, worktree: v.worktree }, v.signal)).toBe(v.prefix);
    }
  });

  it("agent patterns map service names only to known tools; first match wins; every agent key parses", async () => {
    const patterns = [
      { pattern: "^claude-desktop", tool: "claude-code" },
      { pattern: "^code", tool: "codex" },
      { pattern: "^codex", tool: "claude-code" },
    ] as const;
    expect(agentToolFor("claude-desktop-app", patterns)).toBe("claude-code");
    expect(agentToolFor("codex_exec", patterns)).toBe("codex");
    expect(agentToolFor("api", patterns)).toBeNull();
    expect(collectorS3Prefix({ serviceName: "claude-desktop", worktree: "wt1" }, "logs", patterns)).toBe("agent/claude-code/logs");
    await fc.assert(
      fc.property(fc.string({ maxLength: 20 }), fc.constantFrom(...SIGNALS), (svc, signal) => {
        // default patterns keep the DESIGN rule: prefix match on the two tool names
        const expected = svc.startsWith("claude-code") ? "claude-code" : svc.startsWith("codex") ? "codex" : null;
        expect(agentToolFor(svc)).toBe(expected);
        const prefix = collectorS3Prefix({ serviceName: svc, worktree: null }, signal, patterns);
        if (prefix.startsWith("agent/")) expect(parseRawKey(`${prefix}/2026/12/18/04/x.json.gz`)?.kind).toBe("agent");
      }),
    );
  });

  it("config agent patterns must name a known tool and be a valid regex", () => {
    expect(ConfigSchema.safeParse({ collector: { agent_service_patterns: [{ pattern: "^gemini", tool: "gemini" }] } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ collector: { agent_service_patterns: [{ pattern: "^(", tool: "codex" }] } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ collector: { agent_service_patterns: ["^codex"] } }).success).toBe(false);
    const ok = ConfigSchema.parse({ collector: { agent_service_patterns: [{ pattern: "^codex", tool: "codex" }] } });
    expect(ok.collector.agent_service_patterns).toEqual([{ pattern: "^codex", tool: "codex" }]);
    expect(ConfigSchema.parse({}).collector.agent_service_patterns).toEqual(DEFAULT_AGENT_PATTERNS);
  });

  it("parses every key it builds", async () => {
    const seg = fc.stringMatching(/^[a-z0-9._-]{1,12}$/).filter((s) => s !== "." && s !== "..");
    const hour = fc.date({ min: new Date("2000-01-01"), max: new Date("2099-12-31"), noInvalidDate: true }).map(
      (d) => d.toISOString().slice(0, 13).replace(/[-T]/g, "/"),
    );
    const signal = fc.constantFrom("logs" as const, "traces" as const, "metrics" as const);
    const file = fc.stringMatching(/^[a-z0-9_]{1,20}$/).map((s) => `${s}.json.gz`);
    const key: fc.Arbitrary<RawKey> = fc.oneof(
      fc.record({ kind: fc.constant("agent" as const), tool: fc.constantFrom("claude-code" as const, "codex" as const), signal, hour, file }),
      fc.record({ kind: fc.constant("app" as const), worktree: seg, service: seg, signal, hour, file }),
    );
    await fc.assert(
      fc.property(key, (k) => {
        expect(parseRawKey(rawKey(k))).toEqual(k);
      }),
    );
  });

  it("does not parse index keys as raw keys", () => {
    expect(parseRawKey("index/agent/2026/12/18/claude-code/x.json")).toBeNull();
  });
});

describe("worktree ids and ports", () => {
  it("matches the recorded vectors", () => {
    const { vectors } = example("worktree-id-vectors.json") as { vectors: { repo: string; branch: string; path: string; id: string }[] };
    expect(vectors.length).toBeGreaterThan(0);
    for (const v of vectors) expect(worktreeId(v.repo, v.branch, v.path)).toBe(v.id);
  });

  it("ids are slugs of at most 48 chars and make valid database names", async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).filter((r) => r.length <= 24), fc.string(), fc.string(), (repo, branch, p) => {
        const id = worktreeId(repo, branch, p);
        expect(id.length).toBeLessThanOrEqual(48);
        expect(id).toMatch(WORKTREE_ID_PATTERN);
        expect(worktreeDatabase(id)).toMatch(/^wt_[a-z0-9_]+$/);
        expect(worktreeDatabase(id).length).toBeLessThanOrEqual(63);
      }),
    );
  });

  it("has 100 blocks of 10 between 41000 and 41999", () => {
    expect(blockCount(DEFAULT_PORT_RANGE)).toBe(100);
    for (let n = 0; n < 100; n++) expect(blockIndex(DEFAULT_PORT_RANGE, blockBase(DEFAULT_PORT_RANGE, n))).toBe(n);
    expect(blockIndex(DEFAULT_PORT_RANGE, 41005)).toBeNull();
    expect(blockIndex(DEFAULT_PORT_RANGE, 42000)).toBeNull();
  });
});

describe("registry and config", () => {
  it("validates the DESIGN.md registry entry and fills defaults", () => {
    const e = WorktreeEntrySchema.parse(example("registry-entry.json"));
    expect(e.flags).toEqual([]);
    expect(e.reap).toBeNull();
  });

  it("validates the example registry", () => {
    expect(RegistrySchema.safeParse(example("registry.json")).success).toBe(true);
  });

  it("an empty config is all defaults, matching examples/config.json", () => {
    const c = ConfigSchema.parse({});
    expect(c).toEqual(example("config.json"));
    expect(c.ports).toEqual({ otlp_http: 4318, otlp_grpc: 4317, daemon: 4700, postgres: 5432, store_console: 9001 });
    expect([c.store.endpoint, c.queue.endpoint]).toEqual(["http://localhost:9000", "http://localhost:9324"]);
    expect(c.reaper.enabled).toBe(false);
  });

  it("the store and queue endpoints are the only place their ports are set (no ports.store / ports.queue)", () => {
    expect(ConfigSchema.safeParse({ ports: { store: 19000 } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ ports: { queue: 19324 } }).success).toBe(false);
    const c = ConfigSchema.parse({ store: { endpoint: "http://127.0.0.1:19000" }, queue: { endpoint: "http://localhost:19324" } });
    expect(c.store.endpoint !== null && endpointPort(c.store.endpoint)).toBe(19000);
    expect(endpointPort(c.queue.endpoint)).toBe(19324);
    expect(endpointPort("http://localhost")).toBe(80);
    expect(endpointPort("https://s3.example.com")).toBe(443);
    expect(isLocalEndpoint("http://[::1]:9000")).toBe(true);
    expect(isLocalEndpoint("http://127.0.0.1:9324")).toBe(true);
    expect(isLocalEndpoint("https://s3.example.com")).toBe(false);
  });

  it("partial config keeps other defaults", () => {
    const c = ConfigSchema.parse({ ports: { postgres: 15432 } });
    expect(c.ports.postgres).toBe(15432);
    expect(c.ports.otlp_http).toBe(4318);
  });
});

describe("index, API and MCP examples", () => {
  it.each([
    ["session-summary.json", SessionSummarySchema],
    ["session-detail.json", SessionDetailSchema],
    ["session-view.json", SessionViewSchema],
    ["spend-rollup.json", SpendRollupSchema],
    ["checkpoint.json", CheckpointSchema],
    ["storage-snapshot.json", StorageSnapshotSchema],
    ["overview.json", OverviewSchema],
  ] as const)("%s validates", (file, schema) => {
    const r = schema.safeParse(example(file));
    expect(r.error?.issues ?? []).toEqual([]);
  });

  it("overview example rows use ports no other registry example worktree holds", () => {
    const overview = OverviewSchema.parse(example("overview.json"));
    const registry = RegistrySchema.parse(example("registry.json"));
    for (const row of overview.worktrees) {
      for (const other of registry.worktrees) {
        if (other.id === row.id || other.port_base === null) continue;
        const block = blockPorts(DEFAULT_PORT_RANGE, other.port_base);
        for (const svc of row.services) expect(block, `${row.id} ${svc.name} ${svc.port} vs ${other.id}`).not.toContain(svc.port);
      }
    }
  });

  it("MCP example inputs validate", () => {
    const inputs = example("mcp-inputs.json") as Record<keyof typeof MCP_TOOLS, unknown[]>;
    for (const [tool, list] of Object.entries(inputs) as [keyof typeof MCP_TOOLS, unknown[]][]) {
      for (const i of list) expect(MCP_TOOLS[tool].input.safeParse(i).success, `${tool} ${JSON.stringify(i)}`).toBe(true);
    }
  });

  it("`repo` on telemetry_list, token_spend and agent_insights is one name or a non-empty list of names", () => {
    const inputs = [
      [MCP_TOOLS.telemetry_list.input, { kind: "agent" }],
      [MCP_TOOLS.token_spend.input, {}],
      [MCP_TOOLS.agent_insights.input, {}],
    ] as const;
    for (const [schema, base] of inputs) {
      expect(schema.safeParse({ ...base, repo: "alpha" }).data?.repo).toBe("alpha");
      expect(schema.safeParse({ ...base, repo: ["alpha", "beta"] }).data?.repo).toEqual(["alpha", "beta"]);
      expect(schema.safeParse({ ...base, repo: [] }).success).toBe(false);
      expect(schema.safeParse({ ...base, repo: 3 }).success).toBe(false);
    }
    expect(MCP_TOOLS.telemetry_list.input.safeParse({ kind: "app", repo: ["alpha"] }).success).toBe(false);
  });

  it("repoMatches: no filter matches any repo; a name or list matches exactly its members; a null repo never matches a filter", async () => {
    const name = fc.constantFrom("alpha", "beta", "gamma");
    await fc.assert(
      fc.property(fc.option(name, { nil: null }), fc.oneof(name, fc.array(name, { minLength: 1, maxLength: 3 })), (repo, filter) => {
        expect(repoMatches(undefined, repo)).toBe(true);
        const names: readonly string[] = typeof filter === "string" ? [filter] : filter;
        expect(repoMatches(filter, repo)).toBe(repo !== null && names.includes(repo));
      }),
    );
  });

  it("telemetry_search needs a query or attributes", () => {
    expect(MCP_TOOLS.telemetry_search.input.safeParse({ kind: "app" }).success).toBe(false);
  });
});

describe("fixtures", () => {
  it("app fixture canonical lines satisfy the canonical contract", () => {
    const records = loadFixture("app", "logs").flatMap((d) => [...flattenLogs(LogsDataSchema.parse(d))]);
    expect(records).toHaveLength(2);
    for (const r of records) {
      expect(CanonicalAttributesSchema.safeParse(r.attributes).error?.issues ?? []).toEqual([]);
      expect(r.resource["devstation.worktree"]).toBe(FIXTURE_WORKTREE);
      expect(r.record.traceId).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("every agent fixture resource is tagged with the fixture worktree", () => {
    for (const source of ["claude-code", "codex"] as const) {
      const tags = loadFixture(source, "logs").flatMap((d) => [...flattenLogs(LogsDataSchema.parse(d))].map((r) => r.resource["devstation.worktree"]));
      expect(new Set(tags)).toEqual(new Set([FIXTURE_WORKTREE]));
    }
  });

  it("simulated collector objects land under the contract layout", () => {
    const objs = fixtureObjects({ at: new Date("2026-12-18T04:30:00Z") });
    const parsed = objs.map((o) => parseRawKey(o.key));
    expect(parsed.every((p) => p !== null)).toBe(true);
    const prefixes = new Set(objs.map((o) => o.key.split("/").slice(0, 4).join("/")));
    expect(prefixes).toContain("app/fixture-main-e205/api/logs");
    expect(prefixes).toContain("agent/claude-code/logs/2026");
    expect(prefixes).toContain("agent/codex/traces/2026");
    expect(objs.find((o) => o.key.startsWith("app/"))?.key).toMatch(/\/2026\/12\/18\/04\/[^/]+\.json\.gz$/);
  });

  it("can retag app fixtures for a second worktree or no worktree", () => {
    const keys = fixtureObjects({ sources: ["app"], appWorktree: "fixture-other-0000" }).map((o) => o.key);
    expect(keys.every((k) => k.startsWith("app/fixture-other-0000/api/"))).toBe(true);
    const none = fixtureObjects({ sources: ["app"], appWorktree: null }).map((o) => o.key);
    expect(none.every((k) => k.startsWith("app/_unassigned/api/"))).toBe(true);
  });
});

describe("generated JSON Schemas", () => {
  it("are up to date with the zod sources (run `pnpm schemas`)", () => {
    for (const [file, schema] of Object.entries(buildSchemas())) {
      expect(fs.readFileSync(path.join(root, "schemas", file), "utf8"), file).toBe(render(schema));
    }
  });
});

describe("queue isolation contract (SQS / ElasticMQ, reference: bookbuilder ADR 0007)", async () => {
  const c = await import("../src/index.ts");
  const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,6}$/);

  it("names a worktree's queues under its namespace with a separator ids never contain", () => {
    expect(c.queueNamespace("acme-feat-billing-eeda")).toBe("acme-feat-billing-eeda");
    expect(c.queueName("acme-feat-billing-eeda", "photo-jobs")).toBe("acme-feat-billing-eeda_photo-jobs");
    expect(c.queueNamePrefix("acme-feat-billing-eeda")).toBe("acme-feat-billing-eeda_");
  });

  it("one worktree's prefix never matches another worktree's queue names", async () => {
    await fc.assert(
      fc.property(segment, fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), fc.string(), fc.string(), (repo, b1, b2, p1, p2) => {
        const a = c.worktreeId(repo, b1, `/w/${p1}`);
        const b = c.worktreeId(repo, b2, `/w/${p2}`);
        fc.pre(a !== b);
        const name = c.queueName(c.queueNamespace(b), "photo-jobs-dead");
        expect(name.startsWith(c.queueNamePrefix(c.queueNamespace(a)))).toBe(false);
      }),
    );
  });

  it("queue names fit SQS rules (80 chars, [A-Za-z0-9_-]) for local names up to 31 chars", async () => {
    await fc.assert(
      fc.property(segment, fc.string({ maxLength: 60 }), fc.stringMatching(/^[a-z0-9-]{1,31}$/), (repo, branch, local) => {
        const name = c.queueName(c.queueNamespace(c.worktreeId(repo, branch, "/w")), local);
        expect(name.length).toBeLessThanOrEqual(80);
        expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
      }),
    );
    expect(() => c.queueName("acme-main-e899", "x".repeat(32))).toThrow();
    expect(() => c.queueName("acme-main-e899", "bad_name")).toThrow();
  });

  it("the manifest declares the queue backend; absent means the queue lives in Postgres", () => {
    const base = JSON.parse(fs.readFileSync(path.join(root, "examples/manifest.json"), "utf8")) as Record<string, unknown>;
    expect(c.ManifestSchema.parse({ ...base, queue: "sqs" }).queue).toBe("sqs");
    expect(c.ManifestSchema.parse({ ...base, queue: "postgres" }).queue).toBe("postgres");
    expect(c.ManifestSchema.parse(base).queue).toBeUndefined();
    expect(c.ManifestSchema.safeParse({ ...base, queue: "redis" }).success).toBe(false);
  });

  it("the env file carries the namespace and the SQS endpoint together, after the OTEL variables", () => {
    const text = c.renderEnvFile({
      worktree: "acme-feat-billing-eeda",
      repo: "acme",
      services: ["api", "worker"],
      portBase: 41010,
      databaseUrl: "postgres://devstation:devstation@localhost:5432/wt_acme_feat_billing_eeda",
      otlpEndpoint: "http://localhost:4318",
      queueNamespace: "acme-feat-billing-eeda",
      queueEndpoint: "http://localhost:9324",
    });
    const lines = text.trimEnd().split("\n");
    expect(lines.slice(-2)).toEqual([
      "DEVSTATION_QUEUE_NAMESPACE=acme-feat-billing-eeda",
      "DEVSTATION_QUEUE_ENDPOINT=http://localhost:9324",
    ]);
    const vars = c.parseEnvFile(text);
    expect(c.EnvFileSchema.safeParse(vars).success).toBe(true);
    const withoutEndpoint = Object.fromEntries(Object.entries(vars).filter(([k]) => k !== "DEVSTATION_QUEUE_ENDPOINT"));
    expect(c.EnvFileSchema.safeParse(withoutEndpoint).success).toBe(false);
    expect(() => c.renderEnvFile({ worktree: "a-main-0000", repo: "a", services: ["api"], portBase: 41000, databaseUrl: "postgres://u:p@h:1/d", otlpEndpoint: "http://localhost:4318", queueNamespace: "a-main-0000" })).toThrow();
  });

  it("config defaults the shared ElasticMQ to the canonical port, and the image is pinned", () => {
    const cfg = c.ConfigSchema.parse({});
    expect(cfg.queue).toEqual({ endpoint: "http://localhost:9324", region: "us-east-1", access_key_id: "local", secret_access_key: "local" });
    expect(c.IMAGES.elasticmq).toBe("softwaremill/elasticmq-native:1.6.15");
  });
});

describe("orphan queues are reported, never deleted (shared broker may hold other projects' queues)", async () => {
  const c = await import("../src/index.ts");
  it("defaults to none and accepts named queues with their namespace", () => {
    const base = { databases: [], build_databases: [], port_blocks: [], prefixes: [] };
    expect(c.OrphansSchema.parse(base).queues).toEqual([]);
    const q = { name: "acme-feat-old-1234_photo-jobs", namespace: "acme-feat-old-1234" };
    expect(c.OrphansSchema.parse({ ...base, queues: [q] }).queues).toEqual([q]);
  });
});
