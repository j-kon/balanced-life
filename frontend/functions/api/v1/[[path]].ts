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
  "x-paystack-signature",
  "x-email-webhook-secret",
];

export const onRequest = async (context: { request: Request }): Promise<Response> => {
  const { request } = context;
  const incomingUrl = new URL(request.url);
  const targetUrl = `${UPSTREAM_BASE}${incomingUrl.pathname}${incomingUrl.search}`;

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const val = request.headers.get(name);
    if (val !== null) headers.set(name, val);
  }
  const clientIp =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for") ||
    "";
  if (clientIp) {
    headers.set("x-forwarded-for", clientIp);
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

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  });
};

