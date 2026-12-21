/**
 * Typed client over the contract route table. Every response is parsed with its route's
 * schema, so a contract drift shows as an error rather than a half-rendered screen.
 */
import type { z } from "zod";
import { ApiErrorSchema, ROUTES, TOKEN_HEADER, type RouteName } from "@devstation/contracts";

type Routes = typeof ROUTES;
export type RouteBody<N extends RouteName> = Routes[N]["request"] extends z.ZodType ? z.input<Routes[N]["request"]> : undefined;
export type RouteResult<N extends RouteName> = z.output<Routes[N]["response"]>;

export interface CallOptions<N extends RouteName> {
  params?: Record<string, string>;
  body?: RouteBody<N>;
}

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}
export type FetchLike = (url: string, init: FetchInit) => Promise<Response>;

export class ApiCallError extends Error {
  readonly status: number;
  readonly code: string;
  /** The ApiError's `details` (e.g. `{fields}` for refused settings). */
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiCallError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** `/api/worktrees/:id` + `{id}` to `/api/worktrees/<encoded id>`. */
export function fillPath(pattern: string, params: Record<string, string>): string {
  return pattern.replace(/:([a-z_]+)/gi, (_m, name: string) => encodeURIComponent(params[name] ?? ""));
}

export interface ApiClient {
  call<N extends RouteName>(name: N, opts?: CallOptions<N>): Promise<RouteResult<N>>;
}

/** `token`: the per-daemon token from the served page, sent on writes (required on guarded routes). */
export function createApiClient(fetchFn: FetchLike, baseUrl: string, token: string | null = null): ApiClient {
  return {
    async call<N extends RouteName>(name: N, opts: CallOptions<N> = {}): Promise<RouteResult<N>> {
      const route = ROUTES[name];
      const headers: Record<string, string> = { accept: "application/json" };
      const hasBody = route.method !== "GET";
      if (hasBody) headers["content-type"] = "application/json";
      if (route.mutates) headers["x-devstation-actor"] = "ui";
      if (hasBody && token !== null) headers[TOKEN_HEADER] = token;
      const res = await fetchFn(baseUrl + fillPath(route.path, opts.params ?? {}), {
        method: route.method,
        headers,
        body: hasBody ? JSON.stringify(opts.body ?? {}) : undefined,
      });
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        // Non-JSON body: reported below.
      }
      if (!res.ok) {
        const e = ApiErrorSchema.safeParse(json);
        if (e.success) throw new ApiCallError(res.status, e.data.error.code, e.data.error.message, e.data.error.details);
        throw new ApiCallError(res.status, "http", `${route.method} ${route.path} failed with HTTP ${res.status}`);
      }
      const parsed = route.response.safeParse(json);
      if (!parsed.success) {
        throw new ApiCallError(res.status, "contract", `${name}: response does not match the contract: ${parsed.error.message}`);
      }
      return parsed.data as RouteResult<N>;
    },
  };
}
