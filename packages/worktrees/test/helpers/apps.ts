/** Runs fixture-app processes inside worktrees, and a local OTLP sink so nothing leaves the test. */
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { freePort } from "./pg-container.ts";

export interface Sink {
  port: number;
  received: number;
  close(): Promise<void>;
}

export async function otlpSink(): Promise<Sink> {
  const port = await freePort();
  const sink: Sink = {
    port,
    received: 0,
    close: () => new Promise((r) => server.close(() => { r(); })),
  };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      sink.received++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return sink;
}

/** Env for children: nothing inherited that the worktree's env file should decide. */
export function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(?:OTEL_|PORT_|DEVSTATION_|GIT_)/.test(k) && k !== "TRACEPARENT" && k !== "DATABASE_URL") env[k] = v;
  }
  return env;
}

const started: ChildProcess[] = [];

export function startService(cwd: string, service: "api" | "worker"): ChildProcess {
  const child = spawn(process.execPath, [`src/${service}.ts`], { cwd, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] });
  started.push(child);
  return child;
}

export async function stopAll(): Promise<void> {
  const kids = started.splice(0);
  await Promise.all(
    kids.map(
      (c) =>
        new Promise<void>((resolve) => {
          if (c.exitCode !== null || c.signalCode !== null) {
            resolve();
            return;
          }
          const t = setTimeout(() => c.kill("SIGKILL"), 5000);
          c.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
          c.kill("SIGTERM");
        }),
    ),
  );
}

export async function getJson(port: number, pathName: string, method = "GET", body?: string): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, { method, body, headers: body === undefined ? {} : { "content-type": "application/json" } });
  if (!res.ok) throw new Error(`${method} ${pathName} on ${port}: ${res.status} ${await res.text()}`);
  return res.json();
}

export async function waitFor<T>(fn: () => Promise<T>, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
}
