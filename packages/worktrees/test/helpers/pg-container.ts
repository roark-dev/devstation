/**
 * A throwaway Postgres for integration tests: pinned image, unique container and named volume,
 * published on a free 127.0.0.1 port (never 5432), removed by `stop()`. Nothing here touches a
 * container or volume it did not create.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { promisify } from "node:util";
import pg from "pg";
import { IMAGES } from "@devstation/contracts";
import { netProbe } from "../../src/ports.ts";

const run = promisify(execFile);

export const PG_USER = "devstation";
export const PG_PASSWORD = "devstation";

export interface PgContainer {
  name: string;
  volume: string;
  port: number;
  query<R extends pg.QueryResultRow>(database: string, sql: string, params?: unknown[]): Promise<R[]>;
  databases(): Promise<{ datname: string; datistemplate: boolean; datallowconn: boolean }[]>;
  stop(): Promise<void>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => {
        if (a === null || typeof a === "string") reject(new Error("no port"));
        else resolve(a.port);
      });
    });
  });
}

async function connectable(port: number): Promise<boolean> {
  const c = new pg.Client({ host: "127.0.0.1", port, user: PG_USER, password: PG_PASSWORD, database: "postgres", connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => undefined);
  }
}

export async function startPostgres(): Promise<PgContainer> {
  let port = await freePort();
  while (port === 5432 || !(await netProbe.isFree(port))) port = await freePort();
  const id = `${process.pid}-${randomBytes(3).toString("hex")}`;
  const name = `devstation-wt-test-${id}`;
  const volume = `devstation-wt-test-${id}`;
  await run("docker", ["volume", "create", "--label", "devstation-test=worktrees", volume]);
  try {
    await run("docker", [
      "run", "-d", "--name", name, "--label", "devstation-test=worktrees",
      "-e", `POSTGRES_USER=${PG_USER}`, "-e", `POSTGRES_PASSWORD=${PG_PASSWORD}`,
      "-p", `127.0.0.1:${port}:5432`,
      "-v", `${volume}:/var/lib/postgresql`,
      IMAGES.postgres,
    ]);
  } catch (err) {
    await run("docker", ["rm", "-f", name]).catch(() => undefined);
    await run("docker", ["volume", "rm", volume]).catch(() => undefined);
    throw err;
  }

  const stop = async (): Promise<void> => {
    await run("docker", ["rm", "-f", "-v", name]).catch(() => undefined);
    await run("docker", ["volume", "rm", volume]).catch(() => undefined);
  };

  const deadline = Date.now() + 90_000;
  let ok = 0;
  while (ok < 2) {
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`postgres container ${name} did not become ready`);
    }
    ok = (await connectable(port)) ? ok + 1 : 0;
    await new Promise((r) => setTimeout(r, 500));
  }

  const query = async <R extends pg.QueryResultRow>(database: string, sql: string, params: unknown[] = []): Promise<R[]> => {
    const c = new pg.Client({ host: "127.0.0.1", port, user: PG_USER, password: PG_PASSWORD, database });
    await c.connect();
    try {
      return (await c.query<R>(sql, params)).rows;
    } finally {
      await c.end();
    }
  };
  return {
    name,
    volume,
    port,
    query,
    databases: () => query("postgres", "SELECT datname, datistemplate, datallowconn FROM pg_database ORDER BY datname"),
    stop,
  };
}
