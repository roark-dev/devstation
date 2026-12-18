/**
 * Postgres administration for template and worktree databases (DESIGN.md "Database per worktree"),
 * over the `pg` driver on the `postgres` maintenance database. Only `wt_*` and `tpl_*` names are
 * accepted, so nothing here can create, rename or drop any other database.
 */
import pg from "pg";
import type { DevstationConfig } from "@devstation/contracts";

export interface DatabaseInfo {
  name: string;
  is_template: boolean;
  allow_connections: boolean;
}

export interface PgAdmin {
  /** Every `wt_*` and `tpl_*` database. */
  databases(): Promise<DatabaseInfo[]>;
  exists(name: string): Promise<boolean>;
  /** `CREATE DATABASE name [TEMPLATE template]`. */
  create(name: string, template: string | null): Promise<void>;
  /** `DROP DATABASE IF EXISTS name WITH (FORCE)`, clearing the template flag first. Idempotent. */
  drop(name: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** `IS_TEMPLATE true ALLOW_CONNECTIONS false`. */
  markTemplate(name: string): Promise<void>;
  size(name: string): Promise<number | null>;
}

const MANAGED = /^(?:wt|tpl)_[a-z0-9_]+$/;

export function managedIdent(name: string): string {
  if (!MANAGED.test(name) || name.length > 63) throw new Error(`refusing to touch database ${JSON.stringify(name)}: not a devstation database`);
  return `"${name}"`;
}

export interface PgConnection {
  host: string;
  port: number;
  user: string;
  password: string;
}

export function pgConnection(config: DevstationConfig): PgConnection {
  return { host: config.postgres.host, port: config.ports.postgres, user: config.postgres.user, password: config.postgres.password };
}

export class PgClientAdmin implements PgAdmin {
  private readonly conn: PgConnection;

  constructor(conn: PgConnection) {
    this.conn = conn;
  }

  private async q<R extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<R[]> {
    const client = new pg.Client({ ...this.conn, database: "postgres", connectionTimeoutMillis: 10_000 });
    await client.connect();
    try {
      return (await client.query<R>(sql, params)).rows;
    } finally {
      await client.end();
    }
  }

  async databases(): Promise<DatabaseInfo[]> {
    const rows = await this.q<{ datname: string; datistemplate: boolean; datallowconn: boolean }>(
      String.raw`SELECT datname, datistemplate, datallowconn FROM pg_database WHERE datname ~ '^(wt|tpl)_' ORDER BY datname`,
    );
    return rows.map((r) => ({ name: r.datname, is_template: r.datistemplate, allow_connections: r.datallowconn }));
  }

  async exists(name: string): Promise<boolean> {
    return (await this.q("SELECT 1 FROM pg_database WHERE datname = $1", [name])).length > 0;
  }

  async create(name: string, template: string | null): Promise<void> {
    const tpl = template === null ? "" : ` TEMPLATE ${managedIdent(template)}`;
    await this.q(`CREATE DATABASE ${managedIdent(name)}${tpl}`);
  }

  async drop(name: string): Promise<void> {
    const ident = managedIdent(name);
    const rows = await this.q<{ datistemplate: boolean }>("SELECT datistemplate FROM pg_database WHERE datname = $1", [name]);
    if (rows[0]?.datistemplate === true) await this.q(`ALTER DATABASE ${ident} IS_TEMPLATE false`);
    await this.q(`DROP DATABASE IF EXISTS ${ident} WITH (FORCE)`);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.q(`ALTER DATABASE ${managedIdent(from)} RENAME TO ${managedIdent(to)}`);
  }

  async markTemplate(name: string): Promise<void> {
    await this.q(`ALTER DATABASE ${managedIdent(name)} IS_TEMPLATE true ALLOW_CONNECTIONS false`);
  }

  async size(name: string): Promise<number | null> {
    const rows = await this.q<{ size: string }>(
      "SELECT pg_database_size(datname)::text AS size FROM pg_database WHERE datname = $1",
      [name],
    );
    const s = rows[0]?.size;
    return s === undefined ? null : Number(s);
  }
}
