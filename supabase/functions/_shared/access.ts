import type { SqlClient } from "./db.ts";

export const EDITION_2027_START_ISO = "2027-01-01T00:00:00.000Z";

export type ReaderAccessState =
  | "free"
  | "pending_payment"
  | "scheduled"
  | "active"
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

export async function getReaderAccessSummary(
  sql: SqlClient,
  userId: number,
  now = new Date(),
) {
  const nowIso = now.toISOString();
  const [entitlements, subs, pendingPurchases] = await Promise.all([
    sql`
      SELECT * FROM public.digital_entitlements
      WHERE user_id = ${userId}
      ORDER BY id DESC
      LIMIT 5
    `,
    sql`
      SELECT * FROM public.subscriptions
      WHERE user_id = ${userId}
      ORDER BY id DESC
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

  const activeEnt = entitlements.find((e) => {
    if (e.status === "revoked") return false;
    if (Boolean(e.legacy_persistent)) return true;
    return String(e.starts_at) <= nowIso && String(e.expires_at) > nowIso;
  });

  if (activeEnt) {
    return {
      state: "active" as ReaderAccessState,
      hasFullAccess: true,
      accessType: String(activeEnt.access_type || "paid"),
      startsAt: String(activeEnt.starts_at),
      expiresAt: String(activeEnt.expires_at),
      entitlementId: Number(activeEnt.id),
      legacyPersistent: Boolean(activeEnt.legacy_persistent),
    };
  }

  const sub = subs[0];
  if (sub && sub.status === "active" && String(sub.expires_at) > nowIso) {
    return {
      state: "active" as ReaderAccessState,
      hasFullAccess: true,
      accessType: String(sub.access_type || "paid"),
      startsAt: String(sub.started_at),
      expiresAt: String(sub.expires_at),
      entitlementId: null,
      legacyPersistent: false,
    };
  }

  const scheduledEnt = entitlements.find(
    (e) => e.status !== "revoked" && String(e.starts_at) > nowIso && String(e.expires_at) > nowIso,
  );
  if (scheduledEnt) {
    return {
      state: "scheduled" as ReaderAccessState,
      hasFullAccess: false,
      accessType: String(scheduledEnt.access_type || "paid"),
      startsAt: String(scheduledEnt.starts_at),
      expiresAt: String(scheduledEnt.expires_at),
      entitlementId: Number(scheduledEnt.id),
      legacyPersistent: false,
    };
  }

  if (pendingPurchases.length > 0) {
    return {
      state: "pending_payment" as ReaderAccessState,
      hasFullAccess: false,
      accessType: "paid",
      startsAt: null,
      expiresAt: null,
      entitlementId: null,
      legacyPersistent: false,
    };
  }

  const latestEnt = entitlements[0];
  if (latestEnt) {
    if (latestEnt.status === "revoked") {
      return {
        state: "revoked" as ReaderAccessState,
        hasFullAccess: false,
        accessType: String(latestEnt.access_type || "paid"),
        startsAt: String(latestEnt.starts_at),
        expiresAt: String(latestEnt.expires_at),
        entitlementId: Number(latestEnt.id),
        legacyPersistent: false,
      };
    }
    return {
      state: "expired" as ReaderAccessState,
      hasFullAccess: false,
      accessType: String(latestEnt.access_type || "paid"),
      startsAt: String(latestEnt.starts_at),
      expiresAt: String(latestEnt.expires_at),
      entitlementId: Number(latestEnt.id),
      legacyPersistent: false,
    };
  }

  return {
    state: "free" as ReaderAccessState,
    hasFullAccess: false,
    accessType: "free",
    startsAt: null,
    expiresAt: null,
    entitlementId: null,
    legacyPersistent: false,
  };
}

