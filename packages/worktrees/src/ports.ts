/**
 * Port blocks (DESIGN.md "Ports"). A block is free when it is not assigned in the registry and
 * none of its ports is in use: nothing accepts a connection on 127.0.0.1 and we can bind it.
 */
import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import { blockBase, blockCount, blockPorts, type PortRange } from "@devstation/contracts";

const run = promisify(execFile);

export interface PortProbe {
  isFree(port: number): Promise<boolean>;
  isListening(port: number): Promise<boolean>;
  /** Working directory of the process listening on the port, or null if unknown. */
  listenerCwd(port: number): Promise<string | null>;
}

export class NoFreeBlockError extends Error {
  constructor(range: PortRange) {
    super(`no free port block in ${range.start}-${range.end}`);
    this.name = "NoFreeBlockError";
  }
}

/** Lowest block not in `taken` whose ports are all free. */
export async function allocateBlock(range: PortRange, taken: ReadonlySet<number>, probe: PortProbe): Promise<number> {
  for (let n = 0; n < blockCount(range); n++) {
    const base = blockBase(range, n);
    if (taken.has(base)) continue;
    const free = await Promise.all(blockPorts(range, base).map((p) => probe.isFree(p)));
    if (free.every(Boolean)) return base;
  }
  throw new NoFreeBlockError(range);
}

function connects(port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (v: boolean): void => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => {
      done(false);
    });
    sock.once("connect", () => {
      done(true);
    });
    sock.once("error", () => {
      done(false);
    });
  });
}

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => {
      resolve(false);
    });
    srv.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      srv.close(() => {
        resolve(true);
      });
    });
  });
}

/** Probe backed by real sockets, with `lsof` for the listener's working directory. */
export const netProbe: PortProbe = {
  async isFree(port) {
    if (await connects(port)) return false;
    return canBind(port);
  },
  isListening: (port) => connects(port),
  async listenerCwd(port) {
    try {
      const { stdout } = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"], { timeout: 5000 });
      const pid = /^p(\d+)$/m.exec(stdout)?.[1];
      if (pid === undefined) return null;
      const cwd = await run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"], { timeout: 5000 });
      return /^n(.+)$/m.exec(cwd.stdout)?.[1] ?? null;
    } catch {
      return null;
    }
  },
};
