import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ROUTES, matchPath } from "@devstation/contracts";
import { ApiCallError, createApiClient, fillPath, type FetchLike } from "../src/api.ts";

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function fakeFetch(status: number, body: unknown, seen: Seen[]): FetchLike {
  return (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  };
}

describe("api client", () => {
  it("fills path params so the contract matcher recovers them", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "grapheme", minLength: 1 }), (id) => {
        expect(matchPath(ROUTES.worktreeGet.path, fillPath(ROUTES.worktreeGet.path, { id }))).toEqual({ id });
      }),
    );
  });

  it("GETs, parses the response with its schema and sends no body", async () => {
    const seen: Seen[] = [];
    const api = createApiClient(fakeFetch(200, { ok: true, version: "0.1.0", started_at: "2026-12-18T04:00:00Z", pid: 1 }, seen), "http://x");
    const h = await api.call("health");
    expect(h.version).toBe("0.1.0");
    expect(seen).toEqual([{ url: "http://x/api/health", method: "GET", headers: { accept: "application/json" }, body: undefined }]);
  });

  it("POSTs JSON bodies and marks mutating calls with the ui actor", async () => {
    const seen: Seen[] = [];
    const api = createApiClient(fakeFetch(500, { error: { code: "internal", message: "boom" } }, seen), "");
    await expect(api.call("worktreeKeep", { params: { id: "a b" }, body: { hours: 24 } })).rejects.toThrow("boom");
    expect(seen[0]?.url).toBe("/api/worktrees/a%20b/keep");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers["x-devstation-actor"]).toBe("ui");
    expect(seen[0]?.body).toBe('{"hours":24}');

    const seen2: Seen[] = [];
    const api2 = createApiClient(fakeFetch(200, { kind: "agent", items: [], next_cursor: null }, seen2), "");
    const out = await api2.call("telemetryList", { body: { kind: "agent" } });
    expect(out.kind).toBe("agent");
    expect(seen2[0]?.headers["x-devstation-actor"]).toBeUndefined();
  });

  it("rejects a response that does not match the contract", async () => {
    const api = createApiClient(fakeFetch(200, { ok: false }, []), "");
    await expect(api.call("health")).rejects.toBeInstanceOf(ApiCallError);
  });

  it("carries the API error code and status", async () => {
    const api = createApiClient(fakeFetch(501, { error: { code: "not_implemented", message: "later" } }, []), "");
    const err = await api.call("overview").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiCallError);
    expect(err).toMatchObject({ status: 501, code: "not_implemented", message: "later" });
  });
});
