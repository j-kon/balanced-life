// Server-side configuration for Supabase Edge Functions.
// Never expose service role keys or secrets to client responses.

export type EdgeEnvConfig = {
  environment: string;
  isProduction: boolean;
  appOrigin: string;
  adminOrigin: string;
  allowedReaderOrigins: Set<string>;
  allowedAdminOrigins: Set<string>;
  supabaseUrl: string;
  supabaseDbUrl: string;
  adminMfaEncryptionKey: string;
  adminSessionIdleMinutes: number;
  adminSessionMaxHours: number;
  workerSecret: string;
  opsMonitorSecret: string;
  cloudflareProxySecret: string;
  bankTransferAllowedEmails?: Set<string>;
  email: {
    enabled: boolean;
    configured: boolean;
    provider: "resend" | "postmark" | "webhook" | "capture" | "none";
    apiKey: string;
    webhookUrl: string;
    webhookSecret: string;
    from: string;
    fromName: string;
    replyTo: string;
    domainVerified: boolean;
    dailyLimit: number;
    monthlyLimit: number;
    transactionalReserve: number;
  };
  security: {
    passwordResetHmacKey: string;
    unsubscribeHmacKey: string;
  };
  webPush: {
    configured: boolean;
    publicKey: string | null;
    privateKey: string;
    subject: string;
  };
};

function env(key: string): string {
  const deno = (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno;
  return (deno?.env.get(key) || "").trim();
}

function parseOriginList(raw: string, fallback: string): string[] {
  const list = raw
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return list.length > 0 ? list : [fallback];
}

function parseQuotaInt(raw: string, fallback: number, min: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    return fallback;
  }
  return parsed;
}

export function getEdgeConfig(): EdgeEnvConfig {
  const environment = env("APP_ENV") || env("NODE_ENV") || "production";
  const isProduction = environment === "production";

  const readerOrigins = parseOriginList(
    env("APP_ORIGIN"),
    "https://balanced-life-reader.pages.dev",
  );
  const adminOrigins = parseOriginList(
    env("ADMIN_ORIGIN"),
    "https://balanced-life-admin.pages.dev",
  );

  const allowedReaderOrigins = new Set(
    isProduction
      ? readerOrigins
      : [...readerOrigins, "http://localhost:5173", "http://127.0.0.1:5173"],
  );
  const allowedAdminOrigins = new Set(
    isProduction
      ? adminOrigins
      : [...adminOrigins, "http://localhost:5174", "http://127.0.0.1:5174"],
  );

  const emailApiKey =
    env("EMAIL_API_KEY") || env("RESEND_API_KEY") || env("POSTMARK_SERVER_TOKEN");
  const emailWebhookUrl =
    env("EMAIL_WEBHOOK_URL") || env("PASSWORD_RESET_WEBHOOK_URL");
  const rawProvider = env("EMAIL_PROVIDER").toLowerCase();
  const emailProvider: EdgeEnvConfig["email"]["provider"] =
    rawProvider === "resend" ||
    rawProvider === "postmark" ||
    rawProvider === "webhook" ||
    rawProvider === "capture" ||
    rawProvider === "none"
      ? rawProvider
      : env("POSTMARK_SERVER_TOKEN")
        ? "postmark"
        : emailApiKey
          ? "resend"
          : emailWebhookUrl
            ? "webhook"
            : "none";

  const emailEnabled = env("EMAIL_DELIVERY_ENABLED") === "true";
  const emailDomainVerified = env("EMAIL_DOMAIN_VERIFIED") === "true";
  const dailyLimit = Math.min(100, parseQuotaInt(env("EMAIL_DAILY_LIMIT"), 100, 1));
  const monthlyLimit = Math.min(3000, parseQuotaInt(env("EMAIL_MONTHLY_LIMIT"), 3000, dailyLimit));
  const transactionalReserve = Math.min(
    dailyLimit,
    parseQuotaInt(env("EMAIL_TRANSACTIONAL_RESERVE"), Math.min(20, dailyLimit), 0),
  );

  const emailConfigured =
    emailProvider === "capture" ||
    (emailEnabled &&
      ((emailProvider === "resend" &&
        Boolean(emailApiKey) &&
        (!isProduction || emailDomainVerified)) ||
        (emailProvider === "postmark" && Boolean(emailApiKey)) ||
        (emailProvider === "webhook" && Boolean(emailWebhookUrl))));

  const vapidPublicKey = env("VAPID_PUBLIC_KEY");
  const vapidPrivateKey = env("VAPID_PRIVATE_KEY");
  const bankTransferAllowedEmails = new Set(
    env("BANK_TRANSFER_ALLOWED_EMAILS")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  return {
    environment,
    isProduction,
    appOrigin: readerOrigins[0],
    adminOrigin: adminOrigins[0],
    allowedReaderOrigins,
    allowedAdminOrigins,
    supabaseUrl: env("SUPABASE_URL"),
    supabaseDbUrl: env("SUPABASE_DB_URL"),
    adminMfaEncryptionKey: env("ADMIN_MFA_ENCRYPTION_KEY"),
    adminSessionIdleMinutes: Math.max(5, Number(env("ADMIN_SESSION_IDLE_MINUTES")) || 30),
    adminSessionMaxHours: Math.max(1, Number(env("ADMIN_SESSION_MAX_HOURS")) || 8),
    workerSecret: env("WORKER_SECRET"),
    opsMonitorSecret: env("OPS_MONITOR_SECRET"),
    cloudflareProxySecret: env("CLOUDFLARE_PROXY_SECRET"),
    bankTransferAllowedEmails,
    email: {
      enabled: emailEnabled || emailProvider === "capture",
      configured: emailConfigured,
      provider: emailProvider,
      apiKey: emailApiKey,
      webhookUrl: emailWebhookUrl,
      webhookSecret: env("EMAIL_WEBHOOK_SECRET"),
      from: env("EMAIL_FROM") || "noreply@cossyteens.com",
      fromName: env("EMAIL_FROM_NAME") || "The Balanced Life Devotional",
      replyTo: env("EMAIL_REPLY_TO") || "cossyteensconsult@gmail.com",
      domainVerified: emailDomainVerified,
      dailyLimit,
      monthlyLimit,
      transactionalReserve,
    },
    security: {
      passwordResetHmacKey: env("PASSWORD_RESET_HMAC_KEY"),
      unsubscribeHmacKey: env("UNSUBSCRIBE_HMAC_KEY"),
    },
    webPush: {
      configured: Boolean(vapidPublicKey && vapidPrivateKey),
      publicKey: vapidPublicKey || null,
      privateKey: vapidPrivateKey,
      subject: env("VAPID_SUBJECT") || "mailto:cossyteensconsult@gmail.com",
    },
  };
}

/**
 * When BANK_TRANSFER_ALLOWED_EMAILS is configured (controlled production pilot),
 * only authenticated accounts whose email is in the allowlist may view bank
 * transfer checkout as enabled or initiate payments. When unset/empty, checkout
 * follows the global bankTransferEnabled + enabled receiving account state.
 */
export function isBankTransferAllowedForEmail(
  config: EdgeEnvConfig,
  email?: string | null,
): boolean {
  const allowlist = config.bankTransferAllowedEmails;
  if (!allowlist || allowlist.size === 0) return true;
  const normalized = (email || "").trim().toLowerCase();
  return Boolean(normalized && allowlist.has(normalized));
}

