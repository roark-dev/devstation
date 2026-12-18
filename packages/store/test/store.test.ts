import { describe, expect, it } from "vitest";
import { defaultConfig } from "@devstation/contracts";
import { MemoryStore, S3Store, makeS3Client } from "../src/index.ts";

describe("MemoryStore", () => {
  it("lists lexicographically with StartAfter and limit", async () => {
    const s = new MemoryStore();
    for (const k of ["a/3", "a/1", "b/1", "a/2"]) await s.put(k, k);
    expect((await s.list("a/")).map((o) => o.key)).toEqual(["a/1", "a/2", "a/3"]);
    expect((await s.list("a/", { startAfter: "a/1" })).map((o) => o.key)).toEqual(["a/2", "a/3"]);
    expect((await s.list("a/", { limit: 1 })).map((o) => o.key)).toEqual(["a/1"]);
  });

  it("deletes a prefix and refuses a prefix without a trailing slash", async () => {
    const s = new MemoryStore();
    await s.put("app/wt1/api/logs/x", "1");
    await s.put("app/wt10/api/logs/x", "1");
    await expect(s.deletePrefix("app/wt1")).rejects.toThrow(/trailing slash/);
    expect(await s.deletePrefix("app/wt1/")).toBe(1);
    expect((await s.list("app/")).map((o) => o.key)).toEqual(["app/wt10/api/logs/x"]);
  });

  it("stores lifecycle rules", async () => {
    const s = new MemoryStore();
    await s.putLifecycle([{ id: "agent", prefix: "agent/", expiration_days: 365 }]);
    expect(await s.getLifecycle()).toEqual([{ id: "agent", prefix: "agent/", expiration_days: 365 }]);
  });
});

describe("S3Store configuration", () => {
  it("uses the configured endpoint with path-style addressing", async () => {
    const c = makeS3Client(defaultConfig().store);
    const ep = await c.config.endpoint?.();
    expect(ep?.hostname).toBe("localhost");
    expect(ep?.port).toBe(9000);
    expect(c.config.forcePathStyle).toBe(true);
  });

  it("with endpoint null falls back to the SDK's default resolution (AWS S3)", () => {
    const c = makeS3Client({ ...defaultConfig().store, endpoint: null });
    expect(c.config.endpoint).toBeUndefined();
    expect(new S3Store({ ...defaultConfig().store, endpoint: null }, c).bucket).toBe("devstation-telemetry");
  });
});
