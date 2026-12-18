/**
 * Facts gathered per worktree (DESIGN.md "Facts gathered per worktree"). Read-only: nothing here
 * changes git, the database or the registry.
 */
import { blockPorts, type DevstationConfig, type ReapFacts, type RepoEntry, type WorktreeEntry } from "@devstation/contracts";
import type { DecideContext } from "./decide.ts";
import type { GhClient, PrInfo } from "./gh.ts";
import { commitTime, isAncestor, newestFileMtime, pathExists, revParse, statusPorcelain, unpushedCount } from "./git.ts";
import type { PortProbe } from "./ports.ts";

export interface FactsEnv {
  gh: GhClient;
  probe: PortProbe;
  config: DevstationConfig;
  now: Date;
}

export interface Gathered {
  facts: ReapFacts;
  context: DecideContext;
  /** PR from gh; undefined when gh was unavailable (keep the stored value). */
  pr: PrInfo | null | undefined;
  /** Latest file change, commit or telemetry. */
  lastChange: Date;
}

function later(a: Date, b: Date | null): Date {
  return b !== null && b.getTime() > a.getTime() ? b : a;
}

export async function gatherFacts(entry: WorktreeEntry, repo: RepoEntry, env: FactsEnv, manual = false): Promise<Gathered> {
  const { config, now } = env;
  const exists = await pathExists(entry.path);
  const missing = !exists || entry.missing_since !== null;

  const headSha = exists ? await revParse(entry.path, "HEAD") : await revParse(entry.repo_root, `refs/heads/${entry.branch}`);
  const clean = exists ? (await statusPorcelain(entry.path)) === "" : true;

  let merged: boolean | null = null;
  let pr: PrInfo | null | undefined;
  if (!entry.is_primary) {
    const lookup = await env.gh.pr(entry.repo_root, entry.branch);
    if (lookup.available) {
      pr = lookup.pr;
      merged = lookup.pr?.state === "merged";
    }
  }

  let pushed = false;
  if (headSha !== null) {
    const cwd = exists ? entry.path : entry.repo_root;
    const prHead = merged === true ? (pr?.head_sha ?? null) : null;
    pushed = prHead !== null ? headSha.startsWith(prHead) || (await isAncestor(cwd, headSha, prHead)) : (await unpushedCount(cwd, headSha)) === 0;
  }

  let lastChange = new Date(entry.last_activity_at);
  if (headSha !== null) lastChange = later(lastChange, await commitTime(exists ? entry.path : entry.repo_root, headSha));
  if (exists) lastChange = later(lastChange, await newestFileMtime(entry.path));
  const idleHours = Math.max(0, (now.getTime() - lastChange.getTime()) / 3_600_000);

  let listening = false;
  if (entry.port_base !== null) {
    const range = { ...config.worktree_ports };
    const probes = await Promise.all(blockPorts(range, entry.port_base).map((p) => env.probe.isListening(p)));
    listening = probes.some(Boolean);
  }
  const sinceTelemetryMin = (now.getTime() - new Date(entry.last_activity_at).getTime()) / 60_000;
  const quiet = !listening && sinceTelemetryMin >= config.reaper.quiet_minutes;

  const kept = entry.keep_until !== null && new Date(entry.keep_until).getTime() > now.getTime();

  return {
    facts: { primary: entry.is_primary, merged, clean, pushed, idle_hours: idleHours, quiet, kept, head_sha: headSha },
    context: { idleHours: config.reaper.idle_hours, defaultBranch: entry.branch === repo.default_branch, missing, manual },
    pr,
    lastChange,
  };
}
