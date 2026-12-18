import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { RegistrySchema, WorktreeEntrySchema, emptyRegistry, type WorktreeEntry } from "@devstation/contracts";
import { RegistryFile } from "../src/registry.ts";

const examples = path.join(import.meta.dirname, "..", "..", "contracts", "examples");
const dirs: string[] = [];
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "devstation-wt-reg-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function entry(id: string, portBase: number | null): WorktreeEntry {
  return WorktreeEntrySchema.parse({
    id,
    repo: "fixture",
    repo_root: "/tmp/r",
    path: `/tmp/r-wt/${id}`,
    branch: id,
    is_primary: false,
    port_base: portBase,
    database: `wt_${id.replaceAll("-", "_")}`,
    created_at: "2026-12-17T00:00:00Z",
    last_activity_at: "2026-12-17T00:00:00Z",
    status: "active",
    pr: null,
  });
}

describe("RegistryFile", () => {
  it("reads an absent file as the empty registry", async () => {
    const reg = new RegistryFile(path.join(tmp(), "registry.json"));
    expect(await reg.read()).toEqual(emptyRegistry());
  });

  it("round-trips the contract example byte-for-byte in meaning", async () => {
    const example = RegistrySchema.parse(JSON.parse(fs.readFileSync(path.join(examples, "registry.json"), "utf8")));
    const reg = new RegistryFile(path.join(tmp(), "registry.json"));
    await reg.update((r) => {
      r.repos = example.repos;
      r.worktrees = example.worktrees;
    });
    expect(await reg.read()).toEqual(example);
  });

  it("round-trips arbitrary registries (property)", async () => {
    const dir = tmp();
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/), { maxLength: 8 }),
        fc.array(fc.option(fc.integer({ min: 0, max: 99 }), { nil: null }), { minLength: 8, maxLength: 8 }),
        async (ids, blocks) => {
          const reg = new RegistryFile(path.join(dir, "registry.json"));
          const worktrees = ids.map((id, i) => entry(id, blocks[i] == null ? null : 41000 + 10 * (blocks[i] ?? 0)));
          await reg.update((r) => {
            r.repos = [];
            r.worktrees = worktrees;
          });
          expect((await reg.read()).worktrees).toEqual(worktrees);
          await expect(new RegistryFile(path.join(dir, "registry.json")).read()).resolves.toEqual({ schema_version: 1, repos: [], worktrees });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("serialises concurrent writers: every update lands, the file always parses, no temp files remain (property)", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), { minLength: 1, maxLength: 25 }), async (ids) => {
        const dir = tmp();
        const file = path.join(dir, "registry.json");
        const writer = new RegistryFile(file);
        const reader = new RegistryFile(file);
        const reads: Promise<unknown>[] = [];
        await Promise.all(
          ids.map(async (id, i) => {
            reads.push(reader.read());
            await writer.update(async (r) => {
              const n = r.worktrees.length;
              await new Promise((res) => setTimeout(res, i % 3));
              r.worktrees.push(entry(id, 41000 + 10 * n));
            });
          }),
        );
        await Promise.all(reads); // every concurrent read parsed
        const final = await reader.read();
        expect(final.worktrees.map((w) => w.id).toSorted()).toEqual([...ids].toSorted());
        // read-modify-write is serialised: each writer saw the previous one's entry.
        expect(new Set(final.worktrees.map((w) => w.port_base)).size).toBe(ids.length);
        expect(fs.readdirSync(dir)).toEqual(["registry.json"]);
      }),
      { numRuns: 25 },
    );
  });

  it("never persists an invalid registry, and a failed update leaves the file as it was", async () => {
    const reg = new RegistryFile(path.join(tmp(), "registry.json"));
    await reg.update((r) => {
      r.worktrees.push(entry("good", 41000));
    });
    await expect(
      reg.update((r) => {
        r.worktrees.push({ ...entry("bad", 41010), database: "NOT VALID" });
      }),
    ).rejects.toThrow();
    await expect(
      reg.update(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await reg.read()).worktrees.map((w) => w.id)).toEqual(["good"]);
    // later updates still run after a failure
    await reg.update((r) => {
      r.worktrees.push(entry("later", 41020));
    });
    expect((await reg.read()).worktrees).toHaveLength(2);
  });
});
