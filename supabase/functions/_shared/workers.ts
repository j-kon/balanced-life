import webpush from "web-push";
import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { sendViaProvider } from "./email.ts";

/**
 * Concurrency-safe email worker batch:
 * 1. Claims due jobs with PostgreSQL FOR UPDATE SKIP LOCKED (transactional first, expired locks recovered).
 * 2. Reserves a quota slot atomically via public.reserve_email_quota_slot() BEFORE calling Resend.
 * 3. Sends with provider-level Idempotency-Key header.
 * 4. Releases the quota slot if provider rejects the email so limits stay exact.
 */
export async function runEmailWorkerBatch(
  sql: SqlClient,
  config: EdgeEnvConfig,
  limit = 25,
) {
  const nowIso = new Date().toISOString();
  const claimed = await sql`SELECT * FROM public.claim_due_email_queue_jobs(${limit}, 120)`;
  let sent = 0;
  let deferred = 0;
  let failed = 0;

  for (const job of claimed) {
    const isTransactional = job.channel_kind === "transactional";
    const [slot] = await sql`
      SELECT * FROM public.reserve_email_quota_slot(
        ${String(job.channel_kind)},
        ${config.email.dailyLimit},
        ${config.email.monthlyLimit},
        ${config.email.transactionalReserve}
      )
    `;

    if (!slot || !slot.allowed) {
      const nextRetry = new Date(Date.now() + 60 * 60_000).toISOString();
      await sql`
        UPDATE public.email_queue
        SET status = 'retrying',
            next_attempt_at = ${nextRetry},
            locked_until = NULL,
            last_error = ${String(slot?.reason || "Deferred: sending limit reached.")},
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
      deferred++;
      continue;
    }

    const result = await sendViaProvider(config, {
      to: String(job.recipient_email),
      subject: String(job.subject),
      html: String(job.html_body),
      text: String(job.text_body),
      idempotencyKey: String(job.idempotency_key || `eq_${job.id}`),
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
      if (job.campaign_id) {
        await sql`
          UPDATE public.email_campaigns
          SET sent_count = sent_count + 1, updated_at = ${nowIso}
          WHERE id = ${Number(job.campaign_id)}
        `;
      }
      sent++;
    } else {
      await sql`SELECT public.release_email_quota_slot()`;
      if (attempts < maxAttempts) {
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
        deferred++;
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
        if (job.campaign_id) {
          await sql`
            UPDATE public.email_campaigns
            SET failed_count = failed_count + 1, updated_at = ${nowIso}
            WHERE id = ${Number(job.campaign_id)}
          `;
        }
        failed++;
      }
    }
  }

  return { claimed: claimed.length, sent, deferred, failed };
}

/**
 * Concurrency-safe Web Push notification worker batch:
 * Marks push_status = 'sent' ONLY when at least one active push subscription returns HTTP 2xx.
 */
export async function runNotificationWorkerBatch(
  sql: SqlClient,
  config: EdgeEnvConfig,
  limit = 25,
) {
  const nowIso = new Date().toISOString();
  const claimed = await sql`SELECT * FROM public.claim_due_notification_events(${limit}, 120)`;
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  if (config.webPush.configured && config.webPush.publicKey && config.webPush.privateKey) {
    webpush.setVapidDetails(
      config.webPush.subject,
      config.webPush.publicKey,
      config.webPush.privateKey,
    );
  }

  for (const ev of claimed) {
    const subs = await sql`
      SELECT id, endpoint, p256dh_key, auth_key
      FROM public.push_subscriptions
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
      skipped++;
      continue;
    }

    const payload = JSON.stringify({
      title: String(ev.title),
      body: String(ev.body),
      url: String(ev.action_url || "/dashboard"),
      category: String(ev.category),
      notificationId: Number(ev.id),
    });

    let deliveredCount = 0;
    let lastErr = "";

    for (const sub of subs) {
      try {
        const res = await webpush.sendNotification(
          {
            endpoint: String(sub.endpoint),
            keys: {
              p256dh: String(sub.p256dh_key),
              auth: String(sub.auth_key),
            },
          },
          payload,
        );
        const statusCode = Number((res as { statusCode?: number })?.statusCode || 201);
        await sql`
          INSERT INTO public.notification_deliveries (
            notification_event_id, push_subscription_id, status, status_code, error_message, delivered_at
          ) VALUES (
            ${Number(ev.id)}, ${Number(sub.id)}, 'sent', ${statusCode}, '', ${nowIso}
          )
        `;
        await sql`
          UPDATE public.push_subscriptions
          SET failure_count = 0, last_error = '', last_success_at = ${nowIso}, updated_at = ${nowIso}
          WHERE id = ${Number(sub.id)}
        `;
        deliveredCount++;
      } catch (err) {
        const pushErr = err as { statusCode?: number; message?: string };
        const code = Number(pushErr?.statusCode || 0);
        const msg = String(pushErr?.message || "Web Push delivery failed").slice(0, 300);
        lastErr = msg;
        const expired = code === 404 || code === 410;
        await sql`
          INSERT INTO public.notification_deliveries (
            notification_event_id, push_subscription_id, status, status_code, error_message, delivered_at
          ) VALUES (
            ${Number(ev.id)}, ${Number(sub.id)}, ${expired ? "expired" : "failed"}, ${code || null}, ${msg}, ${nowIso}
          )
        `;
        await sql`
          UPDATE public.push_subscriptions
          SET status = ${expired ? "expired" : "active"},
              failure_count = failure_count + 1,
              last_error = ${msg},
              updated_at = ${nowIso}
          WHERE id = ${Number(sub.id)}
        `;
      }
    }

    const attempts = Number(ev.delivery_attempts || 0) + 1;
    const maxAttempts = Number(ev.max_attempts || 3);

    if (deliveredCount > 0) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'sent',
            delivery_attempts = ${attempts},
            locked_until = NULL,
            push_sent_at = ${nowIso},
            last_error = ''
        WHERE id = ${Number(ev.id)}
      `;
      sent++;
    } else {
      const exhausted = attempts >= maxAttempts;
      await sql`
        UPDATE public.notification_events
        SET push_status = ${exhausted ? "failed" : "pending"},
            delivery_attempts = ${attempts},
            next_attempt_at = ${exhausted ? null : new Date(Date.now() + 5 * 60_000).toISOString()},
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${lastErr || "Push delivery failed"}
        WHERE id = ${Number(ev.id)}
      `;
      failed++;
    }
  }

  return { claimed: claimed.length, sent, skipped, failed };
}

