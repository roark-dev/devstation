/**
 * Settings (`GET/PATCH /api/config`, `POST /api/config/preview`): validates a change against the
 * config schema and the machine (a new port must be free), previews what shorter retention would
 * delete, persists only overrides (atomic, with a backup), and applies live settings to the
 * running config. The running config is the one object every module holds as `deps.config`;
 * live settings are written into it in place, so modules must read it at call time.
 */
import path from "node:path";
import {
  BadRequestError,
  ConflictError,
  SETTING_FIELDS,
  STATE_FILES,
  applySettings,
  defaultConfig,
  overridesOf,
  redactConfig,
  redactSecrets,
  restartPending,
  retentionDecreases,
  settingChanges,
  settingPort,
  type Clock,
  type ConfigPatchResponse,
  type ConfigPreview,
  type ConfigView,
  type DevstationConfig,
  type IngestModule,
  type Logger,
  type SettingChange,
  type SettingPath,
  type StoreClient,
} from "@devstation/contracts";
import { retentionPreview } from "@devstation/ingest";
import { loadConfig, saveConfig } from "./config.ts";

export interface SettingsDeps {
  stateDir: string;
  /** The running config (`deps.config` of every module); live settings are updated in place. */
  running: DevstationConfig;
  store: StoreClient;
  applyRetention: IngestModule["applyRetention"];
  clock: Clock;
  isPortFree(port: number): Promise<boolean>;
  /** Runs under the LaunchAgent, so a restart is an exit that launchd answers. */
  supervised: boolean;
  log: Logger;
}

export interface PatchInput {
  set: Partial<Record<SettingPath, unknown>>;
  confirm_retention_decrease: boolean;
}

/** What the audit log records for a settings change. */
export interface PatchAudit {
  changes: SettingChange[];
  backup: string | null;
  confirmed_retention_decrease: boolean;
}

const BUCKET_RETENTION = new Set<SettingPath>(["retention.agent_days", "retention.index_days", "retention.app_days"]);

function setIn(obj: DevstationConfig, dotted: string, value: unknown): void {
  const keys = dotted.split(".");
  const last = keys.pop() ?? "";
  let cur: Record<string, unknown> = obj;
  for (const k of keys) cur = cur[k] as Record<string, unknown>;
  cur[last] = value;
}

export class SettingsService {
  private readonly d: SettingsDeps;
  /** PATCHes run one at a time: each reads the file the previous one wrote. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(d: SettingsDeps) {
    this.d = d;
  }

  get file(): string {
    return path.join(this.d.stateDir, STATE_FILES.config);
  }

  view(): ConfigView {
    const saved = loadConfig(this.d.stateDir);
    return {
      file: this.file,
      saved: redactConfig(saved),
      running: redactConfig(this.d.running),
      defaults: redactConfig(defaultConfig()),
      overrides: redactSecrets(overridesOf(saved)) as Record<string, unknown>,
      restart_pending: restartPending(this.d.running, saved),
      supervised: this.d.supervised,
    };
  }

  /** Validates `set` against the saved config and the machine; throws BadRequestError with field errors. */
  private async validate(set: PatchInput["set"]): Promise<{ next: DevstationConfig; changes: SettingChange[] }> {
    const r = applySettings(loadConfig(this.d.stateDir), set);
    if (!r.ok) throw new BadRequestError(`invalid settings: ${Object.entries(r.errors).map(([p, m]) => `${p}: ${m}`).join("; ")}`, { fields: r.errors });
    const taken: Record<string, string> = {};
    for (const c of r.changes) {
      if (SETTING_FIELDS[c.path].apply !== "restart") continue;
      const port = settingPort(r.config, c.path);
      // The port this daemon's own stack already uses for the same setting is ours, not taken.
      if (port === null || port === settingPort(this.d.running, c.path)) continue;
      if (!(await this.d.isPortFree(port))) taken[c.path] = `port ${port} is in use on this machine`;
    }
    if (Object.keys(taken).length > 0) throw new BadRequestError(`invalid settings: ${Object.entries(taken).map(([p, m]) => `${p}: ${m}`).join("; ")}`, { fields: taken });
    return { next: r.config, changes: r.changes };
  }

  async preview(input: PatchInput): Promise<ConfigPreview> {
    const { next, changes } = await this.validate(input.set);
    const shorter = retentionDecreases(this.d.running, next);
    return {
      changes,
      needs_confirmation: shorter.length > 0,
      retention: shorter.length > 0 ? await retentionPreview(this.d.store, this.d.running, next, this.d.clock.now()) : null,
    };
  }

  patch(input: PatchInput, audit?: (a: PatchAudit) => void): Promise<ConfigPatchResponse> {
    const run = this.queue.then(() => this.patchNow(input, audit));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async patchNow(input: PatchInput, audit?: (a: PatchAudit) => void): Promise<ConfigPatchResponse> {
    const { next, changes } = await this.validate(input.set);
    const shorter = retentionDecreases(this.d.running, next);
    if (shorter.length > 0 && !input.confirm_retention_decrease) {
      throw new ConflictError(`shortening ${shorter.join(", ")} deletes telemetry: preview it (POST /api/config/preview) and confirm with confirm_retention_decrease`, { paths: shorter });
    }
    const backup = saveConfig(this.d.stateDir, next);
    audit?.({ changes, backup, confirmed_retention_decrease: shorter.length > 0 });

    // Live settings: the running config takes every saved live value (also one edited by hand since start).
    const live = settingChanges(this.d.running, next).filter((c) => c.apply === "live");
    for (const c of live) setIn(this.d.running, c.path, c.to);
    const retentionChanged = live.some((c) => BUCKET_RETENTION.has(c.path));
    const lifecycle = retentionChanged ? await this.d.applyRetention() : null;
    this.d.log.info("settings saved", { changes: changes.map((c) => `${c.path}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`), lifecycle });
    const view = this.view();
    return { changes, restart_required: view.restart_pending.length > 0, lifecycle, view };
  }
}

/** What to tell the user when the daemon cannot restart itself. */
export function manualRestartMessage(pid: number): string {
  return (
    `This devstationd (pid ${pid}) is not running under its LaunchAgent, so it does not exit: nothing would start it again. ` +
    `Restart it yourself: stop it (Ctrl-C in its terminal, or kill ${pid}) and start it again the same way. ` +
    "Saved settings take effect on that start."
  );
}
