import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CanonicalAttributesSchema,
  EnvFileSchema,
  LogsDataSchema,
  TracesDataSchema,
  flattenLogs,
  flattenSpans,
  parseEnvFile,
} from "@devstation/contracts";

const appSrc = path.join(import.meta.dirname, "..", "src");

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => {
        resolve(typeof a === "object" && a !== null ? a.port : 0);
      });
    });
  });
}

/** Env for children: no inherited OTel or trace context from the shell running the tests. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("OTEL_") && k !== "TRACEPARENT" && !k.startsWith("PORT_") && k !== "DATABASE_URL") env[k] = v;
  }
  return { ...env, ...extra };
}

interface Started {
  child: ChildProcess;
  dir: string;
  port: number;
  output: () => string;
}

const children: ChildProcess[] = [];
const dirs: string[] = [];
const tmpDir = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-fixture-boot-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill("SIGKILL");
});
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

async function startApi(otlp: string, extraEnv: Record<string, string> = {}): Promise<Started> {
  const dir = tmpDir();
  const port = await freePort();
  const worker = await freePort();
  const text = fs
    .readFileSync(path.join(import.meta.dirname, "hand-written.env"), "utf8")
    .replaceAll("{{PORT_API}}", String(port))
    .replaceAll("{{PORT_WORKER}}", String(worker))
    .replaceAll("{{OTLP}}", otlp);
  fs.writeFileSync(path.join(dir, ".env.devstation"), text);
  let out = "";
  const child = spawn(process.execPath, [path.join(appSrc, "api.ts")], { cwd: dir, env: cleanEnv(extraEnv) });
  children.push(child);
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (out += d.toString()));
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) break;
    } catch {
      // not up yet
    }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`api did not start: ${out}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, dir, port, output: () => out };
}

function stop(c: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    c.once("exit", (code) => {
      resolve(code);
    });
    c.kill("SIGTERM");
  });
}

/** Minimal OTLP/HTTP JSON sink. */
async function otlpSink(): Promise<{ url: string; logs: unknown[]; traces: unknown[]; close: () => Promise<void> }> {
  const logs: unknown[] = [];
  const traces: unknown[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const json: unknown = JSON.parse(body);
      if (req.url === "/v1/logs") logs.push(json);
      if (req.url === "/v1/traces") traces.push(json);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => {
    r();
  }));
  const a = server.address();
  const port = typeof a === "object" && a !== null ? a.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    logs,
    traces,
    close: () => new Promise((r) => server.close(() => {
      r();
    })),
  };
}

/** The startup /healthz poll is a request too, with its own canonical line. */
const isProbe = (name: unknown): boolean => name === "/healthz" || name === "GET /healthz";

describe("M0: fixture app boots from a hand-written env file", () => {
  it("the hand-written file is a valid env file", () => {
    const text = fs.readFileSync(path.join(import.meta.dirname, "hand-written.env"), "utf8").replaceAll(/\{\{PORT_\w+\}\}/g, "41990").replace("{{OTLP}}", "http://localhost:4318");
    expect(EnvFileSchema.safeParse(parseEnvFile(text)).success).toBe(true);
  });

  it("listens on 127.0.0.1 at PORT_API and reports its worktree", async () => {
    const sink = await otlpSink();
    const app = await startApi(sink.url);
    const res = await fetch(`http://127.0.0.1:${app.port}/healthz`);
    expect(await res.json()).toEqual({ ok: true, service: "api", worktree: "fixture-handwritten-0001", port: app.port });
    expect(await stop(app.child)).toBe(0);
    await sink.close();
  });

  it("fails fast with a clear message when PORT_API is missing", async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, ".env.devstation"), "DATABASE_URL=postgres://x@localhost/db\n");
    const child = spawn(process.execPath, [path.join(appSrc, "api.ts")], { cwd: dir, env: cleanEnv() });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise((r) => child.once("exit", r));
    expect(code).toBe(78);
    expect(err).toMatch(/missing PORT_API/);
  });

  it("exports one canonical line per request, on success and on error, joined to the request span", async () => {
    const sink = await otlpSink();
    const app = await startApi(sink.url);
    await fetch(`http://127.0.0.1:${app.port}/hello`);
    await fetch(`http://127.0.0.1:${app.port}/fail`);
    expect(await stop(app.child)).toBe(0);
    const logs = sink.logs.flatMap((d) => [...flattenLogs(LogsDataSchema.parse(d))]).filter((l) => !isProbe(l.attributes["unit.name"]));
    const spans = sink.traces.flatMap((d) => [...flattenSpans(TracesDataSchema.parse(d))]).filter((s) => !isProbe(s.span.name));
    expect(logs.map((l) => l.attributes["unit.name"]).toSorted()).toEqual(["/fail", "/hello"]);
    expect(spans).toHaveLength(2);
    for (const l of logs) {
      expect(CanonicalAttributesSchema.safeParse(l.attributes).error?.issues ?? []).toEqual([]);
      expect(l.resource).toMatchObject({ "service.name": "api", "devstation.worktree": "fixture-handwritten-0001", "devstation.repo": "fixture" });
      expect(spans.map((s) => s.span.traceId)).toContain(l.record.traceId);
    }
    const fail = logs.find((l) => l.attributes["unit.name"] === "/fail");
    expect(fail?.attributes).toMatchObject({ outcome: "error", "error.type": "FixtureFailure", "http.response.status_code": 500 });
    await sink.close();
  });

  it("joins the caller's trace when TRACEPARENT is set", async () => {
    const sink = await otlpSink();
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const app = await startApi(sink.url, { TRACEPARENT: `00-${traceId}-00f067aa0ba902b7-01` });
    await fetch(`http://127.0.0.1:${app.port}/hello`);
    await stop(app.child);
    const spans = sink.traces.flatMap((d) => [...flattenSpans(TracesDataSchema.parse(d))]);
    const hello = spans.find((s) => s.span.name === "GET /hello");
    expect(hello?.span.traceId).toBe(traceId);
    expect(hello?.span.parentSpanId).toBe("00f067aa0ba902b7");
    await sink.close();
  });
});
