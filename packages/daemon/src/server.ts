/**
 * The daemon's HTTP server: REST under /api (driven by the contract route table), SSE at
 * /api/events, MCP at /mcp, the web UI at /. Binds 127.0.0.1 only.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { z } from "zod";
import {
  AuditEntrySchema,
  BadRequestError,
  ConflictError,
  ConfigPatchRequestSchema,
  LEGACY_UI_PATHS,
  TOKEN_HEADER,
  TOKEN_META,
  EVENTS_PATH,
  IMAGES,
  MCP_PATH,
  NotFoundError,
  NotImplementedError,
  ROUTES,
  STATE_FILES,
  matchPath,
  redactConfig,
  type ApiError,
  type DaemonRestartResponse,
  type DevstationConfig,
  type Modules,
  type Overview,
  type ReapRun,
  type RouteName,
  type ServerEvent,
  type StackStatus,
  type StoragePanel,
  type WorktreeDetail,
} from "@devstation/contracts";
import { appendJsonLine } from "./config.ts";
import type { EventBus } from "./events.ts";
import type { AgentPurgeService } from "./purge.ts";
import type { JobStatus } from "./scheduler.ts";
import type { SettingsService } from "./settings.ts";

/** Daemon-composed views over the modules (overview, worktree detail, storage with database sizes). */
export interface Views {
  overview(): Promise<Overview>;
  worktreeDetail(id: string): Promise<WorktreeDetail>;
  storage(): Promise<StoragePanel>;
  reap(dryRun: boolean): Promise<ReapRun>;
  stackUp(): Promise<StackStatus>;
  jobs(): JobStatus[];
}

export interface ServerDeps {
  config: DevstationConfig;
  stateDir: string;
  modules: Modules;
  views: Views;
  events: EventBus;
  version: string;
  startedAt: Date;
  /** Directory with the built web UI (index.html); a placeholder page is served if absent. */
  uiDir: string | null;
  /** Per-daemon token for `guarded` routes; put into the web UI page this daemon serves. */
  token: string;
  settings: SettingsService;
  /** `POST /api/telemetry/purge[/preview]`: one-off agent telemetry purge. */
  purge: AgentPurgeService;
  /** `POST /api/daemon/restart`: restarts under the LaunchAgent, otherwise says what to run. */
  restart(): DaemonRestartResponse;
}

/** Per-request context: a handler fills `audit` with what the audit log should record. */
interface Ctx {
  audit: Record<string, unknown>;
}

type Handler = (params: Record<string, string>, body: unknown, ctx: Ctx) => Promise<unknown>;

function parse<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  return schema.parse(body ?? {});
}

/** One handler per route; `daemon` routes are composed from the modules by `views`. */
export function handlers(d: ServerDeps): Record<RouteName, Handler> {
  const { ingest, worktrees, readPath } = d.modules;
  const { views } = d;
  const R = ROUTES;
  return {
    health: () => Promise.resolve({ ok: true, version: d.version, started_at: d.startedAt.toISOString(), pid: process.pid }),
    overview: () => views.overview(),
    doctor: () => ingest.doctor(),
    stackStatus: () => ingest.status(),
    stackUp: () => views.stackUp(),
    stackDown: () => ingest.down(),
    reposList: () => worktrees.listRepos(),
    repoAdd: (_p, b) => worktrees.addRepo(parse(R.repoAdd.request, b).path),
    worktreesList: () => worktrees.list(),
    worktreeGet: (p) => views.worktreeDetail(p.id ?? ""),
    worktreeCreate: (_p, b) => {
      const r = parse(R.worktreeCreate.request, b);
      return worktrees.create(r.repo, r.branch, r.path);
    },
    worktreeAdopt: (_p, b) => worktrees.adopt(parse(R.worktreeAdopt.request, b).path),
    worktreeRemove: (p, b) => worktrees.remove(p.id ?? "", { dryRun: parse(R.worktreeRemove.request, b).dry_run }),
    worktreeKeep: (p, b) => worktrees.keep(p.id ?? "", parse(R.worktreeKeep.request, b).hours),
    dbReset: (p, b) => worktrees.resetDb(p.id ?? "", { fromScratch: parse(R.dbReset.request, b).from_scratch }),
    reap: (_p, b) => views.reap(parse(R.reap.request, b).dry_run),
    reaperLog: () => worktrees.reaperLog(200),
    telemetryList: (_p, b) => readPath.list(parse(R.telemetryList.request, b)),
    telemetryGet: (_p, b) => readPath.get(parse(R.telemetryGet.request, b)),
    telemetrySearch: (_p, b) => readPath.search(parse(R.telemetrySearch.request, b)),
    tokenSpend: (_p, b) => readPath.spend(parse(R.tokenSpend.request, b)),
    agentInsights: (_p, b) => readPath.insights(parse(R.agentInsights.request, b)),
    indexRebuild: () => readPath.rebuildIndex(),
    storage: () => views.storage(),
    system: async () => ({
      version: d.version,
      config: redactConfig(d.config),
      state_dir: d.stateDir,
      images: { ...IMAGES },
      reaper_log: await worktrees.reaperLog(100).catch(() => []),
      audit: readAudit(d.stateDir, 100),
    }),
    configGet: () => Promise.resolve(d.settings.view()),
    configPreview: (_p, b) => d.settings.preview(ConfigPatchRequestSchema.parse(b)),
    configPatch: (_p, b, ctx) =>
      d.settings.patch(ConfigPatchRequestSchema.parse(b), (a) => {
        ctx.audit = { ...a };
      }),
    agentPurgePreview: (_p, b) => d.purge.preview(parse(R.agentPurgePreview.request, b)),
    agentPurge: (_p, b, ctx) =>
      d.purge.purge(parse(R.agentPurge.request, b), (a) => {
        ctx.audit = { ...a };
      }),
    daemonRestart: (_p, _b, ctx) => {
      const r = d.restart();
      ctx.audit = { restarting: r.restarting, supervised: r.supervised };
      return Promise.resolve(r);
    },
  };
}

function idOf(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  if ("id" in result && typeof result.id === "string") return result.id;
  if ("entry" in result && typeof result.entry === "object" && result.entry !== null && "id" in result.entry && typeof result.entry.id === "string") {
    return result.entry.id;
  }
  return undefined;
}

/** Tells SSE clients a worktree changed, so the UI refreshes without polling. */
function announce(events: EventBus, id: string | undefined): void {
  const at = new Date().toISOString();
  if (id !== undefined) events.emit({ type: "worktree.updated", at, id });
  events.emit({ type: "overview.updated", at });
}

function readAudit(dir: string, limit: number): unknown[] {
  const file = path.join(dir, STATE_FILES.auditLog);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .slice(-limit)
    .map((l) => AuditEntrySchema.safeParse(JSON.parse(l)))
    .filter((r) => r.success)
    .map((r) => r.data);
}

function errorBody(code: ApiError["error"]["code"], message: string, details?: unknown): ApiError {
  return { error: details === undefined ? { code, message } : { code, message, details } };
}

export function toApiError(err: unknown): { status: number; body: ApiError } {
  if (err instanceof z.ZodError) return { status: 400, body: errorBody("bad_request", "invalid request", err.issues) };
  if (err instanceof NotImplementedError) return { status: 501, body: errorBody("not_implemented", err.message) };
  if (err instanceof BadRequestError) return { status: 400, body: errorBody("bad_request", err.message, err.details) };
  if (err instanceof ConflictError) return { status: 409, body: errorBody("conflict", err.message, err.details) };
  if (err instanceof NotFoundError) return { status: 404, body: errorBody("not_found", err.message) };
  return { status: 500, body: errorBody("internal", err instanceof Error ? err.message : String(err)) };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  return JSON.parse(text) as unknown;
}

const ACTORS = new Set(["cli", "ui", "daemon", "mcp", "desktop"]);

/** This daemon's own origins and hosts: 127.0.0.1 and localhost on the port the request came in on. */
function ownHosts(req: http.IncomingMessage): { origins: Set<string>; hosts: Set<string> } {
  const port = req.socket.localPort ?? 0;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return { hosts, origins: new Set([...hosts].map((h) => `http://${h}`)) };
}

const hostIsOwn = (req: http.IncomingMessage): boolean => ownHosts(req).hosts.has(req.headers.host ?? "");

function tokenMatches(given: string | string[] | undefined, token: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Why a request may not run this route, or null. Any write carrying another origin's `Origin` is
 * refused (a web page posting to the daemon); the CLI sends none. Guarded routes also need this
 * daemon's own `Origin` and `Host` and the token from the page it served.
 */
export function refusal(req: http.IncomingMessage, route: { mutates: boolean; guarded?: boolean }, token: string): string | null {
  const origin = req.headers.origin;
  const { origins } = ownHosts(req);
  if ((route.mutates || route.guarded === true) && origin !== undefined && !origins.has(origin)) return `requests from ${origin} may not change devstation`;
  if (route.guarded !== true) return null;
  if (origin === undefined) return "settings change only from the Devstation web UI (no Origin header)";
  if (!hostIsOwn(req)) return `unexpected Host ${req.headers.host ?? "(none)"}`;
  if (!tokenMatches(req.headers[TOKEN_HEADER], token)) return "missing or stale devstation token; reload the page";
  return null;
}

export function createServer(d: ServerDeps): http.Server {
  const table = handlers(d);
  const mcp = d.modules.readPath.mcpHandler();

  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";

    if (url.pathname === MCP_PATH || url.pathname.startsWith(`${MCP_PATH}/`)) {
      mcp(req, res);
      return;
    }

    if (url.pathname === EVENTS_PATH && method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const write = (e: ServerEvent): void => {
        res.write(`data: ${JSON.stringify(e)}\n\n`);
      };
      write({ type: "hello", at: new Date().toISOString(), version: d.version });
      const off = d.events.subscribe(write);
      req.on("close", off);
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      for (const [name, route] of Object.entries(ROUTES) as [RouteName, (typeof ROUTES)[RouteName]][]) {
        if (route.method !== method) continue;
        const params = matchPath(route.path, url.pathname);
        if (params === null) continue;
        const refused = refusal(req, route, d.token);
        const ctx: Ctx = { audit: refused === null ? {} : { refused } };
        void (async () => {
          let ok = false;
          try {
            if (refused !== null) {
              send(res, 403, errorBody("forbidden", refused));
              return;
            }
            const body = method === "POST" || method === "PATCH" ? await readBody(req) : null;
            const result = await table[name](params, body, ctx);
            ok = true;
            send(res, 200, result);
            if (route.mutates && route.module === "worktrees") announce(d.events, params.id ?? idOf(result));
          } catch (err) {
            const e = err instanceof SyntaxError ? { status: 400, body: errorBody("bad_request", `invalid JSON: ${err.message}`) } : toApiError(err);
            send(res, e.status, e.body);
          } finally {
            if (route.mutates) {
              const actor = String(req.headers["x-devstation-actor"] ?? "cli");
              appendJsonLine(path.join(d.stateDir, STATE_FILES.auditLog), {
                at: new Date().toISOString(),
                actor: ACTORS.has(actor) ? actor : "cli",
                action: name,
                target: params.id ?? null,
                ok,
                detail: ctx.audit,
              });
            }
          }
        })();
        return;
      }
      send(res, 404, errorBody("not_found", `no route ${method} ${url.pathname}`));
      return;
    }

    const legacy = LEGACY_UI_PATHS[url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname];
    if (legacy !== undefined) {
      res.writeHead(301, { location: legacy + url.search });
      res.end();
      return;
    }

    serveUi(d.uiDir, url.pathname, res, hostIsOwn(req) ? d.token : null);
  });
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".png": "image/png",
};

/** The page with the token as `<meta name="devstation-token">`, for the UI's guarded writes. */
export function withToken(page: string, token: string): string {
  return page.replace("</head>", `<meta name="${TOKEN_META}" content="${token}"></head>`);
}

function serveUi(uiDir: string | null, pathname: string, res: http.ServerResponse, token: string | null): void {
  if (uiDir === null || !fs.existsSync(path.join(uiDir, "index.html"))) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>devstation</title><p>devstation daemon is running. The web UI is not built yet.</p>");
    return;
  }
  const rel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  let file = path.join(uiDir, rel);
  if (!file.startsWith(uiDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // Client-side routes (/sessions/<id>, /worktrees/<id>) fall back to the SPA shell.
    file = path.join(uiDir, "index.html");
  }
  if (path.basename(file) === "index.html") {
    // Never cached: the token changes with every daemon start. A foreign Host gets no token.
    const page = fs.readFileSync(file, "utf8");
    res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
    res.end(token === null ? page : withToken(page, token));
    return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}
