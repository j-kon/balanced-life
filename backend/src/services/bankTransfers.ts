import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, like, sql } from "drizzle-orm";
import type { Store } from "../db.js";
import * as schema from "../schema.js";
import { HttpError } from "../errors.js";
import { hashPassword, logAdminAudit, type PublicAdmin } from "../auth.js";
import { getAppSettings } from "./settings.js";
import { computeDigitalTermWindow } from "./commerce.js";
import { enqueueEmail } from "./emailQueue.js";
import { getEnvConfig, isBankTransferAllowedForUser } from "../config.js";
import type { EmailService } from "./email.js";
import { renderEmailTemplate } from "./emailTemplates.js";
import { enqueueAdminPaymentRequestPushJobsLocal } from "./notifications.js";

export type PaymentCountry = "NG" | "US" | "GB";
export type PaymentCurrency = "NGN" | "USD" | "GBP";
export type BankAccountRail = "ng_local" | "domiciliary" | "us_domestic" | "uk_domestic";

export const COUNTRY_CURRENCY_MAP: Record<PaymentCountry, PaymentCurrency> = {
  NG: "NGN",
  US: "USD",
  GB: "GBP",
};

export const CURRENCY_COUNTRY_MAP: Record<PaymentCurrency, PaymentCountry> = {
  NGN: "NG",
  USD: "US",
  GBP: "GB",
};

export const COUNTRY_NAME_MAP: Record<PaymentCountry, string> = {
  NG: "Nigeria",
  US: "United States",
  GB: "United Kingdom",
};

export const ACCOUNT_RAIL_LABELS: Record<BankAccountRail, string> = {
  ng_local: "Nigerian Local Bank Account",
  domiciliary: "Foreign-Currency Domiciliary Account",
  us_domestic: "US Domestic Bank Account",
  uk_domestic: "UK Domestic Bank Account",
};

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function randomTokenHex(bytes = 24): string {
  return randomBytes(bytes).toString("hex");
}

export function normalizeTxRef(raw: string): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function formatCurrencyAmount(minorUnits: number, currency: PaymentCurrency): string {
  const major = Number(minorUnits || 0) / 100;
  if (currency === "USD") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  if (currency === "GBP") {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: "GBP",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
}

export function resolveBankAccountRail(acc: {
  country: PaymentCountry;
  accountRail?: string;
  accountType?: string;
  bankName?: string;
  routingNumber?: string;
  sortCode?: string;
}): BankAccountRail {
  const raw = String(acc.accountRail || "").trim().toLowerCase();
  if (
    raw === "ng_local" ||
    raw === "domiciliary" ||
    raw === "us_domestic" ||
    raw === "uk_domestic"
  ) {
    return raw;
  }
  if (acc.country === "NG") return "ng_local";
  const bankLower = String(acc.bankName || "").toLowerCase();
  const typeLower = String(acc.accountType || "").toLowerCase();
  if (acc.country === "US") {
    if (String(acc.routingNumber || "").trim()) return "us_domestic";
    if (typeLower.includes("domiciliary") || bankLower.includes("access bank")) {
      return "domiciliary";
    }
    return "us_domestic";
  }
  if (String(acc.sortCode || "").trim()) return "uk_domestic";
  if (typeLower.includes("domiciliary") || bankLower.includes("access bank")) {
    return "domiciliary";
  }
  return "uk_domestic";
}

export function isBankAccountComplete(
  acc: {
    country: PaymentCountry;
    accountRail: BankAccountRail;
    bankName: string;
    accountName: string;
    accountNumber: string;
    routingNumber?: string;
    sortCode?: string;
    enabled: boolean;
  },
  priceMinor: number | null,
): boolean {
  if (!acc.enabled) return false;
  if (!priceMinor || priceMinor <= 0) return false;
  if (!acc.bankName.trim() || !acc.accountName.trim() || !acc.accountNumber.trim()) {
    return false;
  }
  if (acc.accountRail === "us_domestic") {
    return String(acc.routingNumber || "").replace(/\D/g, "").length >= 9;
  }
  if (acc.accountRail === "uk_domestic") {
    return String(acc.sortCode || "").replace(/\D/g, "").length >= 6;
  }
  return true;
}

export function formatBankAccountRow(row: typeof schema.bankAccounts.$inferSelect) {
  const currency = (row.currency || "NGN") as PaymentCurrency;
  const country = (row.country || CURRENCY_COUNTRY_MAP[currency] || "NG") as PaymentCountry;
  const accountRail = resolveBankAccountRail({
    country,
    accountRail: row.accountRail,
    accountType: row.accountType,
    bankName: row.bankName,
    routingNumber: row.routingNumber,
    sortCode: row.sortCode,
  });
  return {
    id: row.id,
    bankName: row.bankName,
    accountName: row.accountName,
    accountNumber: row.accountNumber,
    currency,
    country,
    accountRail,
    accountRailLabel: ACCOUNT_RAIL_LABELS[accountRail],
    routingNumber: row.routingNumber || "",
    sortCode: row.sortCode || "",
    accountType: row.accountType || ACCOUNT_RAIL_LABELS[accountRail],
    iban: row.iban || "",
    swiftBic: row.swiftBic || "",
    version: row.version,
    isDefault: Boolean(row.isDefault),
    enabled: Boolean(row.enabled),
    instructions: row.instructions || "",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function buildGuestWhatsAppMessage(params: {
  email: string;
  paymentReference: string;
  countryName: string;
  currency: PaymentCurrency;
  formattedAmount: string;
}): string {
  return [
    "Hello, I have made a bank transfer for The Balanced Life Devotional (2027 Online Access).",
    `Email: ${params.email}`,
    `Payment Reference: ${params.paymentReference}`,
    `Country: ${params.countryName}`,
    `Currency: ${params.currency}`,
    `Expected Amount: ${params.formattedAmount}`,
    "",
    "I am attaching my payment receipt below for verification and activation.",
  ].join("\n");
}

const PAYMENT_QUOTE_TTL_SECONDS = 24 * 60 * 60;

export type VerifiedOnlineAccessQuoteLocal = {
  v: 1;
  country: PaymentCountry;
  currency: PaymentCurrency;
  bankAccountId: number;
  amountMinor: number;
  iat: number;
  exp: number;
};

export type PaymentAmountDiscrepancyLocal = {
  hasDiscrepancy: boolean;
  kind:
    | "none"
    | "verified_prior_quote"
    | "unverified_manual_reconciliation"
    | "underpayment_claim";
  summary: string;
  expectedAmountKobo: number;
  claimedAmountKobo: number | null;
  currentConfiguredPriceKobo: number | null;
};

function resolvePaymentQuoteSecretLocal(): string {
  const env = getEnvConfig();
  const base =
    env.security.passwordResetHmacKey?.trim() ||
    env.adminMfaEncryptionKey?.trim() ||
    "";
  if (!base && env.isProduction) {
    throw new HttpError(500, "Payment quote signing key is not configured.");
  }
  return sha256Hex(`bl:payment-quote-v1:${base || "dev-payment-quote-secret"}`);
}

export function signOnlineAccessPaymentQuoteLocal(params: {
  country: PaymentCountry;
  currency: PaymentCurrency;
  bankAccountId: number;
  amountMinor: number;
  nowMs?: number;
  ttlSeconds?: number;
}): { quoteToken: string; quoteExpiresAt: string } {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(60, Math.min(7 * 24 * 3600, params.ttlSeconds ?? PAYMENT_QUOTE_TTL_SECONDS));
  const payload: VerifiedOnlineAccessQuoteLocal = {
    v: 1,
    country: params.country,
    currency: params.currency,
    bankAccountId: params.bankAccountId,
    amountMinor: params.amountMinor,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", resolvePaymentQuoteSecretLocal()).update(encoded).digest("hex");
  return {
    quoteToken: `blq1.${encoded}.${sig}`,
    quoteExpiresAt: new Date(payload.exp * 1000).toISOString(),
  };
}

export function verifyOnlineAccessPaymentQuoteLocal(
  rawToken: string | undefined,
  expectedCountry: PaymentCountry,
  expectedCurrency: PaymentCurrency,
  nowMs = Date.now(),
): VerifiedOnlineAccessQuoteLocal | null {
  const clean = String(rawToken || "").trim();
  if (!clean || clean.length > 1024) return null;
  const parts = clean.split(".");
  if (parts.length !== 3 || parts[0] !== "blq1") return null;
  const [, encoded, providedSig] = parts;
  if (!encoded || !/^[0-9a-f]{64}$/i.test(providedSig)) return null;
  const expectedSig = createHmac("sha256", resolvePaymentQuoteSecretLocal()).update(encoded).digest("hex");
  if (!safeEqualStrings(providedSig.toLowerCase(), expectedSig.toLowerCase())) {
    return null;
  }
  try {
    const decoded = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as Partial<VerifiedOnlineAccessQuoteLocal>;
    if (parsed.v !== 1) return null;
    if (parsed.country !== expectedCountry || parsed.currency !== expectedCurrency) return null;
    if (
      typeof parsed.bankAccountId !== "number" ||
      !Number.isInteger(parsed.bankAccountId) ||
      parsed.bankAccountId <= 0
    ) {
      return null;
    }
    if (
      typeof parsed.amountMinor !== "number" ||
      !Number.isInteger(parsed.amountMinor) ||
      parsed.amountMinor <= 0
    ) {
      return null;
    }
    if (typeof parsed.iat !== "number" || typeof parsed.exp !== "number") return null;
    const nowSec = Math.floor(nowMs / 1000);
    if (parsed.exp <= nowSec || parsed.iat > nowSec + 300) return null;
    return parsed as VerifiedOnlineAccessQuoteLocal;
  } catch {
    return null;
  }
}

export function mapCustomerStatus(rawStatus: string) {
  if (rawStatus === "verified" || rawStatus === "access_activated") {
    return { displayStatus: "verified" as const, statusLabel: "Payment Verified" };
  }
  if (rawStatus === "manual_reconciliation") {
    return {
      displayStatus: "manual_reconciliation" as const,
      statusLabel: "Manual Reconciliation Required",
    };
  }
  if (rawStatus === "clarification_requested") {
    return {
      displayStatus: "clarification_requested" as const,
      statusLabel: "Clarification Requested",
    };
  }
  if (rawStatus === "rejected") {
    return { displayStatus: "rejected" as const, statusLabel: "Payment Rejected" };
  }
  if (rawStatus === "refunded") {
    return { displayStatus: "refunded" as const, statusLabel: "Payment Refunded" };
  }
  if (rawStatus === "cancelled") {
    return { displayStatus: "cancelled" as const, statusLabel: "Cancelled" };
  }
  return {
    displayStatus: "awaiting_verification" as const,
    statusLabel: "Awaiting Verification",
  };
}

export function getDigitalPriceForCurrency(
  settings: ReturnType<typeof getAppSettings>,
  currency: PaymentCurrency,
): number | null {
  if (currency === "NGN") {
    return settings.digitalEditionPriceKobo > 0 ? settings.digitalEditionPriceKobo : 350000;
  }
  if (currency === "USD") {
    return settings.digitalPriceUsdCents && settings.digitalPriceUsdCents > 0
      ? settings.digitalPriceUsdCents
      : null;
  }
  return settings.digitalPriceGbpPence && settings.digitalPriceGbpPence > 0
    ? settings.digitalPriceGbpPence
    : null;
}

export function buildOnlineAccessPaymentConfigLocal(
  store: Store,
  user?: { id: number; email: string } | null,
) {
  const settings = getAppSettings(store);
  const envCfg = getEnvConfig();
  const eligible =
    settings.digitalEditionAvailability === "available" &&
    settings.bankTransferEnabled &&
    isBankTransferAllowedForUser(envCfg, user ?? null);

  const allAccounts = store.db
    .select()
    .from(schema.bankAccounts)
    .orderBy(desc(schema.bankAccounts.isDefault), schema.bankAccounts.id)
    .all()
    .map(formatBankAccountRow);

  const whatsappDigits = (settings.whatsappSupportNumber || "+2349055002143")
    .replace(/\D/g, "") || "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  const countries = (["NG", "US", "GB"] as PaymentCountry[]).map((country) => {
    const currency = COUNTRY_CURRENCY_MAP[country];
    const priceMinor = getDigitalPriceForCurrency(settings, currency);
    const matching = allAccounts.find(
      (a) => a.country === country && a.currency === currency && isBankAccountComplete(a, priceMinor),
    );
    const available = Boolean(eligible && matching && priceMinor && priceMinor > 0);
    const signed =
      available && matching && priceMinor
        ? signOnlineAccessPaymentQuoteLocal({
            country,
            currency,
            bankAccountId: matching.id,
            amountMinor: priceMinor,
          })
        : null;
    return {
      country,
      countryName: COUNTRY_NAME_MAP[country],
      currency,
      available,
      unavailableReason: available
        ? ""
        : `${COUNTRY_NAME_MAP[country]} (${currency}) bank transfer account is temporarily unavailable.`,
      priceMinor: priceMinor ?? null,
      formattedPrice: priceMinor && priceMinor > 0 ? formatCurrencyAmount(priceMinor, currency) : "",
      ...(signed ? { quoteToken: signed.quoteToken, quoteExpiresAt: signed.quoteExpiresAt } : {}),
      bankAccount:
        available && matching
          ? {
              id: matching.id,
              bankName: matching.bankName,
              accountName: matching.accountName,
              accountNumber: matching.accountNumber,
              accountRail: matching.accountRail,
              accountRailLabel: matching.accountRailLabel,
              routingNumber: matching.routingNumber,
              sortCode: matching.sortCode,
              accountType: matching.accountType,
              iban: matching.iban,
              swiftBic: matching.swiftBic,
              instructions: matching.instructions,
            }
          : null,
    };
  });

  const anyAvailable = countries.some((c) => c.available);
  return {
    enabled: Boolean(eligible && anyAvailable),
    defaultCountry: "NG" as const,
    durationMonths: settings.digitalAccessDurationMonths || 12,
    whatsappNumber: settings.whatsappSupportNumber || "+2349055002143",
    whatsappDisplay,
    whatsappDigits,
    countries,
  };
}

function formatGuestPaymentResponseLocal(params: {
  reused: boolean;
  payment: typeof schema.bankTransferPayments.$inferSelect;
  bankAccount: ReturnType<typeof formatBankAccountRow>;
  statusToken?: string;
  whatsappDigits: string;
  whatsappDisplay: string;
}) {
  const { payment, bankAccount, whatsappDigits, whatsappDisplay } = params;
  const currency = (payment.currency || bankAccount.currency || "NGN") as PaymentCurrency;
  const rawCountry = String(payment.paymentCountry || bankAccount.country || "").toUpperCase();
  const country = (
    rawCountry === "NG" || rawCountry === "US" || rawCountry === "GB"
      ? rawCountry
      : CURRENCY_COUNTRY_MAP[currency] || "NG"
  ) as PaymentCountry;
  const email = payment.customerEmail.trim().toLowerCase();
  const expectedAmountMinor = payment.expectedAmountKobo;
  const formattedAmount = formatCurrencyAmount(expectedAmountMinor, currency);
  const statusInfo = mapCustomerStatus(payment.status);
  const whatsappMessage = buildGuestWhatsAppMessage({
    email,
    paymentReference: payment.paymentReference,
    countryName: COUNTRY_NAME_MAP[country],
    currency,
    formattedAmount,
  });

  return {
    reused: params.reused,
    paymentId: payment.id,
    paymentReference: payment.paymentReference,
    status: statusInfo.displayStatus,
    statusLabel: statusInfo.statusLabel,
    rawStatus: payment.status,
    requiresManualReconciliation: statusInfo.displayStatus === "manual_reconciliation",
    ...(params.statusToken ? { statusToken: params.statusToken } : {}),
    email,
    country,
    countryName: COUNTRY_NAME_MAP[country],
    currency,
    expectedAmountMinor,
    formattedAmount,
    bankAccount: {
      id: bankAccount.id,
      bankName: bankAccount.bankName,
      accountName: bankAccount.accountName,
      accountNumber: bankAccount.accountNumber,
      accountType: bankAccount.accountType || bankAccount.accountRailLabel,
    },
    createdAt: payment.createdAt,
    verifiedAt: payment.verifiedAt ?? null,
    receiptNumber: payment.receiptNumber ?? null,
    clarificationMessage:
      statusInfo.displayStatus === "clarification_requested" ||
      statusInfo.displayStatus === "manual_reconciliation"
        ? payment.clarificationMessage || ""
        : "",
    rejectionReason:
      statusInfo.displayStatus === "rejected" ? payment.rejectionReason || "" : "",
    whatsappMessage,
    whatsappUrl: `https://wa.me/${whatsappDigits}?text=${encodeURIComponent(whatsappMessage)}`,
    whatsappDisplay,
  };
}

export function createGuestPaymentRequestLocal(
  store: Store,
  params: {
    email: string;
    country: PaymentCountry;
    customerName?: string;
    idempotencyKey?: string;
    quoteToken?: string;
    displayedBankAccountId?: number;
    displayedAmountMinor?: number;
    confirmAlreadyTransferred?: boolean;
    user?: { id: number; email: string } | null;
    ip?: string;
  },
) {
  const email = params.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Please enter a valid email address.");
  }
  const country = params.country;
  const currency = COUNTRY_CURRENCY_MAP[country];

  const envCfg = getEnvConfig();
  if (!isBankTransferAllowedForUser(envCfg, params.user ?? null)) {
    throw new HttpError(
      403,
      "Direct bank transfer checkout is currently restricted to authorized accounts.",
    );
  }

  const cleanIdem = (params.idempotencyKey || "").trim();
  if (cleanIdem && cleanIdem.length < 16) {
    throw new HttpError(400, "Invalid payment attempt idempotency key.");
  }
  const idemHash = cleanIdem ? sha256Hex(`guest-oa-req:${email}:${country}:${cleanIdem}`) : "";

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
  const ipHash = sha256Hex(`guest-pay-ip:${params.ip || "unknown"}`);
  const emailActorKey = `guest_payment_request:${sha256Hex(`guest-pay-email:${email}`)}`;

  const settings = getAppSettings(store);
  const whatsappDigits = (settings.whatsappSupportNumber || "+2349055002143")
    .replace(/\D/g, "") || "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  // 1. Exact idempotency key replay FIRST — always returns the ORIGINAL saved payment & bank account
  if (idemHash) {
    const byKey = store.db
      .select()
      .from(schema.bankTransferPayments)
      .where(eq(schema.bankTransferPayments.idempotencyKeyHash, idemHash))
      .get();
    if (byKey) {
      const savedAccountRow = store.db
        .select()
        .from(schema.bankAccounts)
        .where(eq(schema.bankAccounts.id, byKey.bankAccountId))
        .get();
      if (!savedAccountRow) {
        throw new HttpError(500, "Original receiving bank account record could not be loaded.");
      }
      const freshToken = randomTokenHex(24);
      store.db
        .update(schema.bankTransferPayments)
        .set({ statusTokenHash: sha256Hex(freshToken), updatedAt: nowIso })
        .where(eq(schema.bankTransferPayments.id, byKey.id))
        .run();
      return formatGuestPaymentResponseLocal({
        reused: true,
        payment: byKey,
        bankAccount: formatBankAccountRow(savedAccountRow),
        statusToken: freshToken,
        whatsappDigits,
        whatsappDisplay,
      });
    }
  }

  // 2. Abuse rate limits (per IP & per email)
  const ipRateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          like(schema.bankTransferRateEvents.actorKey, "guest_payment_request:%"),
          eq(schema.bankTransferRateEvents.ipHash, ipHash),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(ipRateCount) >= 15) {
    throw new HttpError(
      429,
      "Too many payment requests from this network. Please wait a few minutes and try again.",
    );
  }
  const emailRateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          eq(schema.bankTransferRateEvents.actorKey, emailActorKey),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(emailRateCount) >= 8) {
    throw new HttpError(
      429,
      "Too many payment requests for this email address. Please check your existing payment status or wait a few minutes.",
    );
  }

  // 3. Enforce availability & bank-transfer enablement consistently with /api/v1/config
  if (settings.digitalEditionAvailability !== "available" || !settings.bankTransferEnabled) {
    throw new HttpError(400, "Online Access bank transfer payments are currently paused.");
  }

  const priceMinor = getDigitalPriceForCurrency(settings, currency);
  if (!priceMinor || priceMinor <= 0) {
    throw new HttpError(
      400,
      `${COUNTRY_NAME_MAP[country]} (${currency}) pricing is currently unavailable.`,
    );
  }

  const accounts = store.db
    .select()
    .from(schema.bankAccounts)
    .where(and(eq(schema.bankAccounts.country, country), eq(schema.bankAccounts.currency, currency)))
    .orderBy(desc(schema.bankAccounts.isDefault), schema.bankAccounts.id)
    .all()
    .map(formatBankAccountRow);
  const matching = accounts.find((a) => isBankAccountComplete(a, priceMinor));
  if (!matching) {
    throw new HttpError(
      400,
      `${COUNTRY_NAME_MAP[country]} (${currency}) bank transfer account is currently unavailable.`,
    );
  }

  const currentFormattedAmount = formatCurrencyAmount(priceMinor, currency);

  // 4. Server-authoritative consistency check against signed quote & active pricing/account.
  //    NEVER trust client-supplied displayedAmountMinor or displayedBankAccountId as authoritative.
  const hasDisplayedAccount =
    typeof params.displayedBankAccountId === "number" &&
    Number.isInteger(params.displayedBankAccountId) &&
    params.displayedBankAccountId > 0;
  const hasDisplayedAmount =
    typeof params.displayedAmountMinor === "number" &&
    Number.isInteger(params.displayedAmountMinor) &&
    params.displayedAmountMinor > 0;

  const rawQuoteToken = (params.quoteToken || "").trim();
  const verifiedQuote = rawQuoteToken
    ? verifyOnlineAccessPaymentQuoteLocal(rawQuoteToken, country, currency)
    : null;

  const quoteDiffersFromCurrent = Boolean(
    verifiedQuote &&
      (verifiedQuote.bankAccountId !== matching.id ||
        verifiedQuote.amountMinor !== priceMinor),
  );
  const clientDiffersFromCurrent =
    (hasDisplayedAccount && params.displayedBankAccountId !== matching.id) ||
    (hasDisplayedAmount && params.displayedAmountMinor !== priceMinor);
  const clientContradictsQuote = Boolean(
    verifiedQuote &&
      ((hasDisplayedAccount && params.displayedBankAccountId !== verifiedQuote.bankAccountId) ||
        (hasDisplayedAmount && params.displayedAmountMinor !== verifiedQuote.amountMinor)),
  );
  const hasInvalidQuoteToken = Boolean(rawQuoteToken && !verifiedQuote);
  const needsPriorTermsCheck =
    quoteDiffersFromCurrent ||
    clientDiffersFromCurrent ||
    clientContradictsQuote ||
    (Boolean(params.confirmAlreadyTransferred) && hasInvalidQuoteToken);

  let resolvedAccount = matching;
  let resolvedAmountMinor = priceMinor;
  let submittedAmountMinor = priceMinor;
  let initialStatus = "submitted";
  let reconciliationNote = "";
  let auditEventType = "guest_payment_requested";
  let isVerifiedPriorQuote = false;
  let isManualReconciliation = false;

  if (needsPriorTermsCheck) {
    const verifiedQuoteAccountRow =
      verifiedQuote && !clientContradictsQuote
        ? store.db
            .select()
            .from(schema.bankAccounts)
            .where(
              and(
                eq(schema.bankAccounts.id, verifiedQuote.bankAccountId),
                eq(schema.bankAccounts.country, country),
                eq(schema.bankAccounts.currency, currency),
              ),
            )
            .get() ?? null
        : null;

    const quoteAuthoritative = Boolean(
      verifiedQuote && !clientContradictsQuote && verifiedQuoteAccountRow,
    );

    if (!params.confirmAlreadyTransferred) {
      const latestQuote = signOnlineAccessPaymentQuoteLocal({
        country,
        currency,
        bankAccountId: matching.id,
        amountMinor: priceMinor,
      });
      throw new HttpError(
        409,
        "Payment details were updated after you opened this page. If you have not transferred yet, use the updated details shown. If you already transferred using the earlier details, confirm below so our team can reconcile your payment.",
        {
          code: "PAYMENT_DETAILS_CHANGED",
          quoteVerified: quoteAuthoritative,
          previousAccountValid: quoteAuthoritative,
          latest: {
            country,
            currency,
            priceMinor,
            formattedAmount: currentFormattedAmount,
            quoteToken: latestQuote.quoteToken,
            quoteExpiresAt: latestQuote.quoteExpiresAt,
            bankAccount: {
              id: matching.id,
              bankName: matching.bankName,
              accountName: matching.accountName,
              accountNumber: matching.accountNumber,
              accountType: matching.accountType || matching.accountRailLabel,
            },
          },
        },
      );
    }

    if (quoteAuthoritative && verifiedQuote && verifiedQuoteAccountRow) {
      // Legitimate historical payment verified against an authentic, unexpired server-signed quote.
      resolvedAccount = formatBankAccountRow(verifiedQuoteAccountRow);
      resolvedAmountMinor = verifiedQuote.amountMinor;
      submittedAmountMinor = verifiedQuote.amountMinor;
      initialStatus = "submitted";
      isVerifiedPriorQuote = true;
      auditEventType = "guest_payment_requested_prior_terms_verified_quote";
      const quotedFormattedAmount = formatCurrencyAmount(resolvedAmountMinor, currency);
      reconciliationNote = `[VERIFIED_QUOTE_PRIOR_TERMS] Customer confirmed transfer using authentic server-signed quote (${quotedFormattedAmount} to ${resolvedAccount.bankName} ${resolvedAccount.accountNumber} [#${resolvedAccount.id}], issued ${new Date(verifiedQuote.iat * 1000).toISOString()}; current active config is ${currentFormattedAmount} / acct #${matching.id}).`;
    } else {
      // Unverifiable historical payment: NEVER accept untrusted client amount/account as authoritative.
      // Route to separate 'manual_reconciliation' state where normal access activation is blocked.
      resolvedAccount = matching;
      resolvedAmountMinor = priceMinor;
      const claimedAmount =
        hasDisplayedAmount &&
        params.displayedAmountMinor! > 0 &&
        params.displayedAmountMinor! <= 100_000_000_00
          ? params.displayedAmountMinor!
          : priceMinor;
      submittedAmountMinor = claimedAmount;
      initialStatus = "manual_reconciliation";
      isManualReconciliation = true;
      auditEventType = "guest_payment_manual_reconciliation_required";
      const claimedFormatted = formatCurrencyAmount(claimedAmount, currency);
      const claimedAcctText = hasDisplayedAccount
        ? ` to claimed bank account #${params.displayedBankAccountId}`
        : "";
      reconciliationNote = `[UNVERIFIED_PRIOR_TERMS] Unverifiable historical payment claim (claimed ${claimedFormatted}${claimedAcctText}; authoritative current price is ${currentFormattedAmount} to ${matching.bankName} ${matching.accountNumber} [#${matching.id}]; server quote missing, expired, or invalid). Normal access activation is blocked — manual finance reconciliation required.`;
    }
  }

  const resolvedFormattedAmount = formatCurrencyAmount(resolvedAmountMinor, currency);

  const outcome = store.sqlite.transaction(() => {
    if (idemHash) {
      const byKey = store.db
        .select()
        .from(schema.bankTransferPayments)
        .where(eq(schema.bankTransferPayments.idempotencyKeyHash, idemHash))
        .get();
      if (byKey) {
        const savedAcc = store.db
          .select()
          .from(schema.bankAccounts)
          .where(eq(schema.bankAccounts.id, byKey.bankAccountId))
          .get();
        const freshToken = randomTokenHex(24);
        store.db
          .update(schema.bankTransferPayments)
          .set({ statusTokenHash: sha256Hex(freshToken), updatedAt: nowIso })
          .where(eq(schema.bankTransferPayments.id, byKey.id))
          .run();
        return {
          reused: true,
          payment: byKey,
          bankAccount: savedAcc ? formatBankAccountRow(savedAcc) : resolvedAccount,
          statusToken: freshToken,
        };
      }
    }

    // Create a new persistent payment request (NEVER deduplicate across different callers by email+country)
    const paymentReference = `BLT-DIG-${dateCompact}-${randomBytes(3).toString("hex").toUpperCase()}`;
    const statusToken = randomTokenHex(24);
    const fallbackName =
      (params.customerName || "").trim() ||
      email
        .split("@")[0]
        .replace(/[._-]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase())
        .slice(0, 80) ||
      "Reader";

    const created = store.db
      .insert(schema.bankTransferPayments)
      .values({
        paymentReference,
        orderKind: "digital_edition",
        paymentCountry: country,
        paymentChannel: "online_access_guest",
        bankAccountId: resolvedAccount.id,
        customerName: fallbackName,
        customerEmail: email,
        expectedAmountKobo: resolvedAmountMinor,
        currency,
        submittedAmountKobo: submittedAmountMinor,
        status: initialStatus,
        customerNote: reconciliationNote,
        submittedAt: nowIso,
        submissionCount: 1,
        statusTokenHash: sha256Hex(statusToken),
        idempotencyKeyHash: idemHash,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .returning()
      .get();

    store.db
      .insert(schema.bankTransferRateEvents)
      .values({
        actorKey: emailActorKey,
        ipHash,
        createdAt: nowIso,
      })
      .run();

    store.db
      .insert(schema.bankTransferAuditEvents)
      .values({
        paymentId: created.id,
        actorType: "reader",
        actorLabel: email,
        eventType: auditEventType,
        fromStatus: "",
        toStatus: initialStatus,
        detail: reconciliationNote
          ? `${reconciliationNote} Ref ${paymentReference}`
          : `Guest Online Access payment request created (${country}/${currency}, ${resolvedFormattedAmount}, ${paymentReference})`,
        createdAt: nowIso,
      })
      .run();

    const notifTitle = isManualReconciliation
      ? "Manual reconciliation required — unverified payment terms"
      : isVerifiedPriorQuote
        ? "New payment awaiting verification (prior quote)"
        : "New payment awaiting verification";
    const notifBody = isManualReconciliation
      ? `Online Access (${COUNTRY_NAME_MAP[country]} · authoritative ${resolvedFormattedAmount}) request ${paymentReference} claimed unverifiable historical terms. Normal activation is blocked.`
      : `Online Access (${COUNTRY_NAME_MAP[country]} · ${resolvedFormattedAmount}) request ${paymentReference} is awaiting bank verification.${isVerifiedPriorQuote ? ` [Verified prior quote; current price ${currentFormattedAmount}]` : ""}`;

    store.db
      .insert(schema.adminNotifications)
      .values({
        requiredPermission: "payments.read",
        category: "payment_request",
        title: notifTitle,
        body: notifBody,
        actionUrl: `/payments?ref=${encodeURIComponent(paymentReference)}`,
        entityType: "bank_transfer_payment",
        entityId: String(created.id),
        createdAt: nowIso,
      })
      .run();

    // Transactionally enqueue durable admin push jobs inside the exact same SQLite transaction
    // as payment creation so payment + notification + push jobs are atomically consistent.
    enqueueAdminPaymentRequestPushJobsLocal(store, {
      paymentId: created.id,
      paymentReference,
      country,
      currency,
      requiresManualReconciliation: isManualReconciliation,
    });

    store.db
      .update(schema.bankTransferPayments)
      .set({ adminPushEnqueuedAt: nowIso })
      .where(eq(schema.bankTransferPayments.id, created.id))
      .run();

    return { reused: false, payment: created, bankAccount: resolvedAccount, statusToken };
  })();

  return formatGuestPaymentResponseLocal({
    reused: outcome.reused,
    payment: outcome.payment,
    bankAccount: outcome.bankAccount,
    statusToken: outcome.statusToken,
    whatsappDigits,
    whatsappDisplay,
  });
}

export function lookupGuestPaymentStatusLocal(
  store: Store,
  params: {
    paymentReference: string;
    statusToken?: string;
    user?: { id: number; email: string } | null;
    ip?: string;
  },
) {
  const refClean = params.paymentReference.trim().toUpperCase();
  const tokenClean = (params.statusToken || "").trim();
  const authedEmail = (params.user?.email || "").trim().toLowerCase();

  if (refClean.length < 6) {
    throw new HttpError(400, "A valid payment reference is required.");
  }
  if (!tokenClean && !authedEmail) {
    throw new HttpError(
      403,
      "A secure status token or verified email recovery code is required to check payment status.",
      { code: "STATUS_VERIFICATION_REQUIRED" },
    );
  }

  const ipHash = sha256Hex(`guest-status-ip:${params.ip || "unknown"}`);
  const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
  const statusRateKey = `guest_status_lookup:${sha256Hex(refClean)}`;
  const rateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          like(schema.bankTransferRateEvents.actorKey, "guest_status_lookup:%"),
          eq(schema.bankTransferRateEvents.ipHash, ipHash),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(rateCount) >= 30) {
    throw new HttpError(429, "Too many status lookup attempts. Please wait a few minutes.");
  }

  const row = store.db
    .select()
    .from(schema.bankTransferPayments)
    .where(
      and(
        sql`upper(${schema.bankTransferPayments.paymentReference}) = ${refClean}`,
        eq(schema.bankTransferPayments.orderKind, "digital_edition"),
      ),
    )
    .get();
  if (!row) {
    store.db
      .insert(schema.bankTransferRateEvents)
      .values({ actorKey: statusRateKey, ipHash, createdAt: new Date().toISOString() })
      .run();
    throw new HttpError(404, "No matching payment request was found for those details.");
  }

  const rowEmail = row.customerEmail.trim().toLowerCase();
  const tokenMatch = Boolean(
    tokenClean &&
      row.statusTokenHash &&
      safeEqualStrings(row.statusTokenHash, sha256Hex(tokenClean)),
  );
  const authedOwnerMatch = Boolean(authedEmail && rowEmail && authedEmail === rowEmail);
  if (!tokenMatch && !authedOwnerMatch) {
    store.db
      .insert(schema.bankTransferRateEvents)
      .values({ actorKey: statusRateKey, ipHash, createdAt: new Date().toISOString() })
      .run();
    throw new HttpError(404, "No matching payment request was found for those details.");
  }

  const account = store.db
    .select()
    .from(schema.bankAccounts)
    .where(eq(schema.bankAccounts.id, row.bankAccountId))
    .get();
  if (!account) {
    throw new HttpError(500, "Original receiving bank account record could not be loaded.");
  }
  const settings = getAppSettings(store);
  const whatsappDigits = (settings.whatsappSupportNumber || "+2349055002143")
    .replace(/\D/g, "") || "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  return formatGuestPaymentResponseLocal({
    reused: false,
    payment: row,
    bankAccount: formatBankAccountRow(account),
    whatsappDigits,
    whatsappDisplay,
  });
}

export async function requestGuestPaymentStatusRecoveryLocal(
  store: Store,
  emailService: EmailService,
  params: {
    email: string;
    paymentReference?: string;
    ip?: string;
    appOrigin?: string;
  },
) {
  const email = params.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  const refClean = (params.paymentReference || "").trim().toUpperCase();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 3600_000).toISOString();
  const ipHash = sha256Hex(`guest-status-rec-ip:${params.ip || "unknown"}`);
  const emailActorKey = `guest_status_recovery:${sha256Hex(email)}`;

  const ipRateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          like(schema.bankTransferRateEvents.actorKey, "guest_status_recovery:%"),
          eq(schema.bankTransferRateEvents.ipHash, ipHash),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(ipRateCount) >= 15) {
    throw new HttpError(429, "Too many verification code requests. Please wait a few minutes.");
  }
  const emailRateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          eq(schema.bankTransferRateEvents.actorKey, emailActorKey),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(emailRateCount) >= 5) {
    throw new HttpError(
      429,
      "Too many verification codes requested for this email. Please wait a few minutes.",
    );
  }

  store.db
    .insert(schema.bankTransferRateEvents)
    .values({ actorKey: emailActorKey, ipHash, createdAt: nowIso })
    .run();

  const neutral = {
    ok: true,
    expiresInSeconds: 600,
    message:
      "If a matching payment request exists for that email address, we have sent a 6-digit verification code.",
  };

  const payment = refClean
    ? store.db
        .select()
        .from(schema.bankTransferPayments)
        .where(
          and(
            eq(schema.bankTransferPayments.orderKind, "digital_edition"),
            sql`lower(${schema.bankTransferPayments.customerEmail}) = ${email}`,
            sql`upper(${schema.bankTransferPayments.paymentReference}) = ${refClean}`,
          ),
        )
        .orderBy(desc(schema.bankTransferPayments.id))
        .get()
    : store.db
        .select()
        .from(schema.bankTransferPayments)
        .where(
          and(
            eq(schema.bankTransferPayments.orderKind, "digital_edition"),
            sql`lower(${schema.bankTransferPayments.customerEmail}) = ${email}`,
          ),
        )
        .orderBy(desc(schema.bankTransferPayments.id))
        .get();

  if (!payment) {
    return neutral;
  }

  const code = String(randomInt(100000, 1000000));
  const salt = randomTokenHex(16);
  const codeHash = sha256Hex(`${salt}:${code}`);
  const expiresAt = new Date(nowMs + 10 * 60_000).toISOString();

  const challengeId = store.sqlite.transaction(() => {
    store.db
      .update(schema.guestPaymentStatusRecoveries)
      .set({ status: "invalidated" })
      .where(
        and(
          sql`lower(${schema.guestPaymentStatusRecoveries.email}) = ${email}`,
          eq(schema.guestPaymentStatusRecoveries.status, "active"),
        ),
      )
      .run();

    const inserted = store.db
      .insert(schema.guestPaymentStatusRecoveries)
      .values({
        paymentId: payment.id,
        email,
        codeHash,
        salt,
        attemptCount: 0,
        maxAttempts: 5,
        status: "active",
        ipHash,
        expiresAt,
        createdAt: nowIso,
      })
      .returning({ id: schema.guestPaymentStatusRecoveries.id })
      .get();
    return inserted.id;
  })();

  const rendered = renderEmailTemplate("password_reset_code", {
    recipientName: payment.customerName || "Reader",
    code,
    expiresMinutes: 10,
    audience: "reader",
    appBaseUrl: params.appOrigin || "http://localhost:5173",
  });
  const subject = `Your payment status verification code: ${code}`;

  try {
    if (emailService.configured) {
      const delivery = await emailService.sendEmail({
        to: email,
        subject,
        html: rendered.html,
        text: `Your verification code to check payment status (${payment.paymentReference}) is: ${code}\n\nThis code expires in 10 minutes. If you did not request this, you can safely ignore this email.`,
        templateId: "password_reset_code",
        category: "transactional",
        idempotencyKey: `guest-payment-status-code:${challengeId}`,
      });
      if (!delivery.delivered) {
        store.db
          .update(schema.guestPaymentStatusRecoveries)
          .set({ status: "invalidated" })
          .where(eq(schema.guestPaymentStatusRecoveries.id, challengeId))
          .run();
      }
    }
  } catch {
    store.db
      .update(schema.guestPaymentStatusRecoveries)
      .set({ status: "invalidated" })
      .where(eq(schema.guestPaymentStatusRecoveries.id, challengeId))
      .run();
  }

  return neutral;
}

export function verifyGuestPaymentStatusRecoveryLocal(
  store: Store,
  params: {
    email: string;
    code: string;
    ip?: string;
  },
) {
  const email = params.email.trim().toLowerCase();
  const cleanCode = params.code.replace(/\D/g, "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  if (cleanCode.length !== 6) {
    throw new HttpError(400, "Enter the 6-digit verification code sent to your email.");
  }

  const nowIso = new Date().toISOString();
  const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
  const ipHash = sha256Hex(`guest-status-ver-ip:${params.ip || "unknown"}`);
  const verifyRateKey = `guest_status_verify:${sha256Hex(email)}`;

  const ipRateCount =
    store.db
      .select({ cnt: sql<number>`count(*)` })
      .from(schema.bankTransferRateEvents)
      .where(
        and(
          like(schema.bankTransferRateEvents.actorKey, "guest_status_verify:%"),
          eq(schema.bankTransferRateEvents.ipHash, ipHash),
          gt(schema.bankTransferRateEvents.createdAt, oneHourAgo),
        ),
      )
      .get()?.cnt ?? 0;
  if (Number(ipRateCount) >= 15) {
    throw new HttpError(429, "Too many verification attempts. Please wait a few minutes.");
  }

  const outcome = store.sqlite.transaction(() => {
    const ch = store.db
      .select()
      .from(schema.guestPaymentStatusRecoveries)
      .where(
        and(
          sql`lower(${schema.guestPaymentStatusRecoveries.email}) = ${email}`,
          eq(schema.guestPaymentStatusRecoveries.status, "active"),
        ),
      )
      .orderBy(desc(schema.guestPaymentStatusRecoveries.id))
      .get();

    if (!ch) {
      store.db
        .insert(schema.bankTransferRateEvents)
        .values({ actorKey: verifyRateKey, ipHash, createdAt: nowIso })
        .run();
      return { ok: false as const, status: 400, message: "Invalid or expired verification code." };
    }

    if (ch.expiresAt <= nowIso) {
      store.db
        .update(schema.guestPaymentStatusRecoveries)
        .set({ status: "expired" })
        .where(eq(schema.guestPaymentStatusRecoveries.id, ch.id))
        .run();
      return {
        ok: false as const,
        status: 400,
        message: "Verification code has expired. Please request a new code.",
      };
    }

    const actualHash = sha256Hex(`${ch.salt}:${cleanCode}`);
    if (!safeEqualStrings(ch.codeHash, actualHash)) {
      const nextAttempts = (ch.attemptCount || 0) + 1;
      const locked = nextAttempts >= (ch.maxAttempts || 5);
      store.db
        .update(schema.guestPaymentStatusRecoveries)
        .set({
          attemptCount: nextAttempts,
          status: locked ? "locked" : "active",
        })
        .where(eq(schema.guestPaymentStatusRecoveries.id, ch.id))
        .run();
      store.db
        .insert(schema.bankTransferRateEvents)
        .values({ actorKey: verifyRateKey, ipHash, createdAt: nowIso })
        .run();
      return {
        ok: false as const,
        status: 400,
        message: locked
          ? "Too many incorrect attempts. Please request a new verification code."
          : "Invalid verification code.",
      };
    }

    store.db
      .update(schema.guestPaymentStatusRecoveries)
      .set({ status: "used", usedAt: nowIso })
      .where(eq(schema.guestPaymentStatusRecoveries.id, ch.id))
      .run();

    const payment = store.db
      .select()
      .from(schema.bankTransferPayments)
      .where(eq(schema.bankTransferPayments.id, ch.paymentId))
      .get();
    if (!payment) {
      return { ok: false as const, status: 404, message: "Payment request not found." };
    }
    const bankAccRow = store.db
      .select()
      .from(schema.bankAccounts)
      .where(eq(schema.bankAccounts.id, payment.bankAccountId))
      .get();
    if (!bankAccRow) {
      return { ok: false as const, status: 500, message: "Receiving bank account record not found." };
    }

    const freshToken = randomTokenHex(24);
    store.db
      .update(schema.bankTransferPayments)
      .set({ statusTokenHash: sha256Hex(freshToken), updatedAt: nowIso })
      .where(eq(schema.bankTransferPayments.id, payment.id))
      .run();

    return {
      ok: true as const,
      payment,
      bankAccount: formatBankAccountRow(bankAccRow),
      statusToken: freshToken,
    };
  })();

  if (!outcome.ok) {
    throw new HttpError(outcome.status, outcome.message);
  }

  const settings = getAppSettings(store);
  const whatsappDigits = (settings.whatsappSupportNumber || "+2349055002143")
    .replace(/\D/g, "") || "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  return formatGuestPaymentResponseLocal({
    reused: false,
    payment: outcome.payment,
    bankAccount: outcome.bankAccount,
    statusToken: outcome.statusToken,
    whatsappDigits,
    whatsappDisplay,
  });
}

export function computePaymentAmountDiscrepancyLocal(params: {
  orderKind: string;
  status: string;
  currency: PaymentCurrency;
  expectedAmountKobo: number;
  submittedAmountKobo: number | null;
  customerNote: string;
  currentConfiguredPriceKobo: number | null;
}): PaymentAmountDiscrepancyLocal | null {
  const {
    orderKind,
    status,
    currency,
    expectedAmountKobo,
    submittedAmountKobo,
    customerNote,
    currentConfiguredPriceKobo,
  } = params;
  const activeReview = [
    "submitted",
    "under_verification",
    "clarification_requested",
    "manual_reconciliation",
    "partial_payment",
    "overpayment_review",
  ].includes(status);

  if (status === "manual_reconciliation" || customerNote.includes("[UNVERIFIED_PRIOR_TERMS]")) {
    const claimedStr =
      submittedAmountKobo && submittedAmountKobo > 0
        ? formatCurrencyAmount(submittedAmountKobo, currency)
        : "unspecified amount";
    const expectedStr = formatCurrencyAmount(expectedAmountKobo, currency);
    return {
      hasDiscrepancy: true,
      kind: "unverified_manual_reconciliation",
      summary: `Unverifiable historical payment terms — customer claimed ${claimedStr} vs authoritative price ${expectedStr}. Normal access activation is blocked; manual reconciliation required.`,
      expectedAmountKobo,
      claimedAmountKobo: submittedAmountKobo,
      currentConfiguredPriceKobo,
    };
  }

  if (
    orderKind === "digital_edition" &&
    (customerNote.includes("[VERIFIED_QUOTE_PRIOR_TERMS]") ||
      (activeReview &&
        currentConfiguredPriceKobo !== null &&
        currentConfiguredPriceKobo > 0 &&
        expectedAmountKobo !== currentConfiguredPriceKobo))
  ) {
    const expectedStr = formatCurrencyAmount(expectedAmountKobo, currency);
    const currentStr =
      currentConfiguredPriceKobo && currentConfiguredPriceKobo > 0
        ? formatCurrencyAmount(currentConfiguredPriceKobo, currency)
        : expectedStr;
    return {
      hasDiscrepancy: true,
      kind: "verified_prior_quote",
      summary: `Verified prior server quote (${expectedStr}) differs from current configured price (${currentStr}). Confirm cleared funds match ${expectedStr} before activating.`,
      expectedAmountKobo,
      claimedAmountKobo: submittedAmountKobo,
      currentConfiguredPriceKobo,
    };
  }

  if (
    activeReview &&
    submittedAmountKobo !== null &&
    submittedAmountKobo > 0 &&
    submittedAmountKobo < expectedAmountKobo
  ) {
    return {
      hasDiscrepancy: true,
      kind: "underpayment_claim",
      summary: `Customer-submitted amount (${formatCurrencyAmount(submittedAmountKobo, currency)}) is less than expected payable amount (${formatCurrencyAmount(expectedAmountKobo, currency)}).`,
      expectedAmountKobo,
      claimedAmountKobo: submittedAmountKobo,
      currentConfiguredPriceKobo,
    };
  }

  return null;
}

export function formatBankTransferForAdmin(
  row: typeof schema.bankTransferPayments.$inferSelect,
  account?: typeof schema.bankAccounts.$inferSelect | null,
  settings?: ReturnType<typeof getAppSettings> | null,
) {
  const currency = (row.currency || "NGN") as PaymentCurrency;
  const currentConfiguredPriceKobo =
    settings && row.orderKind === "digital_edition"
      ? getDigitalPriceForCurrency(settings, currency)
      : null;
  const amountDiscrepancy = computePaymentAmountDiscrepancyLocal({
    orderKind: row.orderKind,
    status: row.status,
    currency,
    expectedAmountKobo: row.expectedAmountKobo,
    submittedAmountKobo: row.submittedAmountKobo ?? null,
    customerNote: row.customerNote || "",
    currentConfiguredPriceKobo,
  });

  return {
    id: row.id,
    paymentReference: row.paymentReference,
    orderKind: row.orderKind,
    paymentCountry: row.paymentCountry,
    paymentChannel: row.paymentChannel,
    userId: row.userId,
    digitalPurchaseId: row.digitalPurchaseId,
    printedOrderId: row.printedOrderId,
    bulkOrderId: row.bulkOrderId,
    bankAccountId: row.bankAccountId,
    customerName: row.customerName,
    customerEmail: row.customerEmail,
    expectedAmountKobo: row.expectedAmountKobo,
    currency: row.currency,
    submittedAmountKobo: row.submittedAmountKobo,
    verifiedAmountKobo: row.verifiedAmountKobo,
    status: row.status,
    currentConfiguredPriceKobo,
    amountDiscrepancy,
    senderName: row.senderName,
    senderBank: row.senderBank,
    transactionReference: row.transactionReference,
    confirmedBankTxRef: row.confirmedBankTxRef,
    transferDate: row.transferDate,
    customerNote: row.customerNote,
    submittedAt: row.submittedAt,
    submissionCount: row.submissionCount,
    hasReceipt: Boolean(row.hasReceipt),
    receiptFileName: row.receiptFileName,
    receiptMimeType: row.receiptMimeType,
    receiptSizeBytes: row.receiptSizeBytes,
    receiptUploadedAt: row.receiptUploadedAt,
    receiptPrunedAt: row.receiptPrunedAt,
    fundsReceivedConfirmed: Boolean(row.fundsReceivedConfirmed),
    verifiedByAdminId: row.verifiedByAdminId,
    verifiedAt: row.verifiedAt,
    activatedAt: row.activatedAt,
    receiptNumber: row.receiptNumber,
    overpaymentHandlingNote: row.overpaymentHandlingNote,
    adminNotes: row.adminNotes,
    clarificationMessage: row.clarificationMessage,
    rejectionReason: row.rejectionReason,
    refundedAt: row.refundedAt,
    refundReason: row.refundReason,
    refundTransferConfirmed: Boolean(row.refundTransferConfirmed),
    refundReference: row.refundReference,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    bankAccount: account ? formatBankAccountRow(account) : null,
  };
}

export function listAdminBankTransfersLocal(
  store: Store,
  filters: {
    status?: string;
    currency?: string;
    country?: string;
    search?: string;
    email?: string;
  } = {},
) {
  const settings = getAppSettings(store);
  const accounts = store.db.select().from(schema.bankAccounts).all();
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const allRows = store.db
    .select()
    .from(schema.bankTransferPayments)
    .orderBy(desc(schema.bankTransferPayments.id))
    .all();

  const counts = {
    pendingReview: allRows.filter((r) =>
      [
        "submitted",
        "under_verification",
        "partial_payment",
        "overpayment_review",
        "clarification_requested",
        "manual_reconciliation",
      ].includes(r.status),
    ).length,
    manualReconciliation: allRows.filter((r) => r.status === "manual_reconciliation").length,
    awaitingClarification: allRows.filter((r) => r.status === "clarification_requested").length,
    verifiedTotal: allRows.filter((r) => ["verified", "access_activated"].includes(r.status)).length,
    rejectedTotal: allRows.filter((r) => r.status === "rejected").length,
    refundedTotal: allRows.filter((r) => r.status === "refunded").length,
  };

  let filtered = allRows;
  if (filters.status && filters.status !== "all") {
    if (filters.status === "pending_review") {
      filtered = filtered.filter((r) =>
        [
          "submitted",
          "under_verification",
          "partial_payment",
          "overpayment_review",
          "clarification_requested",
          "manual_reconciliation",
        ].includes(r.status),
      );
    } else {
      filtered = filtered.filter((r) => r.status === filters.status);
    }
  }
  if (filters.currency) {
    filtered = filtered.filter((r) => r.currency === filters.currency!.toUpperCase());
  }
  if (filters.country) {
    filtered = filtered.filter((r) => r.paymentCountry === filters.country!.toUpperCase());
  }
  if (filters.email) {
    const em = filters.email.trim().toLowerCase();
    filtered = filtered.filter((r) => r.customerEmail.toLowerCase().includes(em));
  }
  if (filters.search) {
    const q = filters.search.trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.paymentReference.toLowerCase().includes(q) ||
        r.customerEmail.toLowerCase().includes(q) ||
        r.customerName.toLowerCase().includes(q) ||
        r.confirmedBankTxRef.toLowerCase().includes(q) ||
        (r.receiptNumber || "").toLowerCase().includes(q),
    );
  }

  return {
    items: filtered.slice(0, 200).map((r) => ({
      ...formatBankTransferForAdmin(r, accountMap.get(r.bankAccountId) ?? null, settings),
      flags: { duplicateTxRef: false, duplicateReceipt: false },
    })),
    counts,
    storage: { usedBytes: 0, limitBytes: 150 * 1024 * 1024, percentUsed: 0 },
  };
}

export async function verifyAndActivateBankTransferLocal(
  store: Store,
  params: {
    paymentId: number;
    admin: PublicAdmin;
    fundsReceivedConfirmed: boolean;
    receivingBankAccountId: number;
    verifiedAmountKobo: number;
    verifiedCurrency: string;
    confirmedBankTxRef: string;
    overpaymentApproved?: boolean;
    overpaymentHandlingNote?: string;
    adminNotes?: string;
  },
) {
  if (!params.fundsReceivedConfirmed) {
    throw new HttpError(400, "Administrator must confirm that funds have actually cleared in the bank account.");
  }
  const confirmedRef = params.confirmedBankTxRef.trim();
  const normalizedRef = normalizeTxRef(confirmedRef);
  if (normalizedRef.length < 4) {
    throw new HttpError(400, "Enter the verified bank transaction reference (at least 4 characters).");
  }

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const precomputedPasswordHash = await hashPassword(randomTokenHex(32));

  const settled = store.sqlite.transaction(() => {
    const payment = store.db
      .select()
      .from(schema.bankTransferPayments)
      .where(eq(schema.bankTransferPayments.id, params.paymentId))
      .get();
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");

    if (payment.status === "verified" || payment.status === "access_activated") {
      return { replayed: true, payment, entitlement: null, isRenewal: false, accountCreated: false, setupCode: null as string | null };
    }

    if (payment.status === "manual_reconciliation") {
      throw new HttpError(
        409,
        "This payment requires manual reconciliation because its claimed historical amount or bank account could not be verified against a server-issued quote. Normal access activation is blocked.",
        { code: "MANUAL_RECONCILIATION_REQUIRED" },
      );
    }

    if (
      !["submitted", "under_verification", "clarification_requested", "partial_payment", "overpayment_review"].includes(
        payment.status,
      )
    ) {
      throw new HttpError(409, `Payment with status '${payment.status}' is not eligible for verification.`);
    }

    if (params.receivingBankAccountId !== payment.bankAccountId) {
      throw new HttpError(400, "Confirmed receiving bank account does not match this payment's destination bank account.");
    }
    if (params.verifiedCurrency.toUpperCase() !== payment.currency) {
      throw new HttpError(400, `Confirmed currency must match ${payment.currency}.`);
    }
    if (params.verifiedAmountKobo < payment.expectedAmountKobo) {
      throw new HttpError(400, "Verified amount is less than the expected amount.");
    }
    if (
      params.verifiedAmountKobo > payment.expectedAmountKobo &&
      (!params.overpaymentApproved || (params.overpaymentHandlingNote || "").trim().length < 5)
    ) {
      throw new HttpError(400, "Overpayments require explicit overpaymentApproved=true and a handling note.");
    }

    const existingAlloc = store.db
      .select()
      .from(schema.bankTransactionAllocations)
      .where(
        and(
          eq(schema.bankTransactionAllocations.bankAccountId, payment.bankAccountId),
          eq(schema.bankTransactionAllocations.normalizedBankTxRef, normalizedRef),
        ),
      )
      .get();
    if (existingAlloc && existingAlloc.paymentId !== payment.id) {
      throw new HttpError(
        409,
        `Bank transaction reference '${confirmedRef}' is already permanently allocated to payment #${existingAlloc.paymentId}.`,
      );
    }

    store.db
      .insert(schema.bankTransactionAllocations)
      .values({
        bankAccountId: payment.bankAccountId,
        normalizedBankTxRef: normalizedRef,
        rawBankTxRef: confirmedRef,
        paymentId: payment.id,
        verifiedAmountKobo: params.verifiedAmountKobo,
        currency: payment.currency,
        status: "allocated",
        allocatedByAdminId: params.admin.id,
        allocatedAt: nowIso,
        updatedAt: nowIso,
      })
      .run();

    const receiptNumber =
      payment.receiptNumber || `BLR-${dateCompact}-${String(payment.id).padStart(6, "0")}`;

    let resolvedUserId = payment.userId;
    let resolvedPurchaseId = payment.digitalPurchaseId;
    let accountCreated = false;
    let isRenewal = false;
    let setupCode: string | null = null;
    let entitlement: typeof schema.digitalEntitlements.$inferSelect | null = null;

    if (payment.orderKind === "digital_edition") {
      const email = payment.customerEmail.trim().toLowerCase();
      if (!resolvedUserId) {
        const existingUser = store.db
          .select()
          .from(schema.users)
          .where(and(sql`lower(${schema.users.email}) = ${email}`, eq(schema.users.role, "reader")))
          .get();
        if (existingUser) {
          resolvedUserId = existingUser.id;
        } else {
          accountCreated = true;
          const fallbackName =
            payment.customerName.trim() ||
            email.split("@")[0].replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) ||
            "Reader";
          const createdUser = store.db
            .insert(schema.users)
            .values({
              name: fallbackName,
              email,
              passwordHash: precomputedPasswordHash,
              role: "reader",
              status: "active",
              ageGroup: "18_25",
              guardianConsentConfirmed: true,
              createdAt: nowIso,
              updatedAt: nowIso,
            })
            .returning()
            .get();
          resolvedUserId = createdUser.id;
          store.db
            .insert(schema.notificationPreferences)
            .values({ userId: resolvedUserId, updatedAt: nowIso })
            .onConflictDoNothing()
            .run();

          setupCode = String(randomInt(100000, 1000000));
          const challengeSalt = randomTokenHex(16);
          const envCfg = getEnvConfig();
          const codeHmac = createHmac("sha256", envCfg.adminMfaEncryptionKey || "balanced-life-local-reset-secret")
            .update(`reader:${email}:${challengeSalt}:${setupCode}`)
            .digest("hex");
          store.db
            .insert(schema.passwordResetCodes)
            .values({
              actorType: "reader",
              userId: resolvedUserId,
              email,
              codeHmac,
              challengeSalt,
              attemptCount: 0,
              maxAttempts: 5,
              status: "active",
              requestIp: "admin-payment-verification",
              expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
              createdAt: nowIso,
            })
            .run();
        }
      }

      const durationMonths = 12;
      const existingEnt = store.db
        .select()
        .from(schema.digitalEntitlements)
        .where(
          and(
            eq(schema.digitalEntitlements.userId, resolvedUserId),
            eq(schema.digitalEntitlements.editionYear, 2027),
            eq(schema.digitalEntitlements.status, "active"),
          ),
        )
        .get();
      const win = computeDigitalTermWindow(
        nowIso,
        existingEnt
          ? {
              status: existingEnt.status,
              startsAt: existingEnt.startsAt,
              expiresAt: existingEnt.expiresAt,
            }
          : null,
        durationMonths,
      );
      isRenewal = win.isRenewal;
      const entitlementStartsAt = win.startsAt;
      const entitlementExpiresAt = win.expiresAt;
      const periodStartsAt = win.periodStartAt;
      const periodEndsAt = win.periodEndAt;

      if (!resolvedPurchaseId) {
        const createdPurchase = store.db
          .insert(schema.digitalPurchases)
          .values({
            userId: resolvedUserId,
            productCode: "digital_2027",
            productName: "The Balanced Life Devotional — 2027 Digital Edition (12-Month Online Access)",
            amountKobo: params.verifiedAmountKobo,
            currency: payment.currency,
            paymentCountry: payment.paymentCountry,
            paymentMethod: "bank_transfer",
            reference: payment.paymentReference,
            transferReference: confirmedRef,
            status: "succeeded",
            durationMonths,
            isRenewal,
            periodStartAt: periodStartsAt,
            periodEndAt: periodEndsAt,
            adminNotes: params.adminNotes || "",
            verifiedByAdminId: params.admin.id,
            verifiedAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
          .returning()
          .get();
        resolvedPurchaseId = createdPurchase.id;
      } else {
        store.db
          .update(schema.digitalPurchases)
          .set({
            status: "succeeded",
            transferReference: confirmedRef,
            verifiedByAdminId: params.admin.id,
            verifiedAt: nowIso,
            isRenewal,
            periodStartAt: periodStartsAt,
            periodEndAt: periodEndsAt,
            updatedAt: nowIso,
          })
          .where(eq(schema.digitalPurchases.id, resolvedPurchaseId))
          .run();
      }

      if (isRenewal && existingEnt) {
        entitlement = store.db
          .update(schema.digitalEntitlements)
          .set({
            expiresAt: entitlementExpiresAt,
            purchaseId: resolvedPurchaseId,
            status: "active",
            renewalCount: existingEnt.renewalCount + 1,
            updatedAt: nowIso,
          })
          .where(eq(schema.digitalEntitlements.id, existingEnt.id))
          .returning()
          .get();
      } else if (existingEnt) {
        entitlement = store.db
          .update(schema.digitalEntitlements)
          .set({
            purchaseId: resolvedPurchaseId,
            accessType: "paid",
            status: "active",
            startsAt: entitlementStartsAt,
            expiresAt: entitlementExpiresAt,
            durationMonths,
            grantedByAdminId: params.admin.id,
            grantReason: params.adminNotes || `Verified bank transfer ${receiptNumber}`,
            grantedAt: nowIso,
            revokedAt: null,
            revokeReason: "",
            updatedAt: nowIso,
          })
          .where(eq(schema.digitalEntitlements.id, existingEnt.id))
          .returning()
          .get();
      } else {
        const anyExisting = store.db
          .select()
          .from(schema.digitalEntitlements)
          .where(
            and(
              eq(schema.digitalEntitlements.userId, resolvedUserId),
              eq(schema.digitalEntitlements.editionYear, 2027),
            ),
          )
          .get();
        if (anyExisting) {
          entitlement = store.db
            .update(schema.digitalEntitlements)
            .set({
              purchaseId: resolvedPurchaseId,
              accessType: "paid",
              status: "active",
              startsAt: entitlementStartsAt,
              expiresAt: entitlementExpiresAt,
              durationMonths,
              grantedByAdminId: params.admin.id,
              grantReason: params.adminNotes || `Verified bank transfer ${receiptNumber}`,
              grantedAt: nowIso,
              revokedAt: null,
              revokeReason: "",
              updatedAt: nowIso,
            })
            .where(eq(schema.digitalEntitlements.id, anyExisting.id))
            .returning()
            .get();
        } else {
          entitlement = store.db
            .insert(schema.digitalEntitlements)
            .values({
              userId: resolvedUserId,
              purchaseId: resolvedPurchaseId,
              editionYear: 2027,
              accessType: "paid",
              accessScope: "edition_2027",
              status: "active",
              startsAt: entitlementStartsAt,
              expiresAt: entitlementExpiresAt,
              durationMonths,
              renewalCount: 0,
              grantedByAdminId: params.admin.id,
              grantReason: params.adminNotes || `Verified bank transfer ${receiptNumber}`,
              grantedAt: nowIso,
              updatedAt: nowIso,
            })
            .returning()
            .get();
        }
      }

      if (entitlement) {
        store.db
          .insert(schema.digitalEntitlementPeriods)
          .values({
            userId: resolvedUserId,
            entitlementId: entitlement.id,
            purchaseId: resolvedPurchaseId,
            bankTransferPaymentId: payment.id,
            editionYear: 2027,
            periodStartsAt,
            periodEndsAt,
            durationMonths,
            status: "active",
            createdAt: nowIso,
          })
          .run();
      }
    }

    const updatedPayment = store.db
      .update(schema.bankTransferPayments)
      .set({
        status: "access_activated",
        userId: resolvedUserId ?? payment.userId,
        digitalPurchaseId: resolvedPurchaseId ?? payment.digitalPurchaseId,
        verifiedAmountKobo: params.verifiedAmountKobo,
        confirmedBankTxRef: confirmedRef,
        normalizedConfirmedBankTxRef: normalizedRef,
        fundsReceivedConfirmed: true,
        verifiedByAdminId: params.admin.id,
        verifiedAt: nowIso,
        activatedAt: nowIso,
        receiptNumber,
        overpaymentHandlingNote: params.overpaymentHandlingNote || "",
        adminNotes: params.adminNotes || payment.adminNotes,
        updatedAt: nowIso,
      })
      .where(eq(schema.bankTransferPayments.id, payment.id))
      .returning()
      .get();

    store.db
      .insert(schema.bankTransferAuditEvents)
      .values({
        paymentId: payment.id,
        actorType: "admin",
        actorId: params.admin.id,
        actorLabel: params.admin.email,
        eventType: "verified",
        fromStatus: payment.status,
        toStatus: "access_activated",
        detail: `Verified ${params.verifiedAmountKobo} ${payment.currency} (tx ${confirmedRef}), receipt ${receiptNumber}`,
        createdAt: nowIso,
      })
      .run();

    logAdminAudit(
      store,
      params.admin,
      `Verified bank transfer ${payment.paymentReference} (${receiptNumber}) and activated access`,
      "bank_transfer_payment",
      payment.id,
      nowIso,
    );

    return {
      replayed: false,
      payment: updatedPayment,
      entitlement,
      isRenewal,
      accountCreated,
      setupCode,
    };
  })();

  let emailStatus: "queued" | "skipped_replay" | "failed" = settled.replayed ? "skipped_replay" : "queued";
  if (!settled.replayed && settled.payment.customerEmail && settled.entitlement) {
    try {
      const currency = (settled.payment.currency || "NGN") as PaymentCurrency;
      const fmtAmount = formatCurrencyAmount(
        settled.payment.verifiedAmountKobo || settled.payment.expectedAmountKobo,
        currency,
      );
      enqueueEmail(store, {
        templateId: settled.isRenewal ? "online_access_renewed" : "online_access_confirmed",
        category: "transactional",
        recipientEmail: settled.payment.customerEmail,
        recipientName: settled.payment.customerName || "Reader",
        userId: settled.payment.userId ?? null,
        createdByAdminId: params.admin.id,
        dedupeKey: `btp-verify-email:${settled.payment.id}:${settled.isRenewal ? "renew" : "new"}`,
        payload: {
          recipientName: settled.payment.customerName || "Reader",
          accessTypeLabel: "Paid (Direct Bank Transfer)",
          amountLabel: fmtAmount,
          startsAt: settled.entitlement.startsAt || nowIso,
          expiresAt: settled.entitlement.expiresAt || nowIso,
          reference: settled.payment.receiptNumber || settled.payment.paymentReference,
          appBaseUrl: getEnvConfig().appOrigin,
        },
      });
      emailStatus = "queued";
    } catch {
      emailStatus = "failed";
    }
  }

  return {
    replayed: settled.replayed,
    accountCreated: settled.accountCreated,
    isRenewal: settled.isRenewal,
    emailStatus,
    payment: formatBankTransferForAdmin(settled.payment),
    entitlement: settled.entitlement,
  };
}

export function reviewBankTransferActionLocal(
  store: Store,
  params: {
    paymentId: number;
    admin: PublicAdmin;
    action: "under_verification" | "request_clarification" | "reject" | "refund";
    message?: string;
    adminNotes?: string;
    refundTransferConfirmed?: boolean;
    refundReference?: string;
  },
) {
  const nowIso = new Date().toISOString();
  return store.sqlite.transaction(() => {
    const payment = store.db
      .select()
      .from(schema.bankTransferPayments)
      .where(eq(schema.bankTransferPayments.id, params.paymentId))
      .get();
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");

    let nextStatus: string;
    if (params.action === "under_verification") {
      if (payment.status === "manual_reconciliation") {
        throw new HttpError(
          409,
          "Payments in manual_reconciliation cannot be moved to normal verification. Review the discrepancy, request clarification, or reject.",
          { code: "MANUAL_RECONCILIATION_REQUIRED" },
        );
      }
      if (["verified", "access_activated", "refunded", "cancelled"].includes(payment.status)) {
        throw new HttpError(409, "Cannot move a finalized payment back to under_verification.");
      }
      nextStatus = "under_verification";
    } else if (params.action === "request_clarification") {
      if (["verified", "access_activated", "refunded", "cancelled"].includes(payment.status)) {
        throw new HttpError(409, "Cannot request clarification on a finalized payment.");
      }
      nextStatus =
        payment.status === "manual_reconciliation"
          ? "manual_reconciliation"
          : "clarification_requested";
    } else if (params.action === "reject") {
      if (["verified", "access_activated", "refunded"].includes(payment.status)) {
        throw new HttpError(409, "Use refund instead of reject for a verified payment.");
      }
      nextStatus = "rejected";
    } else {
      if (!["verified", "access_activated", "overpayment_review", "partial_payment"].includes(payment.status)) {
        throw new HttpError(409, "Only verified payments can be refunded.");
      }
      if (!params.refundTransferConfirmed || (params.refundReference || "").trim().length < 3) {
        throw new HttpError(400, "Refund requires refundTransferConfirmed=true and refundReference.");
      }
      nextStatus = "refunded";
    }

    const updated = store.db
      .update(schema.bankTransferPayments)
      .set({
        status: nextStatus,
        clarificationMessage:
          params.action === "request_clarification"
            ? params.message || "Please resend your payment receipt on WhatsApp."
            : payment.clarificationMessage,
        rejectionReason:
          params.action === "reject"
            ? params.message || "Transfer could not be confirmed in bank account."
            : payment.rejectionReason,
        refundedAt: params.action === "refund" ? nowIso : payment.refundedAt,
        refundReason: params.action === "refund" ? params.message || "Administrator refund" : payment.refundReason,
        refundTransferConfirmed: params.action === "refund" ? true : payment.refundTransferConfirmed,
        refundReference: params.action === "refund" ? (params.refundReference || "").trim() : payment.refundReference,
        adminNotes: params.adminNotes ?? payment.adminNotes,
        updatedAt: nowIso,
      })
      .where(eq(schema.bankTransferPayments.id, payment.id))
      .returning()
      .get();

    if (params.action === "reject" && payment.digitalPurchaseId) {
      store.db
        .update(schema.digitalPurchases)
        .set({ status: "failed", updatedAt: nowIso })
        .where(eq(schema.digitalPurchases.id, payment.digitalPurchaseId))
        .run();
    }

    if (params.action === "refund") {
      store.db
        .update(schema.bankTransactionAllocations)
        .set({ status: "refunded", updatedAt: nowIso })
        .where(eq(schema.bankTransactionAllocations.paymentId, payment.id))
        .run();
    }

    store.db
      .insert(schema.bankTransferAuditEvents)
      .values({
        paymentId: payment.id,
        actorType: "admin",
        actorId: params.admin.id,
        actorLabel: params.admin.email,
        eventType: params.action,
        fromStatus: payment.status,
        toStatus: nextStatus,
        detail: params.message || nextStatus,
        createdAt: nowIso,
      })
      .run();

    logAdminAudit(
      store,
      params.admin,
      `Payment ${payment.paymentReference} ${params.action}: ${params.message || nextStatus}`,
      "bank_transfer_payment",
      payment.id,
      nowIso,
    );

    return { payment: formatBankTransferForAdmin(updated) };
  })();
}

export async function manualVerifyAndActivateLocal(
  store: Store,
  params: {
    admin: PublicAdmin;
    customerEmail: string;
    customerName?: string;
    paymentCountry: PaymentCountry;
    currency: PaymentCurrency;
    amountMinor: number;
    transactionReference: string;
    paymentDate: string;
    bankAccountId?: number;
    adminNotes?: string;
    idempotencyKey?: string;
  },
) {
  const email = params.customerEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Valid customer email is required.");
  }
  if (COUNTRY_CURRENCY_MAP[params.paymentCountry] !== params.currency) {
    throw new HttpError(400, "Currency must match payment country.");
  }
  const account = params.bankAccountId
    ? store.db.select().from(schema.bankAccounts).where(eq(schema.bankAccounts.id, params.bankAccountId)).get()
    : store.db
        .select()
        .from(schema.bankAccounts)
        .where(and(eq(schema.bankAccounts.country, params.paymentCountry), eq(schema.bankAccounts.currency, params.currency)))
        .orderBy(desc(schema.bankAccounts.enabled), desc(schema.bankAccounts.isDefault), schema.bankAccounts.id)
        .get();
  if (!account) throw new HttpError(400, "No configured bank account found for that country/currency.");

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const ref = params.idempotencyKey
    ? `BLT-WA-${sha256Hex(`manual:${params.idempotencyKey}`).slice(0, 12).toUpperCase()}`
    : `BLT-WA-${dateCompact}-${randomBytes(3).toString("hex").toUpperCase()}`;

  const existingByRef = store.db
    .select()
    .from(schema.bankTransferPayments)
    .where(eq(schema.bankTransferPayments.paymentReference, ref))
    .get();
  if (existingByRef && ["verified", "access_activated"].includes(existingByRef.status)) {
    return {
      replayed: true,
      accountCreated: false,
      isRenewal: false,
      payment: formatBankTransferForAdmin(existingByRef, account),
      emailStatus: "skipped_replay" as const,
    };
  }

  const created = store.db
    .insert(schema.bankTransferPayments)
    .values({
      paymentReference: ref,
      orderKind: "digital_edition",
      paymentCountry: params.paymentCountry,
      paymentChannel: "whatsapp_manual",
      bankAccountId: account.id,
      customerName: (params.customerName || "").trim() || email.split("@")[0] || "Reader",
      customerEmail: email,
      expectedAmountKobo: params.amountMinor,
      currency: params.currency,
      submittedAmountKobo: params.amountMinor,
      transferDate: params.paymentDate,
      status: "submitted",
      submittedAt: nowIso,
      submissionCount: 1,
      adminNotes: params.adminNotes || "",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning()
    .get();

  return await verifyAndActivateBankTransferLocal(store, {
    paymentId: created.id,
    admin: params.admin,
    fundsReceivedConfirmed: true,
    receivingBankAccountId: account.id,
    verifiedAmountKobo: params.amountMinor,
    verifiedCurrency: params.currency,
    confirmedBankTxRef: params.transactionReference,
    adminNotes: params.adminNotes,
  });
}
