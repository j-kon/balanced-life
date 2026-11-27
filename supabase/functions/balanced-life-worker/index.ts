import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getEdgeConfig } from "../_shared/config.ts";
import { getSql } from "../_shared/db.ts";
import { safeEqualStrings } from "../_shared/crypto.ts";
import { jsonResponse } from "../_shared/http.ts";
import { runEmailWorkerBatch, runNotificationWorkerBatch } from "../_shared/workers.ts";

/**
 * Scheduled Background Worker Edge Function.
 * Protected by constant-time `X-Worker-Secret` verification.
 * Uses PostgreSQL FOR UPDATE SKIP LOCKED + atomic quota reservation + Resend Idempotency-Key + real Web Push VAPID.
 */
Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return jsonResponse({ message: "Method not allowed." }, 405);
  }

  const config = getEdgeConfig();
  const providedSecret = (req.headers.get("x-worker-secret") || "").trim();
  if (!config.workerSecret || !safeEqualStrings(providedSecret, config.workerSecret)) {
    return jsonResponse({ message: "Unauthorized worker invocation." }, 401);
  }

  const sql = getSql();
  const [emailQueue, notifications] = await Promise.all([
    runEmailWorkerBatch(sql, config, 25),
    runNotificationWorkerBatch(sql, config, 25),
  ]);

  return jsonResponse({
    ok: true,
    timestamp: new Date().toISOString(),
    emailQueue,
    notifications,
  });
});

