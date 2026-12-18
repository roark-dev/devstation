/**
 * `reaper.log` in the state directory: one `ReaperLogEntrySchema` JSON object per line,
 * append-only (DESIGN.md "Reap sequence" step 8).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { ReaperLogEntrySchema, STATE_FILES, type ReaperLogEntry } from "@devstation/contracts";
import { isNotFound } from "./registry.ts";

export function reaperLogPath(stateDir: string): string {
  return path.join(stateDir, STATE_FILES.reaperLog);
}

export async function appendReaperLog(stateDir: string, entry: ReaperLogEntry): Promise<void> {
  const line = `${JSON.stringify(ReaperLogEntrySchema.parse(entry))}\n`;
  await fs.mkdir(stateDir, { recursive: true });
  await fs.appendFile(reaperLogPath(stateDir), line);
}

/** True when the log already holds the completion entry of the reap of `worktree` started at `since`. */
export async function reapLogged(stateDir: string, worktree: string, since: string): Promise<boolean> {
  const t = new Date(since).getTime();
  let text: string;
  try {
    text = await fs.readFile(reaperLogPath(stateDir), "utf8");
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
  for (const line of text.split("\n").toReversed()) {
    if (!line.includes(worktree)) continue;
    try {
      const e = ReaperLogEntrySchema.parse(JSON.parse(line));
      if (new Date(e.at).getTime() < t) return false;
      if (e.worktree === worktree && (e.action === "reaped" || e.action === "resumed")) return true;
    } catch {
      // torn line
    }
  }
  return false;
}

/** The last `limit` entries, newest first. Unparseable lines are skipped. */
export async function readReaperLog(stateDir: string, limit: number): Promise<ReaperLogEntry[]> {
  let text: string;
  try {
    text = await fs.readFile(reaperLogPath(stateDir), "utf8");
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const out: ReaperLogEntry[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    const line = lines[i];
    if (line === undefined || line.trim() === "") continue;
    try {
      out.push(ReaperLogEntrySchema.parse(JSON.parse(line)));
    } catch {
      // a torn last line from a crash is skipped, not fatal
    }
  }
  return out;
}
