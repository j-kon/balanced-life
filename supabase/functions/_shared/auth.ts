import type { SqlClient } from "./db.ts";
import { newToken, tokenHash } from "./crypto.ts";
import {
  HttpError,
  serializeCookie,
  type AdminPermission,
  type AdminRole,
  type PublicAdmin,
  type PublicUser,
  type RouteContext,
} from "./http.ts";

export const READER_SESSION_COOKIE = "balanced_session";
export const ADMIN_SESSION_COOKIE = "balanced_admin_session";

export const ADMIN_ROLES: readonly AdminRole[] = [
  "owner",
  "content_editor",
  "orders_manager",
  "finance_manager",
];

export const GRANTABLE_CUSTOM_PERMISSIONS = [
  "notifications.write",
  "notifications.broadcast",
] as const;

export const ALL_ADMIN_PERMISSIONS: readonly AdminPermission[] = [
  "overview.read",
  "devotionals.read",
  "devotionals.write",
  "digital_orders.read",
  "digital_orders.write",
  "printed_orders.read",
  "printed_orders.write",
  "bulk_orders.read",
  "bulk_orders.write",
  "readers.read",
  "readers.write",
  "payments.read",
  "payments.write",
  "notifications.read",
  "notifications.write",
  "notifications.broadcast",
  "settings.read",
  "settings.write",
  "audit.read",
  "staff.read",
  "staff.write",
];

const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  owner: ALL_ADMIN_PERMISSIONS,
  content_editor: [
    "overview.read",
    "devotionals.read",
    "devotionals.write",
    "notifications.read",
  ],
  orders_manager: [
    "overview.read",
    "printed_orders.read",
    "printed_orders.write",
    "bulk_orders.read",
    "bulk_orders.write",
    "digital_orders.read",
    "readers.read",
    "notifications.read",
    "notifications.write",
  ],
  finance_manager: [
    "overview.read",
    "payments.read",
    "payments.write",
    "digital_orders.read",
    "digital_orders.write",
    "printed_orders.read",
    "printed_orders.write",
    "bulk_orders.read",
    "readers.read",
    "audit.read",
  ],
};

export type AdminActor = {
  id: number | null;
  name: string;
  email: string;
  role: string;
};

export function normalizeAdminRole(role: string): AdminRole {
  return ADMIN_ROLES.includes(role as AdminRole)
    ? (role as AdminRole)
    : "content_editor";
}

export function parseCustomAdminPermissions(raw?: string | null): AdminPermission[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is AdminPermission =>
        typeof p === "string" &&
        (GRANTABLE_CUSTOM_PERMISSIONS as readonly string[]).includes(p),
    );
  } catch {
    return [];
  }
}

export function toPublicUser(row: Record<string, unknown>): PublicUser {
  return {
    id: Number(row.id),
    name: String(row.name || ""),
    email: String(row.email || ""),
    role: "reader",
    status: row.status === "suspended" ? "suspended" : "active",
    ageGroup: String(row.age_group || "18_25"),
    guardianConsentConfirmed: Boolean(row.guardian_consent_confirmed),
    onboardingCompletedAt: row.onboarding_completed_at
      ? String(row.onboarding_completed_at)
      : null,
    createdAt: String(row.created_at || ""),
  };
}

export function toPublicAdmin(
  row: Record<string, unknown>,
  mfaVerified: boolean,
): PublicAdmin {
  const role = normalizeAdminRole(String(row.role || "content_editor"));
  const customPermissions = parseCustomAdminPermissions(
    row.custom_permissions_json ? String(row.custom_permissions_json) : null,
  );
  const permissions = Array.from(
    new Set([...ROLE_PERMISSIONS[role], ...customPermissions]),
  );
  return {
    id: Number(row.id),
    name: String(row.name || ""),
    email: String(row.email || ""),
    role,
    status: row.status === "suspended" ? "suspended" : "active",
    mfaEnabled: Boolean(row.mfa_enabled),
    mfaVerified: Boolean(mfaVerified),
    permissions,
    customPermissions,
    lastLoginAt: row.last_login_at ? String(row.last_login_at) : null,
    lastActiveAt: row.last_active_at ? String(row.last_active_at) : null,
    createdAt: String(row.created_at || ""),
  };
}

export function assertStrongAdminPassword(password: string) {
  if (password.length < 12) {
    throw new HttpError(400, "Administrator passwords must be at least 12 characters.");
  }
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigitOrSymbol = /[\d\W_]/.test(password);
  if (!hasLower || !hasUpper || !hasDigitOrSymbol) {
    throw new HttpError(
      400,
      "Administrator passwords must include uppercase letters, lowercase letters, and at least one number or symbol.",
    );
  }
}

export function requireUser(ctx: RouteContext): PublicUser {
  if (!ctx.user) throw new HttpError(401, "Sign in to continue.");
  if (ctx.user.status === "suspended") {
    throw new HttpError(403, "This account has been suspended.");
  }
  return ctx.user;
}

export function requireAdminSessionPendingOk(ctx: RouteContext): PublicAdmin {
  if (!ctx.admin) throw new HttpError(401, "Administrator sign-in is required.");
  if (ctx.admin.status === "suspended") {
    throw new HttpError(403, "This administrator account has been suspended.");
  }
  return ctx.admin;
}

export function requireAdmin(ctx: RouteContext): PublicAdmin {
  const admin = requireAdminSessionPendingOk(ctx);
  if (admin.mfaEnabled && !admin.mfaVerified) {
    throw new HttpError(
      403,
      "Multi-factor authentication verification is required.",
    );
  }
  return admin;
}

export async function requireRecentPasswordConfirmation(
  sql: SqlClient,
  ctx: RouteContext,
  currentPassword?: string,
  options: { requireExplicitPassword?: boolean; maxAgeMinutes?: number } = {},
): Promise<void> {
  const admin = requireAdmin(ctx);
  const maxAgeMinutes = options.maxAgeMinutes ?? 15;
  const nowIso = new Date().toISOString();

  if (currentPassword && currentPassword.length > 0) {
    const [row] = await sql`
      SELECT password_hash FROM public.admin_users WHERE id = ${admin.id} LIMIT 1
    `;
    const { verifyPassword } = await import("./crypto.ts");
    if (!row || !(await verifyPassword(currentPassword, String(row.password_hash)))) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    if (ctx.adminSessionTokenHash) {
      await sql`
        UPDATE public.admin_sessions
        SET last_password_confirmed_at = ${nowIso}
        WHERE token_hash = ${ctx.adminSessionTokenHash}
      `;
    }
    return;
  }

  if (options.requireExplicitPassword) {
    throw new HttpError(400, "Please confirm your current password to continue.");
  }

  if (ctx.adminSessionTokenHash) {
    const [sess] = await sql`
      SELECT last_password_confirmed_at, created_at
      FROM public.admin_sessions
      WHERE token_hash = ${ctx.adminSessionTokenHash}
      LIMIT 1
    `;
    const confirmedIso = String(sess?.last_password_confirmed_at || sess?.created_at || "");
    const confirmedMs = Date.parse(confirmedIso);
    if (Number.isFinite(confirmedMs) && Date.now() - confirmedMs <= maxAgeMinutes * 60_000) {
      return;
    }
    throw new HttpError(
      403,
      "Recent password confirmation is required for this sensitive action. Please confirm your password.",
    );
  }

  // Real HTTP requests without a session hash cannot bypass password confirmation
  if (ctx.req.headers.get("cookie") || ctx.req.headers.get("origin")) {
    throw new HttpError(
      403,
      "Recent password confirmation is required for this sensitive action. Please confirm your password.",
    );
  }
}

export function requireAdminPermission(
  ctx: RouteContext,
  permission: AdminPermission,
): PublicAdmin {
  const admin = requireAdmin(ctx);
  if (!admin.permissions.includes(permission)) {
    throw new HttpError(
      403,
      "Your administrator role does not have permission for this action.",
    );
  }
  return admin;
}

export function requireOwner(ctx: RouteContext): PublicAdmin {
  const admin = requireAdmin(ctx);
  if (admin.role !== "owner") {
    throw new HttpError(403, "Owner administrator access is required.");
  }
  return admin;
}

export async function logAdminAudit(
  sql: SqlClient,
  actor: AdminActor,
  action: string,
  entityType = "system",
  entityId: string | number = "",
  createdAt = new Date().toISOString(),
) {
  await sql`
    INSERT INTO public.admin_audit_logs (
      admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
    ) VALUES (
      ${actor.id}, ${actor.name}, ${actor.email}, ${actor.role}, ${entityType}, ${String(entityId ?? "")}, ${action}, ${createdAt}
    )
  `;
}

export function setReaderCookie(ctx: RouteContext, token: string, maxAge = 7 * 86400) {
  ctx.setCookies.push(
    serializeCookie(READER_SESSION_COOKIE, token, {
      httpOnly: true,
      secure: ctx.config.isProduction,
      sameSite: "Strict",
      path: "/",
      maxAge,
    }),
  );
}

export function clearReaderCookie(ctx: RouteContext) {
  ctx.setCookies.push(
    serializeCookie(READER_SESSION_COOKIE, "", {
      httpOnly: true,
      secure: ctx.config.isProduction,
      sameSite: "Strict",
      path: "/",
      maxAge: 0,
    }),
  );
}

export function setAdminCookie(ctx: RouteContext, token: string, maxAge: number) {
  ctx.setCookies.push(
    serializeCookie(ADMIN_SESSION_COOKIE, token, {
      httpOnly: true,
      secure: ctx.config.isProduction,
      sameSite: "Strict",
      path: "/",
      maxAge,
    }),
  );
}

export function clearAdminCookie(ctx: RouteContext) {
  ctx.setCookies.push(
    serializeCookie(ADMIN_SESSION_COOKIE, "", {
      httpOnly: true,
      secure: ctx.config.isProduction,
      sameSite: "Strict",
      path: "/",
      maxAge: 0,
    }),
  );
}

export async function establishReaderSession(
  sql: SqlClient,
  userRow: Record<string, unknown>,
  ctx: RouteContext,
): Promise<{ user: PublicUser }> {
  if (userRow.status === "suspended") {
    throw new HttpError(
      403,
      "This account has been suspended. Please contact support.",
    );
  }
  if (userRow.role !== "reader") {
    throw new HttpError(403, "Invalid account type for reader sign-in.");
  }
  const existing = ctx.cookies[READER_SESSION_COOKIE];
  if (existing) {
    await sql`DELETE FROM public.sessions WHERE token_hash = ${tokenHash(existing)}`;
  }
  const nowIso = new Date().toISOString();
  await sql`DELETE FROM public.sessions WHERE expires_at <= ${nowIso}`;

  const token = newToken();
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  await sql`
    INSERT INTO public.sessions (token_hash, user_id, expires_at)
    VALUES (${tokenHash(token)}, ${Number(userRow.id)}, ${expiresAt})
  `;
  setReaderCookie(ctx, token);
  return { user: toPublicUser(userRow) };
}

export async function establishAdminSession(
  sql: SqlClient,
  adminRow: Record<string, unknown>,
  ctx: RouteContext,
  mfaVerified: boolean,
): Promise<PublicAdmin> {
  if (adminRow.status === "suspended") {
    throw new HttpError(403, "This administrator account has been suspended.");
  }
  const nowIso = new Date().toISOString();
  const existing = ctx.cookies[ADMIN_SESSION_COOKIE];
  if (existing) {
    await sql`DELETE FROM public.admin_sessions WHERE token_hash = ${tokenHash(existing)}`;
  }
  await sql`DELETE FROM public.admin_sessions WHERE expires_at <= ${nowIso}`;

  const maxSeconds = Math.max(3600, ctx.config.adminSessionMaxHours * 3600);
  const token = newToken();
  const hash = tokenHash(token);
  const expiresAt = new Date(Date.now() + maxSeconds * 1000).toISOString();

  await sql`
    INSERT INTO public.admin_sessions (
      token_hash, admin_id, mfa_verified, ip_address, user_agent, last_activity_at, last_password_confirmed_at, expires_at, created_at
    ) VALUES (
      ${hash}, ${Number(adminRow.id)}, ${mfaVerified}, ${ctx.ip}, ${ctx.userAgent.slice(0, 240)}, ${nowIso}, ${nowIso}, ${expiresAt}, ${nowIso}
    )
  `;
  await sql`
    UPDATE public.admin_users
    SET last_login_at = ${nowIso}, last_active_at = ${nowIso}, updated_at = ${nowIso}
    WHERE id = ${Number(adminRow.id)}
  `;
  ctx.adminSessionTokenHash = hash;
  setAdminCookie(ctx, token, maxSeconds);
  return toPublicAdmin(adminRow, mfaVerified);
}

export async function resolveReaderSession(
  sql: SqlClient,
  token: string,
): Promise<PublicUser | null> {
  const nowIso = new Date().toISOString();
  const rows = await sql`
    SELECT u.*
    FROM public.sessions s
    INNER JOIN public.users u ON u.id = s.user_id
    WHERE s.token_hash = ${tokenHash(token)}
      AND s.expires_at > ${nowIso}
    LIMIT 1
  `;
  const user = rows[0];
  if (!user || user.status !== "active" || user.role !== "reader") return null;
  return toPublicUser(user);
}

export async function resolveAdminSession(
  sql: SqlClient,
  token: string,
  idleMinutes: number,
): Promise<{ admin: PublicAdmin; tokenHash: string } | null> {
  const hash = tokenHash(token);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rows = await sql`
    SELECT
      s.mfa_verified AS session_mfa_verified,
      s.last_activity_at AS session_last_activity_at,
      a.*
    FROM public.admin_sessions s
    INNER JOIN public.admin_users a ON a.id = s.admin_id
    WHERE s.token_hash = ${hash}
      AND s.expires_at > ${nowIso}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;

  const lastActivityMs = Date.parse(String(row.session_last_activity_at || ""));
  if (
    !Number.isFinite(lastActivityMs) ||
    nowMs - lastActivityMs > idleMinutes * 60_000
  ) {
    await sql`DELETE FROM public.admin_sessions WHERE token_hash = ${hash}`;
    return null;
  }
  if (row.status !== "active") {
    await sql`DELETE FROM public.admin_sessions WHERE token_hash = ${hash}`;
    return null;
  }
  if (nowMs - lastActivityMs >= 30_000) {
    await sql`UPDATE public.admin_sessions SET last_activity_at = ${nowIso} WHERE token_hash = ${hash}`;
    await sql`UPDATE public.admin_users SET last_active_at = ${nowIso} WHERE id = ${Number(row.id)}`;
  }

  return {
    admin: toPublicAdmin(row, Boolean(row.session_mfa_verified)),
    tokenHash: hash,
  };
}

