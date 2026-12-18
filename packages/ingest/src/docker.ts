/**
 * Process runner and a thin `docker compose` wrapper. Everything that shells out goes through
 * an injectable `Exec`, so unit tests never touch Docker.
 */
import { execFile } from "node:child_process";
import net from "node:net";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Exec = (cmd: string, args: readonly string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>;

/** Real runner: never throws for a non-zero exit; a missing binary is code 127. */
export const execFileRunner: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      { timeout: opts.timeoutMs ?? 300_000, env: opts.env ?? process.env, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = typeof err.code === "number" ? err.code : err.code === "ENOENT" ? 127 : 1;
        resolve({ code, stdout, stderr: stderr || err.message });
      },
    );
  });

export interface ComposeService {
  service: string;
  state: string;
  health: string;
}

export class ComposeError extends Error {}

export class Compose {
  readonly exec: Exec;
  readonly project: string;
  readonly file: string;

  constructor(exec: Exec, project: string, file: string) {
    this.exec = exec;
    this.project = project;
    this.file = file;
  }

  async run(args: readonly string[], timeoutMs?: number): Promise<ExecResult> {
    return this.exec("docker", ["compose", "-p", this.project, "-f", this.file, ...args], { timeoutMs });
  }

  async must(args: readonly string[], timeoutMs?: number): Promise<string> {
    const r = await this.run(args, timeoutMs);
    if (r.code !== 0) throw new ComposeError(`docker compose ${args.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
    return r.stdout;
  }

  /** Every container of the project, running or not. */
  async ps(): Promise<ComposeService[]> {
    // `-p` alone finds the project by label, so this works before the file exists.
    const r = await this.exec("docker", ["compose", "-p", this.project, "ps", "--all", "--format", "json"]);
    if (r.code !== 0) throw new ComposeError(`docker compose ps failed (${r.code}): ${r.stderr.trim()}`);
    return parseComposePs(r.stdout);
  }

  /** Host address of a published container port, e.g. `127.0.0.1:54321`, or null. */
  async port(service: string, containerPort: number): Promise<string | null> {
    const r = await this.exec("docker", ["compose", "-p", this.project, "port", service, String(containerPort)]);
    const out = r.stdout.trim();
    return r.code === 0 && out !== "" && !out.endsWith(":0") ? out : null;
  }
}

/** `docker compose ps --format json` prints NDJSON (one object per line) or, on older versions, an array. */
export function parseComposePs(stdout: string): ComposeService[] {
  const text = stdout.trim();
  if (text === "") return [];
  const rows: unknown[] = text.startsWith("[") ? (JSON.parse(text) as unknown[]) : text.split("\n").map((l) => JSON.parse(l) as unknown);
  return rows.map((row) => {
    const o = row as Record<string, unknown>;
    const str = (k: string): string => (typeof o[k] === "string" ? o[k] : "");
    return { service: str("Service"), state: str("State"), health: str("Health") };
  });
}

/**
 * True when the port can be bound on both 127.0.0.1 and 0.0.0.0. Checking loopback alone is not
 * enough on macOS: a listener on 0.0.0.0 (e.g. another project's Postgres) leaves 127.0.0.1 bindable.
 */
export async function isPortFree(port: number): Promise<boolean> {
  return (await canBind(port, "127.0.0.1")) && (await canBind(port, "0.0.0.0"));
}

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => {
      resolve(false);
    });
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => {
        resolve(true);
      });
    });
  });
}

/** Environment variable that overrides the default Compose project name. */
export const DEFAULT_COMPOSE_PROJECT_ENV = "DEVSTATION_COMPOSE_PROJECT";
