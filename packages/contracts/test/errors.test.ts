import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { errorFields, errorMessage } from "../src/errors.ts";

/** What Node's fetch/http raise when `localhost` resolves to ::1 and 127.0.0.1 and both refuse. */
function refusedOnBothFamilies(port: number): AggregateError {
  const errs = ["::1", "127.0.0.1"].map((h) => Object.assign(new Error(`connect ECONNREFUSED ${h}:${port}`), { code: "ECONNREFUSED" }));
  return Object.assign(new AggregateError(errs), { code: "ECONNREFUSED" });
}

describe("errorMessage / errorFields", () => {
  it("names the cause of an AggregateError with an empty message (store unreachable)", () => {
    const f = errorFields(refusedOnBothFamilies(9000));
    expect(f.error).toBe("ECONNREFUSED: connect ECONNREFUSED ::1:9000; connect ECONNREFUSED 127.0.0.1:9000");
    expect(f.error_name).toBe("AggregateError");
  });

  it("describes an AWS SDK-style error with an empty message by name and HTTP status", () => {
    const err = Object.assign(new Error(""), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
    expect(errorFields(err)).toMatchObject({ error: "NotFound (HTTP 404)", error_name: "NotFound" });
  });

  it("keeps a plain message and reports the cause chain separately", () => {
    const err = new Error("could not create bucket b", { cause: refusedOnBothFamilies(9000) });
    expect(errorFields(err)).toEqual({
      error: "could not create bucket b",
      error_name: "Error",
      error_cause: "AggregateError: ECONNREFUSED: connect ECONNREFUSED ::1:9000; connect ECONNREFUSED 127.0.0.1:9000",
    });
  });

  it("describes non-Error rejections", () => {
    expect(errorFields("boom")).toEqual({ error: "boom", error_name: "string" });
    expect(errorFields(undefined)).toEqual({ error: "non-Error rejection: undefined", error_name: "undefined" });
    expect(errorFields("")).toEqual({ error: 'non-Error rejection: ""', error_name: "string" });
    expect(errorFields({ code: 7 })).toEqual({ error: 'non-Error rejection: {"code":7}', error_name: "object" });
    expect(errorFields(null).error).toBe("non-Error rejection: null");
  });

  it("survives a cause cycle", () => {
    const a = new Error("");
    const b = new Error("", { cause: a });
    Object.assign(a, { cause: b });
    expect(errorMessage(a)).not.toBe("");
  });

  it("property: the message and name are never empty, and the message is bounded", async () => {
    const thrown = fc.oneof(
      fc.anything(),
      fc.string().map((m) => new Error(m)),
      fc.tuple(fc.string(), fc.string()).map(([m, n]) => Object.assign(new Error(m), { name: n })),
      fc.array(fc.string()).map((ms) => new AggregateError(ms.map((m) => new Error(m)), "")),
      fc.tuple(fc.string(), fc.anything()).map(([m, cause]) => new Error(m, { cause })),
    );
    await fc.assert(
      fc.property(thrown, (err) => {
        const f = errorFields(err);
        expect(f.error.trim()).not.toBe("");
        expect(f.error.length).toBeLessThanOrEqual(1_000);
        expect(f.error_name).not.toBe("");
        expect(f.error_cause === undefined || f.error_cause.trim() !== "").toBe(true);
      }),
    );
  });
});
