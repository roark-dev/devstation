/**
 * Merged-PR detection through `gh` (DESIGN.md "Facts gathered per worktree"), behind an interface
 * so tests use a fake and never reach GitHub. Without an authenticated `gh` only the idle rule applies.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { WorktreeEntry } from "@devstation/contracts";

const run = promisify(execFile);

export type PrInfo = NonNullable<WorktreeEntry["pr"]>;

/** `available: false` means gh is missing, unauthenticated or failing: merged is unknown. */
export type PrLookup = { available: false; error: string } | { available: true; pr: PrInfo | null };

export interface GhClient {
  pr(repoRoot: string, branch: string): Promise<PrLookup>;
}

const GhPrView = z.object({
  number: z.number().int().positive(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  mergedAt: z.string().nullable().optional(),
  headRefOid: z.string().nullable().optional(),
});

/** Parses `gh pr view --json number,state,mergedAt,headRefOid` output. */
export function parseGhPrView(json: string, checkedAt: Date): PrInfo {
  const v = GhPrView.parse(JSON.parse(json));
  const mergedAt = v.mergedAt !== undefined && v.mergedAt !== null && v.mergedAt !== "" ? new Date(v.mergedAt).toISOString() : null;
  return {
    number: v.number,
    state: v.state === "MERGED" ? "merged" : v.state === "OPEN" ? "open" : "closed",
    merged_at: mergedAt,
    head_sha: v.headRefOid !== undefined && v.headRefOid !== null && /^[0-9a-f]{7,64}$/.test(v.headRefOid) ? v.headRefOid : null,
    checked_at: checkedAt.toISOString(),
  };
}

export class GhCli implements GhClient {
  private readonly bin: string;
  private readonly now: () => Date;

  constructor(opts: { bin?: string; now?: () => Date } = {}) {
    this.bin = opts.bin ?? "gh";
    this.now = opts.now ?? ((): Date => new Date());
  }

  async pr(repoRoot: string, branch: string): Promise<PrLookup> {
    try {
      const { stdout } = await run(this.bin, ["pr", "view", branch, "--json", "number,state,mergedAt,headRefOid"], {
        cwd: repoRoot,
        timeout: 30_000,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      });
      return { available: true, pr: parseGhPrView(stdout, this.now()) };
    } catch (err) {
      const stderr = typeof err === "object" && err !== null && "stderr" in err && typeof err.stderr === "string" ? err.stderr : "";
      if (/no pull requests found/i.test(stderr)) return { available: true, pr: null };
      return { available: false, error: stderr.trim() || (err instanceof Error ? err.message : String(err)) };
    }
  }
}

/** For tests and for running without GitHub: every lookup is unavailable. */
export const noGh: GhClient = {
  pr: () => Promise.resolve({ available: false, error: "gh disabled" }),
};
