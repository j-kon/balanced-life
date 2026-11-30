import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import { hashPassword, tokenHash, verifyPassword } from "../crypto.ts";
import {
  clearReaderCookie,
  establishReaderSession,
  READER_SESSION_COOKIE,
  requireUser,
  toPublicUser,
} from "../auth.ts";
import { getAppSettings } from "../settings.ts";
import { getReaderAccessSummary } from "../access.ts";
import {
  enqueueEmail,
  renderEmailTemplate,
  requestPasswordResetCode,
  verifyPasswordResetCode,
} from "../email.ts";

const registerSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.email().max(254).transform((v) => v.toLowerCase()),
    password: z.string().min(10).max(128),
    ageGroup: z.enum(["13_17", "18_25", "adult_mentor"]).default("18_25"),
    guardianConsentConfirmed: z.boolean().default(true),
  })
  .refine(
    (v) => v.ageGroup !== "13_17" || v.guardianConsentConfirmed === true,
    "Readers aged 13–17 must confirm parent, guardian, or youth mentor permission.",
  );

const loginSchema = z.object({
  email: z.email().max(254).transform((v) => v.toLowerCase()),
  password: z.string().min(1).max(128),
});

export function registerAuthRoutes(router: EdgeRouter, sql: SqlClient) {
  router.get("/api/v1/auth/me", async (ctx) => {
    if (!ctx.user) {
      return { user: null, access: null, unreadNotificationsCount: 0 };
    }
    const [access, unreadRows] = await Promise.all([
      getReaderAccessSummary(sql, ctx.user.id),
      sql`
        SELECT COUNT(*)::int AS total FROM public.notification_events
        WHERE user_id = ${ctx.user.id} AND read_at IS NULL
      `,
    ]);
    return {
      user: ctx.user,
      access,
      unreadNotificationsCount: Number(unreadRows[0]?.total || 0),
    };
  });

  router.post("/api/v1/me/onboarding", async (ctx) => {
    const user = requireUser(ctx);
    const { completed } = z.object({ completed: z.boolean() }).parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.users
      SET onboarding_completed_at = ${completed ? nowIso : null},
          updated_at = ${nowIso}
      WHERE id = ${user.id}
      RETURNING *
    `;
    return { user: toPublicUser(updated) };
  });

  router.post("/api/v1/auth/register", async (ctx) => {
    const settings = await getAppSettings(sql);
    if (!settings.allowRegistration) {
      throw new HttpError(403, "New reader registration is currently paused.");
    }
    const data = registerSchema.parse(ctx.body);
    const existing = await sql`SELECT id FROM public.users WHERE email = ${data.email} LIMIT 1`;
    if (existing.length > 0) {
      throw new HttpError(409, "An account with this email address already exists.");
    }

    const passwordHash = await hashPassword(data.password);
    const nowIso = new Date().toISOString();

    const userRow = await sql.begin(async (tx) => {
      const [inserted] = await tx`
        INSERT INTO public.users (
          name, email, password_hash, role, legacy_admin_status, status,
          suspended_reason, age_group, guardian_consent_confirmed, created_at, updated_at
        ) VALUES (
          ${data.name}, ${data.email}, ${passwordHash}, 'reader', 'none', 'active',
          '', ${data.ageGroup}, ${data.guardianConsentConfirmed}, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      await tx`
        INSERT INTO public.notification_preferences (user_id, updated_at)
        VALUES (${Number(inserted.id)}, ${nowIso})
        ON CONFLICT (user_id) DO NOTHING
      `;
      return inserted;
    });

    const rendered = renderEmailTemplate("welcome", {
      name: data.name,
      appUrl: ctx.config.appOrigin,
    });
    await enqueueEmail(sql, {
      userId: Number(userRow.id),
      recipientEmail: data.email,
      recipientName: data.name,
      templateKey: "welcome",
      channelKind: "transactional",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `welcome_${Number(userRow.id)}`,
    });

    return await establishReaderSession(sql, userRow, ctx);
  });

  router.post("/api/v1/auth/login", async (ctx) => {
    const data = loginSchema.parse(ctx.body);
    const rows = await sql`
      SELECT * FROM public.users
      WHERE email = ${data.email} AND role = 'reader'
      LIMIT 1
    `;
    const userRow = rows[0];
    if (!userRow) {
      throw new HttpError(401, "Invalid email address or password.");
    }
    const valid = await verifyPassword(data.password, String(userRow.password_hash));
    if (!valid) {
      throw new HttpError(401, "Invalid email address or password.");
    }
    return await establishReaderSession(sql, userRow, ctx);
  });

  router.post("/api/v1/auth/logout", async (ctx) => {
    const token = ctx.cookies[READER_SESSION_COOKIE];
    const body = (ctx.body && typeof ctx.body === "object" ? ctx.body : {}) as {
      pushEndpoint?: string;
    };
    const pushEndpoint = typeof body.pushEndpoint === "string" ? body.pushEndpoint.trim() : "";

    if (token) {
      const [session] = await sql`
        DELETE FROM public.sessions
        WHERE token_hash = ${tokenHash(token)}
        RETURNING user_id
      `;
      if (pushEndpoint && session?.user_id) {
        await sql`
          DELETE FROM public.push_subscriptions
          WHERE user_id = ${Number(session.user_id)} AND endpoint = ${pushEndpoint}
        `;
      }
    } else if (pushEndpoint && ctx.user) {
      await sql`
        DELETE FROM public.push_subscriptions
        WHERE user_id = ${ctx.user.id} AND endpoint = ${pushEndpoint}
      `;
    }
    clearReaderCookie(ctx);
    return { ok: true };
  });

  router.post("/api/v1/auth/forgot-password", async (ctx) => {
    const { email } = z
      .object({ email: z.email().max(254).transform((v) => v.toLowerCase()) })
      .parse(ctx.body);
    return await requestPasswordResetCode(sql, ctx.config, {
      actorType: "reader",
      email,
      ip: ctx.ip,
      requestId: ctx.requestId,
    });
  });

  router.post("/api/v1/auth/verify-reset-code", async (ctx) => {
    const data = z
      .object({
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        code: z.string().trim().transform((v) => v.replace(/\D/g, "")).refine((v) => /^\d{6}$/.test(v)),
      })
      .parse(ctx.body);
    return await verifyPasswordResetCode(sql, ctx.config, {
      actorType: "reader",
      email: data.email,
      code: data.code,
    });
  });

  router.post("/api/v1/auth/reset-password", async (ctx) => {
    const data = z
      .object({
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        resetProofToken: z.string().trim().min(32).max(256),
        password: z.string().min(10).max(128),
      })
      .parse(ctx.body);

    const nowIso = new Date().toISOString();
    const newHash = await hashPassword(data.password);

    const updatedUser = await sql.begin(async (tx) => {
      const rows = await tx`
        SELECT * FROM public.password_reset_codes
        WHERE actor_type = 'reader'
          AND email = ${data.email}
          AND status = 'verified'
          AND used_at IS NULL
          AND proof_token_hash = ${tokenHash(data.resetProofToken)}
        ORDER BY id DESC LIMIT 1
        FOR UPDATE
      `;
      const row = rows[0];
      if (!row || !row.user_id || String(row.expires_at) <= nowIso) {
        throw new HttpError(400, "Reset verification has expired. Please request a new code.");
      }
      const [u] = await tx`
        UPDATE public.users
        SET password_hash = ${newHash}, updated_at = ${nowIso}
        WHERE id = ${Number(row.user_id)}
        RETURNING id, name, email
      `;
      // Revoke all previous reader sessions
      await tx`DELETE FROM public.sessions WHERE user_id = ${Number(row.user_id)}`;
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'used', used_at = ${nowIso}
        WHERE id = ${Number(row.id)}
      `;
      return { user: u, resetId: Number(row.id) };
    });

    if (updatedUser.user) {
      const rendered = renderEmailTemplate(
        "password_changed",
        {
          name: String(updatedUser.user.name || "Reader"),
          changedAt: nowIso,
          accountType: "Reader Account",
          actionUrl: `${ctx.config.appOrigin}/login`,
        },
        ctx.config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: Number(updatedUser.user.id),
        recipientEmail: String(updatedUser.user.email),
        recipientName: String(updatedUser.user.name || ""),
        templateKey: "password_changed",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `password-changed:reader-reset:${updatedUser.resetId}`,
      });
    }

    clearReaderCookie(ctx);
    return {
      ok: true,
      message: "Password updated successfully. Sign in with your new password.",
    };
  });

  router.patch("/api/v1/me/profile", async (ctx) => {
    const user = requireUser(ctx);
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        email: z.email().max(254).transform((v) => v.toLowerCase()),
      })
      .parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.users
      SET name = ${data.name}, email = ${data.email}, updated_at = ${nowIso}
      WHERE id = ${user.id}
      RETURNING *
    `;
    return { user: toPublicUser(updated) };
  });

  router.post("/api/v1/me/password", async (ctx) => {
    const user = requireUser(ctx);
    const data = z
      .object({
        currentPassword: z.string().min(1).max(128),
        newPassword: z.string().min(10).max(128),
      })
      .parse(ctx.body);
    const [row] = await sql`SELECT password_hash FROM public.users WHERE id = ${user.id} LIMIT 1`;
    if (!row || !(await verifyPassword(data.currentPassword, String(row.password_hash)))) {
      throw new HttpError(400, "Current password is incorrect.");
    }
    const newHash = await hashPassword(data.newPassword);
    const nowIso = new Date().toISOString();
    await sql`
      UPDATE public.users SET password_hash = ${newHash}, updated_at = ${nowIso}
      WHERE id = ${user.id}
    `;
    const rendered = renderEmailTemplate(
      "password_changed",
      {
        name: user.name,
        changedAt: nowIso,
        accountType: "Reader Account",
        actionUrl: `${ctx.config.appOrigin}/settings`,
      },
      ctx.config.appOrigin,
    );
    await enqueueEmail(sql, {
      userId: user.id,
      recipientEmail: user.email,
      recipientName: user.name,
      templateKey: "password_changed",
      channelKind: "transactional",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `password-changed:reader:${user.id}:${nowIso}`,
    });
    return { ok: true, message: "Password updated." };
  });
}

