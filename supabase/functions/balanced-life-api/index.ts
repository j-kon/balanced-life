import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getEdgeConfig } from "../_shared/config.ts";
import { safeEqualStrings } from "../_shared/crypto.ts";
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
import { registerBankTransferRoutes } from "../_shared/routes/bankTransfers.ts";
import { sanitizeRequestId } from "../_shared/telemetry.ts";

let initializedRouter: EdgeRouter | null = null;

// Per-isolate sliding-window rate limiter (400 req/min general, 30 req/min auth endpoints)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

async function enforceRateLimit(
  sql: ReturnType<typeof getSql>,
  ip: string,
  method: string,
  pathname: string,
): Promise<void> {
  const isSensitiveAuth =
    method === "POST" &&
    (pathname.startsWith("/api/v1/auth/") ||
      pathname.startsWith("/api/v1/admin/auth/"));

  if (isSensitiveAuth) {
    // Persistent, concurrency-safe PostgreSQL rate limiting across all Edge isolates
    const bucketKey = `auth:${pathname}:${ip || "unknown"}`;
    const [row] = await sql`SELECT * FROM public.consume_auth_rate_limit(${bucketKey}, 20, 60)`;
    if (row && row.allowed === false) {
      throw new HttpError(
        429,
        `Too many authentication attempts. Please wait ${Number(row.retry_after_seconds || 60)} seconds and try again.`,
      );
    }
    return;
  }

  const now = Date.now();
  const limit = 400;
  const windowMs = 60_000;
  const bucketKey = `api:${ip || "unknown"}`;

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
  registerBankTransferRoutes(router, sql);
  initializedRouter = router;
  return router;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const setCookies: string[] = [];
  const requestId = sanitizeRequestId(req.headers.get("x-request-id"));
  let pathnameForLog = "";
  let methodForLog = req.method.toUpperCase();
  try {
    const config = getEdgeConfig();
    const url = new URL(req.url);
    const pathname = normalizeApiPathname(url.pathname);
    pathnameForLog = pathname;
    const method = methodForLog;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { "X-Request-Id": requestId } });
    }

    const isExternalWebhook =
      pathname.startsWith("/api/v1/webhooks/paystack") ||
      pathname.startsWith("/api/v1/webhooks/email");
    const isHealthCheck =
      pathname === "/api/v1/health" ||
      pathname === "/api/v1/ready" ||
      pathname === "/api/v1/ops/health";
    const isAdminRoute =
      pathname === "/api/v1/admin" || pathname.startsWith("/api/v1/admin/");

    // Authenticate Cloudflare Pages proxy requests in production so callers cannot
    // bypass the Pages Functions edge or spoof forwarded client IPs.
    const suppliedProxySecret = (req.headers.get("x-balanced-proxy-secret") || "").trim();
    const proxyAuthenticated = Boolean(
      config.cloudflareProxySecret &&
        suppliedProxySecret &&
        safeEqualStrings(suppliedProxySecret, config.cloudflareProxySecret),
    );
    if (config.cloudflareProxySecret && !isExternalWebhook && !isHealthCheck) {
      if (!proxyAuthenticated) {
        throw new HttpError(403, "Direct upstream API access is not permitted.");
      }
      const proxyApp = (req.headers.get("x-balanced-proxy-app") || "").trim();
      if (proxyApp === "reader" && isAdminRoute) {
        throw new HttpError(403, "Administrator routes are not accessible from the reader portal.");
      }
      if (proxyApp === "admin" && !isAdminRoute) {
        throw new HttpError(403, "Reader routes are not accessible from the administrator portal.");
      }
    }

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
      return jsonResponse(
        { message: "Route not found." },
        404,
        setCookies,
        { "X-Request-Id": requestId },
      );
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
    // Never trust client-spoofable X-Forwarded-For for rate limiting or audit logging.
    // Only trust X-Balanced-Client-IP when authenticated by CLOUDFLARE_PROXY_SECRET.
    const ip =
      (proxyAuthenticated
        ? req.headers.get("x-balanced-client-ip")?.trim()
        : "") ||
      req.headers.get("cf-connecting-ip")?.trim() ||
      "unknown";
    await enforceRateLimit(sql, ip, method, pathname);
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
      requestId,
    };

    const result = await matched.handler(ctx);
    return jsonResponse(result, 200, setCookies, { "X-Request-Id": requestId });
  } catch (err) {
    return errorToResponse(err, setCookies, requestId, pathnameForLog, methodForLog);
  }
});

