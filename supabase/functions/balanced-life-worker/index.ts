import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { getEdgeConfig } from "../_shared/config.ts";
import { getSql } from "../_shared/db.ts";
import { safeEqualStrings } from "../_shared/crypto.ts";
import { jsonResponse } from "../_shared/http.ts";
import { getEmailQuotaSnapshot, sendViaProvider } from "../_shared/email.ts";

/**
 * Scheduled Background Worker Edge Function.
 * Replaces continuous Node setInterval workers with secure, scheduled invocations
 * (via Supabase pg_cron + pg_net or Vercel Cron) using PostgreSQL FOR UPDATE SKIP LOCKED.
 *
 * Authentication: requires header `X-Worker-Secret: <WORKER_SECRET>`.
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
  const nowIso = new Date().toISOString();

  // 1. Concurrency-safe email queue processing (transactional priority + quota enforcement)
  const claimedEmails = await sql`SELECT * FROM public.claim_due_email_queue_jobs(25, 120)`;
  let emailsSent = 0;
  let emailsDeferred = 0;
  let emailsFailed = 0;

  for (const job of claimedEmails) {
    const quota = await getEmailQuotaSnapshot(sql, config);
    const isTransactional = job.channel_kind === "transactional";
    const allowed = isTransactional ? quota.transactionalCanSend : quota.campaignCanSend;

    if (!allowed) {
      const nextRetry = new Date(Date.now() + 60 * 60_000).toISOString();
      await sql`
        UPDATE public.email_queue
        SET status = 'retrying',
            next_attempt_at = ${nextRetry},
            locked_until = NULL,
            last_error = 'Deferred: daily/monthly free-tier sending limit reached.',
            updated_at = ${nowIso}
        WHERE id = ${Number(job.id)}
      `;
      if (!isTransactional && job.campaign_id) {
        await sql`
          UPDATE public.email_campaigns
          SET status = 'paused',
              pause_reason = 'Paused automatically: free-tier sending capacity reserved for transactional emails.',
              updated_at = ${nowIso}
          WHERE id = ${Number(job.campaign_id)} AND status IN ('scheduled', 'queued', 'enqueueing', 'sending')
        `;
      }
      emailsDeferred++;
      continue;
    }

    const result = await sendViaProvider(config, {
      to: String(job.recipient_email),
      subject: String(job.subject),
      html: String(job.html_body),
      text: String(job.text_body),
    });

    const attempts = Number(job.attempts || 0) + 1;
    const maxAttempts = Number(job.max_attempts || 5);

    if (result.ok) {
      await sql`
        UPDATE public.email_queue
        SET status = 'sent',
            provider_name = ${config.email.provider},
            provider_message_id = ${result.providerMessageId},
            attempts = ${attempts},
            sent_at = ${nowIso},
            locked_until = NULL,
            last_error = '',
            updated_at = ${nowIso}
        WHERE id = ${Number(job.id)}
      `;
      await sql`
        INSERT INTO public.email_delivery_events (
          email_queue_id, event_type, provider_name, provider_event_id, detail, created_at
        ) VALUES (
          ${Number(job.id)}, 'sent', ${config.email.provider}, ${result.providerMessageId}, 'Accepted by provider', ${nowIso}
        )
      `;
      emailsSent++;
    } else if (attempts < maxAttempts) {
      const backoffMs = Math.min(3600_000, 60_000 * 2 ** (attempts - 1));
      const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
      await sql`
        UPDATE public.email_queue
        SET status = 'retrying',
            attempts = ${attempts},
            next_attempt_at = ${nextAttemptAt},
            locked_until = NULL,
            last_error = ${result.error || "Delivery failed"},
            updated_at = ${nowIso}
        WHERE id = ${Number(job.id)}
      `;
      emailsDeferred++;
    } else {
      await sql`
        UPDATE public.email_queue
        SET status = 'failed',
            attempts = ${attempts},
            locked_until = NULL,
            last_error = ${result.error || "Max retry attempts reached"},
            updated_at = ${nowIso}
        WHERE id = ${Number(job.id)}
      `;
      emailsFailed++;
    }
  }

  // 2. Concurrency-safe notification queue claim (push_status = 'sent' ONLY after actual push delivery!)
  const claimedNotifs = await sql`SELECT * FROM public.claim_due_notification_events(25, 120)`;
  let notificationsSkipped = 0;
  let notificationsFailed = 0;

  for (const ev of claimedNotifs) {
    const subs = await sql`
      SELECT id FROM public.push_subscriptions
      WHERE user_id = ${Number(ev.user_id)} AND status = 'active'
    `;
    if (subs.length === 0 || !config.webPush.configured) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'skipped',
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${subs.length === 0 ? "No active push subscriptions" : "Web Push VAPID is not configured"}
        WHERE id = ${Number(ev.id)}
      `;
      notificationsSkipped++;
      continue;
    }

    // Never mark push_status = 'sent' without an actual successful Web Push HTTP 201 response.
    const attempts = Number(ev.delivery_attempts || 0) + 1;
    const maxAttempts = Number(ev.max_attempts || 3);
    const exhausted = attempts >= maxAttempts;
    const nextAttemptAt = exhausted
      ? null
      : new Date(Date.now() + 5 * 60_000).toISOString();

    await sql`
      UPDATE public.notification_events
      SET push_status = ${exhausted ? "failed" : "pending"},
          delivery_attempts = ${attempts},
          next_attempt_at = ${nextAttemptAt},
          locked_until = NULL,
          push_sent_at = NULL,
          last_error = 'Web Push transport adapter not yet enabled in Edge worker'
      WHERE id = ${Number(ev.id)}
    `;
    notificationsFailed++;
  }

  return jsonResponse({
    ok: true,
    timestamp: nowIso,
    emailQueue: {
      claimed: claimedEmails.length,
      sent: emailsSent,
      deferred: emailsDeferred,
      failed: emailsFailed,
    },
    notifications: {
      claimed: claimedNotifs.length,
      sent: 0,
      skipped: notificationsSkipped,
      failed: notificationsFailed,
    },
  });
});

