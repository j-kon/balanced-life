import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import {
  generateSixDigitCode,
  hmacHex,
  newToken,
  safeEqualStrings,
  tokenHash,
} from "./crypto.ts";
import { HttpError } from "./http.ts";

export type EmailTemplateId =
  | "welcome"
  | "password_reset_code"
  | "password_changed"
  | "online_access_confirmed"
  | "online_access_expiry_reminder"
  | "online_access_renewed"
  | "printed_order_received"
  | "delivery_quotation_ready"
  | "printed_payment_confirmed"
  | "order_dispatched"
  | "order_delivered"
  | "admin_announcement"
  | "daily_devotional_reminder";

export const EMAIL_TEMPLATE_CATALOG: Array<{
  id: EmailTemplateId;
  name: string;
  category: "transactional" | "optional";
  description: string;
}> = [
  { id: "welcome", name: "Welcome to The Balanced Life", category: "transactional", description: "Sent after reader account registration." },
  { id: "password_reset_code", name: "Password Reset Verification Code", category: "transactional", description: "6-digit security verification code for password recovery." },
  { id: "password_changed", name: "Password Changed Security Notice", category: "transactional", description: "Confirms a password update and session revocation." },
  { id: "online_access_confirmed", name: "Online Reading Access Confirmed", category: "transactional", description: "Confirms 12-month 2027 digital edition activation." },
  { id: "online_access_expiry_reminder", name: "Online Access Expiry Reminder", category: "optional", description: "Reminds reader before 12-month online access expires." },
  { id: "online_access_renewed", name: "Online Reading Access Renewed", category: "transactional", description: "Confirms manual 12-month renewal extension." },
  { id: "printed_order_received", name: "Printed Order Received", category: "transactional", description: "Acknowledges a printed book order awaiting delivery quotation." },
  { id: "delivery_quotation_ready", name: "Delivery Quotation Ready", category: "transactional", description: "Notifies customer that delivery quotation is ready for approval." },
  { id: "printed_payment_confirmed", name: "Printed Order Payment Confirmed", category: "transactional", description: "Confirms settled payment for printed devotional order." },
  { id: "order_dispatched", name: "Printed Order Dispatched", category: "transactional", description: "Courier and tracking details for dispatched printed copies." },
  { id: "order_delivered", name: "Printed Order Delivered", category: "transactional", description: "Confirms delivery of printed devotional order." },
  { id: "admin_announcement", name: "Community Announcement", category: "optional", description: "Admin broadcast email to opted-in readers." },
  { id: "daily_devotional_reminder", name: "Daily Devotional Reminder", category: "optional", description: "Daily reading reminder for opted-in readers." },
];

export function escapeHtml(input: string): string {
  return String(input || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapBrandedHtml(params: {
  title: string;
  preheader: string;
  bodyHtml: string;
  unsubscribeUrl?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(params.title)}</title>
</head>
<body style="margin:0;padding:0;background:#FAF5ED;font-family:Georgia,'Times New Roman',serif;color:#231416;">
  <span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(params.preheader)}</span>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#FAF5ED;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#FFFFFF;border:1px solid #E8DCC8;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background:#570008;padding:24px 28px;border-bottom:3px solid #C89B3C;">
              <div style="font-size:12px;letter-spacing:1.4px;text-transform:uppercase;color:#F3DFB5;font-family:Arial,sans-serif;">Cossy Teens Consult Enterprises</div>
              <div style="font-size:22px;font-weight:bold;color:#FAF5ED;margin-top:4px;">The Balanced Life Devotional</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:#2A1A1C;">
              ${params.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background:#FAF5ED;padding:18px 28px;border-top:1px solid #E8DCC8;font-family:Arial,sans-serif;font-size:12px;color:#6E585B;line-height:1.6;">
              <div><strong>Cossy Teens Consult Enterprises</strong> · Abuja, Nigeria</div>
              <div>Building Minds. Shaping Character. Creating Balanced Lives.</div>
              ${params.unsubscribeUrl ? `<div style="margin-top:8px;"><a href="${escapeHtml(params.unsubscribeUrl)}" style="color:#570008;">Manage email preferences or unsubscribe</a></div>` : ""}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderEmailTemplate(
  templateId: EmailTemplateId,
  vars: Record<string, string | undefined>,
): { subject: string; html: string; text: string } {
  const name = vars.name || "Reader";
  const appUrl = vars.appUrl || "https://balanced-life-reader.vercel.app";
  const unsubscribeUrl = vars.unsubscribeUrl;

  if (templateId === "password_reset_code") {
    const code = vars.code || "000000";
    const expiresMin = vars.expiresMinutes || "15";
    const subject = "Your Balanced Life Password Reset Code";
    const bodyHtml = `
      <h2 style="margin:0 0 12px;color:#570008;font-family:Georgia,serif;">Password Reset Verification Code</h2>
      <p>Hello ${escapeHtml(name)},</p>
      <p>Use the 6-digit verification code below to reset your password:</p>
      <div style="margin:20px 0;padding:18px;background:#FAF5ED;border:1px solid #C89B3C;border-radius:10px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#570008;font-family:monospace;">${escapeHtml(code)}</div>
      <p>This code expires in <strong>${escapeHtml(expiresMin)} minutes</strong>. If you did not request a password reset, you can safely ignore this email.</p>
    `;
    const text = `Hello ${name},\n\nYour Balanced Life password reset verification code is: ${code}\nThis code expires in ${expiresMin} minutes.\n\nCossy Teens Consult Enterprises · Abuja, Nigeria`;
    return {
      subject,
      html: wrapBrandedHtml({ title: subject, preheader: "Your 6-digit password reset code", bodyHtml }),
      text,
    };
  }

  const titleMap: Record<Exclude<EmailTemplateId, "password_reset_code">, { subject: string; heading: string; copy: string; ctaLabel?: string; ctaUrl?: string }> = {
    welcome: {
      subject: "Welcome to The Balanced Life Devotional",
      heading: "Welcome to the Journey",
      copy: `Hello ${name}, welcome to The Balanced Life Devotional (2027 Edition). Your reader account is ready.`,
      ctaLabel: "Open Reader Portal",
      ctaUrl: `${appUrl}/dashboard`,
    },
    password_changed: {
      subject: "Your Balanced Life Password Was Updated",
      heading: "Password Updated Successfully",
      copy: `Hello ${name}, your password was updated and all previous sessions were signed out for your security.`,
    },
    online_access_confirmed: {
      subject: "Online Reading Access Confirmed — 2027 Edition",
      heading: "Your 12-Month Online Access Is Confirmed",
      copy: `Hello ${name}, your one-time payment of ₦3,500 has been verified. You now have 12 calendar months of online reading access with no automatic recurring charges.`,
      ctaLabel: "Start Reading",
      ctaUrl: `${appUrl}/library`,
    },
    online_access_expiry_reminder: {
      subject: "Your Balanced Life Online Access Expires Soon",
      heading: "Access Renewal Reminder",
      copy: `Hello ${name}, your 12-month online reading access expires soon. Manual renewal is available whenever you are ready.`,
      ctaLabel: "View Online Access",
      ctaUrl: `${appUrl}/online-access`,
    },
    online_access_renewed: {
      subject: "Online Reading Access Renewed for 12 Months",
      heading: "Renewal Confirmed",
      copy: `Hello ${name}, your manual 12-month renewal has been confirmed.`,
      ctaLabel: "Open Library",
      ctaUrl: `${appUrl}/library`,
    },
    printed_order_received: {
      subject: `Printed Order Received ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      heading: "We Received Your Printed Book Order",
      copy: `Hello ${name}, your printed devotional order ${vars.orderNumber || ""} has been received. Our team will review your delivery address and send a delivery quotation for your approval before payment.`,
    },
    delivery_quotation_ready: {
      subject: `Delivery Quotation Ready ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      heading: "Your Delivery Quotation Is Ready",
      copy: `Hello ${name}, your delivery quotation for order ${vars.orderNumber || ""} is ready to review and approve.`,
      ctaLabel: "Review Quotation",
      ctaUrl: vars.actionUrl || `${appUrl}/order-printed`,
    },
    printed_payment_confirmed: {
      subject: `Payment Confirmed for Printed Order ${vars.orderNumber || ""}`.trim(),
      heading: "Printed Order Payment Confirmed",
      copy: `Hello ${name}, payment for your printed devotional order ${vars.orderNumber || ""} is confirmed and now being prepared for dispatch.`,
    },
    order_dispatched: {
      subject: `Printed Order Dispatched ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      heading: "Your Printed Devotional Has Been Dispatched",
      copy: `Hello ${name}, your order ${vars.orderNumber || ""} has been dispatched${vars.courierName ? ` via ${vars.courierName}` : ""}${vars.trackingReference ? ` (Tracking: ${vars.trackingReference})` : ""}.`,
    },
    order_delivered: {
      subject: `Printed Order Delivered ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      heading: "Your Printed Devotional Has Been Delivered",
      copy: `Hello ${name}, your printed devotional order ${vars.orderNumber || ""} has been marked delivered.`,
    },
    admin_announcement: {
      subject: vars.subject || "Update from The Balanced Life Devotional",
      heading: vars.subject || "Community Announcement",
      copy: vars.body || `Hello ${name}, we have a new update from The Balanced Life Devotional.`,
      ctaLabel: vars.actionLabel || "Open Portal",
      ctaUrl: vars.actionUrl || `${appUrl}/dashboard`,
    },
    daily_devotional_reminder: {
      subject: vars.subject || "Today's Reading — The Balanced Life Devotional",
      heading: "Your Daily Reading Awaits",
      copy: vars.body || `Hello ${name}, take a few quiet minutes today for scripture, reflection, and prayer.`,
      ctaLabel: "Read Today's Entry",
      ctaUrl: `${appUrl}/dashboard`,
    },
  };

  const spec = titleMap[templateId];
  const ctaHtml = spec.ctaUrl
    ? `<p style="margin-top:22px;"><a href="${escapeHtml(spec.ctaUrl)}" style="display:inline-block;background:#570008;color:#FAF5ED;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;">${escapeHtml(spec.ctaLabel || "Open Portal")}</a></p>`
    : "";
  const bodyHtml = `<h2 style="margin:0 0 12px;color:#570008;font-family:Georgia,serif;">${escapeHtml(spec.heading)}</h2><p>${escapeHtml(spec.copy).replace(/\n/g, "<br/>")}</p>${ctaHtml}`;
  const text = `${spec.heading}\n\n${spec.copy}${spec.ctaUrl ? `\n\n${spec.ctaUrl}` : ""}\n\nCossy Teens Consult Enterprises · Abuja, Nigeria`;
  return {
    subject: spec.subject,
    html: wrapBrandedHtml({
      title: spec.subject,
      preheader: spec.heading,
      bodyHtml,
      unsubscribeUrl,
    }),
    text,
  };
}

export async function getEmailQuotaSnapshot(sql: SqlClient, config: EdgeEnvConfig) {
  const now = new Date();
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const monthStart = `${now.toISOString().slice(0, 7)}-01T00:00:00.000Z`;
  const [dayRow] = await sql`
    SELECT COUNT(*)::int AS n FROM public.email_queue
    WHERE status = 'sent' AND sent_at >= ${dayStart}
  `;
  const [monthRow] = await sql`
    SELECT COUNT(*)::int AS n FROM public.email_queue
    WHERE status = 'sent' AND sent_at >= ${monthStart}
  `;
  const sentToday = Number(dayRow?.n || 0);
  const sentThisMonth = Number(monthRow?.n || 0);
  const remainingToday = Math.max(0, config.email.dailyLimit - sentToday);
  const remainingThisMonth = Math.max(0, config.email.monthlyLimit - sentThisMonth);
  const campaignRemainingToday = Math.max(
    0,
    config.email.dailyLimit - config.email.transactionalReserve - sentToday,
  );
  return {
    dailyLimit: config.email.dailyLimit,
    monthlyLimit: config.email.monthlyLimit,
    transactionalReserve: config.email.transactionalReserve,
    sentToday,
    sentThisMonth,
    remainingToday,
    remainingThisMonth,
    campaignRemainingToday: Math.min(campaignRemainingToday, remainingThisMonth),
    transactionalCanSend: remainingToday > 0 && remainingThisMonth > 0,
    campaignCanSend: campaignRemainingToday > 0 && remainingThisMonth > 0,
  };
}

export async function sendViaProvider(
  config: EdgeEnvConfig,
  msg: { to: string; subject: string; html: string; text: string; idempotencyKey?: string },
): Promise<{ ok: boolean; providerMessageId: string; error?: string }> {
  if (!config.email.configured) {
    return {
      ok: false,
      providerMessageId: "",
      error: "Email delivery provider is not configured.",
    };
  }
  if (
    config.isProduction &&
    config.email.provider === "resend" &&
    !config.email.domainVerified
  ) {
    return {
      ok: false,
      providerMessageId: "",
      error: "Sender domain is not verified for production email delivery.",
    };
  }
  if (config.email.provider === "capture") {
    return { ok: true, providerMessageId: `capture_${newToken(8)}` };
  }
  if (config.email.provider === "resend") {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.email.apiKey}`,
      "Content-Type": "application/json",
    };
    if (msg.idempotencyKey) {
      headers["Idempotency-Key"] = msg.idempotencyKey.slice(0, 256);
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: `${config.email.fromName} <${config.email.from}>`,
        to: [msg.to],
        reply_to: config.email.replyTo || undefined,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      id?: string;
      message?: string;
    };
    if (!res.ok || !body.id) {
      return {
        ok: false,
        providerMessageId: "",
        error: body.message || `Resend returned HTTP ${res.status}`,
      };
    }
    return { ok: true, providerMessageId: String(body.id) };
  }
  return {
    ok: false,
    providerMessageId: "",
    error: `Unsupported email provider: ${config.email.provider}`,
  };
}

export function createUnsubscribeToken(
  config: EdgeEnvConfig,
  userId: number,
  scope = "all_optional",
): string {
  const secret = config.security.unsubscribeHmacKey || "balanced-life-unsub-hmac";
  const payload = `${userId}:${scope}`;
  const sig = hmacHex("sha256", secret, payload).slice(0, 32);
  return `${payload}:${sig}`;
}

export function verifyUnsubscribeToken(
  config: EdgeEnvConfig,
  token: string,
): { userId: number; scope: string } | null {
  const parts = token.trim().split(":");
  if (parts.length !== 3) return null;
  const userId = Number(parts[0]);
  const scope = parts[1];
  const sig = parts[2];
  if (!Number.isInteger(userId) || userId <= 0 || !scope || !sig) return null;
  const secret = config.security.unsubscribeHmacKey || "balanced-life-unsub-hmac";
  const expected = hmacHex("sha256", secret, `${userId}:${scope}`).slice(0, 32);
  if (!safeEqualStrings(expected, sig)) return null;
  return { userId, scope };
}

export async function enqueueEmail(
  sql: SqlClient,
  params: {
    userId?: number | null;
    adminId?: number | null;
    campaignId?: number | null;
    createdByAdminId?: number | null;
    recipientEmail: string;
    recipientName?: string;
    templateKey: EmailTemplateId;
    channelKind: "transactional" | "optional";
    subject: string;
    htmlBody: string;
    textBody: string;
    idempotencyKey: string;
  },
) {
  const nowIso = new Date().toISOString();
  const rows = await sql`
    INSERT INTO public.email_queue (
      user_id, admin_id, campaign_id, created_by_admin_id,
      recipient_email, recipient_name, template_key, channel_kind,
      subject, html_body, text_body, idempotency_key,
      status, created_at, updated_at
    ) VALUES (
      ${params.userId ?? null}, ${params.adminId ?? null}, ${params.campaignId ?? null}, ${params.createdByAdminId ?? null},
      ${params.recipientEmail.toLowerCase()}, ${params.recipientName || ""}, ${params.templateKey}, ${params.channelKind},
      ${params.subject}, ${params.htmlBody}, ${params.textBody}, ${params.idempotencyKey},
      'pending', ${nowIso}, ${nowIso}
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
  `;
  return rows[0] || null;
}

// --- 6-Digit Password Reset Flow (Reader & Admin) ---

export async function requestPasswordResetCode(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: { actorType: "reader" | "admin"; email: string; ip: string },
) {
  const email = params.email.trim().toLowerCase();
  const secret = config.security.passwordResetHmacKey || "balanced-life-reset-hmac";
  const emailHmac = hmacHex("sha256", secret, `${params.actorType}:${email}`);
  const ipHash = tokenHash(params.ip || "unknown");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 3600_000).toISOString();
  const cooldownAgo = new Date(nowMs - 60_000).toISOString();

  const recentEmailEvents = await sql`
    SELECT created_at FROM public.password_reset_rate_events
    WHERE actor_type = ${params.actorType} AND email_hmac = ${emailHmac} AND created_at >= ${oneHourAgo}
    ORDER BY created_at DESC
  `;
  if (recentEmailEvents.length >= 5) {
    throw new HttpError(429, "Too many reset attempts. Please try again later.");
  }
  if (
    recentEmailEvents[0] &&
    String(recentEmailEvents[0].created_at) >= cooldownAgo
  ) {
    return {
      ok: true,
      cooldownSeconds: 60,
      message:
        "If an account exists for that email address, a 6-digit verification code has been sent.",
    };
  }

  await sql`
    INSERT INTO public.password_reset_rate_events (actor_type, email_hmac, ip_hash, created_at)
    VALUES (${params.actorType}, ${emailHmac}, ${ipHash}, ${nowIso})
  `;

  const accountRows =
    params.actorType === "admin"
      ? await sql`SELECT id, name, email, status FROM public.admin_users WHERE email = ${email} LIMIT 1`
      : await sql`SELECT id, name, email, status FROM public.users WHERE email = ${email} AND role = 'reader' LIMIT 1`;
  const account = accountRows[0];

  if (!account || account.status !== "active") {
    return {
      ok: true,
      cooldownSeconds: 60,
      message:
        "If an account exists for that email address, a 6-digit verification code has been sent.",
    };
  }

  const quota = await getEmailQuotaSnapshot(sql, config);
  if (!config.email.configured || !quota.transactionalCanSend) {
    throw new HttpError(
      503,
      "Password reset email delivery is currently unavailable. Please try again later or contact support.",
    );
  }

  const code = generateSixDigitCode();
  const challengeSalt = newToken(16);
  const codeHmac = hmacHex(
    "sha256",
    secret,
    `${params.actorType}:${email}:${challengeSalt}:${code}`,
  );
  const expiresAt = new Date(nowMs + 15 * 60_000).toISOString();

  const rendered = renderEmailTemplate("password_reset_code", {
    name: String(account.name || "Reader"),
    code,
    expiresMinutes: "15",
  });

  // Only report code as sent if provider accepts the email
  const delivery = await sendViaProvider(config, {
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });

  if (!delivery.ok) {
    throw new HttpError(
      503,
      "We could not deliver the verification email right now. Please try again shortly.",
    );
  }

  await sql.begin(async (tx) => {
    await tx`
      UPDATE public.password_reset_codes
      SET status = 'invalidated', invalidated_at = ${nowIso}
      WHERE actor_type = ${params.actorType} AND email = ${email} AND status = 'active'
    `;
    await tx`
      INSERT INTO public.password_reset_codes (
        actor_type, user_id, admin_id, email, code_hmac, challenge_salt,
        attempt_count, max_attempts, status, request_ip, expires_at, created_at
      ) VALUES (
        ${params.actorType},
        ${params.actorType === "reader" ? Number(account.id) : null},
        ${params.actorType === "admin" ? Number(account.id) : null},
        ${email}, ${codeHmac}, ${challengeSalt},
        0, 5, 'active', ${params.ip || ""}, ${expiresAt}, ${nowIso}
      )
    `;
    await tx`
      INSERT INTO public.email_queue (
        user_id, admin_id, recipient_email, recipient_name, template_key,
        channel_kind, subject, html_body, text_body, idempotency_key,
        status, provider_name, provider_message_id, attempts, sent_at, created_at, updated_at
      ) VALUES (
        ${params.actorType === "reader" ? Number(account.id) : null},
        ${params.actorType === "admin" ? Number(account.id) : null},
        ${email}, ${String(account.name || "")}, 'password_reset_code',
        'transactional', ${rendered.subject}, '[redacted security code]', '[redacted security code]',
        ${`pwreset_${params.actorType}_${account.id}_${nowMs}_${newToken(4)}`},
        'sent', ${config.email.provider}, ${delivery.providerMessageId}, 1, ${nowIso}, ${nowIso}, ${nowIso}
      )
    `;
  });

  return {
    ok: true,
    cooldownSeconds: 60,
    message:
      "If an account exists for that email address, a 6-digit verification code has been sent.",
  };
}

export async function verifyPasswordResetCode(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: { actorType: "reader" | "admin"; email: string; code: string },
) {
  const email = params.email.trim().toLowerCase();
  const secret = config.security.passwordResetHmacKey || "balanced-life-reset-hmac";
  const nowIso = new Date().toISOString();

  return await sql.begin(async (tx) => {
    const rows = await tx`
      SELECT * FROM public.password_reset_codes
      WHERE actor_type = ${params.actorType} AND email = ${email} AND status = 'active'
      ORDER BY id DESC LIMIT 1
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row || String(row.expires_at) <= nowIso) {
      throw new HttpError(400, "This verification code is invalid or has expired.");
    }
    if (Number(row.attempt_count) >= Number(row.max_attempts)) {
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'locked', invalidated_at = ${nowIso}
        WHERE id = ${Number(row.id)}
      `;
      throw new HttpError(429, "Too many incorrect attempts. Request a new code.");
    }

    const expectedHmac = hmacHex(
      "sha256",
      secret,
      `${params.actorType}:${email}:${String(row.challenge_salt)}:${params.code}`,
    );

    if (!safeEqualStrings(expectedHmac, String(row.code_hmac))) {
      const nextAttempts = Number(row.attempt_count) + 1;
      const locked = nextAttempts >= Number(row.max_attempts);
      await tx`
        UPDATE public.password_reset_codes
        SET attempt_count = ${nextAttempts},
            status = ${locked ? "locked" : "active"},
            invalidated_at = ${locked ? nowIso : null}
        WHERE id = ${Number(row.id)}
      `;
      throw new HttpError(400, "Invalid verification code.");
    }

    const proofToken = newToken(32);
    await tx`
      UPDATE public.password_reset_codes
      SET status = 'verified',
          verified_at = ${nowIso},
          proof_token_hash = ${tokenHash(proofToken)}
      WHERE id = ${Number(row.id)}
    `;
    return { ok: true, resetProofToken: proofToken };
  });
}

