import net from "node:net";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT_RANGE, blockCount, blockIndex, blockPorts, type PortRange } from "@devstation/contracts";
import { NoFreeBlockError, allocateBlock, netProbe, type PortProbe } from "../src/ports.ts";

function fakeProbe(busy: ReadonlySet<number>): PortProbe & { asked: Set<number> } {
  const asked = new Set<number>();
  return {
    asked,
    isFree: (p) => {
      asked.add(p);
      return Promise.resolve(!busy.has(p));
    },
    isListening: (p) => Promise.resolve(busy.has(p)),
    listenerCwd: () => Promise.resolve(null),
  };
}

const range: PortRange = DEFAULT_PORT_RANGE;
const portArb = fc.integer({ min: range.start, max: range.end });

describe("allocateBlock", () => {
  it("allocates blocks that never overlap and whose 10 ports are all free (property)", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(portArb, { maxLength: 300 }), fc.integer({ min: 1, max: 40 }), async (busyList, n) => {
        const busy = new Set(busyList);
        const probe = fakeProbe(busy);
        const taken = new Set<number>();
        for (let i = 0; i < n; i++) {
          let base: number;
          try {
            base = await allocateBlock(range, taken, probe);
          } catch (err) {
            expect(err).toBeInstanceOf(NoFreeBlockError);
            // only when every block is taken or has a busy port
            for (let b = 0; b < blockCount(range); b++) {
              const bb = range.start + b * range.block_size;
              expect(taken.has(bb) || blockPorts(range, bb).some((p) => busy.has(p))).toBe(true);
            }
            return;
          }
          expect(blockIndex(range, base)).not.toBeNull();
          expect(taken.has(base)).toBe(false);
          for (const p of blockPorts(range, base)) expect(busy.has(p)).toBe(false);
          taken.add(base);
        }
        // pairwise disjoint port sets
        const all = [...taken].flatMap((b) => blockPorts(range, b));
        expect(new Set(all).size).toBe(all.length);
      }),
      { numRuns: 200 },
    );
  });

  it("returns the lowest free block and skips a block with any busy port", async () => {
    expect(await allocateBlock(range, new Set(), fakeProbe(new Set()))).toBe(41000);
    expect(await allocateBlock(range, new Set([41000]), fakeProbe(new Set()))).toBe(41010);
    expect(await allocateBlock(range, new Set(), fakeProbe(new Set([41009])))).toBe(41010);
  });

  it("ignores stray taken values that are not block bases in range", async () => {
    expect(await allocateBlock(range, new Set([5, 41003]), fakeProbe(new Set()))).toBe(41000);
  });
});

describe("netProbe (real sockets)", () => {
  it("sees a listener on 127.0.0.1 as busy and listening, and a closed port as free", async () => {
    const server = net.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    if (addr === null || typeof addr === "string") throw new Error("no address");
    try {
      expect(await netProbe.isListening(addr.port)).toBe(true);
      expect(await netProbe.isFree(addr.port)).toBe(false);
      expect(await netProbe.listenerCwd(addr.port)).toBe(process.cwd());
    } finally {
      await new Promise((r) => server.close(r));
    }
    expect(await netProbe.isListening(addr.port)).toBe(false);
    expect(await netProbe.isFree(addr.port)).toBe(true);
  });
});
