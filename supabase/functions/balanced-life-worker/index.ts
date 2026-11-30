import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getEdgeConfig } from "../_shared/config.ts";
import { getSql } from "../_shared/db.ts";
import { safeEqualStrings } from "../_shared/crypto.ts";
import { jsonResponse } from "../_shared/http.ts";
import {
  evaluateScheduledEmailReminders,
  runEmailWorkerBatch,
} from "../_shared/workers.ts";
import { runFullNotificationWorkerCycle } from "../_shared/notifications.ts";
import { logStructuredError, sanitizeRequestId } from "../_shared/telemetry.ts";

/**
 * Scheduled Background Worker Edge Function.
 * Protected by constant-time `X-Worker-Secret` verification against `WORKER_SECRET`
 * or the encrypted `balanced_life_worker_secret` stored in Supabase Vault.
 *
 * Modes (via `?mode=` query param or JSON `{ mode }`):
 * - `notifications` (default): Notification-only mode — processes due scheduled admin campaigns,
 *   evaluates scheduled reader reminders (daily/unread/expiry), and dispatches pending Web Push
 *   deliveries WITHOUT touching or processing any email jobs.
 * - `email`: Email queue batch only (only executes when `config.email.configured` is true).
 * - `all`: Runs notification cycle and (only when `config.email.configured` is true) email batch.
 */
Deno.serve(async (req: Request): Promise<Response> => {
  const requestId = sanitizeRequestId(req.headers.get("x-request-id"));
  const extraHeaders = { "X-Request-Id": requestId };
  if (req.method !== "POST") {
    return jsonResponse({ message: "Method not allowed." }, 405, [], extraHeaders);
  }

  try {
    const config = getEdgeConfig();
    const providedSecret = (req.headers.get("x-worker-secret") || "").trim();
    if (!providedSecret) {
      return jsonResponse({ message: "Unauthorized worker invocation." }, 401, [], extraHeaders);
    }

    const sql = getSql();
    let authorized = Boolean(
      config.workerSecret && safeEqualStrings(providedSecret, config.workerSecret),
    );
    if (!authorized) {
      try {
        const [vaultRow] = await sql`
          SELECT decrypted_secret
          FROM vault.decrypted_secrets
          WHERE name = 'balanced_life_worker_secret'
          ORDER BY created_at DESC
          LIMIT 1
        `;
        const vaultSecret = vaultRow?.decrypted_secret
          ? String(vaultRow.decrypted_secret).trim()
          : "";
        if (vaultSecret && safeEqualStrings(providedSecret, vaultSecret)) {
          authorized = true;
        }
      } catch {
        // Vault unavailable; keep authorized = false
      }
    }

    if (!authorized) {
      return jsonResponse({ message: "Unauthorized worker invocation." }, 401, [], extraHeaders);
    }

    const url = new URL(req.url);
    let requestedMode = (url.searchParams.get("mode") || "").trim().toLowerCase();
    if (!requestedMode) {
      try {
        const raw = await req.text();
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as { mode?: string };
          if (typeof parsed.mode === "string") {
            requestedMode = parsed.mode.trim().toLowerCase();
          }
        }
      } catch {
        // Ignore empty or non-JSON body
      }
    }

    const mode =
      requestedMode === "email" || requestedMode === "all" || requestedMode === "notifications"
        ? requestedMode
        : "notifications";

    const notifications =
      mode === "notifications" || mode === "all"
        ? await runFullNotificationWorkerCycle(sql, config, { limit: 25 })
        : null;

    const emailEnabledForMode =
      (mode === "email" || mode === "all") && config.email.enabled && config.email.configured;

    const emailReminders = emailEnabledForMode
      ? await evaluateScheduledEmailReminders(sql, config)
      : {
          skipped: true,
          reason: mode === "notifications" ? "notification_only_mode" : "email_disabled",
        };

    const emailQueue = emailEnabledForMode
      ? await runEmailWorkerBatch(sql, config, 25)
      : {
          skipped: true,
          reason: mode === "notifications" ? "notification_only_mode" : "email_disabled",
        };

    return jsonResponse(
      {
        ok: true,
        mode,
        requestId,
        timestamp: new Date().toISOString(),
        notifications,
        emailReminders,
        emailQueue,
      },
      200,
      [],
      extraHeaders,
    );
  } catch (err) {
    logStructuredError({
      service: "balanced-life-worker",
      requestId,
      route: "/balanced-life-worker",
      method: "POST",
      statusCode: 500,
      error: err,
    });
    return jsonResponse(
      { ok: false, message: "Worker execution failed.", requestId },
      500,
      [],
      extraHeaders,
    );
  }
});
