/**
 * Key-segment and identifier rules.
 *
 * Every value that enters an S3 key, an OTel attribute value, or a Postgres
 * identifier goes through one of these functions. The collector mirrors
 * `sanitizeSegment` in OTTL (lowercase, then replace each run of characters
 * outside [a-z0-9._-] with one hyphen); `test/vectors.test.ts` and
 * `examples/segment-vectors.json` pin the behaviour so both sides agree.
 */

/** Characters allowed in a key segment. */
export const SEGMENT_PATTERN = /^[a-z0-9._-]+$/;

/** Placeholder for a segment that sanitizes to nothing usable. */
export const INVALID_SEGMENT = "_invalid";

export function sanitizeSegment(raw: string): string {
  const out = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (out === "" || out === "." || out === "..") return INVALID_SEGMENT;
  return out;
}

/**
 * Slug for a branch inside a worktree id: lowercase, runs of anything outside
 * [a-z0-9] become one hyphen, no leading or trailing hyphen.
 */
export function branchSlug(branch: string): string {
  return branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * 32-bit FNV-1a over the UTF-8 bytes of `input`, as 8 lowercase hex digits.
 * Chosen over a crypto hash so this module runs unchanged in the browser UI.
 */
export function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(input)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
