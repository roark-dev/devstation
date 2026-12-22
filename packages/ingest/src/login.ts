/**
 * Docker at login. The daemon's LaunchAgent brings the Compose stack up at login, but not the Docker
 * VM it runs in: with colima installed by Homebrew, `brew services start colima` registers colima's
 * own login item. Without it, telemetry sent after a reboot is lost until someone runs `colima start`.
 * Every command goes through an injectable `Exec`, so tests never touch brew or launchd.
 */
import type { Exec } from "./docker.ts";

export type ColimaLogin =
  | { state: "registered"; file: string | null }
  | { state: "unregistered" }
  | { state: "no-colima"; detail: string }
  | { state: "no-brew" };

interface ServiceInfo {
  registered: boolean;
  file: string | null;
}

/** The colima entry of `brew services info colima --json`, or null if the output has none. */
function colimaEntry(parsed: unknown): ServiceInfo | null {
  if (!Array.isArray(parsed)) return null;
  for (const e of parsed as unknown[]) {
    if (typeof e !== "object" || e === null) continue;
    const { name, registered, file } = e as Record<string, unknown>;
    if (name === "colima" && typeof registered === "boolean") return { registered, file: typeof file === "string" ? file : null };
  }
  return null;
}

export const COLIMA_LOGIN_COMMAND = ["brew", "services", "start", "colima"] as const;

/** Reads (never changes) whether colima is a registered Homebrew service. */
export async function colimaLoginState(exec: Exec): Promise<ColimaLogin> {
  const r = await exec("brew", ["services", "info", "colima", "--json"], { timeoutMs: 30_000 });
  if (r.code === 127) return { state: "no-brew" };
  if (r.code !== 0) return { state: "no-colima", detail: r.stderr.trim() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { state: "no-colima", detail: `brew services info returned no JSON: ${r.stdout.slice(0, 200)}` };
  }
  const entry = colimaEntry(parsed);
  if (entry === null) return { state: "no-colima", detail: "brew services does not list colima" };
  return entry.registered ? { state: "registered", file: entry.file } : { state: "unregistered" };
}

export interface ColimaLoginResult {
  /** What was there before. */
  before: ColimaLogin;
  /** `registered`: already set up; `registering`: the command was (or, in a dry run, would be) run; `skipped`: nothing to do here. */
  action: "registered" | "registering" | "skipped";
  command: string[] | null;
  detail: string;
}

/** What `ensureColimaAtLogin` does for a given state; pure. */
export function colimaLoginAction(before: ColimaLogin): Omit<ColimaLoginResult, "before"> {
  switch (before.state) {
    case "registered":
      return { action: "registered", command: null, detail: `colima already starts at login (${before.file ?? "brew services"})` };
    case "unregistered":
      return { action: "registering", command: [...COLIMA_LOGIN_COMMAND], detail: "colima will start at login (brew services)" };
    case "no-colima":
      return { action: "skipped", command: null, detail: "colima is not installed with Homebrew; make sure your Docker starts at login (Docker Desktop: Settings > General)" };
    case "no-brew":
      return { action: "skipped", command: null, detail: "Homebrew not found; make sure your Docker starts at login" };
  }
}

/** Registers colima as a login item unless it already is. A dry run only reads. */
export async function ensureColimaAtLogin(exec: Exec, dryRun: boolean): Promise<ColimaLoginResult> {
  const before = await colimaLoginState(exec);
  const plan = colimaLoginAction(before);
  if (dryRun || plan.command === null) return { before, ...plan };
  const [cmd = "brew", ...args] = plan.command;
  const r = await exec(cmd, args, { timeoutMs: 180_000 });
  if (r.code !== 0) throw new Error(`${plan.command.join(" ")} failed (${r.code}): ${r.stderr.trim()}`);
  return { before, ...plan };
}
