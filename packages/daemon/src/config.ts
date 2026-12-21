/**
 * State directory and config loading. `DEVSTATION_HOME` overrides `~/.devstation`; every
 * test sets it to a temporary directory so nothing touches the real one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigSchema, STATE_FILES, overridesOf, type DevstationConfig } from "@devstation/contracts";

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DEVSTATION_HOME;
  if (override !== undefined && override !== "") return path.resolve(override);
  return path.join(env.HOME ?? os.homedir(), ".devstation");
}

export class ConfigFileError extends Error {}

/** Reads config.json from the state dir; a missing file means all defaults. Never writes. */
export function loadConfig(dir: string): DevstationConfig {
  const file = path.join(dir, STATE_FILES.config);
  if (!fs.existsSync(file)) return ConfigSchema.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new ConfigFileError(`${file}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigFileError(`${file}: ${issues}`);
  }
  return parsed.data;
}

/** Where `saveConfig` keeps the previous config.json. */
export const CONFIG_BACKUP = `${STATE_FILES.config}.bak`;

/**
 * Writes config.json with only what differs from the defaults (temp file + rename), after
 * copying the previous file to config.json.bak. Returns the backup path, or null if there was
 * no previous file.
 */
export function saveConfig(dir: string, config: DevstationConfig): string | null {
  const file = path.join(dir, STATE_FILES.config);
  let backup: string | null = null;
  if (fs.existsSync(file)) {
    backup = path.join(dir, CONFIG_BACKUP);
    writeFileAtomic(backup, fs.readFileSync(file));
  }
  writeFileAtomic(file, `${JSON.stringify(overridesOf(config), null, 2)}\n`);
  return backup;
}

/** Atomic write: temp file in the same directory, then rename. */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function appendJsonLine(file: string, entry: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
}
