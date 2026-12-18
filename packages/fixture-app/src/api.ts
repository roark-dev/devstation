/**
 * Fixture API service. Listens on 127.0.0.1:PORT_API (repo contract rule 6).
 *
 *   GET  /healthz   no database; reports worktree and port
 *   GET  /hello     no database
 *   GET  /fail      always 500, with error.type FixtureFailure
 *   GET  /items     reads the items table
 *   GET  /schema    columns of the items table (used by migration isolation tests)
 *   POST /jobs      enqueues a job carrying the trace context; body {"name": "..."}
 */
import http from "node:http";
import { UnitContext } from "./canonical.ts";
import { lit, query } from "./db.ts";
import { loadConfigOrExit } from "./env.ts";
import { SPAN_KIND, Telemetry, errorText, formatTraceparent, parseTraceparent } from "./otel.ts";

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string, type = "HttpError") {
    super(message);
    this.status = status;
    this.name = type;
  }
}

function main(): void {
  const cfg = loadConfigOrExit("api");
  const telemetry = new Telemetry(cfg);

  const routes: Record<string, (unit: UnitContext, req: http.IncomingMessage, body: string) => Promise<unknown>> = {
    "GET /healthz": () => Promise.resolve({ ok: true, service: "api", worktree: cfg.worktree, port: cfg.port }),
    "GET /hello": () => Promise.resolve({ hello: cfg.worktree ?? "world" }),
    "GET /fail": () => Promise.reject(new HttpError(500, "fixture failure requested", "FixtureFailure")),
    "GET /items": async (unit) => {
      const rows = await query(cfg.databaseUrl, "SELECT id, name FROM items ORDER BY id", unit);
      return rows.map(([id, name]) => ({ id: Number(id), name }));
    },
    "GET /schema": async (unit) => {
      const rows = await query(
        cfg.databaseUrl,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'items' ORDER BY ordinal_position",
        unit,
      );
      return { items: rows.map((r) => r[0]) };
    },
    "POST /jobs": async (unit, _req, body) => {
      const parsed: unknown = body === "" ? {} : JSON.parse(body);
      const name = typeof parsed === "object" && parsed !== null && "name" in parsed && typeof parsed.name === "string" ? parsed.name : "noop";
      const tp = formatTraceparent(unit.span);
      const rows = await query(
        cfg.databaseUrl,
        `INSERT INTO jobs (name, traceparent) VALUES (${lit(name)}, ${lit(tp)}) RETURNING id`,
        unit,
      );
      unit.set("job.id", Number(rows[0]?.[0]));
      return { enqueued: Number(rows[0]?.[0]), name };
    },
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const key = `${req.method ?? "GET"} ${url.pathname}`;
      const handler = routes[key];
      const parent = parseTraceparent(req.headers.traceparent as string | undefined) ?? parseTraceparent(cfg.traceparent);
      const span = telemetry.startSpan(key, parent, SPAN_KIND.server, {
        "http.request.method": req.method,
        "url.path": url.pathname,
        "http.route": handler ? url.pathname : undefined,
      });
      const unit = new UnitContext(telemetry, cfg, span, "http", handler ? url.pathname : "unmatched");
      unit.set("http.request.method", req.method);
      let status = 200;
      let error: unknown;
      const finish = (payload: unknown): void => {
        unit.set("http.response.status_code", status);
        span.attributes["http.response.status_code"] = status;
        unit.emit(error);
        span.end(error === undefined ? undefined : { error: errorText(error) });
        res.writeHead(status, { "content-type": "application/json", traceparent: formatTraceparent(span) });
        res.end(JSON.stringify(payload));
      };
      if (!handler) {
        status = 404;
        finish({ error: "not found" });
        return;
      }
      handler(unit, req, Buffer.concat(chunks).toString("utf8"))
        .then((payload) => {
          finish(payload);
        })
        .catch((err: unknown) => {
          error = err;
          status = err instanceof HttpError ? err.status : 500;
          finish({ error: errorText(err) });
        });
    });
  });

  server.listen(cfg.port, "127.0.0.1", () => {
    process.stdout.write(`fixture api listening on 127.0.0.1:${cfg.port} worktree=${cfg.worktree ?? "-"}\n`);
  });

  const stop = (): void => {
    server.close();
    void telemetry.shutdown().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main();
