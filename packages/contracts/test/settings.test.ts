import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  ConfigPatchRequestSchema,
  ConfigSchema,
  ROUTES,
  SETTING_FIELDS,
  SETTING_PATHS,
  applySettings,
  defaultConfig,
  getPath,
  overridesOf,
  redactConfig,
  retentionDecreases,
  restartPending,
  type DevstationConfig,
  type SettingPath,
} from "../src/index.ts";

/** The default ports: a partial patch keeps the defaults it does not set, so generated ports avoid them. */
const DEFAULT_PORTS = new Set([4317, 4318, 4700, 5432, 9000, 9001, 9324]);

/** Seven distinct ports below the worktree range (41000–41999), one per port-like setting. */
const portSet = fc.uniqueArray(
  fc.integer({ min: 1024, max: 40_999 }).filter((p) => !DEFAULT_PORTS.has(p)),
  { minLength: 7, maxLength: 7 },
);

/** Any valid value for every editable setting. */
const validSettings = fc
  .record({
    days: fc.array(fc.integer({ min: 1, max: 3650 }), { minLength: 4, maxLength: 4 }),
    warn: fc.array(fc.double({ min: 0.01, max: 1e5, noNaN: true, noDefaultInfinity: true }), { minLength: 5, maxLength: 5 }),
    cap: fc.integer({ min: 8 * 1024, max: 10_000_000 }),
    window: fc.double({ min: 0.01, max: 365, noNaN: true, noDefaultInfinity: true }),
    notify: fc.boolean(),
    ports: portSet,
    aws: fc.boolean(),
    host: fc.constantFrom("localhost", "127.0.0.1"),
  })
  .map((r): Partial<Record<SettingPath, number | boolean | string | null>> => {
    const [p0, p1, p2, p3, p4, p5, p6] = r.ports as [number, number, number, number, number, number, number];
    const [a, i, ap, t] = r.days as [number, number, number, number];
    const [b, f, l, s, q] = r.warn as [number, number, number, number, number];
    return {
      "retention.agent_days": a,
      "retention.index_days": i,
      "retention.app_days": ap,
      "retention.tombstone_days": t,
      "warnings.bucket_gb": b,
      "warnings.free_disk_gb": f,
      "warnings.indexer_lag_minutes": l,
      "warnings.reaper_stale_hours": s,
      "warnings.silent_service_minutes": q,
      "mcp.response_cap_bytes": r.cap,
      "mcp.max_search_window_days": r.window,
      "notifications.enabled": r.notify,
      "ports.daemon": p0,
      "ports.otlp_http": p1,
      "ports.otlp_grpc": p2,
      "ports.postgres": p3,
      "ports.store_console": p4,
      "store.endpoint": r.aws ? null : `http://${r.host}:${p5}`,
      "queue.endpoint": `http://${r.host}:${p6}`,
    };
  });

/** A random subset of a valid full setting: a valid partial patch. */
const validPatch = validSettings.chain((all) =>
  fc.subarray(Object.keys(all) as SettingPath[]).map((keys) => Object.fromEntries(keys.map((k) => [k, all[k]])) as Partial<Record<SettingPath, number | boolean | string | null>>),
);

/** A config with arbitrary valid settings applied over the defaults. */
const validConfig = validPatch.map((patch) => {
  const r = applySettings(defaultConfig(), patch);
  if (!r.ok) throw new Error(`generator produced an invalid patch: ${JSON.stringify(r.errors)}`);
  return r.config;
});

const leaves = (o: unknown, prefix = ""): [string, unknown][] =>
  typeof o === "object" && o !== null && !Array.isArray(o)
    ? Object.entries(o).flatMap(([k, v]) => leaves(v, prefix === "" ? k : `${prefix}.${k}`))
    : [[prefix, o]];

describe("settings fields", () => {
  it("every editable path exists in the config, with a default, a group and live/restart", () => {
    const d = defaultConfig();
    for (const p of SETTING_PATHS) {
      expect(getPath(d, p), p).not.toBeUndefined();
      expect(SETTING_FIELDS[p].apply).toMatch(/^(live|restart)$/);
    }
    expect(SETTING_FIELDS["retention.agent_days"].apply).toBe("live");
    expect(SETTING_FIELDS["ports.daemon"].apply).toBe("restart");
    expect(SETTING_FIELDS["store.endpoint"].apply).toBe("restart");
  });

  it("notifications are off by default", () => {
    expect(defaultConfig().notifications.enabled).toBe(false);
  });

  it("credentials are not editable: a patch naming one is rejected", () => {
    expect(ConfigPatchRequestSchema.safeParse({ set: { "store.secret_access_key": "x" } }).success).toBe(false);
    expect(ConfigPatchRequestSchema.safeParse({ set: { "postgres.password": "x" } }).success).toBe(false);
    expect(ConfigPatchRequestSchema.safeParse({ set: { "retention.agent_days": 30 } }).success).toBe(true);
  });

  it("the config routes are guarded writes (origin + token) and PATCH /api/config exists", () => {
    expect(ROUTES.configPatch).toMatchObject({ method: "PATCH", path: "/api/config", guarded: true, mutates: true });
    expect(ROUTES.configPreview).toMatchObject({ method: "POST", guarded: true });
    expect(ROUTES.daemonRestart).toMatchObject({ method: "POST", guarded: true });
    expect(ROUTES.configGet).toMatchObject({ method: "GET", path: "/api/config" });
  });
});

describe("overrides-only persistence", () => {
  it("defaults have no overrides", () => {
    expect(overridesOf(defaultConfig())).toEqual({});
  });

  it("property: overrides ∘ defaults = the effective config, and no override equals its default", async () => {
    await fc.assert(
      fc.property(validConfig, (c) => {
        const o = overridesOf(c);
        expect(ConfigSchema.parse(JSON.parse(JSON.stringify(o)))).toEqual(c);
        const d = defaultConfig();
        for (const [p, v] of leaves(o)) expect(JSON.stringify(v), p).not.toBe(JSON.stringify(getPath(d, p)));
      }),
    );
  });

  it("keeps an array override whole (collector patterns)", () => {
    const c = ConfigSchema.parse({ collector: { agent_service_patterns: [{ pattern: "^claude", tool: "claude-code" }] } });
    expect(overridesOf(c)).toEqual({ collector: { agent_service_patterns: [{ pattern: "^claude", tool: "claude-code" }] } });
  });
});

describe("applySettings", () => {
  it("property: any valid partial patch yields a config holding exactly those values, other fields unchanged", async () => {
    await fc.assert(
      fc.property(validConfig, validPatch, (base, patch) => {
        const r = applySettings(base, patch);
        if (!r.ok) {
          // Only a port clash between the base and the patch may refuse a valid patch.
          expect(Object.values(r.errors).every((m) => /port/.test(m))).toBe(true);
          return;
        }
        for (const p of SETTING_PATHS) {
          const want = p in patch ? patch[p] : getPath(base, p);
          expect(getPath(r.config, p), p).toEqual(want);
        }
        expect(r.config.reaper).toEqual(base.reaper);
        expect(r.changes.map((c) => c.path).toSorted()).toEqual(SETTING_PATHS.filter((p) => JSON.stringify(getPath(base, p)) !== JSON.stringify(getPath(r.config, p))).toSorted());
      }),
    );
  });

  it("rejects invalid values with an error per field, never a config", () => {
    const r = applySettings(defaultConfig(), {
      "retention.agent_days": 0,
      "retention.app_days": 2.5,
      "warnings.bucket_gb": -1,
      "ports.daemon": 70_000,
      "notifications.enabled": "yes",
      "queue.endpoint": "not a url",
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(Object.keys(r.errors).toSorted()).toEqual(
      ["notifications.enabled", "ports.daemon", "queue.endpoint", "retention.agent_days", "retention.app_days", "warnings.bucket_gb"].toSorted(),
    );
  });

  it("property: an invalid value is always refused and reported on its field", async () => {
    const invalid = fc.oneof(
      fc.record({ path: fc.constantFrom<SettingPath>("retention.agent_days", "retention.index_days", "retention.app_days", "mcp.response_cap_bytes"), value: fc.oneof(fc.integer({ max: 0 }), fc.constant(1.5), fc.string(), fc.constant(null), fc.boolean()) }),
      fc.record({ path: fc.constantFrom<SettingPath>("warnings.bucket_gb", "warnings.free_disk_gb", "mcp.max_search_window_days"), value: fc.oneof(fc.double({ max: 0, noNaN: true }), fc.string(), fc.constant(null)) }),
      fc.record({ path: fc.constantFrom<SettingPath>("ports.daemon", "ports.postgres", "ports.otlp_http"), value: fc.oneof(fc.integer({ min: 65_536 }), fc.integer({ max: 0 }), fc.constant(80.5), fc.string()) }),
      fc.record({ path: fc.constant<SettingPath>("notifications.enabled"), value: fc.oneof(fc.string(), fc.integer(), fc.constant(null)) }),
      fc.record({ path: fc.constant<SettingPath>("queue.endpoint"), value: fc.oneof(fc.constant("::nope"), fc.constant(null), fc.integer()) }),
    );
    await fc.assert(
      fc.property(validConfig, invalid, (base, { path, value }) => {
        const r = applySettings(base, { [path]: value });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(Object.keys(r.errors)).toContain(path);
      }),
    );
  });

  it("refuses two settings on one port and a port inside the worktree range", () => {
    const d = defaultConfig();
    const clash = applySettings(d, { "ports.postgres": d.ports.daemon });
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.errors["ports.postgres"]).toMatch(/also used by ports\.daemon/);
    const queue = applySettings(d, { "queue.endpoint": `http://localhost:${d.ports.otlp_http}` });
    expect(queue.ok).toBe(false);
    if (!queue.ok) expect(queue.errors["queue.endpoint"]).toMatch(/ports\.otlp_http/);
    const range = applySettings(d, { "ports.daemon": 41_005 });
    expect(range.ok).toBe(false);
    if (!range.ok) expect(range.errors["ports.daemon"]).toMatch(/worktree port range/);
    // AWS S3 (no endpoint) has no local port to clash
    expect(applySettings(d, { "store.endpoint": null }).ok).toBe(true);
  });

  it("an empty endpoint string is not AWS S3: only null is", () => {
    expect(applySettings(defaultConfig(), { "store.endpoint": "" }).ok).toBe(false);
  });
});

describe("retention decreases and pending restarts", () => {
  it("lists the bucket retention settings that got shorter (tombstones hold no telemetry)", () => {
    const d = defaultConfig();
    const next = ConfigSchema.parse({ retention: { agent_days: 30, index_days: 400, app_days: 7, tombstone_days: 1 } });
    expect(retentionDecreases(d, next)).toEqual(["retention.agent_days", "retention.app_days"]);
    expect(retentionDecreases(next, d)).toEqual(["retention.index_days"]);
  });

  it("restart-only settings that differ between saved and running are pending", () => {
    const running = defaultConfig();
    const saved = ConfigSchema.parse({ ports: { daemon: 4710 }, retention: { agent_days: 30 } });
    expect(restartPending(running, saved)).toEqual([{ path: "ports.daemon", from: 4700, to: 4710, apply: "restart" }]);
  });
});

describe("redactConfig", () => {
  it("hides every credential and keeps everything else", () => {
    const c: DevstationConfig = defaultConfig();
    const r = redactConfig(c);
    expect(r.store.secret_access_key).toBe("••••");
    expect(r.store.access_key_id).toBe("••••");
    expect(r.queue.secret_access_key).toBe("••••");
    expect(r.postgres.password).toBe("••••");
    expect(r.store.bucket).toBe(c.store.bucket);
    expect(r.ports).toEqual(c.ports);
    expect(JSON.stringify(r)).not.toContain(c.store.secret_access_key);
  });
});
