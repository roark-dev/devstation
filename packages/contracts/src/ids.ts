/**
 * Worktree ids, database names and port blocks (DESIGN.md "Worktree registry, ports and env file").
 */
import { branchSlug, fnv1a32Hex } from "./slug.ts";

export const WORKTREE_ID_MAX = 48;
export const WORKTREE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * `<repo>-<branch slug>-<4 hex of the path hash>`, lowercase, [a-z0-9-], at most 48 chars.
 * The branch slug is truncated to fit; an empty slug becomes `head`.
 */
export function worktreeId(repo: string, branch: string, path: string): string {
  const hash = fnv1a32Hex(path).slice(0, 4);
  const room = WORKTREE_ID_MAX - repo.length - hash.length - 2;
  let slug = branchSlug(branch).slice(0, Math.max(room, 1)).replace(/-+$/g, "");
  if (slug === "") slug = "head";
  return `${repo}-${slug}-${hash}`;
}

function underscored(s: string): string {
  return s.replaceAll("-", "_");
}

export function worktreeDatabase(id: string): string {
  return `wt_${underscored(id)}`;
}

export function templateDatabase(repo: string): string {
  return `tpl_${underscored(repo)}`;
}

export function templateBuildDatabase(repo: string): string {
  return `tpl_${underscored(repo)}_build`;
}

export const WORKTREE_DB_PREFIX = "wt_";
export const TEMPLATE_DB_PREFIX = "tpl_";

export interface PortRange {
  start: number;
  end: number;
  block_size: number;
}

export const DEFAULT_PORT_RANGE: PortRange = { start: 41000, end: 41999, block_size: 10 };

/** Number of whole blocks in the range (100 for the default). */
export function blockCount(range: PortRange): number {
  return Math.floor((range.end - range.start + 1) / range.block_size);
}

export function blockBase(range: PortRange, n: number): number {
  return range.start + n * range.block_size;
}

/** Block number for a port base, or null if it is not a block boundary in range. */
export function blockIndex(range: PortRange, portBase: number): number | null {
  const off = portBase - range.start;
  if (off < 0 || off % range.block_size !== 0) return null;
  const n = off / range.block_size;
  return n < blockCount(range) ? n : null;
}

/** All ports of one block. */
export function blockPorts(range: PortRange, portBase: number): number[] {
  return Array.from({ length: range.block_size }, (_, i) => portBase + i);
}

/** `PORT_<SERVICE>` for a manifest service name. */
export function portVar(service: string): string {
  return `PORT_${service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** Service name to port, in manifest order. */
export function servicePorts(services: readonly string[], portBase: number): Record<string, number> {
  return Object.fromEntries(services.map((s, i) => [s, portBase + i]));
}
