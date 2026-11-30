import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { sendViaProvider } from "./email.ts";
import { dispatchPendingPushNotifications } from "./notifications.ts";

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
  return await dispatchPendingPushNotifications(sql, config, limit);
}

