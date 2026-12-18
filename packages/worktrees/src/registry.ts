/**
 * `registry.json` (DESIGN.md "Worktree registry"). One writer: every update is a serialised
 * read-modify-write, validated with `RegistrySchema`, written to a temp file in the same
 * directory and renamed over the original, so a reader never sees a partial file.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { RegistrySchema, emptyRegistry, type Registry } from "@devstation/contracts";

export class RegistryFile {
  readonly path: string;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.path = file;
  }

  async read(): Promise<Registry> {
    let text: string;
    try {
      text = await fs.readFile(this.path, "utf8");
    } catch (err) {
      if (isNotFound(err)) return emptyRegistry();
      throw err;
    }
    return RegistrySchema.parse(JSON.parse(text));
  }

  /**
   * Runs `fn` on a fresh copy of the registry and persists the result. Calls are serialised in
   * call order; a throwing `fn` or an invalid result persists nothing.
   */
  update<T>(fn: (r: Registry) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const reg = await this.read();
      const result = await fn(reg);
      await writeAtomic(this.path, `${JSON.stringify(RegistrySchema.parse(reg), null, 2)}\n`);
      return result;
    };
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, text, { mode: 0o644 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
