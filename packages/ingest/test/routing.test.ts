import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import fs from "node:fs";
import path from "node:path";
import { collectorS3Prefix, defaultConfig, SIGNALS, type Signal } from "@devstation/contracts";
import { evaluateRouting, renderOttl, routingSteps } from "../src/routing.ts";

const examples = path.join(import.meta.dirname, "..", "..", "contracts", "examples");
interface KeyVector {
  service_name: string;
  worktree: string | null;
  signal: Signal;
  prefix: string;
}
const keyVectors = (JSON.parse(fs.readFileSync(path.join(examples, "key-vectors.json"), "utf8")) as { vectors: KeyVector[] }).vectors;
const segmentVectors = (
  JSON.parse(fs.readFileSync(path.join(examples, "segment-vectors.json"), "utf8")) as { vectors: { input: string; output: string }[] }
).vectors;

const patterns = defaultConfig().collector.agent_service_patterns;

function route(serviceName: string | null, worktree: string | null, signal: Signal): Map<string, string> {
  const attrs = new Map<string, string>();
  if (serviceName !== null) attrs.set("service.name", serviceName);
  if (worktree !== null) attrs.set("devstation.worktree", worktree);
  return evaluateRouting(routingSteps(patterns, signal), attrs);
}

describe("routing steps (the model the collector's OTTL is rendered from)", () => {
  it("matches every key vector", () => {
    for (const v of keyVectors) {
      expect(route(v.service_name, v.worktree, v.signal).get("devstation.s3_prefix"), JSON.stringify(v)).toBe(v.prefix);
    }
  });

  it("sanitizes service names exactly like sanitizeSegment (segment vectors)", () => {
    for (const v of segmentVectors) {
      expect(route(v.input, "wt1", "logs").get("devstation.s3_prefix")).toBe(`app/wt1/${v.output}/logs`);
      expect(route("api", v.input, "logs").get("devstation.s3_prefix")).toBe(`app/${v.output}/api/logs`);
    }
  });

  it("property: the stamped prefix equals collectorS3Prefix for any service, worktree and signal", async () => {
    const text = fc.oneof(
      fc.string({ maxLength: 24 }),
      fc.constantFrom("claude-code", "claude-code-desktop", "codex_exec", "codex-cli", "codex_tui", "api", "Billing API"),
      fc.string({ unit: "grapheme", maxLength: 12 }),
    );
    await fc.assert(
      fc.property(text, fc.option(text), fc.constantFrom(...SIGNALS), (svc, wt, signal) => {
        const out = route(svc, wt, signal);
        expect(out.get("devstation.s3_prefix")).toBe(collectorS3Prefix({ serviceName: svc, worktree: wt }, signal));
      }),
    );
  });

  it("stamps kind and tool, tags unassigned app resources, and leaves no temporary attributes", () => {
    const agent = route("claude-code", null, "traces");
    expect(agent.get("devstation.kind")).toBe("agent");
    expect(agent.get("devstation.tool")).toBe("claude-code");
    expect(agent.has("devstation.worktree")).toBe(false);
    const app = route("api", null, "logs");
    expect(app.get("devstation.kind")).toBe("app");
    expect(app.get("devstation.worktree")).toBe("_unassigned");
    expect(app.has("devstation.tool")).toBe(false);
    for (const k of [...agent.keys(), ...app.keys()]) expect(k.startsWith("devstation._")).toBe(false);
  });

  it("a resource with no service.name is an app resource under the _invalid service segment", () => {
    expect(route(null, "wt1", "logs").get("devstation.s3_prefix")).toBe("app/wt1/_invalid/logs");
  });

  it("an extra agent pattern classifies its service as agent, keyed by its sanitized service name", () => {
    const attrs = new Map([["service.name", "Gemini CLI"]]);
    const out = evaluateRouting(routingSteps([...patterns, "^Gemini"], "logs"), attrs);
    expect(out.get("devstation.kind")).toBe("agent");
    expect(out.get("devstation.s3_prefix")).toBe("agent/gemini-cli/logs");
  });
});

describe("renderOttl", () => {
  it("renders resource-context statements with escaped literals", () => {
    const lines = routingSteps(['^a"b\\c'], "logs").map(renderOttl);
    expect(lines).toContain('set(attributes["devstation.kind"], "agent") where IsMatch(attributes["service.name"], "^a\\"b\\\\c")');
    expect(lines).toContain('replace_pattern(attributes["devstation._svc"], "[^a-z0-9._-]+", "-")');
    expect(lines).toContain('delete_key(attributes, "devstation._svc")');
    expect(lines.some((l) => l.includes('Concat(["agent", attributes["devstation.tool"], "logs"], "/")'))).toBe(true);
  });
});
