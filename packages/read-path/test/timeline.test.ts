/**
 * `telemetry_get` view=timeline for agent sessions (DESIGN.md "MCP server": ordered turns, tool
 * calls, durations and tokens), on the recorded fixtures and scrub-safe synthetic records.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, TelemetryGetOutputSchema, type TimelineEntry } from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { TEXT_MAX } from "../src/app-records.ts";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { FixedClock, makeDeps, memStore, putAll, synthObject, type SynthCall } from "./helpers.ts";

const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const CODEX_SESSION = "01a2875c-bfa6-7751-859e-61812950c835";
const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const NOW = "2026-12-18T05:00:00Z";
const SYNTH_AT = Date.parse("2026-12-18T04:10:00Z");

async function readPath(objs: readonly { key: string; body: Uint8Array }[], capBytes?: number): Promise<ReadPath> {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, objs);
  const config = ConfigSchema.parse(capBytes === undefined ? {} : { mcp: { response_cap_bytes: capBytes } });
  const rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return rp;
}

/** Every timeline entry of a session, following cursors; each page checked against the contract and the cap. */
async function timeline(rp: ReadPath, id: string, cap = ConfigSchema.parse({}).mcp.response_cap_bytes): Promise<TimelineEntry[]> {
  const out: TimelineEntry[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 1_000; i++) {
    const page = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id, view: "timeline", ...(cursor === undefined ? {} : { cursor }) }));
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(cap);
    if (page.view !== "timeline") throw new Error("expected timeline");
    out.push(...page.entries);
    if (page.next_cursor === null) return out;
    cursor = page.next_cursor;
  }
  throw new Error("cursor did not end");
}

const synthCall = (over: Partial<SynthCall>): SynthCall => ({
  tool: "claude-code",
  session: "5e55a0e1-0000-4000-8000-000000000001",
  model: "claude-haiku-5-5",
  at: SYNTH_AT,
  input: 10,
  output: 5,
  cached: 0,
  worktree: null,
  ...over,
});

describe("agent session timeline", () => {
  it("Claude Code: the prompt text, tool names and durations on tool spans and results, tokens on model calls", async () => {
    const rp = await readPath(fixtureObjects({ at: WRITE_AT }));
    const entries = await timeline(rp, CLAUDE_SESSION);
    const prompt = entries.find((e) => e.type === "user_prompt");
    expect(prompt).toMatchObject({ name: "claude_code.user_prompt", text: "Run the shell command 'echo devstation-fixture' with the Bash tool, then reply with exactly: DONE" });
    // Every tool step names its tool and has a duration where the record has one.
    const toolSpans = entries.filter((e) => e.type === "span" && e.name.startsWith("claude_code.tool"));
    expect(toolSpans.map((e) => [e.name, e.tool_name])).toEqual([
      ["claude_code.tool.blocked_on_user", "Bash"],
      ["claude_code.tool", "Bash"],
      ["claude_code.tool.execution", "Bash"],
    ]);
    expect(toolSpans.every((e) => e.duration_ms !== null)).toBe(true);
    expect(entries.find((e) => e.type === "tool_result")).toMatchObject({ tool_name: "Bash", duration_ms: 884, success: true });
    expect(entries.find((e) => e.type === "tool_decision")?.tool_name).toBe("Bash");
    // Model calls carry tokens and durations; other spans name no tool.
    expect(entries.filter((e) => e.type === "api_request").map((e) => [e.duration_ms, e.tokens === null])).toEqual([
      [814, false],
      [578, false],
    ]);
    expect(entries.find((e) => e.name === "claude_code.llm_request")?.tool_name).toBeNull();
    expect(entries.find((e) => e.type === "assistant_response")?.text).toBe("DONE");
  });

  it("Codex: the prompt text, and tool names and durations on tool spans and results", async () => {
    const rp = await readPath(fixtureObjects({ at: WRITE_AT }));
    const entries = await timeline(rp, CODEX_SESSION);
    expect(entries.find((e) => e.type === "user_prompt")).toMatchObject({
      name: "codex.user_prompt",
      text: "Run the shell command 'echo devstation-fixture', then reply with exactly: DONE",
    });
    expect(entries.find((e) => e.type === "span" && e.name === "exec_command")).toMatchObject({ tool_name: "exec_command", duration_ms: expect.any(Number) as unknown });
    expect(entries.filter((e) => e.type === "tool_result").map((e) => [e.tool_name, e.duration_ms])).toEqual([
      ["exec_command", 29],
      ["exec", 119],
    ]);
    expect(entries.filter((e) => e.type === "api_request").every((e) => e.tokens !== null)).toBe(true);
  });

  it("uses Claude Code's prompt_text when prompt is absent or redacted, and shows <REDACTED> when nothing was recorded", async () => {
    const s1 = "5e55a0e1-0000-4000-8000-000000000001";
    const s2 = "5e55a0e1-0000-4000-8000-000000000002";
    const s3 = "5e55a0e1-0000-4000-8000-000000000003";
    const rp = await readPath([
      synthObject([synthCall({ session: s1, promptAttrs: { prompt_text: "only in prompt_text" } })], SYNTH_AT, "a"),
      synthObject([synthCall({ session: s2, promptAttrs: { prompt: "<REDACTED>", prompt_text: "recorded as prompt_text" } })], SYNTH_AT, "b"),
      synthObject([synthCall({ session: s3, promptAttrs: { prompt: "<REDACTED>", prompt_text: "<REDACTED>" } })], SYNTH_AT, "c"),
    ]);
    const promptOf = async (id: string): Promise<string | null | undefined> => (await timeline(rp, id)).find((e) => e.type === "user_prompt")?.text;
    expect(await promptOf(s1)).toBe("only in prompt_text");
    expect(await promptOf(s2)).toBe("recorded as prompt_text");
    expect(await promptOf(s3)).toBe("<REDACTED>");
  });

  it("property: a prompt of any size and content is kept as a bounded prefix, and every page stays under the cap", async () => {
    const cap = 8_192;
    await fc.assert(
      fc.property(fc.string({ unit: "grapheme", minLength: 1, maxLength: 6_000 }), fc.integer({ min: 0, max: 30 }), async (prompt, calls) => {
        const session = "5e55a0e1-0000-4000-8000-0000000000aa";
        const rp = await readPath(
          [
            synthObject(
              Array.from({ length: calls + 1 }, (_, i) => synthCall({ session, at: SYNTH_AT + i * 1_000, ...(i === 0 ? { prompt } : {}) })),
              SYNTH_AT,
              "p",
            ),
          ],
          cap,
        );
        const entries = await timeline(rp, session, cap);
        expect(entries.filter((e) => e.type === "api_request")).toHaveLength(calls + 1);
        const text = entries.find((e) => e.type === "user_prompt")?.text ?? "";
        expect(text.length).toBeLessThanOrEqual(TEXT_MAX);
        if (prompt.length <= TEXT_MAX) expect(text).toBe(prompt);
        else expect(prompt.startsWith(text.slice(0, -1)) && text.endsWith("…")).toBe(true);
      }),
      { numRuns: 40 },
    );
  });
});
