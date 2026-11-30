import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import { requireUser } from "../auth.ts";
import { computeReadingStreakDays, getReaderAccessSummary } from "../access.ts";
import { getAppSettings } from "../settings.ts";
import { newToken } from "../crypto.ts";
import {
  initializePaystackTransaction,
  settleDigitalPurchaseTransactionally,
  verifyPaystackTransaction,
} from "../payments.ts";
import {
  createNotificationEvent,
  deriveDeviceLabel,
  dispatchPendingPushNotifications,
  formatNotificationEvent,
  formatNotificationPreferences,
  formatPushDevice,
  getOrCreateNotificationPreferences,
  isValidTimeHHMM,
  isValidTimezone,
  SUPPORTED_TIMEZONES,
  validatePushEndpointUrl,
  validatePushKeys,
} from "../notifications.ts";

function formatPrintedOrder(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    orderNumber: String(row.order_number || ""),
    userId: row.user_id ? Number(row.user_id) : null,
    fullName: String(row.full_name || ""),
    email: String(row.email || ""),
    phone: String(row.phone || ""),
    streetAddress: String(row.street_address || row.delivery_address || ""),
    deliveryAddress: String(row.street_address || row.delivery_address || ""),
    city: String(row.city || ""),
    state: String(row.state || ""),
    country: String(row.country || "Nigeria"),
    quantity: Number(row.quantity || 1),
    unitPriceKobo: Number(row.unit_price_kobo || 0),
    subtotalKobo: Number(row.subtotal_kobo || 0),
    deliveryFeeKobo: row.delivery_fee_kobo !== null && row.delivery_fee_kobo !== undefined ? Number(row.delivery_fee_kobo) : null,
    deliveryFeeStatus: String(row.delivery_fee_status || "pending_quote"),
    finalTotalKobo: row.final_total_kobo !== null && row.final_total_kobo !== undefined ? Number(row.final_total_kobo) : null,
    paymentMethod: String(row.payment_method || "paystack"),
    paymentStatus: String(row.payment_status || "unpaid"),
    paymentReference: String(row.payment_reference || ""),
    fulfillmentStatus: String(row.fulfillment_status || "pending"),
    courierName: String(row.courier_name || ""),
    trackingReference: String(row.tracking_reference || ""),
    customerDeliveryNotes: String(row.customer_delivery_notes || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

async function requireAuthorizedPublishedDevotional(
  sql: SqlClient,
  devotionalId: number,
  userId: number,
) {
  const [entry] = await sql`
    SELECT id, date, title, theme, sample, published
    FROM public.devotionals
    WHERE id = ${devotionalId} AND published = true
    LIMIT 1
  `;
  if (!entry) {
    throw new HttpError(404, "Devotional entry not found.");
  }
  if (!Boolean(entry.sample)) {
    const access = await getReaderAccessSummary(sql, userId);
    if (!access.hasAccess) {
      throw new HttpError(
        403,
        "Active 2027 online reading access is required for this devotional.",
      );
    }
  }
  return entry;
}

export function registerReaderRoutes(router: EdgeRouter, sql: SqlClient) {
  router.get("/api/v1/me/dashboard", async (ctx) => {
    const user = requireUser(ctx);
    const now = new Date();
    const currentDate = now.toISOString().slice(0, 10);
    const isUpcomingYear = currentDate < "2027-01-01";

    const [
      settings,
      access,
      notificationPreferences,
      publishedRows,
      completedRows,
      bookmarkRows,
      journalCountRow,
      notificationRows,
      unreadNotifRow,
      printedOrderRows,
    ] = await Promise.all([
      getAppSettings(sql),
      getReaderAccessSummary(sql, user.id, now),
      getOrCreateNotificationPreferences(sql, user.id),
      sql`
        SELECT id, date, title, theme, sample, published
        FROM public.devotionals
        WHERE published = true
        ORDER BY date ASC
      `,
      sql`
        SELECT devotional_id, completed_at
        FROM public.reading_progress
        WHERE user_id = ${user.id}
        ORDER BY completed_at DESC
      `,
      sql`SELECT devotional_id FROM public.bookmarks WHERE user_id = ${user.id}`,
      sql`SELECT COUNT(*)::int AS total FROM public.journal_entries WHERE user_id = ${user.id}`,
      sql`
        SELECT * FROM public.notification_events
        WHERE user_id = ${user.id}
        ORDER BY created_at DESC, id DESC
        LIMIT 15
      `,
      sql`
        SELECT COUNT(*)::int AS total FROM public.notification_events
        WHERE user_id = ${user.id} AND read_at IS NULL
      `,
      sql`
        SELECT * FROM public.printed_orders
        WHERE user_id = ${user.id}
        ORDER BY id DESC
        LIMIT 25
      `,
    ]);

    const streakDays = await computeReadingStreakDays(
      sql,
      user.id,
      notificationPreferences.timezone,
      now,
    );

    const canReadPremium = access.hasAccess;
    const completedSet = new Set(completedRows.map((r) => Number(r.devotional_id)));
    const savedSet = new Set(bookmarkRows.map((r) => Number(r.devotional_id)));

    const entries = publishedRows.map((e) => {
      const id = Number(e.id);
      const isSample = Boolean(e.sample);
      return {
        id,
        date: String(e.date),
        title: String(e.title || ""),
        theme: String(e.theme || ""),
        sample: isSample,
        published: Boolean(e.published),
        completed: completedSet.has(id),
        saved: savedSet.has(id),
        locked: !isSample && !canReadPremium,
      };
    });

    const accessibleEntries = entries.filter((e) => e.sample || canReadPremium);
    const freeSample = entries.find((e) => e.sample) || null;
    const todayEntry = entries.find((e) => e.date === currentDate) || null;
    const todayEntryUnavailable =
      !isUpcomingYear && (!todayEntry || (!todayEntry.sample && !canReadPremium));

    const featured = canReadPremium
      ? todayEntry ||
        accessibleEntries.find((e) => !e.completed) ||
        accessibleEntries[0] ||
        null
      : freeSample;

    const continueReading = canReadPremium
      ? accessibleEntries.find((e) => !e.completed) ||
        accessibleEntries[0] ||
        null
      : freeSample;

    const lockedPreviews = !canReadPremium
      ? entries.filter((e) => !e.sample).slice(0, 6)
      : [];

    const entryById = new Map(entries.map((e) => [e.id, e]));
    const history = completedRows
      .slice(0, 8)
      .map((p) => {
        const entry = entryById.get(Number(p.devotional_id));
        return entry ? { ...entry, completedAt: String(p.completed_at) } : null;
      })
      .filter(Boolean);

    const notifications = notificationRows.map(formatNotificationEvent);
    const unreadNotificationsCount = Number(unreadNotifRow[0]?.total || 0);
    const printedOrders = printedOrderRows.map(formatPrintedOrder);
    const hasDigitalEditionAccess = access.source === "digital_edition" && access.hasAccess;
    const hasSubscriptionAccess = access.source === "subscription" && access.hasAccess;

    return {
      currentDate,
      isUpcomingYear,
      accessStatus: access.status,
      access,
      onboardingCompleted: Boolean(user.onboardingCompletedAt),
      hasAccess: canReadPremium,
      hasSubscriptionAccess,
      hasDigitalEditionAccess,
      digitalEntitlement: access.entitlement,
      completed: completedRows.length,
      streakDays,
      bookmarksCount: bookmarkRows.length,
      journalsCount: Number(journalCountRow[0]?.total || 0),
      freeSample,
      todayEntryUnavailable,
      lockedPreviews,
      featured,
      continueReading,
      history,
      subscription: access.subscription,
      printedOrders,
      notifications,
      unreadNotificationsCount,
      notificationPreferences,
      renewalReminderDays: settings.renewalReminderDays,
    };
  });

  router.get("/api/v1/me/printed-orders", async (ctx) => {
    const user = requireUser(ctx);
    const orders = await sql`
      SELECT * FROM public.printed_orders
      WHERE user_id = ${user.id}
      ORDER BY id DESC
      LIMIT 50
    `;
    return orders.map(formatPrintedOrder);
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
    await requireAuthorizedPublishedDevotional(sql, devotionalId, user.id);
    const { completed } = z.object({ completed: z.boolean() }).parse(ctx.body);
    const nowIso = new Date().toISOString();
    if (completed) {
      await sql`
        INSERT INTO public.reading_progress (user_id, devotional_id, completed_at)
        VALUES (${user.id}, ${devotionalId}, ${nowIso})
        ON CONFLICT (user_id, devotional_id) DO NOTHING
      `;
    } else {
      await sql`
        DELETE FROM public.reading_progress
        WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      `;
    }
    return { ok: true, completed };
  });

  router.get("/api/v1/me/bookmarks", async (ctx) => {
    const user = requireUser(ctx);
    const [access, rows, completedRows] = await Promise.all([
      getReaderAccessSummary(sql, user.id),
      sql`
        SELECT b.created_at AS bookmarked_at,
               d.id, d.date, d.title, d.theme, d.sample, d.published
        FROM public.bookmarks b
        INNER JOIN public.devotionals d ON d.id = b.devotional_id
        WHERE b.user_id = ${user.id} AND d.published = true
        ORDER BY b.created_at DESC
      `,
      sql`SELECT devotional_id FROM public.reading_progress WHERE user_id = ${user.id}`,
    ]);
    const completedSet = new Set(completedRows.map((r) => Number(r.devotional_id)));
    return rows.map((r) => {
      const id = Number(r.id);
      const isSample = Boolean(r.sample);
      return {
        id,
        date: String(r.date),
        title: String(r.title || ""),
        theme: String(r.theme || ""),
        sample: isSample,
        published: Boolean(r.published),
        completed: completedSet.has(id),
        saved: true,
        locked: !isSample && !access.hasAccess,
        bookmarkedAt: String(r.bookmarked_at || ""),
      };
    });
  });

  router.post("/api/v1/me/bookmarks/:id", async (ctx) => {
    const user = requireUser(ctx);
    const devotionalId = z.coerce.number().int().positive().parse(ctx.params.id);
    await requireAuthorizedPublishedDevotional(sql, devotionalId, user.id);
    const { saved } = z.object({ saved: z.boolean() }).parse(ctx.body);
    if (saved) {
      await sql`
        INSERT INTO public.bookmarks (user_id, devotional_id, created_at)
        VALUES (${user.id}, ${devotionalId}, ${new Date().toISOString()})
        ON CONFLICT (user_id, devotional_id) DO NOTHING
      `;
    } else {
      await sql`
        DELETE FROM public.bookmarks
        WHERE user_id = ${user.id} AND devotional_id = ${devotionalId}
      `;
    }
    return { ok: true, saved };
  });

  // Private journals — strictly owner-scoped by user.id
  router.get("/api/v1/me/journal", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT j.id, j.user_id AS "userId", j.devotional_id AS "devotionalId",
             j.title, j.lesson_learned AS "lessonLearned", j.body,
             j.action_step AS "actionStep", j.prayer_focus AS "prayerFocus",
             j.created_at AS "createdAt", j.updated_at AS "updatedAt",
             d.title AS "devotionalTitle", d.date AS "devotionalDate"
      FROM public.journal_entries j
      LEFT JOIN public.devotionals d ON d.id = j.devotional_id
      WHERE j.user_id = ${user.id}
      ORDER BY j.updated_at DESC, j.id DESC
    `;
    return rows;
  });

  router.post("/api/v1/me/journal", async (ctx) => {
    const user = requireUser(ctx);
    const data = z
      .object({
        devotionalId: z.number().int().positive().nullable().optional(),
        title: z.string().trim().max(200).default(""),
        lessonLearned: z.string().trim().max(2000).default(""),
        body: z.string().trim().min(1).max(10000),
        actionStep: z.string().trim().max(2000).default(""),
        prayerFocus: z.string().trim().max(2000).default(""),
        completed: z.boolean().optional(),
      })
      .parse(ctx.body);

    if (data.devotionalId) {
      await requireAuthorizedPublishedDevotional(sql, data.devotionalId, user.id);
    }

    const nowIso = new Date().toISOString();
    const row = await sql.begin(async (tx) => {
      const [created] = await tx`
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
      if (data.devotionalId && typeof data.completed === "boolean") {
        if (data.completed) {
          await tx`
            INSERT INTO public.reading_progress (user_id, devotional_id, completed_at)
            VALUES (${user.id}, ${data.devotionalId}, ${nowIso})
            ON CONFLICT (user_id, devotional_id) DO NOTHING
          `;
        } else {
          await tx`
            DELETE FROM public.reading_progress
            WHERE user_id = ${user.id} AND devotional_id = ${data.devotionalId}
          `;
        }
      }
      return created;
    });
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
        completed: z.boolean().optional(),
      })
      .parse(ctx.body);

    const nowIso = new Date().toISOString();
    const row = await sql.begin(async (tx) => {
      const [updated] = await tx`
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
      if (!updated) throw new HttpError(404, "Journal entry not found.");

      const linkedDevotionalId = updated.devotionalId ? Number(updated.devotionalId) : null;
      if (linkedDevotionalId && typeof data.completed === "boolean") {
        if (data.completed) {
          await tx`
            INSERT INTO public.reading_progress (user_id, devotional_id, completed_at)
            VALUES (${user.id}, ${linkedDevotionalId}, ${nowIso})
            ON CONFLICT (user_id, devotional_id) DO NOTHING
          `;
        } else {
          await tx`
            DELETE FROM public.reading_progress
            WHERE user_id = ${user.id} AND devotional_id = ${linkedDevotionalId}
          `;
        }
      }
      return updated;
    });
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
    const [access, paymentRows, printedOrderRows] = await Promise.all([
      getReaderAccessSummary(sql, user.id),
      sql`
        SELECT p.*, sp.name AS plan_name
        FROM public.payments p
        LEFT JOIN public.subscription_plans sp ON sp.id = p.plan_id
        WHERE p.user_id = ${user.id}
        ORDER BY p.id DESC LIMIT 20
      `,
      sql`
        SELECT * FROM public.printed_orders
        WHERE user_id = ${user.id}
        ORDER BY id DESC LIMIT 25
      `,
    ]);
    const payments = paymentRows.map((p) => ({
      id: Number(p.id),
      userId: Number(p.user_id),
      subscriptionId: p.subscription_id ? Number(p.subscription_id) : null,
      planId: Number(p.plan_id || 0),
      planName: String(p.plan_name || "Membership"),
      amountKobo: Number(p.amount_kobo || 0),
      currency: String(p.currency || "NGN"),
      reference: String(p.reference || ""),
      provider: "paystack" as const,
      status: String(p.status || "pending"),
      renewalMode: String(p.renewal_mode || "manual"),
      verifiedAt: p.verified_at ? String(p.verified_at) : null,
      createdAt: String(p.created_at || ""),
    }));
    return {
      access,
      subscription: access.subscription,
      payments,
      printedOrders: printedOrderRows.map(formatPrintedOrder),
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
    const filter = ctx.query.get("filter") === "unread" ? "unread" : "all";
    const limit = Math.min(Math.max(1, Number(ctx.query.get("limit")) || 50), 100);

    const [eventRows, unreadRow, preferences, deviceRows] = await Promise.all([
      filter === "unread"
        ? sql`
            SELECT * FROM public.notification_events
            WHERE user_id = ${user.id} AND read_at IS NULL
            ORDER BY created_at DESC, id DESC LIMIT ${limit}
          `
        : sql`
            SELECT * FROM public.notification_events
            WHERE user_id = ${user.id}
            ORDER BY created_at DESC, id DESC LIMIT ${limit}
          `,
      sql`
        SELECT COUNT(*)::int AS total FROM public.notification_events
        WHERE user_id = ${user.id} AND read_at IS NULL
      `,
      getOrCreateNotificationPreferences(sql, user.id),
      sql`
        SELECT * FROM public.push_subscriptions
        WHERE user_id = ${user.id}
        ORDER BY updated_at DESC, id DESC
      `,
    ]);

    const events = eventRows.map(formatNotificationEvent);
    const devices = deviceRows.map(formatPushDevice);
    const activeDevices = devices.filter((d) => d.status === "active");

    return {
      events,
      items: events,
      unreadCount: Number(unreadRow[0]?.total || 0),
      preferences,
      devices,
      pushSubscriptionsCount: activeDevices.length,
      supportedTimezones: [...SUPPORTED_TIMEZONES],
      webPush: {
        configured: ctx.config.webPush.configured,
        publicKey: ctx.config.webPush.publicKey,
      },
    };
  });

  router.post("/api/v1/me/notifications/read-all", async (ctx) => {
    const user = requireUser(ctx);
    const updated = await sql`
      UPDATE public.notification_events
      SET read_at = ${new Date().toISOString()}
      WHERE user_id = ${user.id} AND read_at IS NULL
      RETURNING id
    `;
    return { ok: true, updated: updated.length, unreadCount: 0 };
  });

  router.post("/api/v1/me/notifications/:id/read", async (ctx) => {
    const user = requireUser(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    await sql`
      UPDATE public.notification_events
      SET read_at = ${new Date().toISOString()}
      WHERE id = ${id} AND user_id = ${user.id} AND read_at IS NULL
    `;
    const [unreadRow] = await sql`
      SELECT COUNT(*)::int AS total FROM public.notification_events
      WHERE user_id = ${user.id} AND read_at IS NULL
    `;
    return { ok: true, unreadCount: Number(unreadRow?.total || 0) };
  });

  router.patch("/api/v1/me/notifications/preferences", async (ctx) => {
    const user = requireUser(ctx);
    const body = (ctx.body || {}) as Record<string, unknown>;
    const nowIso = new Date().toISOString();

    if (typeof body.timezone === "string" && !isValidTimezone(body.timezone.trim())) {
      throw new HttpError(400, "Invalid IANA timezone selected.");
    }
    if (typeof body.reminderTime === "string" && !isValidTimeHHMM(body.reminderTime)) {
      throw new HttpError(400, "Reminder time must be in HH:MM (24-hour) format.");
    }
    if (typeof body.quietHoursStart === "string" && body.quietHoursStart.trim() !== "" && !isValidTimeHHMM(body.quietHoursStart)) {
      throw new HttpError(400, "Quiet hours start time must be in HH:MM (24-hour) format.");
    }
    if (typeof body.quietHoursEnd === "string" && body.quietHoursEnd.trim() !== "" && !isValidTimeHHMM(body.quietHoursEnd)) {
      throw new HttpError(400, "Quiet hours end time must be in HH:MM (24-hour) format.");
    }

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
          reminder_time = COALESCE(${typeof body.reminderTime === "string" ? body.reminderTime.trim() : null}, reminder_time),
          timezone = COALESCE(${typeof body.timezone === "string" ? body.timezone.trim() : null}, timezone),
          quiet_hours_start = COALESCE(${typeof body.quietHoursStart === "string" ? body.quietHoursStart.trim() : null}, quiet_hours_start),
          quiet_hours_end = COALESCE(${typeof body.quietHoursEnd === "string" ? body.quietHoursEnd.trim() : null}, quiet_hours_end),
          subscription_alerts_enabled = COALESCE(${typeof body.subscriptionAlertsEnabled === "boolean" ? body.subscriptionAlertsEnabled : null}, subscription_alerts_enabled),
          purchase_alerts_enabled = COALESCE(${typeof body.purchaseAlertsEnabled === "boolean" ? body.purchaseAlertsEnabled : null}, purchase_alerts_enabled),
          announcements_enabled = COALESCE(${typeof body.announcementsEnabled === "boolean" ? body.announcementsEnabled : null}, announcements_enabled),
          email_daily_reminder_enabled = COALESCE(${typeof body.emailDailyReminderEnabled === "boolean" ? body.emailDailyReminderEnabled : null}, email_daily_reminder_enabled),
          email_announcements_enabled = COALESCE(${typeof body.emailAnnouncementsEnabled === "boolean" ? body.emailAnnouncementsEnabled : null}, email_announcements_enabled),
          email_community_updates_enabled = COALESCE(${typeof body.emailCommunityUpdatesEnabled === "boolean" ? body.emailCommunityUpdatesEnabled : null}, email_community_updates_enabled),
          updated_at = ${nowIso}
      WHERE user_id = ${user.id}
      RETURNING *
    `;
    return { preferences: formatNotificationPreferences(updated) };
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
    const rawEndpoint = String(body.endpoint || "").trim();
    const p256dhKey = String(body.p256dhKey || body.p256dh || body.keys?.p256dh || "").trim();
    const authKey = String(body.authKey || body.auth || body.keys?.auth || "").trim();

    const endpoint = validatePushEndpointUrl(rawEndpoint);
    validatePushKeys(p256dhKey, authKey);

    const nowIso = new Date().toISOString();
    const ua = String(body.userAgent || ctx.userAgent || "").slice(0, 500);
    const deviceLabel = deriveDeviceLabel(ua, body.deviceLabel);

    // Rebinding on conflict guarantees a shared device exclusively belongs to the current signed-in user.
    const [sub] = await sql`
      INSERT INTO public.push_subscriptions (
        user_id, endpoint, p256dh_key, auth_key, user_agent, device_label,
        status, failure_count, last_error, created_at, updated_at
      ) VALUES (
        ${user.id}, ${endpoint}, ${p256dhKey}, ${authKey}, ${ua}, ${deviceLabel},
        'active', 0, '', ${nowIso}, ${nowIso}
      )
      ON CONFLICT (endpoint) DO UPDATE
      SET user_id = ${user.id},
          p256dh_key = EXCLUDED.p256dh_key,
          auth_key = EXCLUDED.auth_key,
          user_agent = EXCLUDED.user_agent,
          device_label = EXCLUDED.device_label,
          status = 'active',
          failure_count = 0,
          last_error = '',
          updated_at = ${nowIso}
      RETURNING *
    `;

    // Auto-enable master notifications preference when user explicitly subscribes a push device
    await sql`
      INSERT INTO public.notification_preferences (user_id, notifications_enabled, updated_at)
      VALUES (${user.id}, true, ${nowIso})
      ON CONFLICT (user_id) DO UPDATE
      SET notifications_enabled = true, updated_at = ${nowIso}
    `;

    const [countRow] = await sql`
      SELECT COUNT(*)::int AS total FROM public.push_subscriptions
      WHERE user_id = ${user.id} AND status = 'active'
    `;
    return {
      ok: true,
      subscription: formatPushDevice(sub),
      pushSubscriptionsCount: Number(countRow?.total || 0),
    };
  });

  router.post("/api/v1/me/notifications/push-unsubscribe", async (ctx) => {
    const user = requireUser(ctx);
    const { endpoint } = z.object({ endpoint: z.string().trim().min(1).max(2048) }).parse(ctx.body);
    await sql`
      DELETE FROM public.push_subscriptions
      WHERE user_id = ${user.id} AND endpoint = ${endpoint}
    `;
    const [countRow] = await sql`
      SELECT COUNT(*)::int AS total FROM public.push_subscriptions
      WHERE user_id = ${user.id} AND status = 'active'
    `;
    return { ok: true, pushSubscriptionsCount: Number(countRow?.total || 0) };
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
    const [countRow] = await sql`
      SELECT COUNT(*)::int AS total FROM public.push_subscriptions
      WHERE user_id = ${user.id} AND status = 'active'
    `;
    return { ok: true, pushSubscriptionsCount: Number(countRow?.total || 0) };
  });

  router.post("/api/v1/me/notifications/test", async (ctx) => {
    const user = requireUser(ctx);
    const prefs = await getOrCreateNotificationPreferences(sql, user.id);
    if (!prefs.notificationsEnabled) {
      throw new HttpError(
        400,
        "Notifications are currently disabled in your preferences. Enable notifications first to send a test alert.",
      );
    }

    const dedupeKey = `test_notif_${user.id}_${Date.now()}_${newToken(4)}`;
    const event = await createNotificationEvent(sql, {
      userId: user.id,
      category: "system",
      title: "Test Notification · The Balanced Life Devotional",
      body: "Your devotional reminder channel is connected and working properly.",
      actionUrl: "/account",
      dedupeKey,
      respectPreferences: false,
    });
    if (!event) {
      throw new HttpError(500, "Could not create test notification record.");
    }

    const delivery = await dispatchPendingPushNotifications(sql, ctx.config, 10);

    const [[updatedRow], [activeRow], [sentRow]] = await Promise.all([
      sql`SELECT * FROM public.notification_events WHERE id = ${event.id} LIMIT 1`,
      sql`SELECT COUNT(*)::int AS total FROM public.push_subscriptions WHERE user_id = ${user.id} AND status = 'active'`,
      sql`SELECT COUNT(*)::int AS total FROM public.notification_deliveries WHERE notification_event_id = ${event.id} AND status = 'sent'`,
    ]);

    const activeDevicesCount = Number(activeRow?.total || 0);
    const deliveredCount = Number(sentRow?.total || 0);

    return {
      ok: true,
      eventId: event.id,
      event: updatedRow ? formatNotificationEvent(updatedRow) : event,
      notification: updatedRow ? formatNotificationEvent(updatedRow) : event,
      pushConfigured: ctx.config.webPush.configured,
      webPushConfigured: ctx.config.webPush.configured,
      activeDevicesCount,
      deliveredCount,
      delivery,
      message:
        deliveredCount > 0
          ? `Test notification sent to ${deliveredCount} active device${deliveredCount === 1 ? "" : "s"}.`
          : "Test notification recorded in your account alerts.",
    };
  });
}

