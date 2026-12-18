/**
 * Fixture worker. Claims jobs from the Postgres `jobs` table (SKIP LOCKED), continues the
 * enqueuing request's trace, and emits one canonical line per job. Listens on
 * 127.0.0.1:PORT_WORKER for /healthz so its port shows as listening.
 */
import http from "node:http";
import os from "node:os";
import { UnitContext } from "./canonical.ts";
import { lit, query } from "./db.ts";
import { loadConfigOrExit } from "./env.ts";
import { SPAN_KIND, Telemetry, errorText, parseTraceparent } from "./otel.ts";

function main(): void {
  const cfg = loadConfigOrExit("worker");
  const telemetry = new Telemetry(cfg);
  const workerName = `${cfg.worktree ?? "local"}@${os.hostname()}:${process.pid}`;
  const state = { stopping: false };

  const claim = `UPDATE jobs SET status = 'running', worker = ${lit(workerName)}
    WHERE id = (SELECT id FROM jobs WHERE status = 'queued' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING id, name, coalesce(traceparent, '')`;

  async function tick(): Promise<boolean> {
    const rows = await query(cfg.databaseUrl, claim);
    const row = rows[0];
    if (!row) return false;
    const [id, name, tp] = row;
    const span = telemetry.startSpan(`job ${name ?? ""}`, parseTraceparent(tp), SPAN_KIND.consumer, { "job.id": Number(id) });
    const unit = new UnitContext(telemetry, cfg, span, "job", name ?? "unknown");
    unit.set("job.id", Number(id));
    let error: unknown;
    try {
      if (name === "fail") throw new Error("fixture job failure requested");
      await query(cfg.databaseUrl, `UPDATE jobs SET status = 'done', finished_at = now() WHERE id = ${Number(id)}`, unit);
    } catch (err) {
      error = err;
      await query(cfg.databaseUrl, `UPDATE jobs SET status = 'failed', finished_at = now() WHERE id = ${Number(id)}`, unit).catch(() => undefined);
    } finally {
      unit.emit(error);
      span.end(error === undefined ? undefined : { error: errorText(error) });
    }
    return true;
  }

  async function loop(): Promise<void> {
    while (!state.stopping) {
      let worked = false;
      try {
        worked = await tick();
      } catch (err) {
        process.stderr.write(`fixture worker: ${errorText(err)}\n`);
      }
      if (!worked) await new Promise((r) => setTimeout(r, 500));
    }
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "worker", worktree: cfg.worktree, port: cfg.port }));
  });
  server.listen(cfg.port, "127.0.0.1", () => {
    process.stdout.write(`fixture worker listening on 127.0.0.1:${cfg.port} worktree=${cfg.worktree ?? "-"}\n`);
  });
  void loop();

  const stop = (): void => {
    state.stopping = true;
    server.close();
    void telemetry.shutdown().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main();
