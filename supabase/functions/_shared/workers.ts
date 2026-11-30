import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { getReaderAccessSummary } from "./access.ts";
import {
  buildUnsubscribeUrl,
  enqueueEmail,
  renderEmailTemplate,
  sendViaProvider,
} from "./email.ts";
import { dispatchPendingPushNotifications } from "./notifications.ts";

function getLocalDateAndTime(now: Date, timezone: string): { localDate: string; localTime: string } {
  let tz = timezone || "Africa/Lagos";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
  } catch {
    tz = "Africa/Lagos";
  }
  const dateParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = dateParts.find((p) => p.type === "year")?.value || "2026";
  const month = dateParts.find((p) => p.type === "month")?.value || "01";
  const day = dateParts.find((p) => p.type === "day")?.value || "01";

  const timeParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const hour = timeParts.find((p) => p.type === "hour")?.value || "00";
  const minute = timeParts.find((p) => p.type === "minute")?.value || "00";

  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${hour}:${minute}`,
  };
}

/**
 * Evaluates due daily devotional email reminders and access-expiration email reminders.
 * Strictly respects reader preferences, bounce/complaint suppression, and idempotency keys.
 * Does nothing when email delivery is disabled.
 */
export async function evaluateScheduledEmailReminders(
  sql: SqlClient,
  config: EdgeEnvConfig,
  now = new Date(),
) {
  if (!config.email.enabled || !config.email.configured) {
    return {
      skipped: true,
      reason: "email_disabled",
      dailyEnqueued: 0,
      expiryEnqueued: 0,
    };
  }

  const nowIso = now.toISOString();
  let dailyEnqueued = 0;
  let expiryEnqueued = 0;

  // 1. Daily devotional reminders for opted-in, non-suppressed active readers
  const dailyCandidates = await sql`
    SELECT u.id, u.name, u.email,
           p.reminder_time, p.timezone, p.last_email_daily_reminder_date
    FROM public.users u
    INNER JOIN public.notification_preferences p ON p.user_id = u.id
    WHERE u.role = 'reader'
      AND u.status = 'active'
      AND p.email_daily_reminder_enabled = true
      AND p.email_suppressed_at IS NULL
    LIMIT 200
  `;

  for (const candidate of dailyCandidates) {
    const userId = Number(candidate.id);
    const { localDate, localTime } = getLocalDateAndTime(
      now,
      String(candidate.timezone || "Africa/Lagos"),
    );
    const reminderTime = String(candidate.reminder_time || "06:30");
    if (localTime < reminderTime) continue;
    if (String(candidate.last_email_daily_reminder_date || "") === localDate) continue;

    // Find today's published devotional (exact date match first, then same MM-DD for upcoming year)
    const mmdd = localDate.slice(5);
    const devRows = await sql`
      SELECT id, date, title, theme, bible_text, memory_verse, sample
      FROM public.devotionals
      WHERE published = true
        AND (date = ${localDate} OR right(date, 5) = ${mmdd})
      ORDER BY CASE WHEN date = ${localDate} THEN 0 ELSE 1 END, date ASC
      LIMIT 1
    `;
    const dev = devRows[0];
    if (!dev) continue;

    // Never expose locked premium devotional content (scripture, memory verse, reflection) to unauthorized readers.
    const isSample = Boolean(dev.sample);
    const access = isSample ? { hasAccess: true } : await getReaderAccessSummary(sql, userId);
    const canExposeContent = isSample || access.hasAccess;

    const unsubscribeUrl = buildUnsubscribeUrl(config, userId, "daily_reminder");
    const rendered = renderEmailTemplate(
      "daily_devotional_reminder",
      {
        name: String(candidate.name || "Reader"),
        devotionalTitle: String(dev.title),
        theme: String(dev.theme || ""),
        bibleText: canExposeContent ? String(dev.bible_text || "") : "",
        memoryVerse: canExposeContent ? String(dev.memory_verse || "") : "",
        actionUrl: canExposeContent
          ? `${config.appOrigin}/read/${Number(dev.id)}`
          : `${config.appOrigin}/dashboard`,
        unsubscribeUrl,
      },
      config.appOrigin,
    );

    const enq = await enqueueEmail(sql, {
      userId,
      recipientEmail: String(candidate.email),
      recipientName: String(candidate.name || ""),
      templateKey: "daily_devotional_reminder",
      channelKind: "optional_daily",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `email:daily:${userId}:${localDate}`,
    });

    if (enq.enqueued) {
      dailyEnqueued++;
    }
    await sql`
      UPDATE public.notification_preferences
      SET last_email_daily_reminder_date = ${localDate}, updated_at = ${nowIso}
      WHERE user_id = ${userId}
    `;
  }

  // 2. Online access expiration reminders (7, 3, and 1 day before expiry)
  const expiryCandidates = await sql`
    SELECT u.id, u.name, u.email, e.expires_at,
           p.last_email_expiry_reminder_for
    FROM public.users u
    INNER JOIN public.digital_entitlements e ON e.user_id = u.id
    LEFT JOIN public.notification_preferences p ON p.user_id = u.id
    WHERE u.role = 'reader'
      AND u.status = 'active'
      AND e.status = 'active'
      AND e.expires_at > ${nowIso}
      AND e.expires_at <= ${new Date(now.getTime() + 8 * 86400_000).toISOString()}
      AND COALESCE(p.subscription_alerts_enabled, true) = true
      AND p.email_suppressed_at IS NULL
    ORDER BY e.expires_at ASC
    LIMIT 200
  `;

  for (const row of expiryCandidates) {
    const userId = Number(row.id);
    const expiresAtMs = Date.parse(String(row.expires_at));
    if (!Number.isFinite(expiresAtMs)) continue;
    const daysLeft = Math.ceil((expiresAtMs - now.getTime()) / 86400_000);
    const bucket = daysLeft <= 1 ? 1 : daysLeft <= 3 ? 3 : daysLeft <= 7 ? 7 : null;
    if (!bucket) continue;

    const expiryDate = String(row.expires_at).slice(0, 10);
    const marker = `${expiryDate}:${bucket}d`;
    if (String(row.last_email_expiry_reminder_for || "") === marker) continue;

    const unsubscribeUrl = buildUnsubscribeUrl(config, userId, "expiry_reminder");
    const rendered = renderEmailTemplate(
      "online_access_expiry_reminder",
      {
        name: String(row.name || "Reader"),
        expiresAt: expiryDate,
        daysRemaining: String(daysLeft),
        actionUrl: `${config.appOrigin}/access`,
        unsubscribeUrl,
      },
      config.appOrigin,
    );

    const enq = await enqueueEmail(sql, {
      userId,
      recipientEmail: String(row.email),
      recipientName: String(row.name || ""),
      templateKey: "online_access_expiry_reminder",
      channelKind: "optional_expiry",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `email:expiry:${userId}:${marker}`,
    });

    if (enq.enqueued) {
      expiryEnqueued++;
    }
    await sql`
      INSERT INTO public.notification_preferences (user_id, last_email_expiry_reminder_for, updated_at)
      VALUES (${userId}, ${marker}, ${nowIso})
      ON CONFLICT (user_id) DO UPDATE SET
        last_email_expiry_reminder_for = ${marker},
        updated_at = ${nowIso}
    `;
  }

  return {
    skipped: false,
    dailyEnqueued,
    expiryEnqueued,
  };
}

/**
 * Concurrency-safe email worker batch:
 * 1. Guards on explicit EMAIL_DELIVERY_ENABLED + verified domain configuration.
 * 2. Claims due jobs with PostgreSQL FOR UPDATE SKIP LOCKED (transactional first, expired locks recovered).
 * 3. Re-checks bounce/complaint suppression before spending quota on optional emails.
 * 4. Reserves a quota slot atomically via public.reserve_email_quota_slot() BEFORE calling Resend.
 * 5. Sends with provider-level Idempotency-Key header and timeout.
 * 6. Releases the quota slot if provider rejects the email; avoids pointless retries on permanent 4xx errors.
 */
export async function runEmailWorkerBatch(
  sql: SqlClient,
  config: EdgeEnvConfig,
  limit = 25,
) {
  if (!config.email.enabled || !config.email.configured) {
    return {
      skipped: true,
      reason: "email_disabled",
      claimed: 0,
      sent: 0,
      deferred: 0,
      failed: 0,
      suppressed: 0,
    };
  }

  const nowIso = new Date().toISOString();
  const claimed = await sql`SELECT * FROM public.claim_due_email_queue_jobs(${limit}, 120)`;
  let sent = 0;
  let deferred = 0;
  let failed = 0;
  let suppressed = 0;
  const touchedCampaignIds = new Set<number>();

  for (const job of claimed) {
    const jobId = Number(job.id);
    const isTransactional = job.channel_kind === "transactional";
    if (job.campaign_id) touchedCampaignIds.add(Number(job.campaign_id));

    // Revalidate account status, bounce/complaint suppression, and email consent immediately before dispatch.
    if (job.admin_id) {
      const [adminRow] = await sql`
        SELECT status FROM public.admin_users WHERE id = ${Number(job.admin_id)} LIMIT 1
      `;
      if (!adminRow || String(adminRow.status) !== "active") {
        await sql`
          UPDATE public.email_queue
          SET status = 'skipped',
              locked_until = NULL,
              last_error = 'Skipped: administrator account is not active',
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        suppressed++;
        continue;
      }
    }

    if (job.user_id) {
      const [userRow] = await sql`
        SELECT u.status,
               p.email_suppressed_at,
               p.email_suppressed_reason,
               p.email_daily_reminder_enabled,
               p.email_announcements_enabled,
               p.email_community_updates_enabled,
               p.subscription_alerts_enabled
        FROM public.users u
        LEFT JOIN public.notification_preferences p ON p.user_id = u.id
        WHERE u.id = ${Number(job.user_id)}
        LIMIT 1
      `;

      if (!userRow || String(userRow.status) !== "active") {
        await sql`
          UPDATE public.email_queue
          SET status = 'skipped',
              locked_until = NULL,
              last_error = 'Skipped: reader account is not active',
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        if (job.campaign_id) {
          await sql`
            UPDATE public.email_campaigns
            SET skipped_count = skipped_count + 1, updated_at = ${nowIso}
            WHERE id = ${Number(job.campaign_id)}
          `;
        }
        suppressed++;
        continue;
      }

      if (!isTransactional) {
        const isSuppressed = Boolean(userRow.email_suppressed_at);
        const channel = String(job.channel_kind || "");
        const isOptedOut =
          (channel === "optional_daily" && userRow.email_daily_reminder_enabled !== true) ||
          ((channel === "optional_announcements" || channel === "optional") &&
            userRow.email_announcements_enabled !== true) ||
          (channel === "optional_community" && userRow.email_community_updates_enabled !== true) ||
          (channel === "optional_expiry" && userRow.subscription_alerts_enabled === false);

        if (isSuppressed || isOptedOut) {
          const reason = isSuppressed
            ? `Suppressed (${String(userRow.email_suppressed_reason || "bounce/complaint")})`
            : "Skipped: recipient unsubscribed from this optional email category";
          await sql`
            UPDATE public.email_queue
            SET status = ${isSuppressed ? "suppressed" : "skipped"},
                locked_until = NULL,
                last_error = ${reason},
                updated_at = ${nowIso}
            WHERE id = ${jobId}
          `;
          if (job.campaign_id) {
            await sql`
              UPDATE public.email_campaigns
              SET skipped_count = skipped_count + 1, updated_at = ${nowIso}
              WHERE id = ${Number(job.campaign_id)}
            `;
          }
          suppressed++;
          continue;
        }
      }
    } else if (!isTransactional && job.recipient_email) {
      const [prefByEmail] = await sql`
        SELECT u.status, p.email_suppressed_at, p.email_suppressed_reason
        FROM public.users u
        LEFT JOIN public.notification_preferences p ON p.user_id = u.id
        WHERE lower(u.email) = ${String(job.recipient_email).trim().toLowerCase()}
        LIMIT 1
      `;
      if (prefByEmail && (String(prefByEmail.status) !== "active" || prefByEmail.email_suppressed_at)) {
        const isSuppressed = Boolean(prefByEmail.email_suppressed_at);
        await sql`
          UPDATE public.email_queue
          SET status = ${isSuppressed ? "suppressed" : "skipped"},
              locked_until = NULL,
              last_error = ${
                isSuppressed
                  ? `Suppressed (${String(prefByEmail.email_suppressed_reason || "bounce/complaint")})`
                  : "Skipped: recipient account is not active"
              },
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        suppressed++;
        continue;
      }
    }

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
        WHERE id = ${jobId}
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
      idempotencyKey: String(job.idempotency_key || `eq_${jobId}`),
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
        WHERE id = ${jobId}
      `;
      await sql`
        INSERT INTO public.email_delivery_events (
          email_queue_id, event_type, provider_name, provider_event_id, detail, created_at
        ) VALUES (
          ${jobId}, 'sent', ${config.email.provider}, ${result.providerMessageId}, 'Accepted by provider', ${nowIso}
        )
        ON CONFLICT DO NOTHING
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
      const shouldRetry = result.retryable !== false && attempts < maxAttempts;
      if (shouldRetry) {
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
          WHERE id = ${jobId}
        `;
        deferred++;
      } else {
        await sql`
          UPDATE public.email_queue
          SET status = 'failed',
              attempts = ${attempts},
              locked_until = NULL,
              last_error = ${result.error || "Delivery failed permanently"},
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        await sql`
          INSERT INTO public.email_delivery_events (
            email_queue_id, event_type, provider_name, provider_event_id, detail, created_at
          ) VALUES (
            ${jobId}, 'failed', ${config.email.provider}, '', ${String(result.error || "Delivery failed permanently").slice(0, 400)}, ${nowIso}
          )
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

  // Mark touched campaigns completed when no pending/processing/retrying jobs remain.
  for (const campaignId of touchedCampaignIds) {
    const [remaining] = await sql`
      SELECT COUNT(*)::int AS n
      FROM public.email_queue
      WHERE campaign_id = ${campaignId}
        AND status IN ('pending', 'processing', 'retrying')
    `;
    if (Number(remaining?.n || 0) === 0) {
      await sql`
        UPDATE public.email_campaigns
        SET status = 'completed',
            completed_at = COALESCE(completed_at, ${nowIso}),
            updated_at = ${nowIso}
        WHERE id = ${campaignId}
          AND status IN ('queued', 'enqueueing', 'sending')
      `;
    }
  }

  return { skipped: false, claimed: claimed.length, sent, deferred, failed, suppressed };
}

/**
 * Neutralizes historical queued emails and campaigns created before `cutoffIso`
 * so enabling production email delivery never sends stale backlog messages.
 */
export async function neutralizeHistoricalPendingEmails(
  sql: SqlClient,
  cutoffIso = new Date().toISOString(),
) {
  const nowIso = new Date().toISOString();
  const cancelledJobs = await sql`
    UPDATE public.email_queue
    SET status = 'cancelled',
        locked_until = NULL,
        last_error = 'Cancelled during production email enablement cutover',
        updated_at = ${nowIso}
    WHERE status IN ('pending', 'retrying')
      AND created_at < ${cutoffIso}
    RETURNING id
  `;
  const cancelledCampaigns = await sql`
    UPDATE public.email_campaigns
    SET status = 'cancelled',
        pause_reason = 'Cancelled during production email enablement cutover',
        updated_at = ${nowIso}
    WHERE status IN ('scheduled', 'queued', 'enqueueing', 'sending', 'paused')
      AND created_at < ${cutoffIso}
    RETURNING id
  `;
  return {
    cancelledQueueJobs: cancelledJobs.length,
    cancelledCampaigns: cancelledCampaigns.length,
    cutoffIso,
  };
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
