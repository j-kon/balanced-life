const UPSTREAM_BASE =
  "https://aoymshvnjqdpdyyisqxy.supabase.co/functions/v1/balanced-life-api";

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "cookie",
  "origin",
  "sec-fetch-site",
  "user-agent",
  "x-requested-with",
  "x-request-id",
  "x-email-webhook-secret",
  "svix-id",
  "svix-timestamp",
  "svix-signature",
];

type PagesEnv = {
  CLOUDFLARE_PROXY_SECRET?: string;
};

export const onRequest = async (context: {
  request: Request;
  env: PagesEnv;
}): Promise<Response> => {
  const { request, env } = context;
  const proxySecret = (env.CLOUDFLARE_PROXY_SECRET || "").trim();
  if (!proxySecret) {
    return new Response(
      JSON.stringify({ message: "API proxy is not configured." }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const incomingUrl = new URL(request.url);
  const targetUrl = `${UPSTREAM_BASE}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const val = request.headers.get(name);
    if (val !== null) headers.set(name, val);
  }
  const requestId =
    (request.headers.get("x-request-id") || "").trim().slice(0, 64) ||
    crypto.randomUUID();
  headers.set("x-request-id", requestId);
  headers.set("x-balanced-proxy-secret", proxySecret);
  headers.set("x-balanced-proxy-app", "reader");

  // Only forward Cloudflare's authoritative client IP; never trust client-supplied X-Forwarded-For.
  const cfClientIp = (request.headers.get("cf-connecting-ip") || "").trim();
  if (cfClientIp) {
    headers.set("x-balanced-client-ip", cfClientIp);
  }

  const method = request.method.toUpperCase();
  const hasBody = !["GET", "HEAD", "OPTIONS"].includes(method);

  const upstream = await fetch(targetUrl, {
    method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  });

  const respHeaders = new Headers(upstream.headers);
  respHeaders.set("Cache-Control", "no-store");
  respHeaders.set("X-Content-Type-Options", "nosniff");
  if (!respHeaders.get("X-Request-Id")) {
    respHeaders.set("X-Request-Id", requestId);
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
};

