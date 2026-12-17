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
import { logStructuredError } from "./telemetry.ts";
import { createHmac } from "node:crypto";
import { Buffer } from "node:buffer";

export type EmailTemplateId =
  | "welcome"
  | "password_reset_code"
  | "password_changed"
  | "online_access_confirmed"
  | "online_access_account_setup"
  | "online_access_expiry_reminder"
  | "online_access_renewed"
  | "printed_order_received"
  | "delivery_quotation_ready"
  | "printed_payment_confirmed"
  | "order_dispatched"
  | "order_delivered"
  | "admin_announcement"
  | "daily_devotional_reminder"
  | "admin_invite"
  | "ownership_transfer_invite"
  | "ownership_transfer_completed";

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
  { id: "online_access_account_setup", name: "Online Access Confirmed & Account Setup", category: "transactional", description: "Confirms payment and provides secure password setup instructions for new accounts." },
  { id: "online_access_expiry_reminder", name: "Online Access Expiry Reminder", category: "optional", description: "Reminds reader before 12-month online access expires." },
  { id: "online_access_renewed", name: "Online Reading Access Renewed", category: "transactional", description: "Confirms manual 12-month renewal extension." },
  { id: "printed_order_received", name: "Printed Order Received", category: "transactional", description: "Acknowledges a printed book order awaiting delivery quotation." },
  { id: "delivery_quotation_ready", name: "Delivery Quotation Ready", category: "transactional", description: "Notifies customer that delivery quotation is ready for approval." },
  { id: "printed_payment_confirmed", name: "Printed Order Payment Confirmed", category: "transactional", description: "Confirms settled payment for printed devotional order." },
  { id: "order_dispatched", name: "Printed Order Dispatched", category: "transactional", description: "Courier and tracking details for dispatched printed copies." },
  { id: "order_delivered", name: "Printed Order Delivered", category: "transactional", description: "Confirms delivery of printed devotional order." },
  { id: "admin_announcement", name: "Community Announcement", category: "optional", description: "Admin broadcast email to opted-in readers." },
  { id: "daily_devotional_reminder", name: "Daily Devotional Reminder", category: "optional", description: "Daily reading reminder for opted-in readers." },
  { id: "admin_invite", name: "Administrator Invitation", category: "transactional", description: "Secure account setup link for a newly invited administrator." },
  { id: "ownership_transfer_invite", name: "Ownership Transfer Invitation", category: "transactional", description: "Notifies an eligible administrator to review and accept portal ownership transfer." },
  { id: "ownership_transfer_completed", name: "Ownership Transfer Completed", category: "transactional", description: "Security confirmation sent to outgoing and new portal owners after ownership transfer." },
];

export function escapeHtml(input: string): string {
  return String(input || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderDetailTable(rows: Array<[string, string]>): string {
  const valid = rows.filter(([, value]) => Boolean(value && value.trim()));
  if (valid.length === 0) return "";
  const body = valid
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #EFE5D4;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#6E585B;width:42%;vertical-align:top;">${escapeHtml(label)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #EFE5D4;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#231416;vertical-align:top;">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join("");
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:18px 0;background:#FAF5ED;border:1px solid #E8DCC8;border-radius:10px;border-collapse:separate;">
      ${body}
    </table>`;
}

function renderPrimaryButton(label: string, url: string): string {
  return `
    <table role="presentation" cellspacing="0" cellpadding="0" style="margin:24px 0 8px;">
      <tr>
        <td align="center" bgcolor="#570008" style="border-radius:8px;border:1px solid #400006;">
          <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#FAF5ED;text-decoration:none;border-radius:8px;">
            ${escapeHtml(label)}
          </a>
        </td>
      </tr>
    </table>`;
}

function wrapBrandedHtml(params: {
  title: string;
  preheader: string;
  eyebrow: string;
  bodyHtml: string;
  unsubscribeUrl?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>${escapeHtml(params.title)}</title>
  <style>
    @media only screen and (max-width: 600px) {
      .bl-outer { padding: 12px 8px !important; }
      .bl-header { padding: 20px 18px !important; }
      .bl-body { padding: 22px 18px !important; font-size: 15px !important; }
      .bl-footer { padding: 16px 18px !important; }
      .bl-code { font-size: 28px !important; letter-spacing: 6px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#FAF5ED;color:#231416;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(params.preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="bl-outer" style="background-color:#FAF5ED;padding:28px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background-color:#FFFFFF;border:1px solid #E5D7BF;border-radius:14px;overflow:hidden;">
          <tr>
            <td class="bl-header" style="background-color:#570008;padding:24px 30px;border-bottom:4px solid #D5A52B;">
              <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.6px;text-transform:uppercase;color:#F3DFB5;">${escapeHtml(params.eyebrow)}</div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:23px;font-weight:bold;color:#FAF5ED;margin-top:6px;line-height:1.25;">The Balanced Life Devotional</div>
            </td>
          </tr>
          <tr>
            <td class="bl-body" style="padding:30px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.68;color:#2A1A1C;">
              ${params.bodyHtml}
            </td>
          </tr>
          <tr>
            <td class="bl-footer" style="background-color:#FAF5ED;padding:18px 30px;border-top:1px solid #E8DCC8;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#6E585B;line-height:1.6;">
              <div style="color:#3B1F23;font-weight:bold;">Cossy Teens Consult Enterprises · Abuja, Nigeria</div>
              <div>Building Minds. Shaping Character. Creating Balanced Lives.</div>
              <div style="margin-top:6px;">Support: <a href="mailto:cossyteensconsult@gmail.com" style="color:#570008;text-decoration:underline;">cossyteensconsult@gmail.com</a></div>
              ${params.unsubscribeUrl ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid #E8DCC8;"><a href="${escapeHtml(params.unsubscribeUrl)}" style="color:#570008;text-decoration:underline;">Manage email preferences or unsubscribe</a></div>` : ""}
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
  appOrigin?: string,
): { subject: string; html: string; text: string } {
  const name = (vars.name || "Reader").trim();
  const appUrl = (
    vars.appUrl ||
    appOrigin ||
    "https://devotional.cossyteens.com"
  ).replace(/\/$/, "");
  const isOptional =
    templateId === "online_access_expiry_reminder" ||
    templateId === "admin_announcement" ||
    templateId === "daily_devotional_reminder";
  // Never attach marketing unsubscribe links to strictly transactional security/order emails
  const unsubscribeUrl = isOptional ? vars.unsubscribeUrl : undefined;

  if (templateId === "password_reset_code") {
    const code = vars.code || "000000";
    const expiresMin = vars.expiresMinutes || "15";
    const portalLabel = vars.portalLabel || "The Balanced Life Devotional";
    const subject = "Your Balanced Life Password Reset Code";
    const bodyHtml = `
      <h1 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:22px;color:#570008;line-height:1.3;">Password Reset Verification Code</h1>
      <p style="margin:0 0 14px;">Hello ${escapeHtml(name)},</p>
      <p style="margin:0 0 16px;">We received a request to reset the password for your ${escapeHtml(portalLabel)} account. Enter the 6-digit verification code below to continue:</p>
      <div class="bl-code" style="margin:22px 0;padding:18px 16px;background-color:#FAF5ED;border:2px solid #D5A52B;border-radius:10px;text-align:center;font-size:34px;font-weight:bold;letter-spacing:8px;color:#570008;font-family:'Courier New',Courier,monospace;">${escapeHtml(code)}</div>
      <p style="margin:0 0 12px;">This code expires in <strong>${escapeHtml(expiresMin)} minutes</strong> and can only be used once.</p>
      <p style="margin:0;color:#6E585B;font-size:13px;">For your protection, never share this code with anyone. If you did not request a password reset, you can safely ignore this message — your current password remains unchanged.</p>
    `;
    const text = `Password Reset Verification Code\n\nHello ${name},\n\nWe received a request to reset your ${portalLabel} password.\nYour 6-digit verification code is: ${code}\n\nThis code expires in ${expiresMin} minutes and can only be used once.\nIf you did not request this reset, you can safely ignore this message.\n\nCossy Teens Consult Enterprises · Abuja, Nigeria`;
    return {
      subject,
      html: wrapBrandedHtml({
        title: subject,
        preheader: `Your 6-digit verification code expires in ${expiresMin} minutes.`,
        eyebrow: "Account Security",
        bodyHtml,
      }),
      text,
    };
  }

  type TemplateSpec = {
    subject: string;
    eyebrow: string;
    heading: string;
    preheader: string;
    paragraphs: string[];
    details?: Array<[string, string]>;
    ctaLabel?: string;
    ctaUrl?: string;
    note?: string;
  };

  const specs: Record<Exclude<EmailTemplateId, "password_reset_code">, TemplateSpec> = {
    welcome: {
      subject: "Welcome to The Balanced Life Devotional",
      eyebrow: "Reader Account Created",
      heading: "Welcome to Your Daily Rhythm",
      preheader: "Your Balanced Life Devotional reader account is ready.",
      paragraphs: [
        `Hello ${name},`,
        "Welcome to The Balanced Life Devotional (2027 Edition) by Mrs. Adindu Ogechukwu Constance Nwisi. Your reader account is ready for daily scripture, reflection, prayer, and private 5-step accountability journaling.",
      ],
      details: [
        ["Edition", "2027 Balanced Life Devotional"],
        ["Reader Portal", appUrl],
      ],
      ctaLabel: "Open Your Dashboard",
      ctaUrl: `${appUrl}/dashboard`,
    },
    password_changed: {
      subject: "Security Notice: Your Balanced Life Password Was Updated",
      eyebrow: "Account Security",
      heading: "Your Password Has Been Changed",
      preheader: "Your password was updated and previous sessions were signed out.",
      paragraphs: [
        `Hello ${name},`,
        "This is a security confirmation that the password for your Balanced Life account was just updated. All previous active sessions have been signed out automatically.",
      ],
      details: [
        ["Action", "Password updated"],
        ["Sessions", "All previous sessions revoked"],
      ],
      note: "If you did not make this change, reset your password immediately and contact cossyteensconsult@gmail.com.",
    },
    online_access_confirmed: {
      subject: "Online Reading Access Confirmed — 2027 Edition",
      eyebrow: "Digital Access & Official Receipt",
      heading: "Your 12-Month Online Access Is Active",
      preheader: "Your 2027 Digital Edition payment and official receipt are confirmed.",
      paragraphs: [
        `Hello ${name},`,
        "Your one-time digital edition payment has been confirmed. You now have 12 calendar months of online reading access with no automatic recurring charges. Sign in anytime to start reading or view your Official Digital Receipt from your Access & Payments page.",
      ],
      details: [
        ["Edition", "2027 Digital Edition (12 Months)"],
        ["Amount Paid", vars.amount || "₦3,500"],
        ["Payment Country", vars.country || ""],
        ["Payment Method", vars.paymentMethod || "Direct Bank Transfer"],
        ["Official Receipt", vars.receiptNumber || ""],
        ["Payment Reference", vars.reference || "Confirmed"],
        ["Valid Until", vars.expiresAt || "12 months from activation"],
      ],
      ctaLabel: "Sign In & Open Library",
      ctaUrl: `${appUrl}/login`,
      note: `View or print your official digital receipt anytime at ${appUrl}/subscription.`,
    },
    online_access_account_setup: {
      subject: "Online Reading Access Confirmed — Complete Your Account Setup",
      eyebrow: "Payment Confirmed & Account Setup",
      heading: "Your 12-Month Online Access Is Ready",
      preheader: "Your payment is confirmed. Set your password securely to start reading.",
      paragraphs: [
        `Hello ${name},`,
        "Your bank transfer payment for The Balanced Life Devotional (2027 Online Access) has been verified, and your 12-month subscription is now active.",
        "We created your Balanced Life reader account using this email address. For your security, we never send passwords by email. Use the one-time 6-digit verification code below on the account setup page to choose your password and sign in immediately.",
      ],
      details: [
        ["Edition", "2027 Digital Edition (12 Months)"],
        ["Account Email", vars.email || ""],
        ["Amount Paid", vars.amount || ""],
        ["Payment Country", vars.country || ""],
        ["Payment Method", vars.paymentMethod || "WhatsApp-Assisted Bank Transfer"],
        ["Official Receipt", vars.receiptNumber || ""],
        ["Payment Reference", vars.reference || "Confirmed"],
        ["Valid Until", vars.expiresAt || "12 months from activation"],
        ["One-Time Setup Code", vars.setupCode || ""],
      ],
      ctaLabel: "Set Your Password & Start Reading",
      ctaUrl: vars.setupUrl || `${appUrl}/forgot-password`,
      note: "Your setup verification code is single-use and expires in 24 hours. If it expires before you use it, simply visit the Sign In page and select 'Forgot password?' with this email address to request a fresh 6-digit code.",
    },
    online_access_expiry_reminder: {
      subject: "Reminder: Your Balanced Life Online Access Expires Soon",
      eyebrow: "Access Reminder",
      heading: "Your 12-Month Reading Access Expires Soon",
      preheader: "Your reading history and private journals stay preserved.",
      paragraphs: [
        `Hello ${name},`,
        `Your 12-month online reading access${vars.daysRemaining ? ` expires in ${vars.daysRemaining} day(s)` : " is approaching its expiration date"}. Renewal is always manual — we never charge your card automatically, and your private journals remain safely preserved.`,
      ],
      details: [
        ["Expiration Date", vars.expiresAt || "Upcoming"],
        ["Renewal Mode", "Manual (No Auto-Billing)"],
      ],
      ctaLabel: "View Access Status",
      ctaUrl: `${appUrl}/subscription`,
    },
    online_access_renewed: {
      subject: "Online Reading Access Renewed for 12 Months",
      eyebrow: "Renewal & Official Receipt",
      heading: "Your 12-Month Renewal Is Confirmed",
      preheader: "Thank you for continuing your devotional journey.",
      paragraphs: [
        `Hello ${name},`,
        "Your manual 12-month renewal for The Balanced Life Devotional has been confirmed and applied to your account. You can view or print your Official Digital Receipt anytime from your Access & Payments page.",
      ],
      details: [
        ["Renewal Term", "12 Calendar Months"],
        ["Amount Paid", vars.amount || ""],
        ["Payment Country", vars.country || ""],
        ["Payment Method", vars.paymentMethod || "Direct Bank Transfer"],
        ["Official Receipt", vars.receiptNumber || ""],
        ["Payment Reference", vars.reference || ""],
        ["New Expiry Date", vars.expiresAt || "Extended by 12 months"],
      ],
      ctaLabel: "Continue Reading",
      ctaUrl: `${appUrl}/library`,
      note: `View or print your official digital receipt anytime at ${appUrl}/subscription.`,
    },
    printed_order_received: {
      subject: `Printed Order Received ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      eyebrow: "Printed Book Order",
      heading: "We Received Your Printed Book Order",
      preheader: "Our team is preparing your delivery quotation.",
      paragraphs: [
        `Hello ${name},`,
        `Thank you for ordering printed copies of The Balanced Life Devotional. Our team will review your delivery destination and send a delivery quotation for your approval before payment.`,
      ],
      details: [
        ["Order Number", vars.orderNumber || "Pending"],
        ["Quantity", vars.quantity ? `${vars.quantity} copy/copies` : ""],
        ["Status", "Awaiting Delivery Quotation"],
      ],
      ctaLabel: vars.actionUrl ? "Track Order Status" : undefined,
      ctaUrl: vars.actionUrl,
    },
    delivery_quotation_ready: {
      subject: `Delivery Quotation Ready ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      eyebrow: "Action Required",
      heading: "Your Delivery Quotation Is Ready",
      preheader: "Review and approve your delivery fee to complete your printed order.",
      paragraphs: [
        `Hello ${name},`,
        "We have prepared the delivery quotation for your printed devotional order. Review the breakdown below and approve when ready.",
      ],
      details: [
        ["Order Number", vars.orderNumber || ""],
        ["Delivery Fee", vars.deliveryFee || ""],
        ["Total Payable", vars.totalAmount || ""],
      ],
      ctaLabel: "Review Delivery Quotation",
      ctaUrl: vars.actionUrl || `${appUrl}/bookstore`,
    },
    printed_payment_confirmed: {
      subject: `Payment Confirmed for Printed Order ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      eyebrow: "Order Confirmed & Official Receipt",
      heading: "Printed Order Payment Confirmed",
      preheader: "Your printed devotional order payment and official receipt are confirmed.",
      paragraphs: [
        `Hello ${name},`,
        "Your payment has been confirmed. Our fulfillment team in Abuja is preparing your printed devotional copies for dispatch.",
      ],
      details: [
        ["Order Number", vars.orderNumber || ""],
        ["Official Receipt", vars.receiptNumber || ""],
        ["Amount Paid", vars.totalAmount || vars.amount || ""],
        ["Payment Method", vars.paymentMethod || "Direct Bank Transfer"],
        ["Status", "Preparing for Dispatch"],
      ],
      ctaLabel: "View Order & Receipt",
      ctaUrl: vars.actionUrl || `${appUrl}/bookstore`,
    },
    order_dispatched: {
      subject: `Printed Order Dispatched ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      eyebrow: "On Its Way",
      heading: "Your Printed Devotional Has Been Dispatched",
      preheader: "Your printed copies have been handed to the courier.",
      paragraphs: [
        `Hello ${name},`,
        "Good news — your printed devotional order has been dispatched. Keep the courier details below handy for delivery coordination.",
      ],
      details: [
        ["Order Number", vars.orderNumber || ""],
        ["Courier", vars.courierName || "Assigned Courier"],
        ["Tracking Reference", vars.trackingReference || "Provided upon transit"],
      ],
    },
    order_delivered: {
      subject: `Printed Order Delivered ${vars.orderNumber ? `(${vars.orderNumber})` : ""}`.trim(),
      eyebrow: "Order Delivered",
      heading: "Your Printed Devotional Has Been Delivered",
      preheader: "Your printed copy delivery has been marked complete.",
      paragraphs: [
        `Hello ${name},`,
        "Your printed devotional order has been marked delivered. We pray these daily readings strengthen your walk with God throughout the year.",
      ],
      details: [
        ["Order Number", vars.orderNumber || ""],
        ["Status", "Delivered"],
      ],
    },
    admin_announcement: {
      subject: vars.subject || "Update from The Balanced Life Devotional",
      eyebrow: "Community Update",
      heading: vars.subject || "A Note from Cossy Teens Consult",
      preheader: vars.preheader || "Community update from The Balanced Life Devotional.",
      paragraphs: [
        `Hello ${name},`,
        vars.body || "We have a new update from The Balanced Life Devotional community.",
      ],
      ctaLabel: vars.actionLabel || "Open Reader Portal",
      ctaUrl: vars.actionUrl || `${appUrl}/dashboard`,
    },
    daily_devotional_reminder: {
      subject: vars.subject || "Today's Reading — The Balanced Life Devotional",
      eyebrow: "Daily Reading Reminder",
      heading: vars.devotionalTitle || "Your Quiet Moment Awaits Today",
      preheader: "Take a few quiet minutes to Connect with Jesus, Learn, Reflect, Apply, and Track Your Growth.",
      paragraphs: [
        `Hello ${name},`,
        vars.body || "Take a few quiet minutes today for scripture, reflection, prayer, and your 5-step daily growth check-in.",
      ],
      details: [
        ["Today's Theme", vars.theme || ""],
        ["Scripture", vars.bibleText || ""],
        ["Memory Verse", vars.memoryVerse || ""],
      ],
      ctaLabel: "Read Today's Entry",
      ctaUrl: vars.actionUrl || `${appUrl}/dashboard`,
    },
    admin_invite: {
      subject: "You're Invited to The Balanced Life Administration Portal",
      eyebrow: "Administrator Invitation",
      heading: "Set Up Your Administrator Account",
      preheader: "Complete your secure administrator setup — no password is ever sent by email.",
      paragraphs: [
        `Hello ${name},`,
        `${vars.inviterName || "The portal owner"} has invited you to join The Balanced Life Devotional Administration Portal as ${vars.roleLabel || vars.role || "an administrator"}.`,
        "Use the secure one-time link below to choose your own password and activate your account.",
      ],
      details: [
        ["Assigned Role", vars.roleLabel || vars.role || "Administrator"],
        ["Account Email", vars.email || ""],
        ["Link Expires", vars.expiresAt || "In 48 hours"],
      ],
      ctaLabel: "Accept Invitation & Set Password",
      ctaUrl: vars.inviteUrl || vars.actionUrl || `${appUrl}/accept-invite`,
      note: "For security, this link expires automatically and can only be used once. If you did not expect this invitation, you can safely ignore this email.",
    },
    ownership_transfer_invite: {
      subject: "Action Required: Portal Ownership Transfer Request",
      eyebrow: "Security & Governance",
      heading: "Confirm Portal Ownership Transfer",
      preheader: "You have been nominated to become the new Owner of The Balanced Life Admin Portal.",
      paragraphs: [
        `Hello ${name},`,
        `${vars.fromOwnerName || "The current owner"} has initiated a transfer of Owner privileges for The Balanced Life Devotional Administration Portal to your account.`,
        "Ownership will transfer atomically only after you sign in to the Admin Portal and explicitly accept the transfer. The previous owner will move to their selected non-owner role.",
      ],
      details: [
        ["Current Owner", vars.fromOwnerName || "Portal Owner"],
        ["Previous Owner New Role", vars.previousOwnerNewRoleLabel || vars.previousOwnerNewRole || "Administrator"],
        ["Request Expires", vars.expiresAt || "In 24 hours"],
      ],
      ctaLabel: "Review & Accept Ownership Transfer",
      ctaUrl: vars.actionUrl || `${appUrl}/team`,
      note: "If you were not expecting this ownership transfer, sign in and decline the request immediately.",
    },
    ownership_transfer_completed: {
      subject: "Security Notice: Portal Ownership Transfer Completed",
      eyebrow: "Governance Confirmation",
      heading: "Portal Ownership Has Been Transferred",
      preheader: "Ownership of The Balanced Life Devotional Admin Portal has been updated.",
      paragraphs: [
        `Hello ${name},`,
        `Ownership of The Balanced Life Devotional Administration Portal has been transferred to ${vars.newOwnerName || "the new owner"} (${vars.newOwnerEmail || ""}).`,
        `The previous owner (${vars.previousOwnerEmail || ""}) now holds the ${vars.previousOwnerNewRoleLabel || vars.previousOwnerNewRole || "assigned"} role, and affected sessions have been refreshed.`,
      ],
      details: [
        ["New Owner", vars.newOwnerEmail || ""],
        ["Previous Owner", vars.previousOwnerEmail || ""],
        ["Previous Owner Role", vars.previousOwnerNewRoleLabel || vars.previousOwnerNewRole || ""],
      ],
      ctaLabel: "Open Admin Portal",
      ctaUrl: vars.actionUrl || `${appUrl}/dashboard`,
    },
  };

  const spec = specs[templateId];
  const paragraphsHtml = spec.paragraphs
    .map((p) => `<p style="margin:0 0 14px;">${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
    .join("");
  const detailsHtml = spec.details ? renderDetailTable(spec.details) : "";
  const ctaHtml =
    spec.ctaLabel && spec.ctaUrl ? renderPrimaryButton(spec.ctaLabel, spec.ctaUrl) : "";
  const noteHtml = spec.note
    ? `<p style="margin:18px 0 0;color:#6E585B;font-size:13px;">${escapeHtml(spec.note)}</p>`
    : "";

  const bodyHtml = `
    <h1 style="margin:0 0 14px;font-family:Georgia,'Times New Roman',serif;font-size:22px;color:#570008;line-height:1.3;">${escapeHtml(spec.heading)}</h1>
    ${paragraphsHtml}
    ${detailsHtml}
    ${ctaHtml}
    ${noteHtml}
  `;

  const detailText = (spec.details || [])
    .filter(([, v]) => Boolean(v && v.trim()))
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

  const textParts = [
    spec.heading,
    "",
    ...spec.paragraphs,
    ...(detailText ? ["", detailText] : []),
    ...(spec.ctaUrl ? ["", `${spec.ctaLabel || "Open"}: ${spec.ctaUrl}`] : []),
    ...(spec.note ? ["", spec.note] : []),
    "",
    "Cossy Teens Consult Enterprises · Abuja, Nigeria",
    ...(unsubscribeUrl ? [`Manage email preferences or unsubscribe: ${unsubscribeUrl}`] : []),
  ];

  return {
    subject: spec.subject,
    html: wrapBrandedHtml({
      title: spec.subject,
      preheader: spec.preheader,
      eyebrow: spec.eyebrow,
      bodyHtml,
      unsubscribeUrl,
    }),
    text: textParts.join("\n"),
  };
}

export async function getEmailQuotaSnapshot(sql: SqlClient, config: EdgeEnvConfig) {
  const now = new Date();
  const dayKey = `day:${now.toISOString().slice(0, 10)}`;
  const monthKey = `month:${now.toISOString().slice(0, 7)}`;
  const [counterRow] = await sql`
    SELECT
      COALESCE((SELECT sent_count FROM public.email_quota_counters WHERE period_key = ${dayKey}), 0)::int AS day_count,
      COALESCE((SELECT sent_count FROM public.email_quota_counters WHERE period_key = ${monthKey}), 0)::int AS month_count
  `;
  const sentToday = Number(counterRow?.day_count || 0);
  const sentThisMonth = Number(counterRow?.month_count || 0);
  const remainingToday = Math.max(0, config.email.dailyLimit - sentToday);
  const remainingThisMonth = Math.max(0, config.email.monthlyLimit - sentThisMonth);
  const campaignRemainingToday = Math.max(
    0,
    config.email.dailyLimit - config.email.transactionalReserve - sentToday,
  );
  return {
    enabled: config.email.enabled,
    configured: config.email.configured,
    provider: config.email.provider,
    domainVerified: config.email.domainVerified,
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
): Promise<{ ok: boolean; providerMessageId: string; error?: string; retryable?: boolean }> {
  if (config.email.provider === "capture") {
    return { ok: true, providerMessageId: `capture_${newToken(8)}` };
  }
  if (!config.email.enabled) {
    return {
      ok: false,
      providerMessageId: "",
      error: "Email delivery is disabled.",
      retryable: false,
    };
  }
  if (!config.email.configured) {
    return {
      ok: false,
      providerMessageId: "",
      error: "Email delivery provider is not configured.",
      retryable: false,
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
      retryable: false,
    };
  }
  if (
    config.email.allowedRecipients &&
    config.email.allowedRecipients.size > 0 &&
    !config.email.allowedRecipients.has(msg.to.trim().toLowerCase())
  ) {
    return {
      ok: false,
      providerMessageId: "",
      error: "Recipient is not in the controlled email test allowlist.",
      retryable: false,
    };
  }
  if (config.email.provider === "resend") {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.email.apiKey}`,
      "Content-Type": "application/json",
    };
    if (msg.idempotencyKey) {
      headers["Idempotency-Key"] = msg.idempotencyKey.slice(0, 256);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers,
        signal: controller.signal,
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
        const retryable = res.status === 429 || res.status >= 500;
        return {
          ok: false,
          providerMessageId: "",
          error: body.message || `Resend returned HTTP ${res.status}`,
          retryable,
        };
      }
      return { ok: true, providerMessageId: String(body.id) };
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      return {
        ok: false,
        providerMessageId: "",
        error: isAbort ? "Resend request timed out after 12s." : "Network error contacting Resend.",
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    providerMessageId: "",
    error: `Unsupported email provider: ${config.email.provider}`,
    retryable: false,
  };
}

/**
 * Verifies Resend (Svix) HMAC-SHA256 webhook signatures or constant-time shared secret.
 */
export function verifyResendWebhookRequest(params: {
  secret: string;
  rawBody: string;
  svixId: string;
  svixTimestamp: string;
  svixSignature: string;
  sharedSecretHeader: string;
  nowMs?: number;
}): boolean {
  const secret = (params.secret || "").trim();
  if (!secret) return false;

  // 1. Direct shared-secret header verification (constant-time)
  if (params.sharedSecretHeader && safeEqualStrings(params.sharedSecretHeader, secret)) {
    return true;
  }

  // 2. Resend / Svix HMAC-SHA256 signature verification
  if (!params.svixId || !params.svixTimestamp || !params.svixSignature) {
    return false;
  }
  const tsSec = Number(params.svixTimestamp);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
    return false;
  }

  const keyBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  const signedPayload = `${params.svixId}.${params.svixTimestamp}.${params.rawBody}`;
  const expectedSig = createHmac("sha256", keyBytes)
    .update(signedPayload)
    .digest("base64");

  const candidates = params.svixSignature
    .split(" ")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1,"))
    .map((part) => part.slice(3));

  return candidates.some((sig) => safeEqualStrings(sig, expectedSig));
}

const FORBIDDEN_PLACEHOLDER_SECRETS = new Set([
  "balanced-life-reset-hmac",
  "balanced-life-unsub-hmac",
  "changeme",
  "secret",
  "default",
]);

export function requirePasswordResetHmacKey(config: EdgeEnvConfig): string {
  const key = (config.security.passwordResetHmacKey || "").trim();
  if (config.isProduction) {
    if (key.length < 32 || FORBIDDEN_PLACEHOLDER_SECRETS.has(key.toLowerCase())) {
      throw new HttpError(
        500,
        "Password reset security configuration is incomplete.",
      );
    }
    return key;
  }
  return key.length >= 16 ? key : "dev-only-password-reset-hmac-key-not-for-prod";
}

function requireUnsubscribeHmacKey(config: EdgeEnvConfig): string {
  const key = (config.security.unsubscribeHmacKey || "").trim();
  if (config.isProduction) {
    if (key.length >= 32 && !FORBIDDEN_PLACEHOLDER_SECRETS.has(key.toLowerCase())) {
      return key;
    }
    const resetKey = (config.security.passwordResetHmacKey || "").trim();
    if (resetKey.length >= 32 && !FORBIDDEN_PLACEHOLDER_SECRETS.has(resetKey.toLowerCase())) {
      return resetKey;
    }
    throw new HttpError(500, "Email unsubscribe security configuration is incomplete.");
  }
  return key.length >= 16 ? key : "dev-only-unsubscribe-hmac-key-not-for-prod";
}

export function createUnsubscribeToken(
  config: EdgeEnvConfig,
  userId: number,
  scope = "all_optional",
): string {
  const secret = requireUnsubscribeHmacKey(config);
  const payload = `${userId}:${scope}`;
  const sig = hmacHex("sha256", secret, payload).slice(0, 32);
  return `${payload}:${sig}`;
}

export function buildUnsubscribeUrl(
  config: EdgeEnvConfig,
  userId: number,
  scope = "all_optional",
): string {
  const token = createUnsubscribeToken(config, userId, scope);
  return `${config.appOrigin}/unsubscribe?token=${encodeURIComponent(token)}`;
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
  const secret = requireUnsubscribeHmacKey(config);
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
    channelKind:
      | "transactional"
      | "optional"
      | "optional_daily"
      | "optional_announcements"
      | "optional_community"
      | "optional_expiry"
      | "optional_marketing"
      | "optional_reminder";
    subject: string;
    htmlBody: string;
    textBody: string;
    idempotencyKey: string;
  },
) {
  const normalizedEmail = params.recipientEmail.trim().toLowerCase();

  // Respect bounce/complaint suppression before queuing any optional email channel
  if (params.channelKind.startsWith("optional")) {
    const suppressedRows = params.userId
      ? await sql`
          SELECT email_suppressed_at FROM public.notification_preferences
          WHERE user_id = ${params.userId} AND email_suppressed_at IS NOT NULL
          LIMIT 1
        `
      : await sql`
          SELECT np.email_suppressed_at
          FROM public.notification_preferences np
          JOIN public.users u ON u.id = np.user_id
          WHERE u.email = ${normalizedEmail} AND np.email_suppressed_at IS NOT NULL
          LIMIT 1
        `;
    if (suppressedRows.length > 0) {
      return null;
    }
  }

  const nowIso = new Date().toISOString();
  const rows = await sql`
    INSERT INTO public.email_queue (
      user_id, admin_id, campaign_id, created_by_admin_id,
      recipient_email, recipient_name, template_key, channel_kind,
      subject, html_body, text_body, idempotency_key,
      status, created_at, updated_at
    ) VALUES (
      ${params.userId ?? null}, ${params.adminId ?? null}, ${params.campaignId ?? null}, ${params.createdByAdminId ?? null},
      ${normalizedEmail}, ${params.recipientName || ""}, ${params.templateKey}, ${params.channelKind},
      ${params.subject}, ${params.htmlBody}, ${params.textBody}, ${params.idempotencyKey},
      'pending', ${nowIso}, ${nowIso}
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
  `;
  return rows[0] || null;
}

// --- 6-Digit Password Reset Flow (Reader & Admin) ---

const NEUTRAL_RESET_RESPONSE = {
  ok: true,
  cooldownSeconds: 60,
  message:
    "If an account exists for that email address, a 6-digit verification code has been sent.",
};

export async function requestPasswordResetCode(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: { actorType: "reader" | "admin"; email: string; ip: string; requestId?: string },
) {
  const email = params.email.trim().toLowerCase();
  const secret = requirePasswordResetHmacKey(config);
  const emailHmac = hmacHex("sha256", secret, `${params.actorType}:${email}`);
  const ipHash = tokenHash(params.ip || "unknown");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 3600_000).toISOString();
  const cooldownAgo = new Date(nowMs - 60_000).toISOString();

  // Concurrency-safe cooldown & hourly rate-limit gate using transaction-scoped advisory lock
  const gate = await sql.begin(async (tx) => {
    await tx`
      SELECT pg_advisory_xact_lock(hashtext(${`pwreset:${params.actorType}:${emailHmac}`}))
    `;
    const recentEmailEvents = await tx`
      SELECT created_at FROM public.password_reset_rate_events
      WHERE actor_type = ${params.actorType}
        AND email_hmac = ${emailHmac}
        AND created_at >= ${oneHourAgo}
      ORDER BY created_at DESC
    `;
    if (recentEmailEvents.length >= 5) {
      return { status: "rate_limited" as const };
    }
    if (
      recentEmailEvents[0] &&
      String(recentEmailEvents[0].created_at) >= cooldownAgo
    ) {
      return { status: "cooldown" as const };
    }
    await tx`
      INSERT INTO public.password_reset_rate_events (actor_type, email_hmac, ip_hash, created_at)
      VALUES (${params.actorType}, ${emailHmac}, ${ipHash}, ${nowIso})
    `;
    return { status: "proceed" as const };
  });

  if (gate.status === "rate_limited") {
    throw new HttpError(429, "Too many reset attempts. Please try again later.");
  }
  if (gate.status === "cooldown") {
    return { ...NEUTRAL_RESET_RESPONSE };
  }

  // Prevent account enumeration: return neutral response when email delivery is disabled
  if (!config.email.enabled || !config.email.configured) {
    return { ...NEUTRAL_RESET_RESPONSE };
  }

  const accountRows =
    params.actorType === "admin"
      ? await sql`SELECT id, name, email, status FROM public.admin_users WHERE email = ${email} LIMIT 1`
      : await sql`SELECT id, name, email, status FROM public.users WHERE email = ${email} AND role = 'reader' LIMIT 1`;
  const account = accountRows[0];

  if (!account || account.status !== "active") {
    return { ...NEUTRAL_RESET_RESPONSE };
  }

  // Atomically reserve a transactional quota slot BEFORE persisting & sending
  const [slot] = await sql`
    SELECT * FROM public.reserve_email_quota_slot(
      'transactional',
      ${config.email.dailyLimit},
      ${config.email.monthlyLimit},
      ${config.email.transactionalReserve}
    )
  `;
  if (!slot || !slot.allowed) {
    // Never reveal account existence on quota exhaustion
    return { ...NEUTRAL_RESET_RESPONSE };
  }

  const code = generateSixDigitCode();
  const challengeSalt = newToken(16);
  const codeHmac = hmacHex(
    "sha256",
    secret,
    `${params.actorType}:${email}:${challengeSalt}:${code}`,
  );
  const expiresAt = new Date(nowMs + 15 * 60_000).toISOString();
  const idempotencyKey = `pwreset_${params.actorType}_${account.id}_${nowMs}_${newToken(4)}`;

  // 1. Safely persist challenge BEFORE attempting external delivery
  let challengeId = 0;
  try {
    challengeId = await sql.begin(async (tx) => {
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'invalidated', invalidated_at = ${nowIso}
        WHERE actor_type = ${params.actorType} AND email = ${email} AND status = 'active'
      `;
      const [inserted] = await tx`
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
        RETURNING id
      `;
      return Number(inserted.id);
    });
  } catch (err) {
    await sql`SELECT public.release_email_quota_slot()`;
    throw err;
  }

  const rendered = renderEmailTemplate("password_reset_code", {
    name: String(account.name || "Reader"),
    code,
    expiresMinutes: "15",
    portalLabel:
      params.actorType === "admin"
        ? "Balanced Life Administration"
        : "The Balanced Life Devotional",
  });

  // 2. Deliver via provider with idempotency key & timeout
  const delivery = await sendViaProvider(config, {
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey,
  });

  if (!delivery.ok) {
    // Release quota slot & invalidate undelivered challenge; keep response neutral
    await sql`SELECT public.release_email_quota_slot()`;
    await sql`
      UPDATE public.password_reset_codes
      SET status = 'invalidated', invalidated_at = ${new Date().toISOString()}
      WHERE id = ${challengeId}
    `;
    logStructuredError({
      service: "balanced-life-api",
      requestId: params.requestId || "pwreset",
      route: params.actorType === "admin" ? "/api/v1/admin/auth/forgot-password" : "/api/v1/auth/forgot-password",
      method: "POST",
      statusCode: 502,
      error: new Error(delivery.error || "Password reset delivery failed"),
    });
    return { ...NEUTRAL_RESET_RESPONSE };
  }

  // 3. Record redacted audit entry in email_queue (never storing verification code)
  await sql`
    INSERT INTO public.email_queue (
      user_id, admin_id, recipient_email, recipient_name, template_key,
      channel_kind, subject, html_body, text_body, idempotency_key,
      status, provider_name, provider_message_id, attempts, sent_at, created_at, updated_at
    ) VALUES (
      ${params.actorType === "reader" ? Number(account.id) : null},
      ${params.actorType === "admin" ? Number(account.id) : null},
      ${email}, ${String(account.name || "")}, 'password_reset_code',
      'transactional', ${rendered.subject}, '[redacted security code]', '[redacted security code]',
      ${idempotencyKey},
      'sent', ${config.email.provider}, ${delivery.providerMessageId}, 1, ${nowIso}, ${nowIso}, ${nowIso}
    )
  `;

  return { ...NEUTRAL_RESET_RESPONSE };
}

export async function verifyPasswordResetCode(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: { actorType: "reader" | "admin"; email: string; code: string },
) {
  const email = params.email.trim().toLowerCase();
  const secret = requirePasswordResetHmacKey(config);
  const nowIso = new Date().toISOString();

  // IMPORTANT: Never throw HttpError inside sql.begin() after mutating attempt_count/status,
  // otherwise PostgreSQL rolls back the failed-attempt increment and lockout!
  const outcome = await sql.begin(async (tx) => {
    const rows = await tx`
      SELECT * FROM public.password_reset_codes
      WHERE actor_type = ${params.actorType} AND email = ${email} AND status = 'active'
      ORDER BY id DESC LIMIT 1
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      return { kind: "invalid_or_expired" as const };
    }
    if (String(row.expires_at) <= nowIso) {
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'expired', invalidated_at = ${nowIso}
        WHERE id = ${Number(row.id)}
      `;
      return { kind: "invalid_or_expired" as const };
    }
    if (Number(row.attempt_count) >= Number(row.max_attempts)) {
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'locked', invalidated_at = ${nowIso}
        WHERE id = ${Number(row.id)}
      `;
      return { kind: "locked" as const };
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
      return { kind: "wrong_code" as const, locked };
    }

    const proofToken = newToken(32);
    await tx`
      UPDATE public.password_reset_codes
      SET status = 'verified',
          verified_at = ${nowIso},
          proof_token_hash = ${tokenHash(proofToken)}
      WHERE id = ${Number(row.id)}
    `;
    return { kind: "verified" as const, resetProofToken: proofToken };
  });

  if (outcome.kind === "invalid_or_expired") {
    throw new HttpError(400, "This verification code is invalid or has expired.");
  }
  if (outcome.kind === "locked" || (outcome.kind === "wrong_code" && outcome.locked)) {
    throw new HttpError(429, "Too many incorrect attempts. Request a new code.");
  }
  if (outcome.kind === "wrong_code") {
    throw new HttpError(400, "Invalid verification code.");
  }
  return { ok: true, resetProofToken: outcome.resetProofToken };
}
