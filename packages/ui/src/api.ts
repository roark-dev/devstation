/**
 * Typed client over the contract route table. Every response is parsed with its route's
 * schema, so a contract drift shows as an error rather than a half-rendered screen.
 */
import type { z } from "zod";
import { ApiErrorSchema, ROUTES, type RouteName } from "@devstation/contracts";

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
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiCallError";
    this.status = status;
    this.code = code;
  }
}

/** `/api/worktrees/:id` + `{id}` to `/api/worktrees/<encoded id>`. */
export function fillPath(pattern: string, params: Record<string, string>): string {
  return pattern.replace(/:([a-z_]+)/gi, (_m, name: string) => encodeURIComponent(params[name] ?? ""));
}

export interface ApiClient {
  call<N extends RouteName>(name: N, opts?: CallOptions<N>): Promise<RouteResult<N>>;
}

export function createApiClient(fetchFn: FetchLike, baseUrl: string): ApiClient {
  return {
    async call<N extends RouteName>(name: N, opts: CallOptions<N> = {}): Promise<RouteResult<N>> {
      const route = ROUTES[name];
      const headers: Record<string, string> = { accept: "application/json" };
      if (route.method === "POST") headers["content-type"] = "application/json";
      if (route.mutates) headers["x-devstation-actor"] = "ui";
      const res = await fetchFn(baseUrl + fillPath(route.path, opts.params ?? {}), {
        method: route.method,
        headers,
        body: route.method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined,
      });
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        // Non-JSON body: reported below.
      }
      if (!res.ok) {
        const e = ApiErrorSchema.safeParse(json);
        if (e.success) throw new ApiCallError(res.status, e.data.error.code, e.data.error.message);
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
