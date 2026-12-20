import webpush from "web-push";
import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { HttpError, type PublicAdmin } from "./http.ts";
import { logAdminAudit } from "./auth.ts";
import { getReaderAccessSummary } from "./access.ts";
import { getAppSettings } from "./settings.ts";

export const SUPPORTED_TIMEZONES = [
  "Africa/Lagos",
  "Africa/Accra",
  "Africa/Nairobi",
  "Africa/Johannesburg",
  "Africa/Cairo",
  "UTC",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Paris",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Australia/Sydney",
] as const;

export type NotificationCategory =
  | "daily_reminder"
  | "unread_reminder"
  | "subscription"
  | "digital_purchase"
  | "printed_order"
  | "announcement"
  | "account"
  | "system";

export type ReaderAudienceSegment =
  | "all"
  | "free"
  | "pending_payment"
  | "scheduled"
  | "active"
  | "expired"
  | "revoked";

export const ALLOWED_NOTIFICATION_PATH_PREFIXES = [
  "/dashboard",
  "/library",
  "/read/",
  "/journal",
  "/saved",
  "/subscription",
  "/digital-edition",
  "/bookstore",
  "/account",
  "/notifications",
  "/install",
  "/sample",
  "/contact",
  "/themes",
  "/about",
  "/pricing",
] as const;

const ALLOWED_PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  ".push.services.mozilla.com",
  ".notify.windows.com",
  "web.push.apple.com",
  ".push.apple.com",
  ".push.samsungosp.com",
] as const;

const SENSITIVE_PATTERNS = [
  /sk_live_[a-zA-Z0-9]+/i,
  /sk_test_[a-zA-Z0-9]+/i,
  /password_hash/i,
  /balanced_session/i,
  /balanced_admin_session/i,
];

export type SafePushPayload = {
  title: string;
  body: string;
  actionUrl: string;
  tag: string;
  category: NotificationCategory;
  timestamp: string;
  notificationId?: number;
};

export function isSafeInternalActionUrl(rawUrl: string): boolean {
  const url = String(rawUrl || "").trim();
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  if (/[\s<>'"\\]/.test(url)) return false;
  const lower = url.toLowerCase();
  if (lower.includes("javascript:") || lower.includes("data:")) return false;
  const basePath = url.split("?")[0].split("#")[0];
  return ALLOWED_NOTIFICATION_PATH_PREFIXES.some(
    (prefix) => basePath === prefix || basePath.startsWith(prefix),
  );
}

export function sanitizePushPayload(input: SafePushPayload): SafePushPayload {
  const title = String(input.title || "The Balanced Life Devotional")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const body = String(input.body || "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(title) || pattern.test(body)) {
      throw new HttpError(
        400,
        "Refusing to include sensitive credentials or session data in notification content.",
      );
    }
  }

  const rawUrl = String(input.actionUrl || "/dashboard").trim();
  const actionUrl = isSafeInternalActionUrl(rawUrl) ? rawUrl : "/dashboard";

  return {
    title,
    body,
    actionUrl,
    tag: String(input.tag || "balanced-life-notification").slice(0, 80),
    category: input.category || "system",
    timestamp: input.timestamp || new Date().toISOString(),
    ...(input.notificationId ? { notificationId: input.notificationId } : {}),
  };
}

/**
 * Validates a Web Push subscription endpoint to prevent SSRF attacks:
 * - Strictly requires HTTPS on default port (443) with no embedded credentials.
 * - Rejects IP literals, localhost, .local/.internal domains, and arbitrary third-party hosts.
 * - Enforces an allowlist of legitimate browser Web Push service hosts.
 */
export function validatePushEndpointUrl(rawEndpoint: string): string {
  const endpoint = String(rawEndpoint || "").trim();
  if (!endpoint || endpoint.length > 2048) {
    throw new HttpError(400, "Invalid push subscription endpoint.");
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new HttpError(400, "Push subscription endpoint must be a valid HTTPS URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new HttpError(400, "Push subscription endpoint must use HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, "Push subscription endpoint must not contain credentials.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new HttpError(400, "Push subscription endpoint must use standard HTTPS port 443.");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(":")
  ) {
    throw new HttpError(400, "Push subscription host is not permitted.");
  }

  const allowed = ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) =>
    suffix.startsWith(".")
      ? host.endsWith(suffix) && host.length > suffix.length
      : host === suffix,
  );
  if (!allowed) {
    throw new HttpError(
      400,
      "Push subscription endpoint must belong to a recognized browser push service.",
    );
  }

  return parsed.toString();
}

export function validatePushKeys(p256dh: string, auth: string): void {
  const b64url = /^[A-Za-z0-9\-_]+={0,2}$/;
  if (!p256dh || p256dh.length < 40 || p256dh.length > 200 || !b64url.test(p256dh)) {
    throw new HttpError(400, "Invalid Web Push p256dh public key.");
  }
  if (!auth || auth.length < 16 || auth.length > 64 || !b64url.test(auth)) {
    throw new HttpError(400, "Invalid Web Push auth secret.");
  }
}

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isValidTimeHHMM(val: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(val.trim());
}

export function parseTimeMinutes(hhmm: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return 6 * 60 + 30;
  const hours = Math.min(23, Math.max(0, Number(match[1])));
  const minutes = Math.min(59, Math.max(0, Number(match[2])));
  return hours * 60 + minutes;
}

export function getLocalDateTime(now: Date, timezone: string) {
  const safeTz = isValidTimezone(timezone) ? timezone : "Africa/Lagos";
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const rawHour = get("hour");
  const hour = rawHour === "24" ? "00" : rawHour.padStart(2, "0");
  const minute = get("minute").padStart(2, "0");
  const localDate = `${year}-${month}-${day}`;
  const localTime = `${hour}:${minute}`;
  return {
    localDate,
    localTime,
    minutesOfDay: parseTimeMinutes(localTime),
    timezone: safeTz,
  };
}

export function isWithinQuietHours(
  localTime: string,
  quietStart: string,
  quietEnd: string,
): boolean {
  if (!quietStart || !quietEnd || quietStart === quietEnd) return false;
  const current = parseTimeMinutes(localTime);
  const start = parseTimeMinutes(quietStart);
  const end = parseTimeMinutes(quietEnd);
  if (start < end) {
    return current >= start && current < end;
  }
  return current >= start || current < end;
}

export function deriveDeviceLabel(userAgent = "", customLabel?: string): string {
  if (customLabel && customLabel.trim()) {
    return customLabel.trim().slice(0, 80);
  }
  const ua = userAgent.toLowerCase();
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ios")) {
    return "iPhone / iPad (Home Screen Web App)";
  }
  if (ua.includes("android")) return "Android Device";
  if (ua.includes("macintosh") || ua.includes("mac os")) return "Mac Browser";
  if (ua.includes("windows")) return "Windows Browser";
  if (ua.includes("linux")) return "Linux Browser";
  return "Browser Device";
}

// --- CamelCase Row Formatters ---

export function formatNotificationPreferences(row: Record<string, unknown>) {
  return {
    userId: Number(row.user_id),
    notificationsEnabled: Boolean(row.notifications_enabled),
    dailyReminderEnabled: Boolean(row.daily_reminder_enabled),
    unreadReminderEnabled: Boolean(row.unread_reminder_enabled),
    reminderTime: String(row.reminder_time || "06:30"),
    timezone: String(row.timezone || "Africa/Lagos"),
    quietHoursStart: String(row.quiet_hours_start || "22:00"),
    quietHoursEnd: String(row.quiet_hours_end || "05:30"),
    subscriptionAlertsEnabled: Boolean(row.subscription_alerts_enabled),
    purchaseAlertsEnabled: Boolean(row.purchase_alerts_enabled),
    announcementsEnabled: Boolean(row.announcements_enabled),
    emailDailyReminderEnabled: Boolean(row.email_daily_reminder_enabled),
    emailAnnouncementsEnabled: Boolean(row.email_announcements_enabled),
    emailCommunityUpdatesEnabled: Boolean(row.email_community_updates_enabled),
    emailSuppressedReason: String(row.email_suppressed_reason || ""),
    emailSuppressedAt: row.email_suppressed_at ? String(row.email_suppressed_at) : null,
    lastDailyReminderDate: row.last_daily_reminder_date ? String(row.last_daily_reminder_date) : null,
    lastUnreadReminderDate: row.last_unread_reminder_date ? String(row.last_unread_reminder_date) : null,
    lastExpiryReminderFor: row.last_expiry_reminder_for ? String(row.last_expiry_reminder_for) : null,
    lastEmailDailyReminderDate: row.last_email_daily_reminder_date ? String(row.last_email_daily_reminder_date) : null,
    lastEmailExpiryReminderFor: row.last_email_expiry_reminder_for ? String(row.last_email_expiry_reminder_for) : null,
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

export function formatPushDevice(row: Record<string, unknown>) {
  const rawStatus = String(row.status || "active");
  const status =
    rawStatus === "disabled" ? "unsubscribed" : (rawStatus as "active" | "expired" | "unsubscribed");
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    endpoint: String(row.endpoint || ""),
    userAgent: String(row.user_agent || ""),
    deviceLabel: String(row.device_label || "Browser Device"),
    status,
    lastSuccessAt: row.last_success_at ? String(row.last_success_at) : null,
    lastErrorAt: row.last_error ? String(row.updated_at || "") : null,
    lastErrorMessage: String(row.last_error || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function formatNotificationEvent(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    category: String(row.category || "system") as NotificationCategory,
    title: String(row.title || ""),
    body: String(row.body || ""),
    actionUrl: String(row.action_url || "/dashboard"),
    dedupeKey: String(row.dedupe_key || ""),
    deliveryStatus: String(row.push_status || "pending"),
    attempts: Number(row.delivery_attempts || 0),
    maxAttempts: Number(row.max_attempts || 3),
    nextAttemptAt: row.next_attempt_at ? String(row.next_attempt_at) : null,
    deliveredAt: row.push_sent_at ? String(row.push_sent_at) : null,
    lastError: String(row.last_error || ""),
    readAt: row.read_at ? String(row.read_at) : null,
    createdAt: String(row.created_at || ""),
  };
}

export async function getOrCreateNotificationPreferences(sql: SqlClient, userId: number) {
  const nowIso = new Date().toISOString();
  await sql`
    INSERT INTO public.notification_preferences (user_id, updated_at)
    VALUES (${userId}, ${nowIso})
    ON CONFLICT (user_id) DO NOTHING
  `;
  const [row] = await sql`
    SELECT * FROM public.notification_preferences
    WHERE user_id = ${userId}
    LIMIT 1
  `;
  return formatNotificationPreferences(row);
}

export async function createNotificationEvent(
  sql: SqlClient,
  input: {
    userId: number;
    category: NotificationCategory;
    title: string;
    body: string;
    actionUrl?: string;
    dedupeKey: string;
    respectPreferences?: boolean;
    campaignId?: number | null;
    createdByAdminId?: number | null;
  },
) {
  const prefs = await getOrCreateNotificationPreferences(sql, input.userId);
  if (input.respectPreferences) {
    if (input.category === "announcement" && (!prefs.notificationsEnabled || !prefs.announcementsEnabled)) {
      return null;
    }
    if (input.category === "daily_reminder" && (!prefs.notificationsEnabled || !prefs.dailyReminderEnabled)) {
      return null;
    }
    if (input.category === "unread_reminder" && (!prefs.notificationsEnabled || !prefs.unreadReminderEnabled)) {
      return null;
    }
  }

  const safe = sanitizePushPayload({
    title: input.title,
    body: input.body,
    actionUrl: input.actionUrl || "/dashboard",
    tag: input.dedupeKey,
    category: input.category,
    timestamp: new Date().toISOString(),
  });

  const cleanBody = String(input.body || "")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);

  const nowIso = new Date().toISOString();
  const pushStatus = prefs.notificationsEnabled ? "pending" : "skipped";
  const lastError = prefs.notificationsEnabled
    ? ""
    : "Push notifications disabled; delivered in-app only.";

  const [inserted] = await sql`
    INSERT INTO public.notification_events (
      user_id, category, title, body, action_url, dedupe_key,
      campaign_id, created_by_admin_id, push_status, last_error,
      delivery_attempts, max_attempts, created_at
    ) VALUES (
      ${input.userId}, ${input.category}, ${safe.title}, ${cleanBody || safe.body},
      ${safe.actionUrl}, ${input.dedupeKey}, ${input.campaignId ?? null},
      ${input.createdByAdminId ?? null}, ${pushStatus}, ${lastError},
      0, 3, ${nowIso}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING *
  `;

  if (inserted) return formatNotificationEvent(inserted);

  const [existing] = await sql`
    SELECT * FROM public.notification_events
    WHERE dedupe_key = ${input.dedupeKey}
    LIMIT 1
  `;
  return existing ? formatNotificationEvent(existing) : null;
}

// --- Phase 1: Scheduled Reminders Evaluator (Daily, Unread Evening, Access Expiry) ---

export async function evaluateUserScheduledReminders(
  sql: SqlClient,
  userId: number,
  now: Date = new Date(),
  renewalReminderDays = 7,
) {
  const [userRow] = await sql`
    SELECT id, role, status FROM public.users
    WHERE id = ${userId} AND role = 'reader'
    LIMIT 1
  `;
  if (!userRow || userRow.status !== "active") {
    return { skippedReason: "inactive_user", localDate: "", localTime: "", generated: [] as string[] };
  }

  const prefs = await getOrCreateNotificationPreferences(sql, userId);
  const { localDate, localTime, minutesOfDay } = getLocalDateTime(now, prefs.timezone);

  if (!prefs.notificationsEnabled) {
    return { skippedReason: "notifications_disabled", localDate, localTime, generated: [] as string[] };
  }

  if (isWithinQuietHours(localTime, prefs.quietHoursStart, prefs.quietHoursEnd)) {
    return { skippedReason: "quiet_hours", localDate, localTime, generated: [] as string[] };
  }

  const generated: string[] = [];
  const nowIso = now.toISOString();

  // 1. Access-expiry reminders (digital_entitlements & legacy subscriptions)
  if (prefs.subscriptionAlertsEnabled) {
    const [ent] = await sql`
      SELECT * FROM public.digital_entitlements
      WHERE user_id = ${userId} AND edition_year = 2027
      ORDER BY id DESC LIMIT 1
    `;
    if (ent && !Boolean(ent.legacy_persistent) && ent.expires_at && ent.status !== "revoked" && ent.status !== "refunded") {
      const expiresAt = String(ent.expires_at);
      const expiresMs = Date.parse(expiresAt);
      const nowMs = now.getTime();
      if (Number.isFinite(expiresMs)) {
        const daysRemaining = Math.ceil((expiresMs - nowMs) / 86_400_000);
        const isExpired = expiresMs <= nowMs;
        const expiringSoon = !isExpired && daysRemaining <= renewalReminderDays;
        if (isExpired || expiringSoon) {
          const entKey = `ent_${Number(ent.id)}_${expiresAt.slice(0, 10)}_${isExpired ? "expired" : "due"}`;
          if (prefs.lastExpiryReminderFor !== entKey) {
            const dedupeKey = `digital_ent_reminder_${userId}_${entKey}`;
            const created = await createNotificationEvent(sql, {
              userId,
              category: "subscription",
              title: isExpired ? "2027 Digital Access Expired" : "2027 Digital Access Expiring Soon",
              body: isExpired
                ? `Your 12-month 2027 Digital Devotional access expired on ${new Date(expiresAt).toLocaleDateString("en-GB")}. Your journals and progress are safely preserved — renew anytime.`
                : `Your 12-month 2027 Digital Devotional access expires in ${daysRemaining} day${daysRemaining === 1 ? "" : "s"} (${new Date(expiresAt).toLocaleDateString("en-GB")}). Renew anytime to extend by 12 calendar months.`,
              actionUrl: "/digital-edition",
              dedupeKey,
            });
            if (created) {
              await sql`
                UPDATE public.notification_preferences
                SET last_expiry_reminder_for = ${entKey}, updated_at = ${nowIso}
                WHERE user_id = ${userId}
              `;
              generated.push(dedupeKey);
            }
          }
        }
      }
    }
  }

  // 2. Ordinary 2027 daily devotional reminders only run within 2027-01-01 .. 2027-12-31
  if (localDate < "2027-01-01" || localDate > "2027-12-31") {
    return {
      skippedReason: localDate < "2027-01-01" ? "before_2027_edition" : "after_2027_edition",
      localDate,
      localTime,
      generated,
    };
  }

  const [entry] = await sql`
    SELECT id, title, sample, published FROM public.devotionals
    WHERE date = ${localDate} AND published = true
    LIMIT 1
  `;
  if (!entry) {
    return { skippedReason: "no_published_devotional_for_date", localDate, localTime, generated };
  }

  const access = await getReaderAccessSummary(sql, userId, now);
  if (!Boolean(entry.sample) && !access.hasFullAccess) {
    return { skippedReason: "no_premium_access", localDate, localTime, generated };
  }

  const [completed] = await sql`
    SELECT id FROM public.reading_progress
    WHERE user_id = ${userId} AND devotional_id = ${Number(entry.id)}
    LIMIT 1
  `;

  const reminderMinutes = parseTimeMinutes(prefs.reminderTime);

  // 2a. Daily reminder at or after user's reminderTime
  if (
    prefs.dailyReminderEnabled &&
    prefs.lastDailyReminderDate !== localDate &&
    minutesOfDay >= reminderMinutes
  ) {
    if (!completed) {
      const dedupeKey = `daily_reminder_${userId}_${localDate}`;
      const created = await createNotificationEvent(sql, {
        userId,
        category: "daily_reminder",
        title: `Daily Devotional: ${String(entry.title)}`,
        body: "Take a few quiet minutes today to Connect with Jesus, Learn, Reflect, Apply, and Track Your Growth.",
        actionUrl: `/read/${Number(entry.id)}`,
        dedupeKey,
      });
      if (created) generated.push(dedupeKey);
    }
    await sql`
      UPDATE public.notification_preferences
      SET last_daily_reminder_date = ${localDate}, updated_at = ${nowIso}
      WHERE user_id = ${userId}
    `;
  }

  // 2b. Unread evening reminder at or after max(18:00, reminderTime + 3h)
  const unreadThresholdMinutes = Math.max(18 * 60, reminderMinutes + 180);
  if (
    prefs.unreadReminderEnabled &&
    prefs.lastUnreadReminderDate !== localDate &&
    minutesOfDay >= unreadThresholdMinutes
  ) {
    if (!completed) {
      const dedupeKey = `unread_reminder_${userId}_${localDate}`;
      const created = await createNotificationEvent(sql, {
        userId,
        category: "unread_reminder",
        title: `Unread Today: ${String(entry.title)}`,
        body: "Your 2027 devotional reading for today is still waiting. Spend a few quiet minutes in reflection before the day ends.",
        actionUrl: `/read/${Number(entry.id)}`,
        dedupeKey,
      });
      if (created) generated.push(dedupeKey);
    }
    await sql`
      UPDATE public.notification_preferences
      SET last_unread_reminder_date = ${localDate}, updated_at = ${nowIso}
      WHERE user_id = ${userId}
    `;
  }

  return { skippedReason: null, localDate, localTime, generated };
}

export async function evaluateAllScheduledReminders(sql: SqlClient, now: Date = new Date()) {
  const settings = await getAppSettings(sql);
  const activeReaders = await sql`
    SELECT u.id
    FROM public.users u
    INNER JOIN public.notification_preferences np ON np.user_id = u.id
    WHERE u.role = 'reader' AND u.status = 'active' AND np.notifications_enabled = true
    ORDER BY u.id ASC
  `;

  const generatedKeys: string[] = [];
  for (const r of activeReaders) {
    const res = await evaluateUserScheduledReminders(
      sql,
      Number(r.id),
      now,
      settings.renewalReminderDays || 7,
    );
    generatedKeys.push(...res.generated);
  }
  return {
    evaluatedUsers: activeReaders.length,
    generatedCount: generatedKeys.length,
    generatedKeys,
  };
}

// --- Phase 2: Admin Notification Campaigns (Shared Eligibility, Preview, Queue, Cancel) ---

export function validateAdminNotificationPayload(input: {
  category: "announcement" | "account" | "system" | "subscription";
  title: string;
  body: string;
  actionUrl: string;
  scheduledFor?: string | null;
}) {
  const title = String(input.title || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  const body = String(input.body || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  const actionUrl = String(input.actionUrl || "/dashboard").trim();

  if (title.length < 2 || title.length > 120) {
    throw new HttpError(400, "Notification title must be between 2 and 120 characters.");
  }
  if (body.length < 4 || body.length > 600) {
    throw new HttpError(400, "Notification body must be between 4 and 600 characters.");
  }
  if (!isSafeInternalActionUrl(actionUrl)) {
    throw new HttpError(400, "Notification destination must be an approved internal app route.");
  }
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(title) || pattern.test(body)) {
      throw new HttpError(400, "Notification content cannot contain sensitive credentials.");
    }
  }

  let scheduledFor: string | null = null;
  if (input.scheduledFor && String(input.scheduledFor).trim()) {
    const parsed = new Date(String(input.scheduledFor).trim());
    if (Number.isNaN(parsed.getTime())) {
      throw new HttpError(400, "Scheduled delivery time is invalid.");
    }
    if (parsed.getTime() <= Date.now()) {
      throw new HttpError(400, "Scheduled delivery time must be in the future.");
    }
    scheduledFor = parsed.toISOString();
  }

  return {
    category: input.category,
    title,
    body,
    actionUrl,
    scheduledFor,
  };
}

function userMatchesSegment(accessState: string, segment: ReaderAudienceSegment): boolean {
  if (segment === "all") return true;
  if (segment === "free") return accessState === "free" || accessState === "none";
  return accessState === segment;
}

export async function searchNotificationReaders(
  sql: SqlClient,
  options: { search?: string; segment?: ReaderAudienceSegment; limit?: number } = {},
) {
  const searchLower = (options.search || "").trim().toLowerCase();
  const limit = Math.min(Math.max(1, options.limit || 40), 100);
  const now = new Date();

  const readers = await sql`
    SELECT
      u.id, u.name, u.email, u.created_at,
      COALESCE(np.notifications_enabled, false) AS notifications_enabled,
      COALESCE(np.announcements_enabled, false) AS announcements_enabled,
      (SELECT COUNT(*)::int FROM public.push_subscriptions ps WHERE ps.user_id = u.id AND ps.status = 'active') AS push_devices_count
    FROM public.users u
    LEFT JOIN public.notification_preferences np ON np.user_id = u.id
    WHERE u.role = 'reader' AND u.status = 'active'
    ORDER BY u.id DESC
    LIMIT 500
  `;

  const rows = [];
  for (const r of readers) {
    if (searchLower && !`${r.name} ${r.email}`.toLowerCase().includes(searchLower)) {
      continue;
    }
    const access = await getReaderAccessSummary(sql, Number(r.id), now);
    if (options.segment && options.segment !== "all" && !userMatchesSegment(access.state, options.segment)) {
      continue;
    }
    rows.push({
      id: Number(r.id),
      name: String(r.name || ""),
      email: String(r.email || ""),
      accessStatus: access.state,
      notificationsEnabled: Boolean(r.notifications_enabled),
      announcementsEnabled: Boolean(r.announcements_enabled),
      pushDevicesCount: Number(r.push_devices_count || 0),
      createdAt: String(r.created_at || ""),
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * Single source of truth for campaign recipient eligibility (shared by preview & delivery).
 * Never falls back to broadcasting when targetType === 'individual' and targetUserId is missing/invalid.
 */
export async function evaluateCampaignRecipients(
  sql: SqlClient,
  input: {
    targetType: "individual" | "all" | "segment";
    targetSegment?: ReaderAudienceSegment;
    targetUserId?: number;
    category: "announcement" | "account" | "system" | "subscription";
  },
) {
  const now = new Date();
  let matchedRows: Record<string, unknown>[];

  if (input.targetType === "individual") {
    if (!input.targetUserId || !Number.isInteger(input.targetUserId) || input.targetUserId <= 0) {
      throw new HttpError(400, "A valid target reader ID is required for individual notifications.");
    }
    const [target] = await sql`
      SELECT
        u.id, u.name, u.email, u.role, u.status,
        COALESCE(np.notifications_enabled, false) AS notifications_enabled,
        COALESCE(np.announcements_enabled, false) AS announcements_enabled,
        (SELECT COUNT(*)::int FROM public.push_subscriptions ps WHERE ps.user_id = u.id AND ps.status = 'active') AS push_devices_count
      FROM public.users u
      LEFT JOIN public.notification_preferences np ON np.user_id = u.id
      WHERE u.id = ${input.targetUserId}
      LIMIT 1
    `;
    if (!target || target.role !== "reader" || target.status !== "active") {
      throw new HttpError(404, "Active reader account not found for targeted notification.");
    }
    matchedRows = [target];
  } else {
    if (input.targetType === "segment" && (!input.targetSegment || input.targetSegment === "all")) {
      throw new HttpError(400, "A valid access segment is required for segmented notifications.");
    }
    const allReaders = await sql`
      SELECT
        u.id, u.name, u.email, u.role, u.status,
        COALESCE(np.notifications_enabled, false) AS notifications_enabled,
        COALESCE(np.announcements_enabled, false) AS announcements_enabled,
        (SELECT COUNT(*)::int FROM public.push_subscriptions ps WHERE ps.user_id = u.id AND ps.status = 'active') AS push_devices_count
      FROM public.users u
      LEFT JOIN public.notification_preferences np ON np.user_id = u.id
      WHERE u.role = 'reader' AND u.status = 'active'
      ORDER BY u.id ASC
    `;

    if (input.targetType === "all") {
      matchedRows = allReaders;
    } else {
      matchedRows = [];
      for (const u of allReaders) {
        const access = await getReaderAccessSummary(sql, Number(u.id), now);
        if (userMatchesSegment(access.state, input.targetSegment!)) {
          matchedRows.push({ ...u, _accessState: access.state });
        }
      }
    }
  }

  const requireAnnouncementConsent =
    input.targetType !== "individual" || input.category === "announcement";

  const eligible: Array<{
    userId: number;
    name: string;
    accessStatus: string;
    hasPushDevice: boolean;
  }> = [];
  let skippedOptOutCount = 0;

  for (const u of matchedRows) {
    if (
      requireAnnouncementConsent &&
      (!Boolean(u.notifications_enabled) || !Boolean(u.announcements_enabled))
    ) {
      skippedOptOutCount++;
      continue;
    }
    const accessState =
      typeof u._accessState === "string"
        ? u._accessState
        : (await getReaderAccessSummary(sql, Number(u.id), now)).state;
    eligible.push({
      userId: Number(u.id),
      name: String(u.name || ""),
      accessStatus: accessState,
      hasPushDevice: Number(u.push_devices_count || 0) > 0,
    });
  }

  return {
    totalMatchedReaders: matchedRows.length,
    eligible,
    skippedOptOutCount,
    subscribedPushReadersCount: eligible.filter((e) => e.hasPushDevice).length,
  };
}

export async function formatCampaignSummary(sql: SqlClient, campaign: Record<string, unknown>) {
  const campaignId = Number(campaign.id);
  const [stats] = await sql`
    SELECT
      COUNT(*)::int AS in_app_created_count,
      COALESCE(SUM(delivery_attempts), 0)::int AS push_attempts,
      COUNT(*) FILTER (WHERE push_status = 'sent')::int AS push_provider_accepted,
      COUNT(*) FILTER (WHERE push_status IN ('failed', 'skipped'))::int AS push_failed_or_skipped,
      COUNT(*) FILTER (WHERE read_at IS NOT NULL)::int AS read_count
    FROM public.notification_events
    WHERE campaign_id = ${campaignId}
  `;

  const inAppCreatedCount = Number(stats?.in_app_created_count || 0);
  return {
    id: campaignId,
    createdByAdminId: campaign.created_by_admin_id ? Number(campaign.created_by_admin_id) : null,
    actorName: String(campaign.actor_name || ""),
    actorEmail: String(campaign.actor_email || ""),
    targetType: String(campaign.target_type || "individual") as "individual" | "all" | "segment",
    targetSegment: String(campaign.target_segment || ""),
    targetUserId: campaign.target_user_id ? Number(campaign.target_user_id) : null,
    category: String(campaign.category || "announcement") as "announcement" | "account" | "system" | "subscription",
    title: String(campaign.title || ""),
    body: String(campaign.body || ""),
    actionUrl: String(campaign.action_url || "/dashboard"),
    idempotencyKey: String(campaign.idempotency_key || ""),
    status: String(campaign.status || "queued") as "scheduled" | "queued" | "enqueueing" | "completed" | "cancelled",
    scheduledFor: campaign.scheduled_for ? String(campaign.scheduled_for) : null,
    eligibleCount: Number(campaign.eligible_count || 0),
    skippedOptOutCount: Number(campaign.skipped_opt_out_count || 0),
    queuedCount: Number(campaign.queued_count || inAppCreatedCount),
    inAppCreatedCount,
    pushAttempts: Number(stats?.push_attempts || 0),
    pushProviderAccepted: Number(stats?.push_provider_accepted || 0),
    pushFailedOrSkipped: Number(stats?.push_failed_or_skipped || 0),
    readCount: Number(stats?.read_count || 0),
    createdAt: String(campaign.created_at || ""),
    updatedAt: String(campaign.updated_at || ""),
  };
}

export async function processNotificationCampaignQueue(
  sql: SqlClient,
  options: { campaignId?: number; batchSize?: number; now?: Date } = {},
) {
  const now = options.now || new Date();
  const nowIso = now.toISOString();
  const batchSize = Math.min(Math.max(1, options.batchSize ?? 100), 250);

  // Promote due scheduled campaigns into queued
  await sql`
    UPDATE public.admin_notification_campaigns
    SET status = 'queued', updated_at = ${nowIso}
    WHERE status = 'scheduled' AND scheduled_for IS NOT NULL AND scheduled_for <= ${nowIso}
  `;

  const dueCampaigns = options.campaignId
    ? await sql`
        SELECT * FROM public.admin_notification_campaigns
        WHERE id = ${options.campaignId} AND status IN ('queued', 'enqueueing')
        ORDER BY id ASC
      `
    : await sql`
        SELECT * FROM public.admin_notification_campaigns
        WHERE status IN ('queued', 'enqueueing')
        ORDER BY id ASC
      `;

  let enqueuedEvents = 0;
  let skippedOptOuts = 0;

  for (const campaign of dueCampaigns) {
    const campaignId = Number(campaign.id);
    const pendingBatch = await sql`
      SELECT * FROM public.admin_notification_campaign_recipients
      WHERE campaign_id = ${campaignId} AND status = 'pending'
      ORDER BY id ASC
      LIMIT ${batchSize}
    `;

    if (pendingBatch.length > 0) {
      await sql`
        UPDATE public.admin_notification_campaigns
        SET status = 'enqueueing',
            started_at = COALESCE(started_at, ${nowIso}),
            updated_at = ${nowIso}
        WHERE id = ${campaignId}
      `;

      for (const rec of pendingBatch) {
        const userId = Number(rec.user_id);
        const [u] = await sql`
          SELECT id, role, status FROM public.users
          WHERE id = ${userId} LIMIT 1
        `;
        if (!u || u.role !== "reader" || u.status !== "active") {
          await sql`
            UPDATE public.admin_notification_campaign_recipients
            SET status = 'skipped', skip_reason = 'Reader account unavailable', updated_at = ${nowIso}
            WHERE id = ${Number(rec.id)}
          `;
          skippedOptOuts++;
          continue;
        }

        const created = await createNotificationEvent(sql, {
          userId,
          category: String(campaign.category) as NotificationCategory,
          title: String(campaign.title),
          body: String(campaign.body),
          actionUrl: String(campaign.action_url || "/dashboard"),
          dedupeKey: `admin_campaign_${campaignId}_user_${userId}`,
          respectPreferences: true,
          campaignId,
          createdByAdminId: campaign.created_by_admin_id ? Number(campaign.created_by_admin_id) : null,
        });

        if (!created) {
          await sql`
            UPDATE public.admin_notification_campaign_recipients
            SET status = 'skipped', skip_reason = 'User opted out of optional announcements', updated_at = ${nowIso}
            WHERE id = ${Number(rec.id)}
          `;
          skippedOptOuts++;
          continue;
        }

        await sql`
          UPDATE public.admin_notification_campaign_recipients
          SET status = 'enqueued', notification_event_id = ${created.id}, updated_at = ${nowIso}
          WHERE id = ${Number(rec.id)}
        `;
        enqueuedEvents++;
      }
    }

    const [counts] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM public.admin_notification_campaign_recipients WHERE campaign_id = ${campaignId} AND status = 'pending') AS pending_count,
        (SELECT COUNT(*)::int FROM public.notification_events WHERE campaign_id = ${campaignId}) AS enqueued_count
    `;
    const isDone = Number(counts?.pending_count || 0) === 0;
    const enqueuedCount = Number(counts?.enqueued_count || 0);

    await sql`
      UPDATE public.admin_notification_campaigns
      SET status = ${isDone ? "completed" : "enqueueing"},
          queued_count = ${enqueuedCount},
          in_app_created_count = ${enqueuedCount},
          completed_at = ${isDone ? nowIso : null},
          updated_at = ${nowIso}
      WHERE id = ${campaignId}
    `;
  }

  return {
    processedCampaigns: dueCampaigns.length,
    enqueuedEvents,
    skippedOptOuts,
  };
}

export async function createAndQueueNotificationCampaign(
  sql: SqlClient,
  admin: PublicAdmin,
  input: {
    targetType: "individual" | "all" | "segment";
    targetSegment?: ReaderAudienceSegment;
    targetUserId?: number;
    category: "announcement" | "account" | "system" | "subscription";
    title: string;
    body: string;
    actionUrl: string;
    scheduledFor?: string | null;
    confirmed?: boolean;
    idempotencyKey?: string;
  },
) {
  if (input.targetType !== "individual" && !input.confirmed) {
    throw new HttpError(
      400,
      "Explicit administrator confirmation is required before queuing a multi-reader broadcast.",
    );
  }

  const sanitized = validateAdminNotificationPayload(input);
  const now = new Date();
  const nowIso = now.toISOString();
  const key =
    input.idempotencyKey?.trim() ||
    `camp_${admin.id}_${now.getTime()}_${sanitized.title.slice(0, 24).replace(/\W+/g, "_")}`;

  const [existing] = await sql`
    SELECT * FROM public.admin_notification_campaigns
    WHERE idempotency_key = ${key}
    LIMIT 1
  `;
  if (existing) {
    return {
      deduplicated: true,
      campaign: await formatCampaignSummary(sql, existing),
    };
  }

  const audience = await evaluateCampaignRecipients(sql, {
    targetType: input.targetType,
    targetSegment: input.targetSegment,
    targetUserId: input.targetUserId,
    category: sanitized.category,
  });

  const isFutureSchedule = Boolean(sanitized.scheduledFor && sanitized.scheduledFor > nowIso);
  const initialStatus = isFutureSchedule ? "scheduled" : "queued";

  const [campaignRow] = await sql`
    INSERT INTO public.admin_notification_campaigns (
      created_by_admin_id, actor_name, actor_email, target_type, target_segment,
      target_user_id, category, title, body, action_url, idempotency_key,
      status, scheduled_for, eligible_count, skipped_opt_out_count,
      queued_count, in_app_created_count, confirmed_by_admin, created_at, updated_at
    ) VALUES (
      ${admin.id}, ${admin.name}, ${admin.email}, ${input.targetType},
      ${input.targetType === "segment" ? input.targetSegment || "" : ""},
      ${input.targetType === "individual" ? input.targetUserId ?? null : null},
      ${sanitized.category}, ${sanitized.title}, ${sanitized.body}, ${sanitized.actionUrl},
      ${key}, ${initialStatus}, ${sanitized.scheduledFor},
      ${audience.eligible.length}, ${audience.skippedOptOutCount},
      0, 0, ${Boolean(input.confirmed)}, ${nowIso}, ${nowIso}
    )
    RETURNING *
  `;

  const campaignId = Number(campaignRow.id);
  for (const rec of audience.eligible) {
    await sql`
      INSERT INTO public.admin_notification_campaign_recipients (
        campaign_id, user_id, status, created_at, updated_at
      ) VALUES (
        ${campaignId}, ${rec.userId}, 'pending', ${nowIso}, ${nowIso}
      )
      ON CONFLICT (campaign_id, user_id) DO NOTHING
    `;
  }

  const audienceDesc =
    input.targetType === "individual"
      ? `reader #${input.targetUserId}`
      : input.targetType === "segment"
        ? `segment:${input.targetSegment}`
        : "all eligible opted-in readers";

  await logAdminAudit(
    sql,
    admin,
    `${isFutureSchedule ? "Scheduled" : "Queued"} ${sanitized.category} notification campaign #${campaignId} to ${audienceDesc} ("${sanitized.title}", eligible: ${audience.eligible.length}, skipped opt-out: ${audience.skippedOptOutCount})`,
    "notifications_campaign",
    campaignId,
  );

  if (!isFutureSchedule) {
    await processNotificationCampaignQueue(sql, { campaignId, batchSize: 100, now });
  }

  const [latest] = await sql`
    SELECT * FROM public.admin_notification_campaigns WHERE id = ${campaignId} LIMIT 1
  `;
  return {
    deduplicated: false,
    campaign: await formatCampaignSummary(sql, latest || campaignRow),
  };
}

// --- Phase 3: Real Web Push Dispatcher (actionUrl fix, per-device dedupe, SSRF check, expiry handling) ---

export async function dispatchPendingPushNotifications(
  sql: SqlClient,
  config: EdgeEnvConfig,
  limit = 25,
) {
  const nowIso = new Date().toISOString();
  const claimed = await sql`SELECT * FROM public.claim_due_notification_events(${limit}, 120)`;
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let expiredEndpointsRemoved = 0;

  if (config.webPush.configured && config.webPush.publicKey && config.webPush.privateKey) {
    webpush.setVapidDetails(
      config.webPush.subject,
      config.webPush.publicKey,
      config.webPush.privateKey,
    );
  }

  for (const ev of claimed) {
    const eventId = Number(ev.id);
    const userId = Number(ev.user_id);

    const [userRow] = await sql`
      SELECT status FROM public.users WHERE id = ${userId} LIMIT 1
    `;
    const prefs = await getOrCreateNotificationPreferences(sql, userId);

    if (!userRow || userRow.status !== "active" || !prefs.notificationsEnabled) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'skipped',
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${!userRow || userRow.status !== "active" ? "Account inactive or suspended" : "Notifications disabled by user"}
        WHERE id = ${eventId}
      `;
      skipped++;
      continue;
    }

    const subs = await sql`
      SELECT id, endpoint, p256dh_key, auth_key
      FROM public.push_subscriptions
      WHERE user_id = ${userId} AND status = 'active'
    `;
    if (subs.length === 0 || !config.webPush.configured) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'skipped',
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${subs.length === 0 ? "No active push subscriptions" : "Web Push VAPID is not configured"}
        WHERE id = ${eventId}
      `;
      skipped++;
      continue;
    }

    // Per-device deduplication: skip subscriptions already delivered for this event
    const alreadySentRows = await sql`
      SELECT push_subscription_id FROM public.notification_deliveries
      WHERE notification_event_id = ${eventId} AND status = 'sent'
    `;
    const alreadySentSubIds = new Set(alreadySentRows.map((r) => Number(r.push_subscription_id)));

    const safePayload = sanitizePushPayload({
      title: String(ev.title),
      body: String(ev.body),
      actionUrl: String(ev.action_url || "/dashboard"),
      tag: String(ev.dedupe_key || `notif_${eventId}`),
      category: String(ev.category || "system") as NotificationCategory,
      timestamp: String(ev.created_at || nowIso),
      notificationId: eventId,
    });
    const payloadStr = JSON.stringify(safePayload);

    let deliveredCount = alreadySentSubIds.size;
    let transientFailures = 0;
    let lastErr = "";

    for (const sub of subs) {
      const subId = Number(sub.id);
      if (alreadySentSubIds.has(subId)) continue;

      let validEndpoint: string;
      try {
        validEndpoint = validatePushEndpointUrl(String(sub.endpoint));
      } catch (err) {
        const msg = (err as Error).message.slice(0, 300);
        lastErr = msg;
        await sql`
          UPDATE public.push_subscriptions
          SET status = 'disabled', last_error = ${msg}, updated_at = ${nowIso}
          WHERE id = ${subId}
        `;
        continue;
      }

      try {
        const res = await webpush.sendNotification(
          {
            endpoint: validEndpoint,
            keys: {
              p256dh: String(sub.p256dh_key),
              auth: String(sub.auth_key),
            },
          },
          payloadStr,
          { TTL: 60 * 60 * 12, urgency: "normal" },
        );
        const statusCode = Number((res as { statusCode?: number })?.statusCode || 201);
        await sql`
          INSERT INTO public.notification_deliveries (
            notification_event_id, push_subscription_id, status, status_code, error_message, delivered_at
          ) VALUES (
            ${eventId}, ${subId}, 'sent', ${statusCode}, '', ${nowIso}
          )
          ON CONFLICT (notification_event_id, push_subscription_id) DO UPDATE
          SET status = 'sent', status_code = EXCLUDED.status_code, error_message = '', delivered_at = EXCLUDED.delivered_at
        `;
        await sql`
          UPDATE public.push_subscriptions
          SET failure_count = 0, last_error = '', last_success_at = ${nowIso}, updated_at = ${nowIso}
          WHERE id = ${subId}
        `;
        deliveredCount++;
      } catch (err) {
        const pushErr = err as { statusCode?: number; body?: string; message?: string };
        const code = Number(pushErr?.statusCode || 0);
        const msg = String(pushErr?.body || pushErr?.message || "Web Push delivery failed").slice(0, 300);
        lastErr = msg;
        const expired = code === 404 || code === 410;
        if (expired) {
          expiredEndpointsRemoved++;
        } else {
          transientFailures++;
        }

        await sql`
          INSERT INTO public.notification_deliveries (
            notification_event_id, push_subscription_id, status, status_code, error_message, delivered_at
          ) VALUES (
            ${eventId}, ${subId}, ${expired ? "expired" : "failed"}, ${code || null}, ${msg}, ${nowIso}
          )
          ON CONFLICT (notification_event_id, push_subscription_id) DO UPDATE
          SET status = EXCLUDED.status, status_code = EXCLUDED.status_code, error_message = EXCLUDED.error_message, delivered_at = EXCLUDED.delivered_at
        `;
        await sql`
          UPDATE public.push_subscriptions
          SET status = ${expired ? "expired" : "active"},
              failure_count = failure_count + 1,
              last_error = ${msg},
              updated_at = ${nowIso}
          WHERE id = ${subId}
        `;
      }
    }

    const attempts = Number(ev.delivery_attempts || 0) + 1;
    const maxAttempts = Number(ev.max_attempts || 3);

    if (deliveredCount > 0 && transientFailures === 0) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'sent',
            delivery_attempts = ${attempts},
            locked_until = NULL,
            push_sent_at = ${nowIso},
            last_error = ''
        WHERE id = ${eventId}
      `;
      sent++;
    } else if (deliveredCount > 0 && attempts >= maxAttempts) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'sent',
            delivery_attempts = ${attempts},
            locked_until = NULL,
            push_sent_at = ${nowIso},
            last_error = ${lastErr}
        WHERE id = ${eventId}
      `;
      sent++;
    } else if (transientFailures === 0) {
      await sql`
        UPDATE public.notification_events
        SET push_status = 'skipped',
            delivery_attempts = ${attempts},
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${lastErr || "All registered push devices expired"}
        WHERE id = ${eventId}
      `;
      skipped++;
    } else {
      const exhausted = attempts >= maxAttempts;
      const backoffMs = Math.min(30 * 60_000, 5 * 60_000 * 2 ** Math.max(0, attempts - 1));
      await sql`
        UPDATE public.notification_events
        SET push_status = ${exhausted ? "failed" : "pending"},
            delivery_attempts = ${attempts},
            next_attempt_at = ${exhausted ? null : new Date(Date.now() + backoffMs).toISOString()},
            locked_until = NULL,
            push_sent_at = NULL,
            last_error = ${lastErr || "Push delivery failed"}
        WHERE id = ${eventId}
      `;
      failed++;
    }
  }

  return { claimed: claimed.length, sent, skipped, failed, expiredEndpointsRemoved };
}

export async function runFullNotificationWorkerCycle(
  sql: SqlClient,
  config: EdgeEnvConfig,
  options: { now?: Date; limit?: number } = {},
) {
  const now = options.now || new Date();
  const limit = options.limit ?? 25;
  const campaigns = await processNotificationCampaignQueue(sql, { batchSize: 100, now });
  const reminders = await evaluateAllScheduledReminders(sql, now);
  const delivery = await dispatchPendingPushNotifications(sql, config, limit);
  const adminPushRecovery = await recoverMissedAdminPaymentPushJobs(sql, { now });
  const adminPush = await processAdminPushQueueBatch(sql, config, {
    limit: Math.max(limit, 100),
  });
  return {
    campaigns,
    reminders,
    delivery,
    adminPushRecovery,
    adminPush,
  };
}

export type AdminPushSendFn = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: { TTL: number; urgency: "very-low" | "low" | "normal" | "high" },
) => Promise<{ statusCode?: number } | unknown>;

const ADMIN_PUSH_COUNTRY_INFO: Record<string, { name: string; currency: string }> = {
  NG: { name: "Nigeria", currency: "NGN" },
  US: { name: "United States", currency: "USD" },
  GB: { name: "United Kingdom", currency: "GBP" },
};

function sanitizeAdminPushActionUrl(raw?: string | null): string {
  const trimmed = String(raw || "/payments").trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/payments";
  if (
    trimmed === "/payments" ||
    trimmed.startsWith("/payments?") ||
    trimmed.startsWith("/payments/") ||
    trimmed === "/activity" ||
    trimmed === "/dashboard"
  ) {
    return trimmed;
  }
  return "/payments";
}

function buildAdminPaymentPushContent(params: {
  paymentId: number;
  paymentReference: string;
  country?: string;
  currency?: string;
  requiresManualReconciliation?: boolean;
}) {
  const countryCode = String(params.country || "NG").trim().toUpperCase();
  const info = ADMIN_PUSH_COUNTRY_INFO[countryCode] || {
    name: "Online Access",
    currency: String(params.currency || "NGN").trim().toUpperCase(),
  };
  const currency = String(params.currency || info.currency).trim().toUpperCase();
  const title = params.requiresManualReconciliation
    ? "Payment Needs Manual Reconciliation"
    : "New Payment Awaiting Verification";
  // Strictly PII-free lock-screen copy: never include customer email, name, receipt, or personal details.
  const body = params.requiresManualReconciliation
    ? `A ${info.name} (${currency}) Online Access payment request requires manual reconciliation.`
    : `A ${info.name} (${currency}) Online Access bank transfer request is awaiting verification.`;
  const refClean = String(params.paymentReference || "").trim();
  const actionUrl = refClean
    ? sanitizeAdminPushActionUrl(`/payments?ref=${encodeURIComponent(refClean)}`)
    : "/payments";
  const tag = `admin-payment-${params.paymentId}`;
  return { title, body, actionUrl, tag };
}

/**
 * Enqueues durable, deduplicated Web Push delivery jobs for ALL active subscribed
 * owners and finance managers using keyset pagination (no 25-device cap).
 * Safe to call repeatedly for the same paymentId (unique dedupe_key prevents duplicates).
 */
export async function enqueueAdminPaymentRequestPushJobs(
  sql: SqlClient,
  params: {
    paymentId: number;
    paymentReference: string;
    country?: string;
    currency?: string;
    requiresManualReconciliation?: boolean;
    now?: Date;
  },
): Promise<{ enqueued: number; skippedDuplicates: number; recipientsMatched: number; tag: string }> {
  const nowIso = (params.now || new Date()).toISOString();
  const { title, body, actionUrl, tag } = buildAdminPaymentPushContent(params);
  const pageSize = 100;
  let lastId = 0;
  let enqueued = 0;
  let skippedDuplicates = 0;
  let recipientsMatched = 0;

  while (true) {
    const subs = await sql`
      SELECT s.id, s.admin_id, s.sound_enabled, s.vibration_enabled
      FROM public.admin_push_subscriptions s
      INNER JOIN public.admin_users a ON a.id = s.admin_id
      WHERE s.id > ${lastId}
        AND s.status = 'active'
        AND s.payment_alerts_enabled = true
        AND a.status = 'active'
        AND a.role IN ('owner', 'finance_manager')
      ORDER BY s.id ASC
      LIMIT ${pageSize}
    `;
    if (subs.length === 0) break;

    for (const sub of subs) {
      const subId = Number(sub.id);
      const adminId = Number(sub.admin_id);
      lastId = subId;
      recipientsMatched += 1;
      const dedupeKey = `payment_request:${params.paymentId}:sub:${subId}`;
      const inserted = await sql`
        INSERT INTO public.admin_push_jobs (
          dedupe_key, event_type, payment_id, payment_reference,
          admin_id, subscription_id, title, body, action_url, tag,
          sound_enabled, vibration_enabled, status, attempts, max_attempts,
          next_attempt_at, created_at, updated_at
        ) VALUES (
          ${dedupeKey}, 'payment_request', ${params.paymentId}, ${String(params.paymentReference || "")},
          ${adminId}, ${subId}, ${title}, ${body}, ${actionUrl}, ${tag},
          ${sub.sound_enabled !== false}, ${sub.vibration_enabled !== false},
          'pending', 0, 5, ${nowIso}, ${nowIso}, ${nowIso}
        )
        ON CONFLICT (dedupe_key) DO NOTHING
        RETURNING id
      `;
      if (inserted.length > 0) {
        enqueued += 1;
      } else {
        skippedDuplicates += 1;
      }
    }

    if (subs.length < pageSize) break;
  }

  return { enqueued, skippedDuplicates, recipientsMatched, tag };
}

/**
 * Safe missed-event recovery sweep: locates recent guest Online Access payment requests
 * whose `admin_push_enqueued_at` marker is still NULL (e.g. created outside the primary
 * path or interrupted before enqueueing) and atomically enqueues durable push jobs +
 * marks `admin_push_enqueued_at` without ever creating duplicate alerts (protected by
 * `ON CONFLICT (dedupe_key) DO NOTHING` and row-level `FOR UPDATE SKIP LOCKED`).
 */
export async function recoverMissedAdminPaymentPushJobs(
  sql: SqlClient,
  options: { now?: Date; lookbackHours?: number; limit?: number } = {},
): Promise<{
  scanned: number;
  recoveredPayments: number;
  enqueuedJobs: number;
  skippedDuplicates: number;
}> {
  const now = options.now || new Date();
  const lookbackHours = Math.max(1, Math.min(options.lookbackHours ?? 24, 168));
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const cutoffIso = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000).toISOString();
  const nowIso = now.toISOString();

  const candidates = await sql`
    SELECT id
    FROM public.bank_transfer_payments
    WHERE admin_push_enqueued_at IS NULL
      AND payment_channel = 'online_access_guest'
      AND status IN ('submitted', 'manual_reconciliation')
      AND created_at >= ${cutoffIso}
    ORDER BY created_at ASC, id ASC
    LIMIT ${limit}
  `;

  let recoveredPayments = 0;
  let enqueuedJobs = 0;
  let skippedDuplicates = 0;

  for (const row of candidates) {
    const paymentId = Number(row.id);
    const outcome = await sql.begin(async (tx) => {
      const txSql = tx as unknown as SqlClient;
      const [locked] = await txSql`
        SELECT id, payment_reference, payment_country, currency, status
        FROM public.bank_transfer_payments
        WHERE id = ${paymentId}
          AND admin_push_enqueued_at IS NULL
          AND payment_channel = 'online_access_guest'
          AND status IN ('submitted', 'manual_reconciliation')
        FOR UPDATE SKIP LOCKED
      `;
      if (!locked) {
        return { recovered: false, enqueued: 0, skippedDuplicates: 0 };
      }

      const isManualRec = String(locked.status) === "manual_reconciliation";
      const enq = await enqueueAdminPaymentRequestPushJobs(txSql, {
        paymentId: Number(locked.id),
        paymentReference: String(locked.payment_reference || ""),
        country: String(locked.payment_country || "NG"),
        currency: String(locked.currency || "NGN"),
        requiresManualReconciliation: isManualRec,
        now,
      });

      // Ensure an in-app admin_notifications record also exists if missed
      const existingNotif = await txSql`
        SELECT id FROM public.admin_notifications
        WHERE entity_type = 'bank_transfer_payment' AND entity_id = ${String(locked.id)}
        LIMIT 1
      `;
      if (existingNotif.length === 0) {
        const content = buildAdminPaymentPushContent({
          paymentId: Number(locked.id),
          paymentReference: String(locked.payment_reference || ""),
          country: String(locked.payment_country || "NG"),
          currency: String(locked.currency || "NGN"),
          requiresManualReconciliation: isManualRec,
        });
        await txSql`
          INSERT INTO public.admin_notifications (
            admin_id, required_permission, category, title, body, action_url, entity_type, entity_id, created_at
          ) VALUES (
            NULL, 'payments.read', 'payment_request',
            ${content.title}, ${content.body}, ${content.actionUrl},
            'bank_transfer_payment', ${String(locked.id)}, ${nowIso}
          )
        `;
      }

      await txSql`
        UPDATE public.bank_transfer_payments
        SET admin_push_enqueued_at = ${nowIso}, updated_at = ${nowIso}
        WHERE id = ${Number(locked.id)}
      `;

      return {
        recovered: true,
        enqueued: enq.enqueued,
        skippedDuplicates: enq.skippedDuplicates,
      };
    });

    if (outcome.recovered) {
      recoveredPayments += 1;
      enqueuedJobs += outcome.enqueued;
      skippedDuplicates += outcome.skippedDuplicates;
    }
  }

  return {
    scanned: candidates.length,
    recoveredPayments,
    enqueuedJobs,
    skippedDuplicates,
  };
}

/**
 * Atomically claims and delivers due admin push jobs across paginated batches.
 * Handles 404/410 subscription expiry, transient backoff retries, and optional injected sender for tests.
 */
export async function processAdminPushQueueBatch(
  sql: SqlClient,
  config: EdgeEnvConfig,
  options: {
    limit?: number;
    paymentId?: number;
    tag?: string;
    maxBatches?: number;
    sendFn?: AdminPushSendFn;
  } = {},
): Promise<{
  configured: boolean;
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  expired: number;
  skipped: number;
}> {
  const hasCustomSender = typeof options.sendFn === "function";
  const configured = Boolean(
    hasCustomSender ||
      (config.webPush.configured && config.webPush.publicKey && config.webPush.privateKey),
  );
  if (!configured) {
    return {
      configured: false,
      claimed: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      expired: 0,
      skipped: 0,
    };
  }

  if (!hasCustomSender && config.webPush.publicKey && config.webPush.privateKey) {
    webpush.setVapidDetails(
      config.webPush.subject,
      config.webPush.publicKey,
      config.webPush.privateKey,
    );
  }

  const sendFn: AdminPushSendFn =
    options.sendFn ||
    ((subscription, payload, sendOptions) =>
      webpush.sendNotification(subscription, payload, sendOptions));

  const batchLimit = Math.max(1, Math.min(options.limit ?? 100, 200));
  const maxBatches = Math.max(1, Math.min(options.maxBatches ?? 10, 25));

  let totalClaimed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;
  let expired = 0;
  let skipped = 0;

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
    const claimNowIso = new Date().toISOString();
    const lockUntilIso = new Date(Date.now() + 90_000).toISOString();
    const claimed = options.tag
      ? await sql`
          WITH due AS (
            SELECT j.id
            FROM public.admin_push_jobs j
            WHERE j.tag = ${options.tag}
              AND (
                (j.status = 'pending' AND j.next_attempt_at <= ${claimNowIso})
                OR (j.status = 'processing' AND j.locked_until IS NOT NULL AND j.locked_until <= ${claimNowIso})
              )
            ORDER BY j.id ASC
            LIMIT ${batchLimit}
            FOR UPDATE SKIP LOCKED
          )
          UPDATE public.admin_push_jobs j
          SET status = 'processing',
              locked_until = ${lockUntilIso},
              updated_at = ${claimNowIso}
          FROM due
          WHERE j.id = due.id
          RETURNING j.*
        `
      : await sql`
          SELECT * FROM public.claim_due_admin_push_jobs(
            ${batchLimit},
            90,
            ${options.paymentId ?? null}
          )
        `;
    if (claimed.length === 0) break;
    totalClaimed += claimed.length;

    for (const job of claimed) {
      const nowIso = new Date().toISOString();
      const jobId = Number(job.id);
      const subId = Number(job.subscription_id);
      const adminId = Number(job.admin_id);
      const eventType = String(job.event_type || "payment_request");

      const [target] = await sql`
        SELECT s.id, s.endpoint, s.p256dh_key, s.auth_key, s.status AS sub_status,
               s.payment_alerts_enabled, s.sound_enabled, s.vibration_enabled,
               a.status AS admin_status, a.role AS admin_role
        FROM public.admin_push_subscriptions s
        INNER JOIN public.admin_users a ON a.id = s.admin_id
        WHERE s.id = ${subId} AND a.id = ${adminId}
        LIMIT 1
      `;

      const roleAllowed =
        eventType === "test_notification" ||
        target?.admin_role === "owner" ||
        target?.admin_role === "finance_manager";

      if (
        !target ||
        String(target.sub_status) !== "active" ||
        String(target.admin_status) !== "active" ||
        !roleAllowed ||
        (eventType === "payment_request" && target.payment_alerts_enabled === false)
      ) {
        await sql`
          UPDATE public.admin_push_jobs
          SET status = 'cancelled',
              locked_until = NULL,
              last_error = 'Subscription or administrator no longer eligible',
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        skipped += 1;
        continue;
      }

      let validEndpoint: string;
      try {
        validEndpoint = validatePushEndpointUrl(String(target.endpoint));
      } catch (err) {
        const msg = (err as Error).message.slice(0, 240);
        await sql`
          UPDATE public.admin_push_subscriptions
          SET status = 'disabled', last_error = ${msg}, updated_at = ${nowIso}
          WHERE id = ${subId}
        `;
        await sql`
          UPDATE public.admin_push_jobs
          SET status = 'failed', locked_until = NULL, last_error = ${msg}, updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        failed += 1;
        continue;
      }

      const soundEnabled = target.sound_enabled !== false && job.sound_enabled !== false;
      const vibrationEnabled =
        soundEnabled && target.vibration_enabled !== false && job.vibration_enabled !== false;

      const payload = JSON.stringify({
        title: String(job.title || "New Payment Awaiting Verification"),
        body: String(job.body || "A new Online Access bank transfer request is awaiting verification."),
        actionUrl: sanitizeAdminPushActionUrl(String(job.action_url || "/payments")),
        tag: String(job.tag || `admin-push-${jobId}`),
        eventType,
        soundEnabled,
        vibrationEnabled,
        vibrate: soundEnabled && vibrationEnabled ? [180, 90, 180] : [],
        silent: !soundEnabled,
        timestamp: String(job.created_at || nowIso),
        icon: "/icon-192.png",
        badge: "/icon-192.png",
      });

      const attempts = Number(job.attempts || 0) + 1;
      const maxAttempts = Number(job.max_attempts || 5);

      try {
        const res = await sendFn(
          {
            endpoint: validEndpoint,
            keys: {
              p256dh: String(target.p256dh_key),
              auth: String(target.auth_key),
            },
          },
          payload,
          { TTL: 43200, urgency: "high" },
        );
        const statusCode = Number((res as { statusCode?: number })?.statusCode || 201);
        if (statusCode >= 400) {
          const errWithCode = new Error(`Push endpoint returned HTTP ${statusCode}`) as Error & {
            statusCode: number;
          };
          errWithCode.statusCode = statusCode;
          throw errWithCode;
        }
        await sql`
          UPDATE public.admin_push_jobs
          SET status = 'sent',
              attempts = ${attempts},
              locked_until = NULL,
              last_status_code = ${statusCode},
              last_error = '',
              sent_at = ${nowIso},
              updated_at = ${nowIso}
          WHERE id = ${jobId}
        `;
        await sql`
          UPDATE public.admin_push_subscriptions
          SET last_success_at = ${nowIso}, failure_count = 0, last_error = '', updated_at = ${nowIso}
          WHERE id = ${subId}
        `;
        sent += 1;
      } catch (err) {
        const pushErr = err as { statusCode?: number; body?: string; message?: string };
        const statusCode = Number(pushErr?.statusCode || 0);
        const errMsg = String(pushErr?.body || pushErr?.message || "Push delivery error").slice(0, 280);
        const isExpired = statusCode === 404 || statusCode === 410;
        const isPermanentClientError =
          statusCode === 400 || statusCode === 401 || statusCode === 403;

        if (isExpired) {
          await sql`
            UPDATE public.admin_push_subscriptions
            SET status = 'expired', failure_count = failure_count + 1, last_error = ${errMsg}, updated_at = ${nowIso}
            WHERE id = ${subId}
          `;
          await sql`
            UPDATE public.admin_push_jobs
            SET status = 'expired',
                attempts = ${attempts},
                locked_until = NULL,
                last_status_code = ${statusCode || null},
                last_error = ${errMsg},
                updated_at = ${nowIso}
            WHERE id = ${jobId}
          `;
          // Cancel remaining queued jobs for this expired subscription
          await sql`
            UPDATE public.admin_push_jobs
            SET status = 'cancelled',
                locked_until = NULL,
                last_error = 'Cancelled: push subscription expired',
                updated_at = ${nowIso}
            WHERE subscription_id = ${subId} AND status = 'pending' AND id <> ${jobId}
          `;
          expired += 1;
        } else if (isPermanentClientError || attempts >= maxAttempts) {
          await sql`
            UPDATE public.admin_push_subscriptions
            SET failure_count = failure_count + 1, last_error = ${errMsg}, updated_at = ${nowIso}
            WHERE id = ${subId}
          `;
          await sql`
            UPDATE public.admin_push_jobs
            SET status = 'failed',
                attempts = ${attempts},
                locked_until = NULL,
                last_status_code = ${statusCode || null},
                last_error = ${errMsg},
                updated_at = ${nowIso}
            WHERE id = ${jobId}
          `;
          failed += 1;
        } else {
          // Transient error (429, 5xx, network timeout): schedule exponential backoff retry
          const backoffSeconds = Math.min(1800, 30 * 2 ** (attempts - 1));
          const nextAttemptAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();
          await sql`
            UPDATE public.admin_push_subscriptions
            SET failure_count = failure_count + 1, last_error = ${errMsg}, updated_at = ${nowIso}
            WHERE id = ${subId}
          `;
          await sql`
            UPDATE public.admin_push_jobs
            SET status = 'pending',
                attempts = ${attempts},
                next_attempt_at = ${nextAttemptAt},
                locked_until = NULL,
                last_status_code = ${statusCode || null},
                last_error = ${errMsg},
                updated_at = ${nowIso}
            WHERE id = ${jobId}
          `;
          retried += 1;
        }
      }
    }

    if (claimed.length < batchLimit) break;
  }

  return {
    configured: true,
    claimed: totalClaimed,
    sent,
    retried,
    failed,
    expired,
    skipped,
  };
}

/**
 * Enqueues and immediately delivers a PII-free test push notification to the calling admin's
 * subscribed device (or all active devices on their account if no endpoint is specified).
 */
export async function sendAdminTestPushNotification(
  sql: SqlClient,
  config: EdgeEnvConfig,
  admin: { id: number; email: string },
  options: { endpoint?: string; sendFn?: AdminPushSendFn } = {},
) {
  const configured = Boolean(
    options.sendFn ||
      (config.webPush.configured && config.webPush.publicKey && config.webPush.privateKey),
  );
  if (!configured) {
    return {
      ok: false,
      configured: false,
      targetedDevices: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      expired: 0,
      message: "Web Push VAPID keys are not configured on the server.",
    };
  }

  const endpointClean = (options.endpoint || "").trim();
  const subs = endpointClean
    ? await sql`
        SELECT id, sound_enabled, vibration_enabled
        FROM public.admin_push_subscriptions
        WHERE admin_id = ${admin.id} AND status = 'active' AND endpoint = ${endpointClean}
        ORDER BY id DESC
      `
    : await sql`
        SELECT id, sound_enabled, vibration_enabled
        FROM public.admin_push_subscriptions
        WHERE admin_id = ${admin.id} AND status = 'active'
        ORDER BY id DESC
      `;

  if (subs.length === 0) {
    return {
      ok: false,
      configured: true,
      targetedDevices: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      expired: 0,
      message: endpointClean
        ? "This device is not currently registered for push alerts. Enable alerts on this device first."
        : "No active push devices are registered on your administrator account.",
    };
  }

  const nowIso = new Date().toISOString();
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tag = `admin-test-${admin.id}-${nonce}`;
  const title = "Balanced Life Admin Test Alert";
  const body = "Push alerts are active on this device. Tap to return to Balanced Life Admin.";

  for (const sub of subs) {
    const subId = Number(sub.id);
    const dedupeKey = `test_notification:${admin.id}:${nonce}:sub:${subId}`;
    await sql`
      INSERT INTO public.admin_push_jobs (
        dedupe_key, event_type, payment_id, payment_reference,
        admin_id, subscription_id, title, body, action_url, tag,
        sound_enabled, vibration_enabled, status, attempts, max_attempts,
        next_attempt_at, created_at, updated_at
      ) VALUES (
        ${dedupeKey}, 'test_notification', NULL, '',
        ${admin.id}, ${subId}, ${title}, ${body}, '/activity', ${tag},
        ${sub.sound_enabled !== false}, ${sub.vibration_enabled !== false},
        'pending', 0, 2, ${nowIso}, ${nowIso}, ${nowIso}
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;
  }

  const result = await processAdminPushQueueBatch(sql, config, {
    limit: Math.max(subs.length, 20),
    tag,
    maxBatches: 3,
    sendFn: options.sendFn,
  });

  return {
    ok: result.sent > 0,
    configured: true,
    targetedDevices: subs.length,
    sent: result.sent,
    retried: result.retried,
    failed: result.failed,
    expired: result.expired,
    message:
      result.sent > 0
        ? `Test notification delivered to ${result.sent} device${result.sent === 1 ? "" : "s"}.`
        : result.expired > 0
          ? "The browser push subscription expired. Re-enable alerts on this device and try again."
          : result.retried > 0
            ? "Temporary push gateway error — queued for automatic retry."
            : "Test notification could not be delivered.",
  };
}

/**
 * Backward-compatible entrypoint: enqueues and immediately processes durable
 * PII-free Web Push alerts for all eligible active admins (no 25-device cap).
 */
export async function dispatchAdminPaymentRequestPush(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params?: {
    paymentId: number;
    paymentReference: string;
    country?: string;
    currency?: string;
    requiresManualReconciliation?: boolean;
  },
  sendFn?: AdminPushSendFn,
): Promise<{
  enqueued: number;
  skippedDuplicates: number;
  sent: number;
  retried: number;
  failed: number;
  expired: number;
}> {
  let enqueued = 0;
  let skippedDuplicates = 0;
  if (params?.paymentId) {
    const enq = await enqueueAdminPaymentRequestPushJobs(sql, params);
    enqueued = enq.enqueued;
    skippedDuplicates = enq.skippedDuplicates;
  }
  const delivery = await processAdminPushQueueBatch(sql, config, {
    paymentId: params?.paymentId,
    limit: 100,
    maxBatches: 10,
    sendFn,
  });
  return {
    enqueued,
    skippedDuplicates,
    sent: delivery.sent,
    retried: delivery.retried,
    failed: delivery.failed,
    expired: delivery.expired,
  };
}
