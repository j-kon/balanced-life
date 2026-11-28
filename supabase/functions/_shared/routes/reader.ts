import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import { requireUser } from "../auth.ts";
import { getReaderAccessSummary } from "../access.ts";
import { getAppSettings } from "../settings.ts";
import { newToken } from "../crypto.ts";
import {
  initializePaystackTransaction,
  settleDigitalPurchaseTransactionally,
  verifyPaystackTransaction,
} from "../payments.ts";

export function registerReaderRoutes(router: EdgeRouter, sql: SqlClient) {
  router.get("/api/v1/me/dashboard", async (ctx) => {
    const user = requireUser(ctx);
    const [access, completedRows, bookmarkRows, journalRows, unreadNotifRows] =
      await Promise.all([
        getReaderAccessSummary(sql, user.id),
        sql`SELECT devotional_id, completed_at FROM public.reading_progress WHERE user_id = ${user.id}`,
        sql`SELECT devotional_id FROM public.bookmarks WHERE user_id = ${user.id}`,
        sql`SELECT COUNT(*)::int AS n FROM public.journal_entries WHERE user_id = ${user.id}`,
        sql`SELECT COUNT(*)::int AS n FROM public.notification_events WHERE user_id = ${user.id} AND read_at IS NULL`,
      ]);
    return {
      user,
      access,
      stats: {
        completedCount: completedRows.length,
        bookmarksCount: bookmarkRows.length,
        journalCount: Number(journalRows[0]?.n || 0),
        unreadNotifications: Number(unreadNotifRows[0]?.n || 0),
      },
    };
  });

  router.get("/api/v1/me/printed-orders", async (ctx) => {
    const user = requireUser(ctx);
    const orders = await sql`
      SELECT * FROM public.printed_orders
      WHERE user_id = ${user.id} OR email = ${user.email}
      ORDER BY id DESC
    `;
    return { items: orders };
  });

  router.get("/api/v1/me/progress", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT rp.devotional_id AS "devotionalId", rp.completed_at AS "completedAt",
             d.date, d.title, d.theme
      FROM public.reading_progress rp
      INNER JOIN public.devotionals d ON d.id = rp.devotional_id
      WHERE rp.user_id = ${user.id}
      ORDER BY rp.completed_at DESC
    `;
    return { items: rows };
  });

  router.post("/api/v1/me/progress/:id", async (ctx) => {
    const user = requireUser(ctx);
    const devotionalId = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const existing = await sql`
      SELECT 1 FROM public.reading_progress
      WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      LIMIT 1
    `;
    if (existing.length > 0) {
      await sql`
        DELETE FROM public.reading_progress
        WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      `;
      return { completed: false };
    }
    await sql`
      INSERT INTO public.reading_progress (user_id, devotional_id, completed_at)
      VALUES (${user.id}, ${devotionalId}, ${nowIso})
      ON CONFLICT (user_id, devotional_id) DO NOTHING
    `;
    return { completed: true };
  });

  router.get("/api/v1/me/bookmarks", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT b.devotional_id AS "devotionalId", b.created_at AS "createdAt",
             d.id, d.date, d.title, d.theme, d.sample
      FROM public.bookmarks b
      INNER JOIN public.devotionals d ON d.id = b.devotional_id
      WHERE b.user_id = ${user.id} AND d.published = true
      ORDER BY b.created_at DESC
    `;
    return { items: rows };
  });

  router.post("/api/v1/me/bookmarks/:id", async (ctx) => {
    const user = requireUser(ctx);
    const devotionalId = z.coerce.number().int().positive().parse(ctx.params.id);
    const existing = await sql`
      SELECT 1 FROM public.bookmarks
      WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      LIMIT 1
    `;
    if (existing.length > 0) {
      await sql`
        DELETE FROM public.bookmarks
        WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      `;
      return { saved: false };
    }
    await sql`
      INSERT INTO public.bookmarks (user_id, devotional_id, created_at)
      VALUES (${user.id}, ${devotionalId}, ${new Date().toISOString()})
      ON CONFLICT (user_id, devotional_id) DO NOTHING
    `;
    return { saved: true };
  });

  // Private journals — strictly owner-scoped by user.id
  router.get("/api/v1/me/journal", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT id, user_id AS "userId", devotional_id AS "devotionalId",
             title, lesson_learned AS "lessonLearned", body,
             action_step AS "actionStep", prayer_focus AS "prayerFocus",
             created_at AS "createdAt", updated_at AS "updatedAt"
      FROM public.journal_entries
      WHERE user_id = ${user.id}
      ORDER BY updated_at DESC, id DESC
    `;
    return rows;
  });

  router.post("/api/v1/me/journal", async (ctx) => {
    const user = requireUser(ctx);
    const data = z
      .object({
        devotionalId: z.number().int().positive().optional(),
        title: z.string().trim().max(200).default(""),
        lessonLearned: z.string().trim().max(2000).default(""),
        body: z.string().trim().min(1).max(10000),
        actionStep: z.string().trim().max(2000).default(""),
        prayerFocus: z.string().trim().max(2000).default(""),
      })
      .parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [row] = await sql`
      INSERT INTO public.journal_entries (
        user_id, devotional_id, title, lesson_learned, body,
        action_step, prayer_focus, created_at, updated_at
      ) VALUES (
        ${user.id}, ${data.devotionalId ?? null}, ${data.title}, ${data.lessonLearned},
        ${data.body}, ${data.actionStep}, ${data.prayerFocus}, ${nowIso}, ${nowIso}
      )
      RETURNING id, user_id AS "userId", devotional_id AS "devotionalId",
                title, lesson_learned AS "lessonLearned", body,
                action_step AS "actionStep", prayer_focus AS "prayerFocus",
                created_at AS "createdAt", updated_at AS "updatedAt"
    `;
    return row;
  });

  router.put("/api/v1/me/journal/:id", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        title: z.string().trim().max(200).optional(),
        lessonLearned: z.string().trim().max(2000).optional(),
        body: z.string().trim().min(1).max(10000),
        actionStep: z.string().trim().max(2000).optional(),
        prayerFocus: z.string().trim().max(2000).optional(),
      })
      .parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [row] = await sql`
      UPDATE public.journal_entries
      SET title = COALESCE(${data.title ?? null}, title),
          lesson_learned = COALESCE(${data.lessonLearned ?? null}, lesson_learned),
          body = ${data.body},
          action_step = COALESCE(${data.actionStep ?? null}, action_step),
          prayer_focus = COALESCE(${data.prayerFocus ?? null}, prayer_focus),
          updated_at = ${nowIso}
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING id, user_id AS "userId", devotional_id AS "devotionalId",
                title, lesson_learned AS "lessonLearned", body,
                action_step AS "actionStep", prayer_focus AS "prayerFocus",
                created_at AS "createdAt", updated_at AS "updatedAt"
    `;
    if (!row) throw new HttpError(404, "Journal entry not found.");
    return row;
  });

  router.delete("/api/v1/me/journal/:id", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const deleted = await sql`
      DELETE FROM public.journal_entries
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING id
    `;
    if (deleted.length === 0) throw new HttpError(404, "Journal entry not found.");
    return { ok: true };
  });

  // Retired recurring subscription checkout returns 410 Gone (business rule: no auto-renewal)
  router.post("/api/v1/me/checkout/initiate", () => {
    throw new HttpError(
      410,
      "Recurring subscription checkout has been retired. Use the one-time 12-month Digital Edition purchase (₦3,500) instead.",
    );
  });

  router.post("/api/v1/subscriptions/checkout", () => {
    throw new HttpError(
      410,
      "Recurring subscription checkout has been retired. Use the one-time 12-month Digital Edition purchase (₦3,500) instead.",
    );
  });

  router.post("/api/v1/subscriptions/verify", () => {
    throw new HttpError(
      410,
      "Recurring subscription verification has been retired. Use /api/v1/digital-purchases/verify instead.",
    );
  });

  router.get("/api/v1/me/subscription", async (ctx) => {
    const user = requireUser(ctx);
    const [access, subRows, paymentRows] = await Promise.all([
      getReaderAccessSummary(sql, user.id),
      sql`SELECT * FROM public.subscriptions WHERE user_id = ${user.id} ORDER BY id DESC LIMIT 1`,
      sql`SELECT * FROM public.payments WHERE user_id = ${user.id} ORDER BY id DESC LIMIT 20`,
    ]);
    return {
      access,
      subscription: subRows[0] || null,
      payments: paymentRows,
      autoRenewalSupported: false,
    };
  });

  router.patch("/api/v1/me/subscription", async (ctx) => {
    const user = requireUser(ctx);
    const data = z.object({
      renewalMode: z.enum(["manual", "automatic"]).optional(),
      cancelAtPeriodEnd: z.boolean().optional(),
    }).parse(ctx.body || {});
    if (data.renewalMode === "automatic") {
      throw new HttpError(400, "Automatic recurring charges are not enabled. Renewal is manual only.");
    }
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.subscriptions
      SET renewal_mode = 'manual',
          cancel_at_period_end = COALESCE(${data.cancelAtPeriodEnd ?? null}, cancel_at_period_end),
          updated_at = ${nowIso}
      WHERE user_id = ${user.id}
      RETURNING *
    `;
    return { subscription: updated || null };
  });

  // Canonical digital-purchases routes (matching original Fastify paths)
  router.post("/api/v1/digital-purchases/checkout", async (ctx) => {
    const user = requireUser(ctx);
    const data = z.object({
      paymentMethod: z.enum(["paystack", "bank_transfer"]).default("paystack"),
      currency: z.enum(["NGN", "USD", "GBP"]).default("NGN"),
      transferReference: z.string().trim().max(120).default(""),
      payerNote: z.string().trim().max(1000).default(""),
    }).parse(ctx.body || {});
    const settings = await getAppSettings(sql);
    const nowIso = new Date().toISOString();
    const reference = `BLD_${user.id}_${newToken(6)}`;

    if (data.paymentMethod === "bank_transfer") {
      if (!settings.bankTransferEnabled) {
        throw new HttpError(400, "Bank transfer is currently disabled.");
      }
      const [purchase] = await sql`
        INSERT INTO public.digital_purchases (
          user_id, product_code, product_name, amount_kobo, currency,
          payment_method, reference, transfer_reference, payer_note,
          status, duration_months, is_renewal, created_at, updated_at
        ) VALUES (
          ${user.id}, 'digital_2027', 'The Balanced Life Devotional — 2027 Digital Edition',
          ${settings.digitalEditionPriceKobo}, ${data.currency},
          'bank_transfer', ${reference}, ${data.transferReference}, ${data.payerNote},
          ${data.transferReference ? "verifying_transfer" : "pending"},
          ${settings.digitalAccessDurationMonths}, false, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      return { purchase, reference };
    }

    const init = await initializePaystackTransaction(ctx.config, {
      email: user.email,
      amountKobo: settings.digitalEditionPriceKobo,
      reference,
      callbackUrl: `${ctx.config.appOrigin}/online-access?reference=${encodeURIComponent(reference)}`,
      metadata: { kind: "digital_2027", userId: user.id },
    });

    const [purchase] = await sql`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency,
        payment_method, reference, authorization_url, status,
        duration_months, is_renewal, created_at, updated_at
      ) VALUES (
        ${user.id}, 'digital_2027', 'The Balanced Life Devotional — 2027 Digital Edition',
        ${settings.digitalEditionPriceKobo}, 'NGN',
        'paystack', ${init.reference}, ${init.authorizationUrl}, 'pending',
        ${settings.digitalAccessDurationMonths}, false, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    return { purchase, reference: init.reference, authorizationUrl: init.authorizationUrl };
  });

  router.post("/api/v1/digital-purchases/verify", async (ctx) => {
    requireUser(ctx);
    const { reference } = z.object({ reference: z.string().trim().min(6).max(120) }).parse(ctx.body);
    return await settleDigitalPurchaseTransactionally(sql, reference, await verifyPaystackTransaction(ctx.config, reference));
  });

  router.post("/api/v1/digital-purchases/:id/transfer-proof", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      transferReference: z.string().trim().min(3).max(120),
      payerNote: z.string().trim().max(1000).default(""),
    }).parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.digital_purchases
      SET transfer_reference = ${data.transferReference},
          payer_note = ${data.payerNote},
          status = 'verifying_transfer',
          updated_at = ${nowIso}
      WHERE id = ${id} AND user_id = ${user.id} AND payment_method = 'bank_transfer'
      RETURNING *
    `;
    if (!updated) throw new HttpError(404, "Bank transfer purchase not found.");
    return { purchase: updated };
  });

  router.get("/api/v1/me/digital-edition", async (ctx) => {
    const user = requireUser(ctx);
    const [access, purchases, entitlements, settings] = await Promise.all([
      getReaderAccessSummary(sql, user.id),
      sql`SELECT * FROM public.digital_purchases WHERE user_id = ${user.id} ORDER BY id DESC LIMIT 10`,
      sql`SELECT * FROM public.digital_entitlements WHERE user_id = ${user.id} ORDER BY id DESC LIMIT 1`,
      getAppSettings(sql),
    ]);
    const latestEnt = entitlements[0] ?? null;
    const nowMs = Date.now();
    const expiresMs = latestEnt?.expires_at ? Date.parse(String(latestEnt.expires_at)) : NaN;
    const daysRemaining = Number.isFinite(expiresMs)
      ? Math.max(0, Math.ceil((expiresMs - nowMs) / 86400000))
      : null;
    const entitlement = latestEnt
      ? {
          id: Number(latestEnt.id),
          userId: Number(latestEnt.user_id),
          editionYear: Number(latestEnt.edition_year || 2027),
          accessScope: String(latestEnt.access_scope || settings.digitalEditionScope || "edition_2027"),
          status: String(latestEnt.status || "active"),
          source: String(latestEnt.source || "paystack"),
          startsAt: latestEnt.starts_at ? String(latestEnt.starts_at) : null,
          expiresAt: latestEnt.expires_at ? String(latestEnt.expires_at) : null,
          grantedAt: String(latestEnt.granted_at || latestEnt.created_at),
          legacyPersistent: Boolean(latestEnt.legacy_persistent),
          revokeReason: latestEnt.revoke_reason ? String(latestEnt.revoke_reason) : null,
          daysRemaining,
        }
      : null;
    return {
      entitlement,
      active: Boolean(access.hasFullAccess),
      access,
      purchases,
      product: {
        editionYear: 2027,
        amountKobo: settings.digitalEditionPriceKobo,
        durationMonths: settings.digitalAccessDurationMonths,
        available: settings.digitalEditionAvailability === "available",
        accessScope: settings.digitalEditionScope || "edition_2027",
        note: settings.digitalEditionNote || "",
      },
      paymentProvider: {
        name: "paystack",
        configured: ctx.config.paystack.configured,
        publicKey: ctx.config.paystack.publicKey,
      },
      bankTransfer: {
        enabled: Boolean(settings.bankTransferEnabled),
        instructions: settings.bankTransferInstructions || "",
        accounts: settings.bankAccounts || [],
      },
      priceKobo: settings.digitalEditionPriceKobo,
      durationMonths: settings.digitalAccessDurationMonths,
      availability: settings.digitalEditionAvailability,
      autoRenewalSupported: false,
    };
  });

  router.post("/api/v1/me/digital-edition/purchase", async (ctx) => {
    const user = requireUser(ctx);
    const data = z
      .object({
        paymentMethod: z.enum(["paystack", "bank_transfer"]).default("paystack"),
        currency: z.enum(["NGN", "USD", "GBP"]).default("NGN"),
        transferReference: z.string().trim().max(120).default(""),
        payerNote: z.string().trim().max(1000).default(""),
      })
      .parse(ctx.body);
    const settings = await getAppSettings(sql);
    const nowIso = new Date().toISOString();
    const reference = `BLD_${user.id}_${newToken(6)}`;

    if (data.paymentMethod === "bank_transfer") {
      if (!settings.bankTransferEnabled) {
        throw new HttpError(400, "Bank transfer is currently disabled.");
      }
      const [purchase] = await sql`
        INSERT INTO public.digital_purchases (
          user_id, product_code, product_name, amount_kobo, currency,
          payment_method, reference, transfer_reference, payer_note,
          status, duration_months, is_renewal, created_at, updated_at
        ) VALUES (
          ${user.id}, 'digital_2027', 'The Balanced Life Devotional — 2027 Digital Edition',
          ${settings.digitalEditionPriceKobo}, ${data.currency},
          'bank_transfer', ${reference}, ${data.transferReference}, ${data.payerNote},
          ${data.transferReference ? "verifying_transfer" : "pending"},
          ${settings.digitalAccessDurationMonths}, false, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      return { purchase, reference };
    }

    const init = await initializePaystackTransaction(ctx.config, {
      email: user.email,
      amountKobo: settings.digitalEditionPriceKobo,
      reference,
      callbackUrl: `${ctx.config.appOrigin}/online-access?reference=${encodeURIComponent(reference)}`,
      metadata: { kind: "digital_2027", userId: user.id },
    });

    const [purchase] = await sql`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency,
        payment_method, reference, authorization_url, status,
        duration_months, is_renewal, created_at, updated_at
      ) VALUES (
        ${user.id}, 'digital_2027', 'The Balanced Life Devotional — 2027 Digital Edition',
        ${settings.digitalEditionPriceKobo}, 'NGN',
        'paystack', ${init.reference}, ${init.authorizationUrl}, 'pending',
        ${settings.digitalAccessDurationMonths}, false, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    return { purchase, reference: init.reference, authorizationUrl: init.authorizationUrl };
  });

  router.post("/api/v1/me/digital-edition/verify", async (ctx) => {
    requireUser(ctx);
    const { reference } = z.object({ reference: z.string().trim().min(6).max(120) }).parse(ctx.body);
    const verification = await verifyPaystackTransaction(ctx.config, reference);
    return await settleDigitalPurchaseTransactionally(sql, reference, verification);
  });

  router.get("/api/v1/me/notifications", async (ctx) => {
    const user = requireUser(ctx);
    const [items, prefsRows] = await Promise.all([
      sql`
        SELECT * FROM public.notification_events
        WHERE user_id = ${user.id}
        ORDER BY id DESC LIMIT 50
      `,
      sql`SELECT * FROM public.notification_preferences WHERE user_id = ${user.id} LIMIT 1`,
    ]);
    return {
      items,
      unreadCount: items.filter((n) => !n.read_at).length,
      preferences: prefsRows[0] || null,
    };
  });

  router.post("/api/v1/me/notifications/read-all", async (ctx) => {
    const user = requireUser(ctx);
    await sql`
      UPDATE public.notification_events
      SET read_at = ${new Date().toISOString()}
      WHERE user_id = ${user.id} AND read_at IS NULL
    `;
    return { unreadCount: 0 };
  });

  router.post("/api/v1/me/notifications/:id/read", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    await sql`
      UPDATE public.notification_events
      SET read_at = ${new Date().toISOString()}
      WHERE id = ${id} AND user_id = ${user.id} AND read_at IS NULL
    `;
    return { ok: true };
  });

  router.patch("/api/v1/me/notifications/preferences", async (ctx) => {
    const user = requireUser(ctx);
    const body = (ctx.body || {}) as Record<string, unknown>;
    const nowIso = new Date().toISOString();
    await sql`
      INSERT INTO public.notification_preferences (user_id, updated_at)
      VALUES (${user.id}, ${nowIso})
      ON CONFLICT (user_id) DO NOTHING
    `;
    const [updated] = await sql`
      UPDATE public.notification_preferences
      SET notifications_enabled = COALESCE(${typeof body.notificationsEnabled === "boolean" ? body.notificationsEnabled : null}, notifications_enabled),
          daily_reminder_enabled = COALESCE(${typeof body.dailyReminderEnabled === "boolean" ? body.dailyReminderEnabled : null}, daily_reminder_enabled),
          unread_reminder_enabled = COALESCE(${typeof body.unreadReminderEnabled === "boolean" ? body.unreadReminderEnabled : null}, unread_reminder_enabled),
          reminder_time = COALESCE(${typeof body.reminderTime === "string" ? body.reminderTime : null}, reminder_time),
          timezone = COALESCE(${typeof body.timezone === "string" ? body.timezone : null}, timezone),
          announcements_enabled = COALESCE(${typeof body.announcementsEnabled === "boolean" ? body.announcementsEnabled : null}, announcements_enabled),
          email_daily_reminder_enabled = COALESCE(${typeof body.emailDailyReminderEnabled === "boolean" ? body.emailDailyReminderEnabled : null}, email_daily_reminder_enabled),
          email_announcements_enabled = COALESCE(${typeof body.emailAnnouncementsEnabled === "boolean" ? body.emailAnnouncementsEnabled : null}, email_announcements_enabled),
          email_community_updates_enabled = COALESCE(${typeof body.emailCommunityUpdatesEnabled === "boolean" ? body.emailCommunityUpdatesEnabled : null}, email_community_updates_enabled),
          updated_at = ${nowIso}
      WHERE user_id = ${user.id}
      RETURNING *
    `;
    return { preferences: updated };
  });

  router.post("/api/v1/me/notifications/push-subscribe", async (ctx) => {
    const user = requireUser(ctx);
    const body = (ctx.body || {}) as {
      endpoint?: string;
      p256dhKey?: string;
      authKey?: string;
      p256dh?: string;
      auth?: string;
      keys?: { p256dh?: string; auth?: string };
      userAgent?: string;
      deviceLabel?: string;
    };
    const endpoint = String(body.endpoint || "").trim();
    const p256dhKey = String(body.p256dhKey || body.p256dh || body.keys?.p256dh || "").trim();
    const authKey = String(body.authKey || body.auth || body.keys?.auth || "").trim();
    if (!endpoint || !p256dhKey || !authKey) {
      throw new HttpError(400, "Push subscription endpoint and keys (p256dh, auth) are required.");
    }
    const nowIso = new Date().toISOString();
    const [sub] = await sql`
      INSERT INTO public.push_subscriptions (
        user_id, endpoint, p256dh_key, auth_key, user_agent, device_label,
        status, failure_count, last_error, created_at, updated_at
      ) VALUES (
        ${user.id}, ${endpoint}, ${p256dhKey}, ${authKey},
        ${String(body.userAgent || ctx.userAgent || "").slice(0, 500)},
        ${String(body.deviceLabel || "Browser Device").slice(0, 80)},
        'active', 0, '', ${nowIso}, ${nowIso}
      )
      ON CONFLICT (endpoint) DO UPDATE
      SET user_id = ${user.id},
          p256dh_key = EXCLUDED.p256dh_key,
          auth_key = EXCLUDED.auth_key,
          status = 'active',
          failure_count = 0,
          last_error = '',
          updated_at = ${nowIso}
      RETURNING *
    `;
    return { subscription: sub };
  });

  router.post("/api/v1/me/notifications/push-unsubscribe", async (ctx) => {
    const user = requireUser(ctx);
    const { endpoint } = z.object({ endpoint: z.string().trim().min(1) }).parse(ctx.body);
    await sql`
      DELETE FROM public.push_subscriptions
      WHERE user_id = ${user.id} AND endpoint = ${endpoint}
    `;
    return { ok: true };
  });

  router.delete("/api/v1/me/notifications/devices/:id", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const deleted = await sql`
      DELETE FROM public.push_subscriptions
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING id
    `;
    if (deleted.length === 0) throw new HttpError(404, "Push device not found.");
    return { ok: true };
  });

  router.post("/api/v1/me/notifications/test", async (ctx) => {
    const user = requireUser(ctx);
    const nowIso = new Date().toISOString();
    const dedupeKey = `test_${user.id}_${Date.now()}_${newToken(4)}`;
    const [event] = await sql`
      INSERT INTO public.notification_events (
        user_id, category, title, body, action_url, dedupe_key, push_status, created_at
      ) VALUES (
        ${user.id}, 'system', 'Test Notification',
        'Your Balanced Life notifications are active on this device.',
        '/notifications', ${dedupeKey}, 'pending', ${nowIso}
      )
      RETURNING *
    `;
    return { ok: true, notification: event };
  });
}

