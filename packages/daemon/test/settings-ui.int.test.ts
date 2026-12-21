/**
 * The Settings screen in the installed Google Chrome (headless), served by a real devstationd on
 * a temp state dir. The store is a MemoryStore seeded with old agent records and the modules are
 * stubs except ingest's lifecycle rules, so no Docker and nothing of the live station is touched.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { STATE_FILES, hourPartition, type Logger } from "@devstation/contracts";
import { createIngestModule, lifecycleRules } from "@devstation/ingest";
import { MemoryStore } from "@devstation/store";
import { buildWeb } from "@devstation/ui/build";
import { loadConfig } from "../src/config.ts";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { freePort } from "../src/station.ts";
import { stubModules } from "../src/stubs.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const DAY = 86_400_000;

let uiDir = "";
let stateDir = "";
let browser: Browser;
let d: RunningDaemon;
let store: MemoryStore;
const restart = vi.fn();

beforeAll(async () => {
  uiDir = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-settings-ui-"));
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-settings-state-"));
  await buildWeb(uiDir);
  store = new MemoryStore("devstation-telemetry");
  const at = (days: number): string => hourPartition(new Date(Date.now() - days * DAY));
  await store.put(`agent/claude-code/logs/${at(90)}/a.json.gz`, "x".repeat(4096));
  await store.put(`agent/codex/logs/${at(120)}/b.json.gz`, "x".repeat(1024));
  await store.put(`agent/codex/logs/${at(1)}/c.json.gz`, "x".repeat(10));
  d = await startDaemon({
    stateDir,
    port: 0,
    log: quiet,
    jobs: false,
    uiDir,
    store,
    supervisor: { supervised: false, restart },
    modules: (deps) => {
      const stubs = stubModules();
      const ingest = createIngestModule(deps, { project: "settings-ui", home: stateDir });
      return { ...stubs, ingest: { ...stubs.ingest, applyRetention: () => ingest.applyRetention() } };
    },
  });
  browser = await chromium.launch({ channel: "chrome", headless: true });
}, 120_000);

afterAll(async () => {
  await browser.close();
  await d.stop();
  fs.rmSync(uiDir, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const fileJson = (): unknown => {
  const f = path.join(stateDir, STATE_FILES.config);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
};

async function open(p: string): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(d.url + p);
  await page.waitForSelector("[data-settings-form]");
  return { page, errors };
}

const field = (page: Page, p: string): ReturnType<Page["locator"]> => page.locator(`[data-settings-form] input[name="${p}"]`);

async function save(page: Page): Promise<void> {
  await page.click('button[data-action="save-settings"]');
}

describe("Settings screen in Chrome against a real daemon", () => {
  it("the old /system URL opens Settings: forms with defaults, no pinned versions, notifications off", async () => {
    const { page, errors } = await open("/system");
    expect(new URL(page.url()).pathname).toBe("/settings");
    expect(await page.locator("[data-screen-title]").textContent()).toBe("Settings");
    expect(await page.locator("nav a.current").textContent()).toBe("Settings");
    expect(await page.locator("[data-image]").count()).toBe(0);
    expect(await page.content()).not.toContain("Pinned versions");
    expect(await field(page, "retention.agent_days").inputValue()).toBe("365");
    expect(await page.getAttribute('[data-setting="retention.agent_days"] [data-default]', "data-default")).toBe("365");
    expect(await field(page, "notifications.enabled").isChecked()).toBe(false);
    expect(await page.locator("h2", { hasText: "Reaper log" }).count()).toBe(1);
    expect(await page.locator("h2", { hasText: "Audit trail" }).count()).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  });

  it("saves changed values as overrides, marks them changed, and resets one to its default", async () => {
    const { page, errors } = await open("/settings");
    await field(page, "retention.app_days").fill("30");
    await field(page, "notifications.enabled").check();
    await save(page);
    await page.waitForSelector("[data-notice]");
    expect(await page.locator("[data-notice]").textContent()).toMatch(/Saved 2 changes/);
    expect(fileJson()).toEqual({ retention: { app_days: 30 }, notifications: { enabled: true } });
    expect(await page.getAttribute('[data-setting="retention.app_days"]', "data-changed")).toBe("true");

    await page.click('[data-action="reset-field"][data-field="retention.app_days"]');
    expect(await field(page, "retention.app_days").inputValue()).toBe("14");
    await save(page);
    // 30 → 14 days is shorter: confirm it (nothing under app/ is old enough here)
    await page.click('[data-action="confirm-save"]');
    await page.waitForFunction(() => document.querySelector('[data-setting="retention.app_days"]')?.getAttribute("data-changed") === "false");
    expect(fileJson()).toEqual({ notifications: { enabled: true } });
    expect(errors).toEqual([]);
    await page.close();
  });

  it("shows field errors for invalid values and does not write", async () => {
    const before = JSON.stringify(fileJson());
    const { page } = await open("/settings");
    await field(page, "retention.agent_days").fill("-5");
    await field(page, "ports.postgres").fill("70000");
    await save(page);
    await page.waitForSelector('[data-field-error="retention.agent_days"]');
    expect(await page.locator("[data-field-error]").evaluateAll((els) => els.map((e) => e.getAttribute("data-field-error")))).toEqual(["retention.agent_days", "ports.postgres"]);
    // the entered value stays in the form
    expect(await field(page, "retention.agent_days").inputValue()).toBe("-5");
    expect(JSON.stringify(fileJson())).toBe(before);
    await page.close();
  });

  it("shortening retention shows what would be deleted; cancel keeps it, confirm saves and re-applies the lifecycle rules", async () => {
    const { page } = await open("/settings");
    await field(page, "retention.agent_days").fill("30");
    await save(page);
    await page.waitForSelector("[data-retention-preview]");
    expect(await page.getAttribute("[data-preview-objects]", "data-preview-objects")).toBe("2");
    expect(await page.getAttribute('[data-figure="preview-total"]', "data-bytes")).toBe(String(4096 + 1024));
    expect(await page.locator("[data-preview-area]").evaluateAll((els) => els.map((e) => e.getAttribute("data-preview-area")))).toEqual(["agent/claude-code/logs", "agent/codex/logs"]);
    await page.click('[data-action="cancel-save"]');
    await page.waitForSelector("[data-retention-preview]", { state: "detached" });
    expect(loadConfig(stateDir).retention.agent_days).toBe(365);

    await field(page, "retention.agent_days").fill("30");
    await save(page);
    await page.waitForSelector('[data-action="confirm-save"]');
    await page.click('[data-action="confirm-save"]');
    await page.waitForFunction(() => /re-applied/.test(document.querySelector("[data-notice]")?.textContent ?? ""));
    expect(loadConfig(stateDir).retention.agent_days).toBe(30);
    expect(await store.getLifecycle()).toEqual(lifecycleRules(loadConfig(stateDir)));
    await page.close();
  });

  it("a port change is saved for the next start; outside the LaunchAgent the page says how to restart", async () => {
    const port = await freePort();
    const { page } = await open("/settings");
    await field(page, "ports.store_console").fill(String(port));
    await save(page);
    await page.waitForSelector("[data-restart-pending]");
    expect(await page.locator("[data-restart-pending]").textContent()).toMatch(/not running under its LaunchAgent/);
    expect(await page.locator('[data-action="restart-daemon"]').count()).toBe(0);
    expect(loadConfig(stateDir).ports.store_console).toBe(port);
    await page.close();
  });

  it("another local web page cannot change settings or restart the daemon", async () => {
    const evil = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>other</title>");
    });
    await new Promise<void>((resolve) => evil.listen(0, "127.0.0.1", resolve));
    const addr = evil.address();
    const evilUrl = `http://127.0.0.1:${typeof addr === "object" && addr !== null ? addr.port : 0}/`;
    const before = JSON.stringify(fileJson());
    const page = await browser.newPage();
    try {
      await page.goto(evilUrl);
      // Simple requests (no preflight) that a hostile page can send blind.
      await page.evaluate(async (base) => {
        const body = JSON.stringify({ set: { "notifications.enabled": false } });
        await fetch(`${base}/api/daemon/restart`, { method: "POST", mode: "no-cors", body: "{}" }).catch(() => undefined);
        await fetch(`${base}/api/config/preview`, { method: "POST", mode: "no-cors", body }).catch(() => undefined);
        await fetch(`${base}/api/config`, { method: "PATCH", body, headers: { "content-type": "application/json" } }).catch(() => undefined);
      }, d.url);
      const audit = fs.readFileSync(path.join(stateDir, STATE_FILES.auditLog), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; ok: boolean; detail: Record<string, unknown> });
      expect(audit.at(-1)).toMatchObject({ action: "daemonRestart", ok: false, detail: { refused: expect.stringContaining(evilUrl.slice(0, -1)) as unknown } });
      expect(restart).not.toHaveBeenCalled();
      expect(JSON.stringify(fileJson())).toBe(before);
    } finally {
      await page.close();
      await new Promise<void>((resolve) => evil.close(() => { resolve(); }));
    }
  });
});
