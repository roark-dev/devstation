import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { Exec, ExecResult } from "../src/docker.ts";
import { COLIMA_LOGIN_COMMAND, colimaLoginAction, colimaLoginState, ensureColimaAtLogin, type ColimaLogin } from "../src/login.ts";

const info = (registered: boolean): ExecResult => ({
  code: 0,
  stdout: JSON.stringify([{ name: "colima", service_name: "sh.brew.colima", registered, file: registered ? "/h/Library/LaunchAgents/sh.brew.colima.plist" : null, running: false }]),
  stderr: "",
});

/** A fake brew: answers `services info` with `infoResult`, records every call. */
function brew(infoResult: ExecResult, startResult: ExecResult = { code: 0, stdout: "", stderr: "" }): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    return Promise.resolve(args[1] === "info" ? infoResult : startResult);
  };
  return { exec, calls };
}

describe("colimaLoginState", () => {
  it("reads registered / unregistered from brew services info", async () => {
    expect(await colimaLoginState(brew(info(true)).exec)).toEqual({ state: "registered", file: "/h/Library/LaunchAgents/sh.brew.colima.plist" });
    expect(await colimaLoginState(brew(info(false)).exec)).toEqual({ state: "unregistered" });
  });

  it("tells a missing brew (127) from a missing colima formula", async () => {
    expect(await colimaLoginState(brew({ code: 127, stdout: "", stderr: "spawn brew ENOENT" }).exec)).toEqual({ state: "no-brew" });
    expect(await colimaLoginState(brew({ code: 1, stdout: "", stderr: "Error: No available formula with the name \"colima\"." }).exec)).toMatchObject({ state: "no-colima" });
    expect(await colimaLoginState(brew({ code: 0, stdout: "not json", stderr: "" }).exec)).toMatchObject({ state: "no-colima" });
    expect(await colimaLoginState(brew({ code: 0, stdout: "[]", stderr: "" }).exec)).toMatchObject({ state: "no-colima" });
  });
});

const anyState: fc.Arbitrary<ColimaLogin> = fc.oneof(
  fc.record({ state: fc.constant("registered" as const), file: fc.option(fc.string(), { nil: null }) }),
  fc.constant({ state: "unregistered" as const }),
  fc.record({ state: fc.constant("no-colima" as const), detail: fc.string() }),
  fc.constant({ state: "no-brew" as const }),
);

describe("colimaLoginAction", () => {
  it("runs a command only when colima is installed but not registered, and then only brew services start colima", async () => {
    await fc.assert(
      fc.property(anyState, (s) => {
        const a = colimaLoginAction(s);
        expect(a.command !== null).toBe(s.state === "unregistered");
        if (a.command !== null) expect(a.command).toEqual([...COLIMA_LOGIN_COMMAND]);
        expect(a.detail.length).toBeGreaterThan(0);
      }),
    );
  });
});

describe("ensureColimaAtLogin", () => {
  it("registers colima when it is not yet a login item", async () => {
    const b = brew(info(false));
    const r = await ensureColimaAtLogin(b.exec, false);
    expect(r.action).toBe("registering");
    expect(b.calls).toEqual([
      ["brew", "services", "info", "colima", "--json"],
      ["brew", "services", "start", "colima"],
    ]);
  });

  it("is a no-op when already registered, and a dry run only reads", async () => {
    const registered = brew(info(true));
    expect((await ensureColimaAtLogin(registered.exec, false)).action).toBe("registered");
    expect(registered.calls).toHaveLength(1);
    const dry = brew(info(false));
    expect((await ensureColimaAtLogin(dry.exec, true)).command).toEqual([...COLIMA_LOGIN_COMMAND]);
    expect(dry.calls).toEqual([["brew", "services", "info", "colima", "--json"]]);
  });

  it("reports a failed brew services start", async () => {
    await expect(ensureColimaAtLogin(brew(info(false), { code: 1, stdout: "", stderr: "Bootstrap failed: 5" }).exec, false)).rejects.toThrow(/Bootstrap failed/);
  });
});
