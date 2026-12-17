import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import type { Store } from "../db.js";
import * as s from "../schema.js";
import {
  ADMIN_SESSION_COOKIE,
  assertStrongAdminPassword,
  clearAdminCookie,
  establishAdminSession,
  hashPassword,
  logAdminAudit,
  publicAdmin,
  requireAdmin,
  requireAdminSessionPendingOk,
  tokenHash,
  verifyPassword,
} from "../auth.js";
import { HttpError } from "../errors.js";
import {
  forgotPasswordSchema,
  loginSchema,
  resetPasswordWithCodeSchema,
  verifyResetCodeSchema,
} from "../validation.js";
import type { EmailService } from "../services/email.js";
import {
  enqueueEmail,
  processEmailQueueBatch,
} from "../services/emailQueue.js";
import {
  completePasswordResetWithProof,
  requestPasswordResetCode,
  verifyPasswordResetCode,
} from "../services/passwordReset.js";
import {
  buildOtpAuthUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotpCode,
} from "../services/mfa.js";

const mfaCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .min(6, "Enter the 6-digit authenticator code.")
    .max(16),
});

const mfaEnrollSchema = z
  .object({
    currentPassword: z.string().min(1).max(128).optional(),
  })
  .optional();

const mfaRecoverSchema = z.object({
  recoveryCode: z
    .string()
    .trim()
    .min(6, "Enter a valid backup recovery code.")
    .max(64),
});

const mfaRegenerateSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required.").max(128),
});

const adminPasswordChangeSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required.").max(128),
  newPassword: z.string().min(12).max(128),
});

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

export function registerAdminAuthRoutes(
  app: FastifyInstance,
  prefix: string,
  store: Store,
  emailService: EmailService,
  options: {
    isProduction: boolean;
    adminOrigin: string;
    mfaEncryptionKey: string;
    adminSessionIdleMinutes: number;
    adminSessionMaxHours: number;
  },
) {
  const { db } = store;

  const sanitizeForResponse = (
    admin: typeof s.adminUsers.$inferSelect,
    mfaVerified: boolean,
  ) => {
    const base = publicAdmin(admin, mfaVerified);
    const ready = !base.mfaEnabled || base.mfaVerified;
    return {
      ...base,
      permissions: ready ? base.permissions : [],
    };
  };

  app.get(prefix + "/admin/auth/me", async (req) => {
    if (!req.admin) {
      return {
        admin: null,
        mfaEnrollmentRequired: false,
        mfaChallengeRequired: false,
        unusedRecoveryCodesCount: 0,
        idleTimeoutMinutes: options.adminSessionIdleMinutes,
      };
    }

    const fullyVerified = !req.admin.mfaEnabled || req.admin.mfaVerified;
    const unusedRecoveryCodesCount = fullyVerified
      ? db
          .select()
          .from(s.adminMfaRecoveryCodes)
          .where(
            and(
              eq(s.adminMfaRecoveryCodes.adminId, req.admin.id),
              isNull(s.adminMfaRecoveryCodes.usedAt),
            ),
          )
          .all().length
      : 0;

    return {
      admin: {
        ...req.admin,
        permissions: fullyVerified ? req.admin.permissions : [],
      },
      mfaEnrollmentRequired: false,
      mfaChallengeRequired: Boolean(req.admin.mfaEnabled && !req.admin.mfaVerified),
      unusedRecoveryCodesCount,
      idleTimeoutMinutes: options.adminSessionIdleMinutes,
    };
  });

  app.post(
    prefix + "/admin/auth/login",
    { config: { rateLimit: { max: 30, timeWindow: "15 minutes" } } },
    async (req, reply) => {
      const input = loginSchema.parse(req.body);
      const admin = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.email, input.email))
        .get();

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (admin?.lockedUntil && admin.lockedUntil > nowIso) {
        await verifyPassword(
          input.password,
          "00000000000000000000000000000000:" + "00".repeat(64),
        );
        throw new HttpError(
          423,
          "This administrator account is temporarily locked after multiple failed attempts. Try again in a few minutes or reset your password.",
        );
      }

      const valid = await verifyPassword(
        input.password,
        admin?.passwordHash ||
          "00000000000000000000000000000000:" + "00".repeat(64),
      );

      if (!admin || !valid) {
        if (admin) {
          const attempts = admin.failedLoginAttempts + 1;
          const lockUntil =
            attempts >= MAX_FAILED_ATTEMPTS
              ? new Date(nowMs + LOCKOUT_MINUTES * 60_000).toISOString()
              : null;
          db.update(s.adminUsers)
            .set({
              failedLoginAttempts: attempts,
              lockedUntil: lockUntil,
              updatedAt: nowIso,
            })
            .where(eq(s.adminUsers.id, admin.id))
            .run();
          if (lockUntil) {
            logAdminAudit(
              store,
              {
                id: admin.id,
                name: admin.name,
                email: admin.email,
                role: admin.role,
              },
              `Locked administrator account after ${attempts} failed login attempts`,
              "admin_auth",
              admin.id,
              nowIso,
            );
          }
        }
        throw new HttpError(401, "Administrator email or password is incorrect.");
      }

      if (admin.status === "suspended") {
        logAdminAudit(
          store,
          {
            id: admin.id,
            name: admin.name,
            email: admin.email,
            role: admin.role,
          },
          "Blocked login attempt on suspended administrator account",
          "admin_auth",
          admin.id,
          nowIso,
        );
        throw new HttpError(
          403,
          "This administrator account has been suspended.",
        );
      }

      const updated = db
        .update(s.adminUsers)
        .set({
          failedLoginAttempts: 0,
          lockedUntil: null,
          updatedAt: nowIso,
        })
        .where(eq(s.adminUsers.id, admin.id))
        .returning()
        .get();

      const mfaEnabled = Boolean(updated.mfaEnabled);
      await establishAdminSession(store, updated, req, reply, {
        isProduction: options.isProduction,
        maxHours: options.adminSessionMaxHours,
        mfaVerified: !mfaEnabled,
      });

      logAdminAudit(
        store,
        {
          id: updated.id,
          name: updated.name,
          email: updated.email,
          role: updated.role,
        },
        mfaEnabled
          ? "Verified administrator password; awaiting optional MFA verification"
          : "Signed in to administrator portal",
        "admin_auth",
        updated.id,
        nowIso,
      );

      return {
        admin: sanitizeForResponse(updated, !mfaEnabled),
        nextStep: mfaEnabled ? "verify_mfa" : "dashboard",
      };
    },
  );

  app.post(prefix + "/admin/auth/confirm-password", async (req) => {
    const admin = requireAdmin(req);
    const body = z
      .object({ currentPassword: z.string().min(1).max(128) })
      .parse(req.body || {});
    const row = db
      .select()
      .from(s.adminUsers)
      .where(eq(s.adminUsers.id, admin.id))
      .get();
    if (!row || !(await verifyPassword(body.currentPassword, row.passwordHash))) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    const nowIso = new Date().toISOString();
    if (req.adminSessionTokenHash) {
      db.update(s.adminSessions)
        .set({ lastPasswordConfirmedAt: nowIso, lastActivityAt: nowIso })
        .where(eq(s.adminSessions.tokenHash, req.adminSessionTokenHash))
        .run();
    }
    return { ok: true, confirmedAt: nowIso };
  });

  app.post(prefix + "/admin/auth/mfa/disable", async (req) => {
    const admin = requireAdmin(req);
    const body = z
      .object({ currentPassword: z.string().min(1).max(128) })
      .parse(req.body || {});
    const row = db
      .select()
      .from(s.adminUsers)
      .where(eq(s.adminUsers.id, admin.id))
      .get();
    if (!row || !(await verifyPassword(body.currentPassword, row.passwordHash))) {
      throw new HttpError(401, "Current password is incorrect.");
    }
    const nowIso = new Date().toISOString();
    const updated = store.sqlite.transaction(() => {
      const next = db
        .update(s.adminUsers)
        .set({
          mfaEnabled: false,
          mfaSecretEnc: null,
          mfaPendingSecretEnc: null,
          mfaVerifiedAt: null,
          updatedAt: nowIso,
        })
        .where(eq(s.adminUsers.id, admin.id))
        .returning()
        .get();
      db.delete(s.adminMfaRecoveryCodes)
        .where(eq(s.adminMfaRecoveryCodes.adminId, admin.id))
        .run();
      if (req.adminSessionTokenHash) {
        db.update(s.adminSessions)
          .set({
            mfaVerified: true,
            lastPasswordConfirmedAt: nowIso,
            lastActivityAt: nowIso,
          })
          .where(eq(s.adminSessions.tokenHash, req.adminSessionTokenHash))
          .run();
        db.delete(s.adminSessions)
          .where(
            and(
              eq(s.adminSessions.adminId, admin.id),
              ne(s.adminSessions.tokenHash, req.adminSessionTokenHash),
            ),
          )
          .run();
      }
      logAdminAudit(
        store,
        { id: next.id, name: next.name, email: next.email, role: next.role },
        "Disabled optional two-factor authentication",
        "admin_auth",
        next.id,
        nowIso,
      );
      return next;
    })();
    return { admin: publicAdmin(updated, true) };
  });

  app.get(prefix + "/admin/auth/invite-preview", async (req) => {
    const q = (req.query || {}) as Record<string, string | undefined>;
    const rawToken = String(q.token || "").trim();
    if (rawToken.length < 24) {
      throw new HttpError(400, "Invalid invitation link.");
    }
    const nowIso = new Date().toISOString();
    const inv = db
      .select()
      .from(s.adminInvitations)
      .where(eq(s.adminInvitations.tokenHash, tokenHash(rawToken)))
      .get();
    if (!inv || inv.status !== "pending" || inv.expiresAt <= nowIso) {
      throw new HttpError(400, "This administrator invitation link is invalid or has expired.");
    }
    return {
      valid: true,
      email: inv.email,
      name: inv.name,
      role: inv.role,
      expiresAt: inv.expiresAt,
    };
  });

  app.post(prefix + "/admin/auth/accept-invite", async (req, reply) => {
    const body = z
      .object({
        token: z.string().trim().min(24).max(256),
        name: z.string().trim().min(2).max(120).optional(),
        password: z.string().min(12).max(128),
      })
      .parse(req.body || {});
    assertStrongAdminPassword(body.password);
    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(body.password);

    const created = store.sqlite.transaction(() => {
      const inv = db
        .select()
        .from(s.adminInvitations)
        .where(eq(s.adminInvitations.tokenHash, tokenHash(body.token)))
        .get();
      if (!inv || inv.status !== "pending" || inv.expiresAt <= nowIso) {
        throw new HttpError(400, "This administrator invitation link is invalid or has expired.");
      }
      const email = inv.email.trim().toLowerCase();
      if (db.select({ id: s.adminUsers.id }).from(s.adminUsers).where(eq(s.adminUsers.email, email)).get()) {
        throw new HttpError(409, "An administrator account with this email already exists.");
      }
      if (db.select({ id: s.users.id }).from(s.users).where(eq(s.users.email, email)).get()) {
        throw new HttpError(409, "This email belongs to a reader account. Use a separate administrator email.");
      }
      const displayName = (body.name || inv.name || "").trim() || email.split("@")[0] || "Administrator";
      const inserted = db
        .insert(s.adminUsers)
        .values({
          name: displayName,
          email,
          passwordHash,
          role: inv.role,
          customPermissionsJson: "[]",
          status: "active",
          suspendedReason: "",
          mfaEnabled: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .returning()
        .get();
      db.update(s.adminInvitations)
        .set({ status: "accepted", acceptedAt: nowIso })
        .where(eq(s.adminInvitations.id, inv.id))
        .run();
      logAdminAudit(
        store,
        { id: inserted.id, name: inserted.name, email: inserted.email, role: inserted.role },
        `Accepted administrator invitation and created ${inserted.role} account`,
        "admin_invitation",
        inv.id,
        nowIso,
      );
      return inserted;
    })();

    const admin = await establishAdminSession(store, created, req, reply, {
      isProduction: options.isProduction,
      maxHours: options.adminSessionMaxHours,
      mfaVerified: true,
    });
    return { admin, nextStep: "dashboard" };
  });

  app.post(
    prefix + "/admin/auth/mfa/enroll",
    { config: { rateLimit: { max: 12, timeWindow: "15 minutes" } } },
    async (req) => {
      const sessionAdmin = requireAdminSessionPendingOk(req);
      const body = mfaEnrollSchema.parse(req.body);
      const row = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.id, sessionAdmin.id))
        .get();
      if (!row) throw new HttpError(404, "Administrator account not found.");

      if (row.mfaEnabled) {
        if (!sessionAdmin.mfaVerified) {
          throw new HttpError(
            403,
            "Complete existing MFA verification before rotating your authenticator.",
          );
        }
        if (!body?.currentPassword) {
          throw new HttpError(
            400,
            "Confirm your current password to generate a new authenticator secret.",
          );
        }
        const ok = await verifyPassword(body.currentPassword, row.passwordHash);
        if (!ok) {
          throw new HttpError(401, "Current password is incorrect.");
        }
      }

      const secret = generateTotpSecret();
      const pendingEnc = encryptMfaSecret(
        secret,
        options.mfaEncryptionKey,
        options.isProduction,
      );
      const now = new Date().toISOString();

      db.update(s.adminUsers)
        .set({
          mfaPendingSecretEnc: pendingEnc,
          updatedAt: now,
        })
        .where(eq(s.adminUsers.id, row.id))
        .run();

      return {
        otpauthUri: buildOtpAuthUri({
          secret,
          email: row.email,
        }),
        manualEntryKey: secret,
        issuer: "The Balanced Life Admin",
        accountEmail: row.email,
      };
    },
  );

  app.post(
    prefix + "/admin/auth/mfa/confirm",
    { config: { rateLimit: { max: 15, timeWindow: "15 minutes" } } },
    async (req) => {
      const sessionAdmin = requireAdminSessionPendingOk(req);
      const input = mfaCodeSchema.parse(req.body);
      const row = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.id, sessionAdmin.id))
        .get();
      if (!row) throw new HttpError(404, "Administrator account not found.");

      if (row.mfaEnabled && !sessionAdmin.mfaVerified) {
        throw new HttpError(
          403,
          "Complete existing MFA verification before changing your authenticator.",
        );
      }

      if (!row.mfaPendingSecretEnc) {
        throw new HttpError(
          400,
          "Start MFA setup first to generate an authenticator secret.",
        );
      }

      const secret = decryptMfaSecret(
        row.mfaPendingSecretEnc,
        options.mfaEncryptionKey,
        options.isProduction,
      );
      if (!verifyTotpCode(secret, input.code)) {
        throw new HttpError(
          400,
          "Invalid verification code. Confirm your authenticator clock is accurate and try again.",
        );
      }

      const recoveryCodes = generateRecoveryCodes(8);
      const now = new Date().toISOString();

      const updated = store.sqlite.transaction(() => {
        const nextAdmin = db
          .update(s.adminUsers)
          .set({
            mfaEnabled: true,
            mfaSecretEnc: row.mfaPendingSecretEnc,
            mfaPendingSecretEnc: null,
            mfaVerifiedAt: now,
            failedLoginAttempts: 0,
            lockedUntil: null,
            lastActiveAt: now,
            updatedAt: now,
          })
          .where(eq(s.adminUsers.id, row.id))
          .returning()
          .get();

        db.delete(s.adminMfaRecoveryCodes)
          .where(eq(s.adminMfaRecoveryCodes.adminId, row.id))
          .run();

        for (const code of recoveryCodes) {
          db.insert(s.adminMfaRecoveryCodes)
            .values({
              adminId: row.id,
              codeHash: hashRecoveryCode(code),
              usedAt: null,
              createdAt: now,
            })
            .run();
        }

        if (req.adminSessionTokenHash) {
          db.update(s.adminSessions)
            .set({ mfaVerified: true, lastActivityAt: now })
            .where(eq(s.adminSessions.tokenHash, req.adminSessionTokenHash))
            .run();
        }

        logAdminAudit(
          store,
          {
            id: nextAdmin.id,
            name: nextAdmin.name,
            email: nextAdmin.email,
            role: nextAdmin.role,
          },
          "Enabled authenticator MFA and generated single-use backup recovery codes",
          "admin_auth",
          nextAdmin.id,
          now,
        );

        return nextAdmin;
      })();

      return {
        admin: publicAdmin(updated, true),
        recoveryCodes,
      };
    },
  );

  app.post(
    prefix + "/admin/auth/mfa/verify",
    { config: { rateLimit: { max: 12, timeWindow: "15 minutes" } } },
    async (req) => {
      const sessionAdmin = requireAdminSessionPendingOk(req);
      const input = mfaCodeSchema.parse(req.body);
      const row = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.id, sessionAdmin.id))
        .get();
      if (!row || !row.mfaEnabled || !row.mfaSecretEnc) {
        throw new HttpError(
          400,
          "Authenticator MFA is not enrolled on this account yet.",
        );
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      if (row.lockedUntil && row.lockedUntil > nowIso) {
        throw new HttpError(
          423,
          "Too many failed verification attempts. Try again later or reset your password.",
        );
      }

      const secret = decryptMfaSecret(
        row.mfaSecretEnc,
        options.mfaEncryptionKey,
        options.isProduction,
      );
      if (!verifyTotpCode(secret, input.code)) {
        const attempts = row.failedLoginAttempts + 1;
        const lockUntil =
          attempts >= MAX_FAILED_ATTEMPTS
            ? new Date(nowMs + LOCKOUT_MINUTES * 60_000).toISOString()
            : null;
        db.update(s.adminUsers)
          .set({
            failedLoginAttempts: attempts,
            lockedUntil: lockUntil,
            updatedAt: nowIso,
          })
          .where(eq(s.adminUsers.id, row.id))
          .run();
        throw new HttpError(401, "Invalid authentication code.");
      }

      const updated = store.sqlite.transaction(() => {
        const nextAdmin = db
          .update(s.adminUsers)
          .set({
            mfaVerifiedAt: nowIso,
            failedLoginAttempts: 0,
            lockedUntil: null,
            lastActiveAt: nowIso,
            updatedAt: nowIso,
          })
          .where(eq(s.adminUsers.id, row.id))
          .returning()
          .get();

        if (req.adminSessionTokenHash) {
          db.update(s.adminSessions)
            .set({ mfaVerified: true, lastActivityAt: nowIso })
            .where(eq(s.adminSessions.tokenHash, req.adminSessionTokenHash))
            .run();
        }

        logAdminAudit(
          store,
          {
            id: nextAdmin.id,
            name: nextAdmin.name,
            email: nextAdmin.email,
            role: nextAdmin.role,
          },
          "Completed administrator MFA verification",
          "admin_auth",
          nextAdmin.id,
          nowIso,
        );
        return nextAdmin;
      })();

      return { admin: publicAdmin(updated, true) };
    },
  );

  app.post(
    prefix + "/admin/auth/mfa/recover",
    { config: { rateLimit: { max: 6, timeWindow: "15 minutes" } } },
    async (req) => {
      const sessionAdmin = requireAdminSessionPendingOk(req);
      const input = mfaRecoverSchema.parse(req.body);
      const row = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.id, sessionAdmin.id))
        .get();
      if (!row || !row.mfaEnabled) {
        throw new HttpError(400, "MFA is not enabled on this account.");
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      if (row.lockedUntil && row.lockedUntil > nowIso) {
        throw new HttpError(
          423,
          "This administrator account is temporarily locked. Try again later.",
        );
      }

      const candidateHash = hashRecoveryCode(input.recoveryCode);
      const matchingCode = db
        .select()
        .from(s.adminMfaRecoveryCodes)
        .where(
          and(
            eq(s.adminMfaRecoveryCodes.adminId, row.id),
            eq(s.adminMfaRecoveryCodes.codeHash, candidateHash),
            isNull(s.adminMfaRecoveryCodes.usedAt),
          ),
        )
        .get();

      if (!matchingCode) {
        const attempts = row.failedLoginAttempts + 1;
        const lockUntil =
          attempts >= MAX_FAILED_ATTEMPTS
            ? new Date(nowMs + LOCKOUT_MINUTES * 60_000).toISOString()
            : null;
        db.update(s.adminUsers)
          .set({
            failedLoginAttempts: attempts,
            lockedUntil: lockUntil,
            updatedAt: nowIso,
          })
          .where(eq(s.adminUsers.id, row.id))
          .run();
        throw new HttpError(
          401,
          "Invalid or already used MFA recovery code.",
        );
      }

      const result = store.sqlite.transaction(() => {
        db.update(s.adminMfaRecoveryCodes)
          .set({ usedAt: nowIso })
          .where(eq(s.adminMfaRecoveryCodes.id, matchingCode.id))
          .run();

        const nextAdmin = db
          .update(s.adminUsers)
          .set({
            mfaVerifiedAt: nowIso,
            failedLoginAttempts: 0,
            lockedUntil: null,
            lastActiveAt: nowIso,
            updatedAt: nowIso,
          })
          .where(eq(s.adminUsers.id, row.id))
          .returning()
          .get();

        if (req.adminSessionTokenHash) {
          db.update(s.adminSessions)
            .set({ mfaVerified: true, lastActivityAt: nowIso })
            .where(eq(s.adminSessions.tokenHash, req.adminSessionTokenHash))
            .run();
        }

        const remaining = db
          .select()
          .from(s.adminMfaRecoveryCodes)
          .where(
            and(
              eq(s.adminMfaRecoveryCodes.adminId, row.id),
              isNull(s.adminMfaRecoveryCodes.usedAt),
            ),
          )
          .all().length;

        logAdminAudit(
          store,
          {
            id: nextAdmin.id,
            name: nextAdmin.name,
            email: nextAdmin.email,
            role: nextAdmin.role,
          },
          `Verified administrator session using single-use backup recovery code (${remaining} remaining)`,
          "admin_auth",
          nextAdmin.id,
          nowIso,
        );

        return { nextAdmin, remaining };
      })();

      return {
        admin: publicAdmin(result.nextAdmin, true),
        remainingRecoveryCodes: result.remaining,
      };
    },
  );

  app.post(
    prefix + "/admin/auth/mfa/recovery-codes/regenerate",
    { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } },
    async (req) => {
      const admin = requireAdmin(req);
      const input = mfaRegenerateSchema.parse(req.body);
      const row = db
        .select()
        .from(s.adminUsers)
        .where(eq(s.adminUsers.id, admin.id))
        .get();
      if (!row) throw new HttpError(404, "Administrator account not found.");

      const ok = await verifyPassword(input.currentPassword, row.passwordHash);
      if (!ok) {
        throw new HttpError(401, "Current password is incorrect.");
      }

      const recoveryCodes = generateRecoveryCodes(8);
      const now = new Date().toISOString();

      store.sqlite.transaction(() => {
        db.delete(s.adminMfaRecoveryCodes)
          .where(eq(s.adminMfaRecoveryCodes.adminId, admin.id))
          .run();
        for (const code of recoveryCodes) {
          db.insert(s.adminMfaRecoveryCodes)
            .values({
              adminId: admin.id,
              codeHash: hashRecoveryCode(code),
              usedAt: null,
              createdAt: now,
            })
            .run();
        }
        logAdminAudit(
          store,
          {
            id: admin.id,
            name: admin.name,
            email: admin.email,
            role: admin.role,
          },
          "Regenerated single-use MFA backup recovery codes",
          "admin_auth",
          admin.id,
          now,
        );
      })();

      return { recoveryCodes };
    },
  );

  app.post(prefix + "/admin/auth/logout", async (req, reply) => {
    const cookieToken = req.cookies[ADMIN_SESSION_COOKIE];
    if (cookieToken) {
      db.delete(s.adminSessions)
        .where(eq(s.adminSessions.tokenHash, tokenHash(cookieToken)))
        .run();
    }
    if (req.admin) {
      logAdminAudit(
        store,
        {
          id: req.admin.id,
          name: req.admin.name,
          email: req.admin.email,
          role: req.admin.role,
        },
        "Signed out of administrator session",
        "admin_auth",
        req.admin.id,
      );
    }
    clearAdminCookie(reply, options.isProduction);
    return { ok: true };
  });

  app.post(prefix + "/admin/auth/logout-all", async (req, reply) => {
    const admin = requireAdminSessionPendingOk(req);
    db.delete(s.adminSessions)
      .where(eq(s.adminSessions.adminId, admin.id))
      .run();
    logAdminAudit(
      store,
      {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
      },
      "Revoked all active administrator sessions",
      "admin_auth",
      admin.id,
    );
    clearAdminCookie(reply, options.isProduction);
    return { ok: true };
  });

  app.get(prefix + "/admin/auth/sessions", async (req) => {
    const admin = requireAdmin(req);
    const now = new Date().toISOString();
    const rows = db
      .select()
      .from(s.adminSessions)
      .where(
        and(
          eq(s.adminSessions.adminId, admin.id),
          gt(s.adminSessions.expiresAt, now),
        ),
      )
      .orderBy(desc(s.adminSessions.lastActivityAt))
      .all();

    return {
      sessions: rows.map((row) => ({
        sessionId: row.tokenHash.slice(0, 12),
        current: row.tokenHash === req.adminSessionTokenHash,
        mfaVerified: Boolean(row.mfaVerified),
        ipAddress: row.ipAddress,
        userAgent: row.userAgent,
        lastActivityAt: row.lastActivityAt,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
      })),
    };
  });

  app.post(
    prefix + "/admin/auth/forgot-password",
    { config: { rateLimit: { max: 12, timeWindow: "15 minutes" } } },
    async (req) => {
      const input = forgotPasswordSchema.parse(req.body);
      if (!emailService.configured) {
        throw new HttpError(
          503,
          "Automated password recovery emails are not configured in this environment. Configure EMAIL_PROVIDER or use the server CLI administrator recovery tool.",
        );
      }

      return requestPasswordResetCode(store, emailService, {
        scope: "admin",
        email: input.email,
        ipAddress: req.ip,
        appBaseUrl: options.adminOrigin,
      });
    },
  );

  app.post(
    prefix + "/admin/auth/verify-reset-code",
    { config: { rateLimit: { max: 20, timeWindow: "15 minutes" } } },
    async (req) => {
      const input = verifyResetCodeSchema.parse(req.body);
      return verifyPasswordResetCode(store, {
        scope: "admin",
        email: input.email,
        code: input.code,
      });
    },
  );

  app.post(
    prefix + "/admin/auth/reset-password",
    { config: { rateLimit: { max: 12, timeWindow: "15 minutes" } } },
    async (req) => {
      const input = resetPasswordWithCodeSchema.parse(req.body);
      const disableMfa = Boolean((req.body as { disableMfa?: boolean } | undefined)?.disableMfa);
      await completePasswordResetWithProof(store, emailService, {
        scope: "admin",
        email: input.email,
        resetProofToken: input.resetProofToken,
        newPassword: input.password,
        appBaseUrl: options.adminOrigin,
      });

      if (disableMfa) {
        const nowIso = new Date().toISOString();
        const row = db
          .select()
          .from(s.adminUsers)
          .where(eq(s.adminUsers.email, input.email))
          .get();
        if (row) {
          db.update(s.adminUsers)
            .set({
              mfaEnabled: false,
              mfaSecretEnc: null,
              mfaPendingSecretEnc: null,
              mfaVerifiedAt: null,
              updatedAt: nowIso,
            })
            .where(eq(s.adminUsers.id, row.id))
            .run();
          db.delete(s.adminMfaRecoveryCodes)
            .where(eq(s.adminMfaRecoveryCodes.adminId, row.id))
            .run();
          logAdminAudit(
            store,
            { id: row.id, name: row.name, email: row.email, role: row.role },
            "Disabled optional MFA during verified email password recovery",
            "admin_auth",
            row.id,
            nowIso,
          );
        }
      }

      return {
        ok: true,
        message: disableMfa
          ? "Your administrator password has been updated and optional 2FA disabled. Sign in with your email and new password."
          : "Your administrator password has been updated. Sign in with your new password.",
      };
    },
  );

  app.post(prefix + "/admin/auth/change-password", async (req) => {
    const admin = requireAdmin(req);
    const input = adminPasswordChangeSchema.parse(req.body);
    assertStrongAdminPassword(input.newPassword);

    const row = db
      .select()
      .from(s.adminUsers)
      .where(eq(s.adminUsers.id, admin.id))
      .get();
    if (!row) throw new HttpError(404, "Administrator account not found.");

    const valid = await verifyPassword(input.currentPassword, row.passwordHash);
    if (!valid) {
      throw new HttpError(401, "Your current password is incorrect.");
    }

    const now = new Date().toISOString();
    const newHash = await hashPassword(input.newPassword);
    store.sqlite.transaction(() => {
      db.update(s.adminUsers)
        .set({ passwordHash: newHash, updatedAt: now })
        .where(eq(s.adminUsers.id, admin.id))
        .run();

      // Revoke all other admin sessions while keeping current verified session intact
      if (req.adminSessionTokenHash) {
        db.delete(s.adminSessions)
          .where(
            and(
              eq(s.adminSessions.adminId, admin.id),
              ne(s.adminSessions.tokenHash, req.adminSessionTokenHash),
            ),
          )
          .run();
      }

      logAdminAudit(
        store,
        {
          id: admin.id,
          name: admin.name,
          email: admin.email,
          role: admin.role,
        },
        "Changed own administrator password and revoked other sessions",
        "admin_auth",
        admin.id,
        now,
      );
    })();

    if (emailService.configured) {
      enqueueEmail(store, {
        userId: null,
        recipientEmail: row.email,
        recipientName: row.name,
        templateId: "password_changed",
        category: "transactional",
        dedupeKey: `admin_pwd_change_${row.id}_${now}`,
        payload: {
          recipientName: row.name,
          changedAtIso: now,
          audience: "admin",
          appBaseUrl: options.adminOrigin,
        },
      });
      await processEmailQueueBatch(store, emailService, {
        batchSize: 5,
        defaultAppBaseUrl: options.adminOrigin,
      }).catch(() => undefined);
    }

    return { ok: true };
  });
}

