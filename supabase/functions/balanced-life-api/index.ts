import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getEdgeConfig } from "../_shared/config.ts";
import { getSql } from "../_shared/db.ts";
import {
  EdgeRouter,
  errorToResponse,
  HttpError,
  jsonResponse,
  normalizeApiPathname,
  parseCookies,
  type RouteContext,
} from "../_shared/http.ts";
import {
  ADMIN_SESSION_COOKIE,
  READER_SESSION_COOKIE,
  resolveAdminSession,
  resolveReaderSession,
} from "../_shared/auth.ts";
import { registerPublicRoutes } from "../_shared/routes/public.ts";
import { registerAuthRoutes } from "../_shared/routes/auth.ts";
import { registerReaderRoutes } from "../_shared/routes/reader.ts";
import { registerAdminAuthRoutes } from "../_shared/routes/adminAuth.ts";
import { registerAdminRoutes } from "../_shared/routes/admin.ts";

let initializedRouter: EdgeRouter | null = null;

// Per-isolate sliding-window rate limiter (400 req/min general, 30 req/min auth endpoints)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function enforceRateLimit(ip: string, pathname: string): void {
  const now = Date.now();
  const isAuthPath =
    pathname.startsWith("/api/v1/auth/") ||
    pathname.startsWith("/api/v1/admin/auth/");
  const limit = isAuthPath ? 30 : 400;
  const windowMs = 60_000;
  const bucketKey = `${isAuthPath ? "auth" : "api"}:${ip || "unknown"}`;

  const existing = rateBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) {
        if (v.resetAt <= now) rateBuckets.delete(k);
      }
    }
    return;
  }
  existing.count += 1;
  if (existing.count > limit) {
    throw new HttpError(429, "Too many requests. Please wait a moment and try again.");
  }
}

function getRouter(): EdgeRouter {
  if (initializedRouter) return initializedRouter;
  const sql = getSql();
  const router = new EdgeRouter();
  registerPublicRoutes(router, sql);
  registerAuthRoutes(router, sql);
  registerReaderRoutes(router, sql);
  registerAdminAuthRoutes(router, sql);
  registerAdminRoutes(router, sql);
  initializedRouter = router;
  return router;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const setCookies: string[] = [];
  try {
    const config = getEdgeConfig();
    const url = new URL(req.url);
    const pathname = normalizeApiPathname(url.pathname);
    const method = req.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }

    const isExternalWebhook =
      pathname.startsWith("/api/v1/webhooks/paystack") ||
      pathname.startsWith("/api/v1/webhooks/email");
    const isAdminRoute =
      pathname === "/api/v1/admin" || pathname.startsWith("/api/v1/admin/");

    // Same-origin CSRF & origin isolation check for all mutating browser requests
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && !isExternalWebhook) {
      const expectedRequestedWith = isAdminRoute
        ? "BalancedLifeAdmin"
        : "BalancedLife";
      const allowedOrigins = isAdminRoute
        ? config.allowedAdminOrigins
        : config.allowedReaderOrigins;

      const requestedWith = req.headers.get("x-requested-with");
      const origin = req.headers.get("origin");
      const secFetchSite = req.headers.get("sec-fetch-site");

      if (
        requestedWith !== expectedRequestedWith ||
        (origin && !allowedOrigins.has(origin)) ||
        secFetchSite === "cross-site"
      ) {
        throw new HttpError(403, "Request origin could not be verified.");
      }
    }

    const router = getRouter();
    const matched = router.match(method, pathname);
    if (!matched) {
      return jsonResponse({ message: "Route not found." }, 404, setCookies);
    }

    let rawBody = "";
    let body: unknown = undefined;
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      rawBody = await req.text();
      if (rawBody.length > 128 * 1024) {
        throw new HttpError(413, "Request payload is too large.");
      }
      if (rawBody.trim()) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, "Invalid JSON request body.");
        }
      } else {
        body = {};
      }
    }

    const cookies = parseCookies(req.headers.get("cookie"));
    const sql = getSql();
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("cf-connecting-ip") ||
      "";
    enforceRateLimit(ip, pathname);
    const userAgent = req.headers.get("user-agent") || "";

    let user = null;
    let admin = null;
    let adminSessionTokenHash = null;

    if (isAdminRoute) {
      const adminToken = cookies[ADMIN_SESSION_COOKIE];
      if (adminToken) {
        const resolved = await resolveAdminSession(
          sql,
          adminToken,
          config.adminSessionIdleMinutes,
        );
        if (resolved) {
          admin = resolved.admin;
          adminSessionTokenHash = resolved.tokenHash;
        }
      }
    } else {
      const readerToken = cookies[READER_SESSION_COOKIE];
      if (readerToken) {
        user = await resolveReaderSession(sql, readerToken);
      }
    }

    const ctx: RouteContext = {
      req,
      url,
      pathname,
      params: matched.params,
      query: url.searchParams,
      cookies,
      rawBody,
      body,
      ip,
      userAgent,
      setCookies,
      config,
      user,
      admin,
      adminSessionTokenHash,
    };

    const result = await matched.handler(ctx);
    return jsonResponse(result, 200, setCookies);
  } catch (err) {
    return errorToResponse(err, setCookies);
  }
});

