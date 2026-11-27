// Staging guest-only API (already deployed on Supabase as balanced-life-preview).
// Preserved for reference; full API lives in ../balanced-life-api/index.ts.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const base = Deno.env.get("SUPABASE_URL");
const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers });
}

async function read(table: string, params: Record<string, string>, count = false) {
  if (!base || !key) throw new Error("Missing server configuration");
  const url = new URL(base + "/rest/v1/" + table);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      ...(count ? { Prefer: "count=exact", Range: "0-0" } : {}),
    },
  });
  if (!res.ok) throw new Error("Database query failed");
  if (count) {
    const n = Number(res.headers.get("content-range")?.split("/").at(-1));
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid count");
    return n;
  }
  return await res.json();
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method !== "GET") return json({ message: "Read-only staging API." }, 405);
    const url = new URL(req.url);
    const path = url.pathname
      .replace(/^\/functions\/v1/, "")
      .replace(/^\/balanced-life-preview(?=\/|$)/, "")
      .replace(/\/$/, "");
    if (path === "/health") {
      await read("monthly_themes", { select: "month", limit: "1" });
      return json({ status: "ok", mode: "guest-preview" });
    }
    return json({ message: "Use balanced-life-api for full endpoints." }, 404);
  } catch {
    return json({ message: "Service temporarily unavailable." }, 503);
  }
});

