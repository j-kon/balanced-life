import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import {
  buildOtpAuthUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  tokenHash,
  verifyPassword,
  verifyTotpCode,
} from "../crypto.ts";
import {
  ADMIN_SESSION_COOKIE,
  assertStrongAdminPassword,
  clearAdminCookie,
  establishAdminSession,
  logAdminAudit,
  requireAdmin,
  requireAdminSessionPendingOk,
  toPublicAdmin,
} from "../auth.ts";
import {
  enqueueEmail,
  renderEmailTemplate,
  requestPasswordResetCode,
  verifyPasswordResetCode,
} from "../email.ts";

export function registerAdminAuthRoutes(router: EdgeRouter, sql: SqlClient) {
  router.get("/api/v1/admin/auth/me", async (ctx) => {
    if (!ctx.admin) {
      return {
        admin: null,
        mfaEnrollmentRequired: false,
        mfaChallengeRequired: false,
        unusedRecoveryCodesCount: 0,
        idleTimeoutMinutes: ctx.config.adminSessionIdleMinutes,
      };
    }
    const mfaChallengeRequired = Boolean(ctx.admin.mfaEnabled && !ctx.admin.mfaVerified);
    const [rc] = mfaChallengeRequired
      ? [{ n: 0 }]
      : await sql`
          SELECT COUNT(*)::int AS n FROM public.admin_mfa_recovery_codes
          WHERE admin_id = ${ctx.admin.id} AND used_at IS NULL
        `;
    return {
      admin: mfaChallengeRequired ? { ...ctx.admin, permissions: [] } : ctx.admin,
      mfaEnrollmentRequired: false,
      mfaChallengeRequired,
      unusedRecoveryCodesCount: Number(rc?.n || 0),
      idleTimeoutMinutes: ctx.config.adminSessionIdleMinutes,
    };
  });

  router.post("/api/v1/admin/auth/login", async (ctx) => {
    const data = z
      .object({
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        password: z.string().min(1).max(128),
      })
      .parse(ctx.body);

    const rows = await sql`
      SELECT * FROM public.admin_users WHERE email = ${data.email} LIMIT 1
    `;
    const adminRow = rows[0];
    if (!adminRow) {
      throw new HttpError(401, "Invalid administrator email or password.");
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (adminRow.locked_until && String(adminRow.locked_until) > nowIso) {
      throw new HttpError(
        429,
        "Administrator account is temporarily locked due to repeated failed attempts.",
      );
    }

    const valid = await verifyPassword(data.password, String(adminRow.password_hash));
    if (!valid) {
      const nextAttempts = Number(adminRow.failed_login_attempts || 0) + 1;
      const lockedUntil =
        nextAttempts >= 5 ? new Date(nowMs + 15 * 60_000).toISOString() : null;
      await sql`
        UPDATE public.admin_users
        SET failed_login_attempts = ${nextAttempts},
            locked_until = ${lockedUntil},
            updated_at = ${nowIso}
        WHERE id = ${Number(adminRow.id)}
      `;
      throw new HttpError(401, "Invalid administrator email or password.");
    }

    await sql`
      UPDATE public.admin_users
      SET failed_login_attempts = 0, locked_until = NULL, updated_at = ${nowIso}
      WHERE id = ${Number(adminRow.id)}
    `;

    const mfaEnabled = Boolean(adminRow.mfa_enabled);
    const publicAdmin = await establishAdminSession(sql, adminRow, ctx, !mfaEnabled);
    const nextStep = mfaEnabled ? "verify_mfa" : "dashboard";
    return {
      admin: mfaEnabled ? { ...publicAdmin, permissions: [] } : publicAdmin,
      nextStep,
    };
  });

  router.post("/api/v1/admin/auth/confirm-password", async (ctx) => {
    const admin = requireAdmin(ctx);
    const { currentPassword } = z
      .object({ currentPassword: z.string().min(1).max(128) })
      .parse(ctx.body);
    const [row] = await sql`SELECT password_hash FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row || !(await verifyPassword(currentPassword, String(row.password_hash)))) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    const nowIso = new Date().toISOString();
    if (ctx.adminSessionTokenHash) {
      await sql`
        UPDATE public.admin_sessions
        SET last_password_confirmed_at = ${nowIso}, last_activity_at = ${nowIso}
        WHERE token_hash = ${ctx.adminSessionTokenHash}
      `;
    }
    return { ok: true, confirmedAt: nowIso };
  });

  router.post("/api/v1/admin/auth/mfa/disable", async (ctx) => {
    const admin = requireAdmin(ctx);
    const { currentPassword } = z
      .object({ currentPassword: z.string().min(1).max(128) })
      .parse(ctx.body);
    const [row] = await sql`SELECT * FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row || !(await verifyPassword(currentPassword, String(row.password_hash)))) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    const nowIso = new Date().toISOString();
    const updatedRow = await sql.begin(async (tx) => {
      const [u] = await tx`
        UPDATE public.admin_users
        SET mfa_enabled = false,
            mfa_secret_enc = NULL,
            mfa_pending_secret_enc = NULL,
            mfa_verified_at = NULL,
            updated_at = ${nowIso}
        WHERE id = ${admin.id}
        RETURNING *
      `;
      await tx`DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = ${admin.id}`;
      if (ctx.adminSessionTokenHash) {
        await tx`
          UPDATE public.admin_sessions
          SET mfa_verified = true, last_password_confirmed_at = ${nowIso}, last_activity_at = ${nowIso}
          WHERE token_hash = ${ctx.adminSessionTokenHash}
        `;
        await tx`
          DELETE FROM public.admin_sessions
          WHERE admin_id = ${admin.id} AND token_hash <> ${ctx.adminSessionTokenHash}
        `;
      }
      return u;
    });
    await logAdminAudit(sql, admin, "Disabled optional two-factor authentication", "admin_user", admin.id);
    return { admin: toPublicAdmin(updatedRow, true) };
  });

  router.get("/api/v1/admin/auth/invite-preview", async (ctx) => {
    const rawToken = (ctx.query.get("token") || "").trim();
    if (rawToken.length < 24) {
      throw new HttpError(400, "Invalid invitation link.");
    }
    const nowIso = new Date().toISOString();
    const [inv] = await sql`
      SELECT id, email, name, role, status, expires_at
      FROM public.admin_invitations
      WHERE token_hash = ${tokenHash(rawToken)}
      LIMIT 1
    `;
    if (!inv || inv.status !== "pending" || String(inv.expires_at) <= nowIso) {
      throw new HttpError(400, "This administrator invitation link is invalid or has expired.");
    }
    return {
      valid: true,
      email: String(inv.email),
      name: String(inv.name || ""),
      role: String(inv.role),
      expiresAt: String(inv.expires_at),
    };
  });

  router.post("/api/v1/admin/auth/accept-invite", async (ctx) => {
    const data = z
      .object({
        token: z.string().trim().min(24).max(256),
        name: z.string().trim().min(2).max(120).optional(),
        password: z.string().min(12).max(128),
      })
      .parse(ctx.body);
    assertStrongAdminPassword(data.password);

    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(data.password);

    const createdAdmin = await sql.begin(async (tx) => {
      const [inv] = await tx`
        SELECT * FROM public.admin_invitations
        WHERE token_hash = ${tokenHash(data.token)}
        LIMIT 1
        FOR UPDATE
      `;
      if (!inv || inv.status !== "pending" || String(inv.expires_at) <= nowIso) {
        throw new HttpError(400, "This administrator invitation link is invalid or has expired.");
      }
      const email = String(inv.email).trim().toLowerCase();
      const [existingAdmin] = await tx`SELECT id FROM public.admin_users WHERE lower(email) = ${email} LIMIT 1`;
      if (existingAdmin) {
        throw new HttpError(409, "An administrator account with this email already exists.");
      }
      const [existingReader] = await tx`SELECT id FROM public.users WHERE lower(email) = ${email} LIMIT 1`;
      if (existingReader) {
        throw new HttpError(409, "This email belongs to a reader account. Use a separate administrator email.");
      }

      const displayName = (data.name || String(inv.name || "")).trim() || email.split("@")[0] || "Administrator";
      const [inserted] = await tx`
        INSERT INTO public.admin_users (
          name, email, password_hash, role, custom_permissions_json, status,
          mfa_enabled, created_at, updated_at
        ) VALUES (
          ${displayName}, ${email}, ${passwordHash}, ${String(inv.role)}, '[]', 'active',
          false, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      await tx`
        UPDATE public.admin_invitations
        SET status = 'accepted', accepted_at = ${nowIso}
        WHERE id = ${Number(inv.id)}
      `;
      await tx`
        INSERT INTO public.admin_audit_logs (
          admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
        ) VALUES (
          ${Number(inserted.id)}, ${displayName}, ${email}, ${String(inv.role)},
          'admin_invitation', ${String(inv.id)},
          ${`Accepted administrator invitation and created ${String(inv.role)} account`},
          ${nowIso}
        )
      `;
      return inserted;
    });

    const publicAdmin = await establishAdminSession(sql, createdAdmin, ctx, true);
    return { admin: publicAdmin, nextStep: "dashboard" };
  });

  router.post("/api/v1/admin/auth/mfa/enroll", async (ctx) => {
    const admin = requireAdminSessionPendingOk(ctx);
    const secret = generateTotpSecret();
    const encrypted = encryptMfaSecret(
      secret,
      ctx.config.adminMfaEncryptionKey,
      ctx.config.isProduction,
    );
    await sql`
      UPDATE public.admin_users
      SET mfa_pending_secret_enc = ${encrypted}, updated_at = ${new Date().toISOString()}
      WHERE id = ${admin.id}
    `;
    return {
      manualEntryKey: secret,
      otpauthUri: buildOtpAuthUri({ secret, email: admin.email }),
    };
  });

  router.post("/api/v1/admin/auth/mfa/confirm", async (ctx) => {
    const admin = requireAdminSessionPendingOk(ctx);
    const { code } = z.object({ code: z.string().trim().min(6).max(12) }).parse(ctx.body);
    const [row] = await sql`SELECT * FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row || !row.mfa_pending_secret_enc) {
      throw new HttpError(400, "No pending MFA enrollment found.");
    }
    const secret = decryptMfaSecret(
      String(row.mfa_pending_secret_enc),
      ctx.config.adminMfaEncryptionKey,
      ctx.config.isProduction,
    );
    if (!verifyTotpCode(secret, code)) {
      throw new HttpError(400, "Invalid authenticator code.");
    }

    const recoveryCodes = generateRecoveryCodes(8);
    const nowIso = new Date().toISOString();
    const updatedRow = await sql.begin(async (tx) => {
      const [u] = await tx`
        UPDATE public.admin_users
        SET mfa_enabled = true,
            mfa_secret_enc = mfa_pending_secret_enc,
            mfa_pending_secret_enc = NULL,
            mfa_verified_at = ${nowIso},
            updated_at = ${nowIso}
        WHERE id = ${admin.id}
        RETURNING *
      `;
      await tx`DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = ${admin.id}`;
      for (const rc of recoveryCodes) {
        await tx`
          INSERT INTO public.admin_mfa_recovery_codes (admin_id, code_hash, created_at)
          VALUES (${admin.id}, ${hashRecoveryCode(rc)}, ${nowIso})
        `;
      }
      if (ctx.adminSessionTokenHash) {
        await tx`
          UPDATE public.admin_sessions
          SET mfa_verified = true, last_activity_at = ${nowIso}
          WHERE token_hash = ${ctx.adminSessionTokenHash}
        `;
      }
      return u;
    });

    await logAdminAudit(sql, admin, "Completed MFA enrollment", "admin_user", admin.id);
    return { admin: toPublicAdmin(updatedRow, true), recoveryCodes };
  });

  router.post("/api/v1/admin/auth/mfa/verify", async (ctx) => {
    const admin = requireAdminSessionPendingOk(ctx);
    const { code } = z.object({ code: z.string().trim().min(6).max(12) }).parse(ctx.body);
    const [row] = await sql`SELECT * FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row || !row.mfa_enabled || !row.mfa_secret_enc) {
      throw new HttpError(400, "MFA is not enrolled on this administrator account.");
    }
    const secret = decryptMfaSecret(
      String(row.mfa_secret_enc),
      ctx.config.adminMfaEncryptionKey,
      ctx.config.isProduction,
    );
    if (!verifyTotpCode(secret, code)) {
      throw new HttpError(401, "Invalid authenticator code.");
    }
    const nowIso = new Date().toISOString();
    if (ctx.adminSessionTokenHash) {
      await sql`
        UPDATE public.admin_sessions
        SET mfa_verified = true, last_activity_at = ${nowIso}
        WHERE token_hash = ${ctx.adminSessionTokenHash}
      `;
    }
    return { admin: toPublicAdmin(row, true) };
  });

  router.post("/api/v1/admin/auth/mfa/recover", async (ctx) => {
    const admin = requireAdminSessionPendingOk(ctx);
    const { recoveryCode } = z.object({ recoveryCode: z.string().trim().min(6).max(64) }).parse(ctx.body);
    const codeHash = hashRecoveryCode(recoveryCode);
    const nowIso = new Date().toISOString();

    const updated = await sql.begin(async (tx) => {
      const codes = await tx`
        SELECT id FROM public.admin_mfa_recovery_codes
        WHERE admin_id = ${admin.id} AND code_hash = ${codeHash} AND used_at IS NULL
        LIMIT 1 FOR UPDATE
      `;
      if (codes.length === 0) {
        throw new HttpError(401, "Invalid or already used recovery code.");
      }
      await tx`
        UPDATE public.admin_mfa_recovery_codes
        SET used_at = ${nowIso}
        WHERE id = ${Number(codes[0].id)}
      `;
      if (ctx.adminSessionTokenHash) {
        await tx`
          UPDATE public.admin_sessions
          SET mfa_verified = true, last_activity_at = ${nowIso}
          WHERE token_hash = ${ctx.adminSessionTokenHash}
        `;
      }
      const [row] = await tx`SELECT * FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
      return row;
    });

    await logAdminAudit(sql, admin, "Verified admin session using MFA recovery code", "admin_user", admin.id);
    return { admin: toPublicAdmin(updated, true) };
  });

  router.post("/api/v1/admin/auth/logout", async (ctx) => {
    const token = ctx.cookies[ADMIN_SESSION_COOKIE];
    if (token) {
      await sql`DELETE FROM public.admin_sessions WHERE token_hash = ${tokenHash(token)}`;
    }
    clearAdminCookie(ctx);
    return { ok: true };
  });

  router.post("/api/v1/admin/auth/logout-all", async (ctx) => {
    const admin = requireAdmin(ctx);
    await sql`DELETE FROM public.admin_sessions WHERE admin_id = ${admin.id}`;
    clearAdminCookie(ctx);
    await logAdminAudit(sql, admin, "Signed out all administrator sessions", "admin_user", admin.id);
    return { ok: true };
  });

  router.get("/api/v1/admin/auth/sessions", async (ctx) => {
    const admin = requireAdmin(ctx);
    const sessions = await sql`
      SELECT token_hash, mfa_verified AS "mfaVerified", ip_address AS "ipAddress",
             user_agent AS "userAgent", last_activity_at AS "lastActivityAt",
             expires_at AS "expiresAt", created_at AS "createdAt"
      FROM public.admin_sessions
      WHERE admin_id = ${admin.id} AND expires_at > ${new Date().toISOString()}
      ORDER BY last_activity_at DESC
    `;
    return {
      sessions: sessions.map((s) => ({
        current: s.token_hash === ctx.adminSessionTokenHash,
        mfaVerified: Boolean(s.mfaVerified),
        ipAddress: String(s.ipAddress || ""),
        userAgent: String(s.userAgent || ""),
        lastActivityAt: String(s.lastActivityAt),
        expiresAt: String(s.expiresAt),
        createdAt: String(s.createdAt),
      })),
    };
  });

  router.post("/api/v1/admin/auth/forgot-password", async (ctx) => {
    const { email } = z
      .object({ email: z.email().max(254).transform((v) => v.toLowerCase()) })
      .parse(ctx.body);
    return await requestPasswordResetCode(sql, ctx.config, {
      actorType: "admin",
      email,
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
  });

  router.post("/api/v1/admin/auth/verify-reset-code", async (ctx) => {
    const data = z
      .object({
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        code: z.string().trim().transform((v) => v.replace(/\D/g, "")).refine((v) => /^\d{6}$/.test(v)),
      })
      .parse(ctx.body);
    return await verifyPasswordResetCode(sql, ctx.config, {
      actorType: "admin",
      email: data.email,
      code: data.code,
    });
  });

  router.post("/api/v1/admin/auth/reset-password", async (ctx) => {
    const data = z
      .object({
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        resetProofToken: z.string().trim().min(32).max(256),
        password: z.string().min(12).max(128),
        disableMfa: z.boolean().optional().default(false),
      })
      .parse(ctx.body);
    assertStrongAdminPassword(data.password);

    const nowIso = new Date().toISOString();
    const newHash = await hashPassword(data.password);

    const updatedAdmin = await sql.begin(async (tx) => {
      const rows = await tx`
        SELECT * FROM public.password_reset_codes
        WHERE actor_type = 'admin'
          AND email = ${data.email}
          AND status = 'verified'
          AND used_at IS NULL
          AND proof_token_hash = ${tokenHash(data.resetProofToken)}
        ORDER BY id DESC LIMIT 1 FOR UPDATE
      `;
      const row = rows[0];
      if (!row || !row.admin_id || String(row.expires_at) <= nowIso) {
        throw new HttpError(400, "Admin reset verification has expired.");
      }
      const [a] = data.disableMfa
        ? await tx`
            UPDATE public.admin_users
            SET password_hash = ${newHash},
                failed_login_attempts = 0,
                locked_until = NULL,
                mfa_enabled = false,
                mfa_secret_enc = NULL,
                mfa_pending_secret_enc = NULL,
                mfa_verified_at = NULL,
                updated_at = ${nowIso}
            WHERE id = ${Number(row.admin_id)}
            RETURNING id, name, email, role
          `
        : await tx`
            UPDATE public.admin_users
            SET password_hash = ${newHash}, failed_login_attempts = 0, locked_until = NULL, updated_at = ${nowIso}
            WHERE id = ${Number(row.admin_id)}
            RETURNING id, name, email, role
          `;
      if (data.disableMfa) {
        await tx`DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = ${Number(row.admin_id)}`;
        await tx`
          INSERT INTO public.admin_audit_logs (
            admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
          ) VALUES (
            ${Number(row.admin_id)}, ${String(a?.name || "")}, ${String(a?.email || "")}, ${String(a?.role || "")},
            'admin_user', ${String(row.admin_id)},
            'Disabled optional MFA during verified email password recovery',
            ${nowIso}
          )
        `;
      }
      await tx`DELETE FROM public.admin_sessions WHERE admin_id = ${Number(row.admin_id)}`;
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'used', used_at = ${nowIso}
        WHERE id = ${Number(row.id)}
      `;
      return { admin: a, resetId: Number(row.id) };
    });

    if (updatedAdmin.admin) {
      const rendered = renderEmailTemplate(
        "password_changed",
        {
          name: String(updatedAdmin.admin.name || "Administrator"),
          changedAt: nowIso,
          accountType: "Administrator Account",
          actionUrl: `${ctx.config.adminOrigin}/login`,
        },
        ctx.config.adminOrigin,
      );
      await enqueueEmail(sql, {
        adminId: Number(updatedAdmin.admin.id),
        recipientEmail: String(updatedAdmin.admin.email),
        recipientName: String(updatedAdmin.admin.name || ""),
        templateKey: "password_changed",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `password-changed:admin-reset:${updatedAdmin.resetId}`,
      });
    }

    clearAdminCookie(ctx);
    return {
      ok: true,
      message: data.disableMfa
        ? "Administrator password updated and optional 2FA disabled. Sign in with your email and new password."
        : "Administrator password updated. Sign in with your new password.",
    };
  });

  router.post("/api/v1/admin/auth/change-password", async (ctx) => {
    const admin = requireAdmin(ctx);
    const data = z
      .object({
        currentPassword: z.string().min(1).max(128),
        newPassword: z.string().min(12).max(128),
      })
      .parse(ctx.body);
    assertStrongAdminPassword(data.newPassword);
    const [row] = await sql`SELECT password_hash FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row || !(await verifyPassword(data.currentPassword, String(row.password_hash)))) {
      throw new HttpError(400, "Current password is incorrect.");
    }
    const newHash = await hashPassword(data.newPassword);
    const nowIso = new Date().toISOString();
    await sql`
      UPDATE public.admin_users
      SET password_hash = ${newHash}, updated_at = ${nowIso}
      WHERE id = ${admin.id}
    `;
    const rendered = renderEmailTemplate(
      "password_changed",
      {
        name: admin.name,
        changedAt: nowIso,
        accountType: "Administrator Account (MFA Active)",
        actionUrl: `${ctx.config.adminOrigin}/security`,
      },
      ctx.config.adminOrigin,
    );
    await enqueueEmail(sql, {
      adminId: admin.id,
      recipientEmail: admin.email,
      recipientName: admin.name,
      templateKey: "password_changed",
      channelKind: "transactional",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `password-changed:admin:${admin.id}:${nowIso}`,
    });
    await logAdminAudit(sql, admin, "Changed administrator password", "admin_user", admin.id);
    return { ok: true };
  });

  router.post("/api/v1/admin/auth/mfa/recovery-codes/regenerate", async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = (ctx.body || {}) as { password?: string; code?: string };
    const [row] = await sql`SELECT * FROM public.admin_users WHERE id = ${admin.id} LIMIT 1`;
    if (!row) throw new HttpError(404, "Administrator account not found.");
    let verified = false;
    if (body.password && (await verifyPassword(body.password, String(row.password_hash)))) {
      verified = true;
    } else if (body.code && row.mfa_secret_enc) {
      const secret = decryptMfaSecret(
        String(row.mfa_secret_enc),
        ctx.config.adminMfaEncryptionKey,
        ctx.config.isProduction,
      );
      verified = verifyTotpCode(secret, body.code);
    }
    if (!verified) {
      throw new HttpError(401, "Confirm your password or authenticator code to regenerate recovery codes.");
    }
    const recoveryCodes = generateRecoveryCodes(8);
    const nowIso = new Date().toISOString();
    await sql.begin(async (tx) => {
      await tx`DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = ${admin.id}`;
      for (const rc of recoveryCodes) {
        await tx`
          INSERT INTO public.admin_mfa_recovery_codes (admin_id, code_hash, created_at)
          VALUES (${admin.id}, ${hashRecoveryCode(rc)}, ${nowIso})
        `;
      }
    });
    await logAdminAudit(sql, admin, "Regenerated MFA recovery codes", "admin_user", admin.id);
    return { recoveryCodes };
  });
}

