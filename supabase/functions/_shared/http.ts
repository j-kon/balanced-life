import { ZodError } from "zod";
import type { EdgeEnvConfig } from "./config.ts";
import { logStructuredError } from "./telemetry.ts";

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type CookieOptions = {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  path?: string;
  maxAge?: number;
};

export type RouteContext = {
  req: Request;
  url: URL;
  pathname: string;
  params: Record<string, string>;
  query: URLSearchParams;
  cookies: Record<string, string>;
  rawBody: string;
  body: unknown;
  ip: string;
  userAgent: string;
  setCookies: string[];
  config: EdgeEnvConfig;
  user: PublicUser | null;
  admin: PublicAdmin | null;
  adminSessionTokenHash: string | null;
  requestId: string;
};

export type PublicUser = {
  id: number;
  name: string;
  email: string;
  role: "reader";
  status: "active" | "suspended";
  ageGroup: string;
  guardianConsentConfirmed: boolean;
  onboardingCompletedAt: string | null;
  createdAt: string;
};

export type AdminRole =
  | "owner"
  | "content_editor"
  | "orders_manager"
  | "finance_manager";

export type AdminPermission =
  | "overview.read"
  | "devotionals.read"
  | "devotionals.write"
  | "digital_orders.read"
  | "digital_orders.write"
  | "printed_orders.read"
  | "printed_orders.write"
  | "bulk_orders.read"
  | "bulk_orders.write"
  | "readers.read"
  | "readers.write"
  | "payments.read"
  | "payments.write"
  | "notifications.read"
  | "notifications.write"
  | "notifications.broadcast"
  | "settings.read"
  | "settings.write"
  | "audit.read"
  | "staff.read"
  | "staff.write";

export type PublicAdmin = {
  id: number;
  name: string;
  email: string;
  role: AdminRole;
  status: "active" | "suspended";
  mfaEnabled: boolean;
  mfaVerified: boolean;
  permissions: AdminPermission[];
  customPermissions: AdminPermission[];
  lastLoginAt: string | null;
  lastActiveAt: string | null;
  createdAt: string;
};

export type RouteHandler = (ctx: RouteContext) => Promise<unknown> | unknown;

type CompiledRoute = {
  method: string;
  regex: RegExp;
  paramNames: string[];
  handler: RouteHandler;
};

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || "/"}`);
  if (opts.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  }
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  if (opts.secure) parts.push("Secure");
  parts.push(`SameSite=${opts.sameSite || "Strict"}`);
  return parts.join("; ");
}

export function jsonResponse(
  data: unknown,
  status = 200,
  setCookies: string[] = [],
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({ ...SECURITY_HEADERS, ...extraHeaders });
  for (const cookie of setCookies) {
    headers.append("Set-Cookie", cookie);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function normalizeApiPathname(rawPathname: string): string {
  let p = rawPathname
    .replace(/^\/functions\/v1/, "")
    .replace(/^\/balanced-life-api(?=\/|$)/, "")
    .replace(/\/+$/, "");
  if (!p) p = "/";
  if (!p.startsWith("/api/v1") && p !== "/health") {
    p = "/api/v1" + (p.startsWith("/") ? p : "/" + p);
  }
  return p;
}

export class EdgeRouter {
  private routes: CompiledRoute[] = [];

  add(method: string, pattern: string, handler: RouteHandler) {
    const paramNames: string[] = [];
    const regexStr =
      "^" +
      pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name: string) => {
        paramNames.push(name);
        return "([^/]+)";
      }) +
      "$";
    this.routes.push({
      method: method.toUpperCase(),
      regex: new RegExp(regexStr),
      paramNames,
      handler,
    });
  }

  get(pattern: string, handler: RouteHandler) {
    this.add("GET", pattern, handler);
  }
  post(pattern: string, handler: RouteHandler) {
    this.add("POST", pattern, handler);
  }
  put(pattern: string, handler: RouteHandler) {
    this.add("PUT", pattern, handler);
  }
  patch(pattern: string, handler: RouteHandler) {
    this.add("PATCH", pattern, handler);
  }
  delete(pattern: string, handler: RouteHandler) {
    this.add("DELETE", pattern, handler);
  }

  match(
    method: string,
    pathname: string,
  ): { handler: RouteHandler; params: Record<string, string> } | null {
    const upper = method.toUpperCase();
    for (const route of this.routes) {
      if (route.method !== upper) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      for (let i = 0; i < route.paramNames.length; i++) {
        params[route.paramNames[i]] = decodeURIComponent(m[i + 1]);
      }
      return { handler: route.handler, params };
    }
    return null;
  }
}

export function errorToResponse(
  error: unknown,
  setCookies: string[] = [],
  requestId?: string,
  route?: string,
  method?: string,
): Response {
  const extraHeaders = requestId ? { "X-Request-Id": requestId } : undefined;
  if (error instanceof ZodError) {
    return jsonResponse(
      { message: error.issues.map((i) => i.message).join(" ") },
      400,
      setCookies,
      extraHeaders,
    );
  }
  if (error instanceof HttpError) {
    return jsonResponse(
      {
        message: error.message,
        ...(error.details ? error.details : {}),
        ...(error.statusCode >= 500 && requestId ? { requestId } : {}),
      },
      error.statusCode,
      setCookies,
      extraHeaders,
    );
  }
  const err = error as Error & { code?: string; statusCode?: number };
  if (err?.code === "23505") {
    return jsonResponse(
      { message: "This email address, date, or reference already exists." },
      409,
      setCookies,
      extraHeaders,
    );
  }
  if (err?.statusCode && err.statusCode < 500) {
    return jsonResponse(
      { message: err.message },
      err.statusCode,
      setCookies,
      extraHeaders,
    );
  }
  logStructuredError({
    service: "balanced-life-api",
    requestId: requestId || "unknown",
    route,
    method,
    statusCode: 500,
    error,
  });
  return jsonResponse(
    {
      message: "The request could not be completed. Please try again.",
      ...(requestId ? { requestId } : {}),
    },
    500,
    setCookies,
    extraHeaders,
  );
}

