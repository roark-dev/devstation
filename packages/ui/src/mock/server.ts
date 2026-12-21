/**
 * HTTP front for the mock daemon: the contract routes under /api, the SSE stream at
 * /api/events, the built UI at / with the SPA fallback (as the daemon serves it), and a
 * small /__mock control surface for manual runs. Binds 127.0.0.1 only.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { EVENTS_PATH, type ServerEvent, type ServiceCheck } from "@devstation/contracts";
import { createMock, MOCK_VERSION, type Mock, type MockOptions } from "./data.ts";

export const HOST = "127.0.0.1";

/** True when nothing accepts connections on the port. Checked before binding a fixed port. */
export function isPortFree(port: number, host = HOST): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    sock.once("connect", () => {
      sock.destroy();
      resolve(false);
    });
    sock.once("error", () => {
      resolve(true);
    });
  });
}

export interface MockServerOptions extends MockOptions {
  /** 0 (default) picks a free ephemeral port. A fixed port is checked first and refused if taken. */
  port?: number;
  /** Directory with the built UI; null serves a placeholder page. */
  uiDir?: string | null;
  mock?: Mock;
}

export interface MockServer {
  url: string;
  port: number;
  mock: Mock;
  /** Open /api/events connections. */
  streams(): number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function serveUi(uiDir: string | null, pathname: string, res: http.ServerResponse): void {
  if (uiDir === null || !fs.existsSync(path.join(uiDir, "index.html"))) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>devstation mock</title><p>The web UI is not built. Run <code>pnpm --filter @devstation/ui build</code>.</p>");
    return;
  }
  let rel: string;
  try {
    rel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  } catch {
    rel = "/";
  }
  let file = path.join(uiDir, rel);
  if (!file.startsWith(uiDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(uiDir, "index.html");
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function control(mock: Mock, pathname: string, text: string, res: http.ServerResponse): Promise<void> {
  const b = (text.trim() === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
  if (pathname === "/__mock/health") {
    const name = (typeof b.name === "string" ? b.name : "collector") as ServiceCheck["name"];
    const ok = b.ok === true;
    const detail = typeof b.detail === "string" ? b.detail : "connection refused";
    if (b.silent === true) mock.setHealthSilently(name, ok, detail);
    else mock.setHealth(name, ok, detail);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (pathname === "/__mock/notify-flagged") {
    sendJson(res, 200, mock.notifyFlagged(typeof b.id === "string" ? b.id : "fixture-feat-x-1a2b"));
    return;
  }
  await Promise.resolve();
  sendJson(res, 404, { error: { code: "not_found", message: `no mock control ${pathname}` } });
}

export async function startMockServer(opts: MockServerOptions = {}): Promise<MockServer> {
  const port = opts.port ?? 0;
  if (port !== 0 && !(await isPortFree(port))) throw new Error(`port ${port} on ${HOST} is in use; pick another or use 0`);
  const mock = opts.mock ?? (await createMock(opts));
  const uiDir = opts.uiDir ?? null;
  let open = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    const method = req.method ?? "GET";

    if (url.pathname === EVENTS_PATH && method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const write = (e: ServerEvent): void => {
        res.write(`data: ${JSON.stringify(e)}\n\n`);
      };
      write({ type: "hello", at: new Date().toISOString(), version: MOCK_VERSION });
      open++;
      const off = mock.subscribe(write);
      req.on("close", () => {
        open--;
        off();
      });
      return;
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/__mock/")) {
      void (async () => {
        try {
          const text = method === "POST" || method === "PATCH" ? await readBody(req) : "";
          if (url.pathname.startsWith("/__mock/")) {
            await control(mock, url.pathname, text, res);
            return;
          }
          const r = await mock.handle(method, url.pathname, text);
          sendJson(res, r.status, r.body);
        } catch (err) {
          sendJson(res, 500, { error: { code: "internal", message: err instanceof Error ? err.message : String(err) } });
        }
      })();
      return;
    }

    serveUi(uiDir, url.pathname, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  const actual = typeof addr === "object" && addr !== null ? addr.port : port;

  return {
    url: `http://${HOST}:${actual}`,
    port: actual,
    mock,
    streams: () => open,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
