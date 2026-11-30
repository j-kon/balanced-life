import type { SqlClient } from "./db.ts";

export const EDITION_2027_START_ISO = "2027-01-01T00:00:00.000Z";

export type ReaderAccessState =
  | "free"
  | "pending_payment"
  | "scheduled"
  | "active"
  | "expiring_soon"
  | "expired"
  | "revoked";

/**
 * Adds calendar months clamping month-end and leap years (e.g. Jan 31 + 1m -> Feb 28/29).
 * Matches backend/src/services/subscriptions.ts addCalendarMonths 1:1.
 */
export function addCalendarMonths(baseDate: Date, months: number): Date {
  const year = baseDate.getUTCFullYear();
  const month = baseDate.getUTCMonth();
  const day = baseDate.getUTCDate();
  const targetTotalMonths = month + months;
  const targetYear = year + Math.floor(targetTotalMonths / 12);
  const targetMonth = ((targetTotalMonths % 12) + 12) % 12;
  const maxDayInTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDayInTarget);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      baseDate.getUTCHours(),
      baseDate.getUTCMinutes(),
      baseDate.getUTCSeconds(),
      baseDate.getUTCMilliseconds(),
    ),
  );
}

export function computeEntitlementWindow(
  anchorDate: Date,
  durationMonths = 12,
): { startsAt: string; expiresAt: string } {
  const editionStart = new Date(EDITION_2027_START_ISO);
  const start = anchorDate < editionStart ? editionStart : anchorDate;
  const end = addCalendarMonths(start, durationMonths);
  return {
    startsAt: start.toISOString(),
    expiresAt: end.toISOString(),
  };
}

function formatEntitlement(
  row: Record<string, unknown>,
  nowMs: number,
  renewalReminderDays: number,
) {
  const legacyPersistent = Boolean(row.legacy_persistent);
  const startsAt = row.starts_at ? String(row.starts_at) : null;
  const expiresAt = row.expires_at ? String(row.expires_at) : null;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const daysRemaining =
    !legacyPersistent && Number.isFinite(expiresMs)
      ? Math.max(0, Math.ceil((expiresMs - nowMs) / 86_400_000))
      : null;
  const expiringSoon = Boolean(
    !legacyPersistent &&
    daysRemaining !== null &&
    expiresMs > nowMs &&
    daysRemaining <= renewalReminderDays,
  );
  const rawStatus = String(row.status || "active");
  let effectiveStatus = rawStatus;
  if (rawStatus !== "revoked" && rawStatus !== "refunded" && !legacyPersistent) {
    if (startsAt && Date.parse(startsAt) > nowMs) {
      effectiveStatus = "scheduled";
    } else if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      effectiveStatus = "expired";
    } else if (expiringSoon) {
      effectiveStatus = "expiring_soon";
    } else {
      effectiveStatus = "active";
    }
  }

  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    purchaseId: row.purchase_id ? Number(row.purchase_id) : null,
    editionYear: Number(row.edition_year || 2027),
    accessType: (String(row.access_type || "paid") === "complimentary"
      ? "complimentary"
      : "paid") as "paid" | "complimentary",
    accessScope: (String(row.access_scope || "edition_2027") === "includes_membership_updates"
      ? "includes_membership_updates"
      : "edition_2027") as "edition_2027" | "includes_membership_updates",
    status: rawStatus as "scheduled" | "active" | "expired" | "revoked" | "refunded",
    effectiveStatus: effectiveStatus as
      | "scheduled"
      | "active"
      | "expiring_soon"
      | "expired"
      | "revoked"
      | "refunded",
    startsAt: startsAt || undefined,
    expiresAt,
    durationMonths: Number(row.duration_months || 12),
    renewalCount: Number(row.renewal_count || 0),
    legacyPersistent,
    legacyReviewRequired: Boolean(row.legacy_review_required),
    daysRemaining,
    expiringSoon,
    grantReason: String(row.grant_reason || ""),
    grantedAt: String(row.granted_at || row.created_at || ""),
    revokedAt: row.revoked_at ? String(row.revoked_at) : null,
    revokeReason: String(row.revoke_reason || ""),
  };
}

function formatSubscription(
  row: Record<string, unknown>,
  nowMs: number,
  renewalReminderDays: number,
) {
  const startedAt = String(row.started_at || row.created_at || "");
  const expiresAt = String(row.expires_at || "");
  const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
  const daysRemaining = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - nowMs) / 86_400_000))
    : 0;
  const rawStatus = String(row.status || "expired");
  const active = rawStatus === "active" && Number.isFinite(expiresMs) && expiresMs > nowMs;
  const dueSoon = active && daysRemaining <= renewalReminderDays;
  const expired = rawStatus === "expired" || (Number.isFinite(expiresMs) && expiresMs <= nowMs);

  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    planId: Number(row.plan_id || 0),
    planName: String(row.plan_name || "2027 Membership"),
    planMonths: Number(row.plan_months || 12),
    planAmountKobo: Number(row.plan_amount_kobo || 0),
    accessType: (String(row.access_type || "paid") === "complimentary"
      ? "complimentary"
      : "paid") as "paid" | "complimentary",
    status: rawStatus as "active" | "cancelled" | "expired" | "revoked",
    effectiveStatus: (active
      ? "active"
      : expired
        ? "expired"
        : rawStatus) as "active" | "scheduled" | "cancelling" | "expired" | "revoked",
    active,
    startedAt,
    expiresAt,
    renewalMode: (String(row.renewal_mode || "manual") === "automatic"
      ? "automatic"
      : "manual") as "manual" | "automatic",
    cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    grantReason: String(row.grant_reason || ""),
    daysRemaining,
    renewalReminder:
      dueSoon || expired
        ? {
          dueSoon,
          expired,
          daysRemaining,
          message: expired
            ? "Your previous membership has expired. Renew anytime to restore full reading access."
            : `Your membership expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"}.`,
        }
        : null,
  };
}

export async function getReaderAccessSummary(
  sql: SqlClient,
  userId: number,
  now = new Date(),
  renewalReminderDays = 7,
) {
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const [entitlements, subs, pendingPurchases] = await Promise.all([
    sql`
      SELECT * FROM public.digital_entitlements
      WHERE user_id = ${userId}
      ORDER BY id DESC
      LIMIT 5
    `,
    sql`
      SELECT s.*, sp.name AS plan_name, sp.months AS plan_months, sp.amount_kobo AS plan_amount_kobo
      FROM public.subscriptions s
      LEFT JOIN public.subscription_plans sp ON sp.id = s.plan_id
      WHERE s.user_id = ${userId}
      ORDER BY s.id DESC
      LIMIT 1
    `,
    sql`
      SELECT * FROM public.digital_purchases
      WHERE user_id = ${userId}
        AND status IN ('pending', 'verifying_transfer')
      ORDER BY id DESC
      LIMIT 1
    `,
  ]);

  const formattedLatestEnt = entitlements[0]
    ? formatEntitlement(entitlements[0], nowMs, renewalReminderDays)
    : null;
  const formattedSub = subs[0]
    ? formatSubscription(subs[0], nowMs, renewalReminderDays)
    : null;
  const pendingRow = pendingPurchases[0] ?? null;
  const pendingPurchase = pendingRow
    ? {
      id: Number(pendingRow.id),
      reference: String(pendingRow.reference || ""),
      paymentMethod: String(pendingRow.payment_method || "paystack") as
        | "paystack"
        | "bank_transfer",
      status: String(pendingRow.status || "pending"),
      amountKobo: Number(pendingRow.amount_kobo || 0),
      currency: String(pendingRow.currency || "NGN"),
      createdAt: String(pendingRow.created_at || ""),
    }
    : null;

  const activeEntRow = entitlements.find((e: Record<string, unknown>) => {
    if (e.status === "revoked" || e.status === "refunded") return false;
    if (Boolean(e.legacy_persistent)) return true;
    return String(e.starts_at) <= nowIso && String(e.expires_at) > nowIso;
  });

  if (activeEntRow) {
    const ent = formatEntitlement(activeEntRow, nowMs, renewalReminderDays);
    const status: ReaderAccessState = ent.expiringSoon ? "expiring_soon" : "active";
    return {
      status,
      state: status,
      hasAccess: true,
      hasFullAccess: true,
      source: "digital_edition" as const,
      accessType: ent.accessType,
      startsAt: ent.startsAt ?? null,
      expiresAt: ent.expiresAt,
      daysRemaining: ent.daysRemaining,
      expiringSoon: ent.expiringSoon,
      legacyPersistent: ent.legacyPersistent,
      revokeReason: null,
      pendingPurchase,
      previousEntitlementExpired: false,
      entitlement: ent,
      entitlementId: ent.id,
      subscription: formattedSub,
    };
  }

  if (formattedSub?.active) {
    const status: ReaderAccessState = formattedSub.renewalReminder?.dueSoon
      ? "expiring_soon"
      : "active";
    return {
      status,
      state: status,
      hasAccess: true,
      hasFullAccess: true,
      source: "subscription" as const,
      accessType: formattedSub.accessType,
      startsAt: formattedSub.startedAt,
      expiresAt: formattedSub.expiresAt,
      daysRemaining: formattedSub.daysRemaining,
      expiringSoon: Boolean(formattedSub.renewalReminder?.dueSoon),
      legacyPersistent: false,
      revokeReason: null,
      pendingPurchase,
      previousEntitlementExpired: false,
      entitlement: formattedLatestEnt,
      entitlementId: null,
      subscription: formattedSub,
    };
  }

  const scheduledEntRow = entitlements.find(
    (e: Record<string, unknown>) =>
      e.status !== "revoked" &&
      e.status !== "refunded" &&
      String(e.starts_at) > nowIso &&
      String(e.expires_at) > nowIso,
  );
  if (scheduledEntRow) {
    const ent = formatEntitlement(scheduledEntRow, nowMs, renewalReminderDays);
    return {
      status: "scheduled" as ReaderAccessState,
      state: "scheduled" as ReaderAccessState,
      hasAccess: false,
      hasFullAccess: false,
      source: "digital_edition" as const,
      accessType: ent.accessType,
      startsAt: ent.startsAt ?? null,
      expiresAt: ent.expiresAt,
      daysRemaining: ent.daysRemaining,
      expiringSoon: false,
      legacyPersistent: false,
      revokeReason: null,
      pendingPurchase,
      previousEntitlementExpired: false,
      entitlement: ent,
      entitlementId: ent.id,
      subscription: formattedSub,
    };
  }

  if (pendingPurchase) {
    return {
      status: "pending_payment" as ReaderAccessState,
      state: "pending_payment" as ReaderAccessState,
      hasAccess: false,
      hasFullAccess: false,
      source: "none" as const,
      accessType: "paid" as const,
      startsAt: null,
      expiresAt: null,
      daysRemaining: null,
      expiringSoon: false,
      legacyPersistent: false,
      revokeReason: null,
      pendingPurchase,
      previousEntitlementExpired: Boolean(formattedLatestEnt?.effectiveStatus === "expired"),
      entitlement: formattedLatestEnt,
      entitlementId: null,
      subscription: formattedSub,
    };
  }

  if (formattedLatestEnt) {
    if (formattedLatestEnt.status === "revoked" || formattedLatestEnt.status === "refunded") {
      return {
        status: "revoked" as ReaderAccessState,
        state: "revoked" as ReaderAccessState,
        hasAccess: false,
        hasFullAccess: false,
        source: "digital_edition" as const,
        accessType: formattedLatestEnt.accessType,
        startsAt: formattedLatestEnt.startsAt ?? null,
        expiresAt: formattedLatestEnt.expiresAt,
        daysRemaining: 0,
        expiringSoon: false,
        legacyPersistent: false,
        revokeReason: formattedLatestEnt.revokeReason || null,
        pendingPurchase: null,
        previousEntitlementExpired: false,
        entitlement: formattedLatestEnt,
        entitlementId: formattedLatestEnt.id,
        subscription: formattedSub,
      };
    }
    return {
      status: "expired" as ReaderAccessState,
      state: "expired" as ReaderAccessState,
      hasAccess: false,
      hasFullAccess: false,
      source: "digital_edition" as const,
      accessType: formattedLatestEnt.accessType,
      startsAt: formattedLatestEnt.startsAt ?? null,
      expiresAt: formattedLatestEnt.expiresAt,
      daysRemaining: 0,
      expiringSoon: false,
      legacyPersistent: false,
      revokeReason: null,
      pendingPurchase: null,
      previousEntitlementExpired: true,
      entitlement: formattedLatestEnt,
      entitlementId: formattedLatestEnt.id,
      subscription: formattedSub,
    };
  }

  return {
    status: "free" as ReaderAccessState,
    state: "free" as ReaderAccessState,
    hasAccess: false,
    hasFullAccess: false,
    source: "none" as const,
    accessType: null,
    startsAt: null,
    expiresAt: null,
    daysRemaining: null,
    expiringSoon: false,
    legacyPersistent: false,
    revokeReason: null,
    pendingPurchase: null,
    previousEntitlementExpired: false,
    entitlement: null,
    entitlementId: null,
    subscription: formattedSub,
  };
}

function toLocalYmd(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export async function computeReadingStreakDays(
  sql: SqlClient,
  userId: number,
  timezone = "Africa/Lagos",
  now = new Date(),
): Promise<number> {
  const rows = await sql`
    SELECT completed_at FROM public.reading_progress
    WHERE user_id = ${userId}
    ORDER BY completed_at DESC
    LIMIT 400
  `;
  if (rows.length === 0) return 0;

  const uniqueDays = new Set<string>();
  for (const r of rows) {
    const parsed = new Date(String(r.completed_at || ""));
    if (!Number.isNaN(parsed.getTime())) {
      uniqueDays.add(toLocalYmd(parsed, timezone));
    }
  }

  let streak = 0;
  const cursor = new Date(now.getTime());
  if (!uniqueDays.has(toLocalYmd(cursor, timezone))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  while (uniqueDays.has(toLocalYmd(cursor, timezone))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}
