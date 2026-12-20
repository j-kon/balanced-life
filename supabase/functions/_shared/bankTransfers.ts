import { createHash } from "node:crypto";
import type postgres from "postgres";
import { isBankTransferAllowedForUser, type EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { HttpError, type PublicAdmin } from "./http.ts";
import { addCalendarMonths, computeEntitlementWindow } from "./access.ts";
import {
  generateSixDigitCode,
  hashPassword,
  hmacHex,
  newToken,
  safeEqualStrings,
  tokenHash,
} from "./crypto.ts";
import {
  enqueueEmail,
  renderEmailTemplate,
  requirePasswordResetHmacKey,
  sendViaProvider,
} from "./email.ts";
import { getAppSettings, type AppSettings } from "./settings.ts";
import { enqueueAdminPaymentRequestPushJobs } from "./notifications.ts";
import { logStructuredError } from "./telemetry.ts";

export type PaymentCountry = "NG" | "US" | "GB";
export type PaymentCurrency = "NGN" | "USD" | "GBP";
export type BankAccountRail = "ng_local" | "domiciliary" | "us_domestic" | "uk_domestic";

export const ACCOUNT_RAIL_LABELS: Record<BankAccountRail, string> = {
  ng_local: "Nigerian Local Bank Account",
  domiciliary: "Foreign-Currency Domiciliary Account",
  us_domestic: "US Domestic Bank Account",
  uk_domestic: "UK Domestic Bank Account",
};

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

export function resolveBankAccountRail(account: {
  country: PaymentCountry;
  accountRail?: string;
  accountType?: string;
  bankName?: string;
  routingNumber?: string;
  sortCode?: string;
}): BankAccountRail {
  const raw = String(account.accountRail || "").trim().toLowerCase();
  if (
    raw === "ng_local" ||
    raw === "domiciliary" ||
    raw === "us_domestic" ||
    raw === "uk_domestic"
  ) {
    return raw;
  }
  if (account.country === "NG") return "ng_local";
  const bankLower = String(account.bankName || "").toLowerCase();
  const typeLower = String(account.accountType || "").toLowerCase();
  if (account.country === "US") {
    if (String(account.routingNumber || "").trim()) return "us_domestic";
    if (typeLower.includes("domiciliary") || bankLower.includes("access bank")) {
      return "domiciliary";
    }
    return "us_domestic";
  }
  if (String(account.sortCode || "").trim()) return "uk_domestic";
  if (typeLower.includes("domiciliary") || bankLower.includes("access bank")) {
    return "domiciliary";
  }
  return "uk_domestic";
}

export function formatCurrencyAmount(
  minorUnits: number,
  currency: PaymentCurrency | string,
): string {
  const code = String(currency || "NGN").toUpperCase();
  const major = Number(minorUnits || 0) / 100;
  if (code === "USD") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  if (code === "GBP") {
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

export function normalizeWhatsappDigits(raw: string): string {
  return String(raw || "").replace(/\D/g, "");
}

export function getDigitalPriceForCurrency(
  settings: AppSettings,
  currency: PaymentCurrency,
): number | null {
  if (currency === "NGN") {
    return settings.digitalEditionPriceKobo > 0 ? settings.digitalEditionPriceKobo : null;
  }
  if (currency === "USD") {
    return settings.digitalPriceUsdCents && settings.digitalPriceUsdCents > 0
      ? settings.digitalPriceUsdCents
      : null;
  }
  if (currency === "GBP") {
    return settings.digitalPriceGbpPence && settings.digitalPriceGbpPence > 0
      ? settings.digitalPriceGbpPence
      : null;
  }
  return null;
}

export function isBankAccountCompleteForCustomer(
  account: {
    country: PaymentCountry;
    currency: PaymentCurrency;
    bankName: string;
    accountName: string;
    accountNumber: string;
    accountRail?: string;
    accountType?: string;
    routingNumber?: string;
    sortCode?: string;
  },
  priceMinor: number | null,
): { complete: boolean; missingFields: string[]; accountRail: BankAccountRail } {
  const accountRail = resolveBankAccountRail(account);
  const missingFields: string[] = [];
  if (!account.bankName.trim()) missingFields.push("Bank name");
  if (!account.accountName.trim()) missingFields.push("Account name");
  if (!account.accountNumber.trim()) missingFields.push("Account number");
  if (accountRail === "us_domestic" && !String(account.routingNumber || "").trim()) {
    missingFields.push("US routing number (ABA)");
  }
  if (accountRail === "uk_domestic" && !String(account.sortCode || "").trim()) {
    missingFields.push("UK sort code");
  }
  if (!priceMinor || priceMinor <= 0) {
    missingFields.push(`${account.currency} price`);
  }
  return { complete: missingFields.length === 0, missingFields, accountRail };
}

const PAYMENT_QUOTE_TTL_SECONDS = 24 * 60 * 60;

export type VerifiedOnlineAccessQuote = {
  v: 1;
  country: PaymentCountry;
  currency: PaymentCurrency;
  bankAccountId: number;
  amountMinor: number;
  iat: number;
  exp: number;
};

export type PaymentAmountDiscrepancy = {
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

function resolvePaymentQuoteSecret(config: EdgeEnvConfig): string {
  const base =
    config.security.passwordResetHmacKey?.trim() ||
    config.adminMfaEncryptionKey?.trim() ||
    "";
  if (!base && config.isProduction) {
    throw new HttpError(500, "Payment quote signing key is not configured.");
  }
  return sha256Hex(`bl:payment-quote-v1:${base || "dev-payment-quote-secret"}`);
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return encodeBytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(input: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const standard = input.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bytes = decodeBase64ToBytes(standard);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function signOnlineAccessPaymentQuote(
  config: EdgeEnvConfig,
  params: {
    country: PaymentCountry;
    currency: PaymentCurrency;
    bankAccountId: number;
    amountMinor: number;
    nowMs?: number;
    ttlSeconds?: number;
  },
): { quoteToken: string; quoteExpiresAt: string } {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttl = Math.max(60, Math.min(7 * 24 * 3600, params.ttlSeconds ?? PAYMENT_QUOTE_TTL_SECONDS));
  const payload: VerifiedOnlineAccessQuote = {
    v: 1,
    country: params.country,
    currency: params.currency,
    bankAccountId: params.bankAccountId,
    amountMinor: params.amountMinor,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encoded = toBase64Url(JSON.stringify(payload));
  const sig = hmacHex("sha256", resolvePaymentQuoteSecret(config), encoded);
  return {
    quoteToken: `blq1.${encoded}.${sig}`,
    quoteExpiresAt: new Date(payload.exp * 1000).toISOString(),
  };
}

export function verifyOnlineAccessPaymentQuote(
  config: EdgeEnvConfig,
  rawToken: string | undefined,
  expectedCountry: PaymentCountry,
  expectedCurrency: PaymentCurrency,
  nowMs = Date.now(),
): VerifiedOnlineAccessQuote | null {
  const clean = String(rawToken || "").trim();
  if (!clean || clean.length > 1024) return null;
  const parts = clean.split(".");
  if (parts.length !== 3 || parts[0] !== "blq1") return null;
  const [, encoded, providedSig] = parts;
  if (!encoded || !/^[0-9a-f]{64}$/i.test(providedSig)) return null;
  const expectedSig = hmacHex("sha256", resolvePaymentQuoteSecret(config), encoded);
  if (!safeEqualStrings(providedSig.toLowerCase(), expectedSig.toLowerCase())) {
    return null;
  }
  const decoded = fromBase64Url(encoded);
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded) as Partial<VerifiedOnlineAccessQuote>;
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
    return parsed as VerifiedOnlineAccessQuote;
  } catch {
    return null;
  }
}

export function buildOnlineAccessPaymentConfig(
  settings: AppSettings,
  accountRows: Array<Record<string, unknown>>,
  config?: EdgeEnvConfig,
) {
  const formatted = accountRows.map(formatBankAccount);
  const countryOrder: PaymentCountry[] = ["NG", "US", "GB"];
  const countries: Array<{
    country: PaymentCountry;
    countryName: string;
    currency: PaymentCurrency;
    available: boolean;
    unavailableReason: string;
    priceMinor: number | null;
    formattedPrice: string;
    quoteToken?: string;
    quoteExpiresAt?: string;
    bankAccount: {
      id: number;
      bankName: string;
      accountName: string;
      accountNumber: string;
      accountRail: BankAccountRail;
      accountRailLabel: string;
      routingNumber: string;
      sortCode: string;
      accountType: string;
      iban: string;
      swiftBic: string;
      instructions: string;
    } | null;
  }> = [];

  for (const country of countryOrder) {
    const currency = COUNTRY_CURRENCY_MAP[country];
    const countryName = COUNTRY_NAME_MAP[country];
    const priceMinor = getDigitalPriceForCurrency(settings, currency);
    const formattedPrice = priceMinor && priceMinor > 0 ? formatCurrencyAmount(priceMinor, currency) : "";

    const candidates = formatted
      .filter((a) => a.enabled && a.country === country && a.currency === currency)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.id - b.id);
    const chosen = priceMinor && priceMinor > 0
      ? candidates.find((a) => isBankAccountCompleteForCustomer(a, priceMinor).complete)
      : undefined;

    if (chosen && priceMinor && priceMinor > 0) {
      const signed = config
        ? signOnlineAccessPaymentQuote(config, {
            country,
            currency,
            bankAccountId: chosen.id,
            amountMinor: priceMinor,
          })
        : null;
      countries.push({
        country,
        countryName,
        currency,
        available: true,
        unavailableReason: "",
        priceMinor,
        formattedPrice,
        ...(signed ? { quoteToken: signed.quoteToken, quoteExpiresAt: signed.quoteExpiresAt } : {}),
        bankAccount: {
          id: chosen.id,
          bankName: chosen.bankName,
          accountName: chosen.accountName,
          accountNumber: chosen.accountNumber,
          accountRail: chosen.accountRail,
          accountRailLabel: chosen.accountRailLabel,
          routingNumber: chosen.routingNumber,
          sortCode: chosen.sortCode,
          accountType: chosen.accountType,
          iban: chosen.iban,
          swiftBic: chosen.swiftBic,
          instructions: chosen.instructions,
        },
      });
    } else {
      const reason = !priceMinor || priceMinor <= 0
        ? `${countryName} (${currency}) pricing is currently being configured. Please select another available country or message us on WhatsApp for assistance.`
        : `${countryName} (${currency}) bank transfer account is temporarily unavailable. Please select another available country or message us on WhatsApp for assistance.`;
      countries.push({
        country,
        countryName,
        currency,
        available: false,
        unavailableReason: reason,
        priceMinor: priceMinor && priceMinor > 0 ? priceMinor : null,
        formattedPrice,
        bankAccount: null,
      });
    }
  }

  const whatsappNumber = (settings.whatsappSupportNumber || "+2349055002143").trim();
  const whatsappDisplay = (settings.whatsappSupportDisplay || "0905 500 2143").trim();
  const whatsappDigits = normalizeWhatsappDigits(whatsappNumber) || "2349055002143";
  const hasAnyAvailable = countries.some((c) => c.available);

  return {
    enabled: Boolean(
      settings.digitalEditionAvailability === "available" &&
        settings.bankTransferEnabled &&
        hasAnyAvailable,
    ),
    defaultCountry: "NG" as PaymentCountry,
    durationMonths: settings.digitalAccessDurationMonths || 12,
    whatsappNumber,
    whatsappDisplay,
    whatsappDigits,
    countries,
  };
}

export type BankTransferOrderKind = "digital_edition" | "printed_order" | "bulk_order";

export type BankTransferStatus =
  | "awaiting_transfer"
  | "submitted"
  | "under_verification"
  | "clarification_requested"
  | "manual_reconciliation"
  | "verified"
  | "access_activated"
  | "partial_payment"
  | "overpayment_review"
  | "rejected"
  | "refunded"
  | "cancelled";

export type StatementMatchClassification =
  | "strong_match"
  | "possible_match"
  | "duplicate_transaction"
  | "amount_mismatch"
  | "unmatched";

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024; // 2 MB per receipt
const MAX_TOTAL_RECEIPT_STORAGE_BYTES = 150 * 1024 * 1024; // 150 MB safeguard within Supabase 500 MB free tier
const BULK_TOKEN_TTL_DAYS = 14;

export function normalizeTxReference(raw: string): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 80);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(input: string): number {
  return utf8Encoder.encode(input).byteLength;
}

export function decodeBase64ToBytes(rawBase64: string): Uint8Array {
  const clean = rawBase64
    .trim()
    .replace(/^data:[^;]+;base64,/, "")
    .replace(/\s+/g, "");
  if (!clean) {
    throw new HttpError(400, "Receipt file content is empty.");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new HttpError(400, "Receipt file contains invalid base64 data.");
  }
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new HttpError(400, "Receipt file contains invalid base64 data.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function validateReceiptUpload(input: {
  fileName: string;
  mimeType: string;
  contentBase64: string;
}): {
  fileName: string;
  mimeType: "image/png" | "image/jpeg" | "application/pdf";
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
} {
  const allowed: Array<"image/png" | "image/jpeg" | "application/pdf"> = [
    "image/png",
    "image/jpeg",
    "application/pdf",
  ];
  const mimeType = input.mimeType.trim().toLowerCase() as
    | "image/png"
    | "image/jpeg"
    | "application/pdf";
  if (!allowed.includes(mimeType)) {
    throw new HttpError(400, "Receipt must be a PNG, JPEG, or PDF file.");
  }

  const bytes = decodeBase64ToBytes(input.contentBase64);
  if (bytes.length === 0 || bytes.length > MAX_RECEIPT_BYTES) {
    throw new HttpError(400, "Receipt file must be between 1 byte and 2 MB.");
  }

  // Strict magic-byte verification (never trust Content-Type or file extension alone)
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  const isJpeg =
    bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPdf =
    bytes.length >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46;

  if (
    (mimeType === "image/png" && !isPng) ||
    (mimeType === "image/jpeg" && !isJpeg) ||
    (mimeType === "application/pdf" && !isPdf)
  ) {
    throw new HttpError(
      400,
      "Uploaded file contents do not match the declared PNG, JPEG, or PDF format.",
    );
  }

  const safeName = (input.fileName || "receipt")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);

  return {
    fileName: safeName,
    mimeType,
    sizeBytes: bytes.length,
    sha256: sha256Hex(bytes),
    contentBase64: encodeBytesToBase64(bytes),
  };
}

export async function issueBulkOrderAccessToken(
  sql: SqlClient,
  bulkOrderId: number,
  ttlDays = BULK_TOKEN_TTL_DAYS,
): Promise<{ token: string; expiresAt: string }> {
  const token = `BLK_${newToken(24)}`;
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlDays * 86400_000).toISOString();
  await sql`
    INSERT INTO public.bulk_order_access_tokens (token_hash, bulk_order_id, expires_at, created_at)
    VALUES (${tokenHash(token)}, ${bulkOrderId}, ${expiresAt}, ${nowIso})
  `;
  return { token, expiresAt };
}

type QueryRunner = SqlClient | postgres.TransactionSql;

export async function verifyBulkOrderAccess(
  tx: QueryRunner,
  bulk: Record<string, unknown>,
  userId: number | null,
  bulkOrderToken?: string,
): Promise<boolean> {
  if (userId && bulk.user_id && Number(bulk.user_id) === userId) {
    return true;
  }
  const cleanToken = String(bulkOrderToken || "").trim();
  if (!cleanToken) return false;
  const rows = await tx`
    SELECT 1 FROM public.bulk_order_access_tokens
    WHERE token_hash = ${tokenHash(cleanToken)}
      AND bulk_order_id = ${Number(bulk.id)}
      AND expires_at > ${new Date().toISOString()}
    LIMIT 1
  `;
  return rows.length > 0;
}

export function formatBankAccount(row: Record<string, unknown>) {
  const currency = String(row.currency || "NGN") as PaymentCurrency;
  const rawCountry = String(row.country || "").toUpperCase();
  const country = (
    rawCountry === "NG" || rawCountry === "US" || rawCountry === "GB"
      ? rawCountry
      : CURRENCY_COUNTRY_MAP[currency] || "NG"
  ) as PaymentCountry;
  const accountRail = resolveBankAccountRail({
    country,
    accountRail: String(row.account_rail || ""),
    accountType: String(row.account_type || ""),
    bankName: String(row.bank_name || ""),
    routingNumber: String(row.routing_number || ""),
    sortCode: String(row.sort_code || ""),
  });
  return {
    id: Number(row.id),
    country,
    countryName: COUNTRY_NAME_MAP[country],
    accountRail,
    accountRailLabel: ACCOUNT_RAIL_LABELS[accountRail],
    bankName: String(row.bank_name || ""),
    accountName: String(row.account_name || ""),
    accountNumber: String(row.account_number || ""),
    routingNumber: String(row.routing_number || ""),
    sortCode: String(row.sort_code || ""),
    accountType: String(row.account_type || ""),
    iban: String(row.iban || ""),
    swiftBic: String(row.swift_bic || ""),
    currency,
    version: Number(row.version || 1),
    replacesBankAccountId: row.replaces_bank_account_id ? Number(row.replaces_bank_account_id) : null,
    isDefault: Boolean(row.is_default),
    enabled: Boolean(row.enabled),
    instructions: String(row.instructions || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function computePaymentAmountDiscrepancy(params: {
  orderKind: string;
  status: string;
  currency: PaymentCurrency;
  expectedAmountKobo: number;
  submittedAmountKobo: number | null;
  customerNote: string;
  currentConfiguredPriceKobo: number | null;
}): PaymentAmountDiscrepancy | null {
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

export function formatBankTransferPayment(
  row: Record<string, unknown>,
  bankAccount?: Record<string, unknown> | null,
  settings?: AppSettings | null,
) {
  const currency = String(row.currency || "NGN") as PaymentCurrency;
  const rawCountry = String(row.payment_country || "").toUpperCase();
  const paymentCountry = (
    rawCountry === "NG" || rawCountry === "US" || rawCountry === "GB"
      ? rawCountry
      : CURRENCY_COUNTRY_MAP[currency] || "NG"
  ) as PaymentCountry;
  const orderKind = String(row.order_kind || "digital_edition") as BankTransferOrderKind;
  const expectedAmountKobo = Number(row.expected_amount_kobo || 0);
  const submittedAmountKobo =
    row.submitted_amount_kobo !== null && row.submitted_amount_kobo !== undefined
      ? Number(row.submitted_amount_kobo)
      : null;
  const status = String(row.status || "awaiting_transfer") as BankTransferStatus;
  const customerNote = String(row.customer_note || "");
  const currentConfiguredPriceKobo =
    settings && orderKind === "digital_edition"
      ? getDigitalPriceForCurrency(settings, currency)
      : null;
  const amountDiscrepancy = computePaymentAmountDiscrepancy({
    orderKind,
    status,
    currency,
    expectedAmountKobo,
    submittedAmountKobo,
    customerNote,
    currentConfiguredPriceKobo,
  });

  return {
    id: Number(row.id),
    paymentReference: String(row.payment_reference || ""),
    orderKind,
    paymentCountry,
    paymentChannel: String(row.payment_channel || "checkout") as "checkout" | "whatsapp_manual",
    userId: row.user_id ? Number(row.user_id) : null,
    digitalPurchaseId: row.digital_purchase_id ? Number(row.digital_purchase_id) : null,
    printedOrderId: row.printed_order_id ? Number(row.printed_order_id) : null,
    bulkOrderId: row.bulk_order_id ? Number(row.bulk_order_id) : null,
    bankAccountId: Number(row.bank_account_id),
    bankAccount: bankAccount ? formatBankAccount(bankAccount) : undefined,
    customerName: String(row.customer_name || ""),
    customerEmail: String(row.customer_email || ""),
    expectedAmountKobo,
    currency: String(row.currency || "NGN"),
    submittedAmountKobo,
    verifiedAmountKobo:
      row.verified_amount_kobo !== null && row.verified_amount_kobo !== undefined
        ? Number(row.verified_amount_kobo)
        : null,
    status,
    currentConfiguredPriceKobo,
    amountDiscrepancy,
    senderName: String(row.sender_name || ""),
    senderBank: String(row.sender_bank || ""),
    transactionReference: String(row.transaction_reference || ""),
    confirmedBankTxRef: String(row.confirmed_bank_tx_ref || ""),
    transferDate: row.transfer_date ? String(row.transfer_date) : null,
    customerNote,
    submittedAt: row.submitted_at ? String(row.submitted_at) : null,
    submissionCount: Number(row.submission_count || 0),
    hasReceipt: Boolean(row.has_receipt),
    receiptFileName: String(row.receipt_file_name || ""),
    receiptMimeType: String(row.receipt_mime_type || ""),
    receiptSizeBytes: Number(row.receipt_size_bytes || 0),
    receiptUploadedAt: row.receipt_uploaded_at ? String(row.receipt_uploaded_at) : null,
    receiptPrunedAt: row.receipt_pruned_at ? String(row.receipt_pruned_at) : null,
    fundsReceivedConfirmed: Boolean(row.funds_received_confirmed),
    verifiedByAdminId: row.verified_by_admin_id ? Number(row.verified_by_admin_id) : null,
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
    activatedAt: row.activated_at ? String(row.activated_at) : null,
    receiptNumber: row.receipt_number ? String(row.receipt_number) : null,
    overpaymentHandlingNote: String(row.overpayment_handling_note || ""),
    adminNotes: String(row.admin_notes || ""),
    clarificationMessage: String(row.clarification_message || ""),
    rejectionReason: String(row.rejection_reason || ""),
    refundedAt: row.refunded_at ? String(row.refunded_at) : null,
    refundReason: String(row.refund_reason || ""),
    refundTransferConfirmed: Boolean(row.refund_transfer_confirmed),
    refundReference: String(row.refund_reference || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

/**
 * Initiates a server-priced Direct Bank Transfer checkout.
 * - Enforces NGN-only until international pricing is approved.
 * - Enforces authenticated ownership or expiring order access token (never email-only).
 * - Prevents repeated initiation from creating conflicting payment requests for the same order.
 */
export async function initiateBankTransfer(
  sql: SqlClient,
  params: {
    orderKind: BankTransferOrderKind;
    userId: number | null;
    customerName: string;
    customerEmail: string;
    printedOrderId?: number;
    printedOrderToken?: string;
    bulkOrderId?: number;
    bulkOrderToken?: string;
    currency?: "NGN" | "USD" | "GBP";
  },
) {
  const settings = await getAppSettings(sql);
  if (!settings.bankTransferEnabled) {
    throw new HttpError(
      403,
      "Direct bank transfer checkout is not yet enabled. Please check back once bank details are confirmed.",
    );
  }

  const currency = params.currency || "NGN";
  if (currency !== "NGN") {
    throw new HttpError(
      400,
      "Only Naira (NGN) bank transfers are currently enabled until foreign-currency pricing is approved.",
    );
  }

  const [account] = await sql`
    SELECT * FROM public.bank_accounts
    WHERE currency = 'NGN' AND enabled = true
    ORDER BY is_default DESC, id ASC
    LIMIT 1
  `;
  if (!account) {
    throw new HttpError(
      403,
      "No active NGN bank account is enabled for direct bank transfer.",
    );
  }

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const prefix =
    params.orderKind === "digital_edition"
      ? "DIG"
      : params.orderKind === "printed_order"
        ? "PRT"
        : "BLK";
  const paymentReference = `BLT-${prefix}-${dateCompact}-${newToken(3).toUpperCase()}`;

  return await sql.begin(async (tx) => {
    let expectedAmountKobo = 0;
    let digitalPurchaseId: number | null = null;
    let printedOrderId: number | null = null;
    let bulkOrderId: number | null = null;
    let customerName = params.customerName.trim();
    let customerEmail = params.customerEmail.trim().toLowerCase();

    if (params.orderKind === "digital_edition") {
      if (!params.userId) {
        throw new HttpError(401, "Sign in to purchase 2027 digital reading access.");
      }

      // Serialize per-user digital initiation to prevent conflicting concurrent open requests
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-init-dig:${params.userId}`}))`;
      const existingOpen = await tx`
        SELECT * FROM public.bank_transfer_payments
        WHERE user_id = ${params.userId}
          AND order_kind = 'digital_edition'
          AND status IN ('awaiting_transfer', 'submitted', 'under_verification', 'clarification_requested', 'partial_payment', 'overpayment_review')
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `;
      if (existingOpen.length > 0) {
        const openRow = existingOpen[0];
        if (["awaiting_transfer", "clarification_requested"].includes(String(openRow.status))) {
          const [openAccount] = await tx`
            SELECT * FROM public.bank_accounts WHERE id = ${Number(openRow.bank_account_id)} LIMIT 1
          `;
          return {
            payment: formatBankTransferPayment(openRow, openAccount || account),
            reused: true,
          };
        }
        throw new HttpError(
          409,
          "You already have a digital bank transfer awaiting verification. Complete or await review of your existing request before starting another.",
        );
      }

      expectedAmountKobo = settings.digitalEditionPriceKobo || 350000;
      const durationMonths = settings.digitalAccessDurationMonths || 12;

      const [purchase] = await tx`
        INSERT INTO public.digital_purchases (
          user_id, product_code, product_name, amount_kobo, currency,
          payment_method, reference, status, duration_months, created_at, updated_at
        ) VALUES (
          ${params.userId}, 'digital_2027',
          'The Balanced Life Devotional — 2027 Digital Edition',
          ${expectedAmountKobo}, 'NGN',
          'bank_transfer', ${paymentReference}, 'pending', ${durationMonths}, ${nowIso}, ${nowIso}
        )
        RETURNING id
      `;
      digitalPurchaseId = Number(purchase.id);
    } else if (params.orderKind === "printed_order") {
      if (!params.printedOrderId) {
        throw new HttpError(400, "Printed order ID is required.");
      }
      const [order] = await tx`
        SELECT * FROM public.printed_orders WHERE id = ${params.printedOrderId} FOR UPDATE
      `;
      if (!order) throw new HttpError(404, "Printed order not found.");
      const isOwner = Boolean(params.userId && order.user_id && Number(order.user_id) === params.userId);
      const validToken = params.printedOrderToken
        ? (
            await tx`
              SELECT 1 FROM public.printed_order_access_tokens
              WHERE token_hash = ${tokenHash(params.printedOrderToken)}
                AND order_id = ${Number(order.id)}
                AND expires_at > ${nowIso}
              LIMIT 1
            `
          ).length > 0
        : false;
      if (!isOwner && !validToken) {
        throw new HttpError(403, "Order ownership or a valid order access token is required.");
      }
      if (String(order.currency || "NGN") !== "NGN") {
        throw new HttpError(400, "Only NGN printed orders are currently enabled for bank transfer.");
      }
      if (String(order.payment_status) === "paid") {
        throw new HttpError(409, "This printed order has already been paid.");
      }
      if (
        order.final_total_kobo === null ||
        !["customer_approved", "not_required"].includes(String(order.delivery_quote_status))
      ) {
        throw new HttpError(
          400,
          "Delivery quotation must be approved before initiating bank transfer.",
        );
      }

      // Reuse existing awaiting_transfer payment or block conflicting open payment
      const existingOpen = await tx`
        SELECT * FROM public.bank_transfer_payments
        WHERE printed_order_id = ${Number(order.id)}
          AND status NOT IN ('rejected', 'refunded', 'cancelled')
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `;
      if (existingOpen.length > 0) {
        const openRow = existingOpen[0];
        if (String(openRow.status) === "awaiting_transfer") {
          const [openAccount] = await tx`
            SELECT * FROM public.bank_accounts WHERE id = ${Number(openRow.bank_account_id)} LIMIT 1
          `;
          return {
            payment: formatBankTransferPayment(openRow, openAccount || account),
            reused: true,
          };
        }
        throw new HttpError(
          409,
          "A bank transfer payment request is already active for this printed order.",
        );
      }

      expectedAmountKobo = Number(order.final_total_kobo);
      printedOrderId = Number(order.id);
      customerName = String(order.full_name || customerName);
      customerEmail = String(order.email || customerEmail).toLowerCase();

      await tx`
        UPDATE public.printed_orders
        SET payment_method = 'bank_transfer',
            payment_reference = ${paymentReference},
            updated_at = ${nowIso}
        WHERE id = ${printedOrderId}
      `;
    } else if (params.orderKind === "bulk_order") {
      if (!params.bulkOrderId) {
        throw new HttpError(400, "Bulk order ID is required.");
      }
      const [bulk] = await tx`
        SELECT * FROM public.bulk_orders WHERE id = ${params.bulkOrderId} FOR UPDATE
      `;
      if (!bulk) throw new HttpError(404, "Bulk order not found.");

      // Strict ownership: authenticated user_id OR valid expiring bulk_order_access_token (NEVER email-only)
      const authorized = await verifyBulkOrderAccess(
        tx,
        bulk,
        params.userId,
        params.bulkOrderToken,
      );
      if (!authorized) {
        throw new HttpError(
          403,
          "Bulk order ownership or a valid expiring bulk order access token is required.",
        );
      }
      const approvedTotal = bulk.agreed_total_kobo ?? bulk.quoted_total_kobo;
      if (
        approvedTotal === null ||
        approvedTotal === undefined ||
        Number(approvedTotal) <= 0 ||
        !["quoted", "approved"].includes(String(bulk.status))
      ) {
        throw new HttpError(
          400,
          "An approved bulk order quotation is required before bank transfer.",
        );
      }

      // Reuse existing awaiting_transfer payment or block conflicting open payment
      const existingOpen = await tx`
        SELECT * FROM public.bank_transfer_payments
        WHERE bulk_order_id = ${Number(bulk.id)}
          AND status NOT IN ('rejected', 'refunded', 'cancelled')
        ORDER BY id DESC
        LIMIT 1
        FOR UPDATE
      `;
      if (existingOpen.length > 0) {
        const openRow = existingOpen[0];
        if (String(openRow.status) === "awaiting_transfer") {
          const [openAccount] = await tx`
            SELECT * FROM public.bank_accounts WHERE id = ${Number(openRow.bank_account_id)} LIMIT 1
          `;
          return {
            payment: formatBankTransferPayment(openRow, openAccount || account),
            reused: true,
          };
        }
        throw new HttpError(
          409,
          "A bank transfer payment request is already active for this bulk order.",
        );
      }

      expectedAmountKobo = Number(approvedTotal);
      bulkOrderId = Number(bulk.id);
      customerName = String(bulk.contact_name || customerName);
      customerEmail = String(bulk.email || customerEmail).toLowerCase();
    }

    const [created] = await tx`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, user_id,
        digital_purchase_id, printed_order_id, bulk_order_id,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, status, created_at, updated_at
      ) VALUES (
        ${paymentReference}, ${params.orderKind}, ${params.userId},
        ${digitalPurchaseId}, ${printedOrderId}, ${bulkOrderId},
        ${Number(account.id)}, ${customerName}, ${customerEmail},
        ${expectedAmountKobo}, 'NGN', 'awaiting_transfer', ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${Number(created.id)}, 'reader', ${params.userId}, ${customerEmail || "guest"},
        'initiated', '', 'awaiting_transfer',
        ${`Initiated ${params.orderKind} NGN bank transfer (${paymentReference}) for ${expectedAmountKobo} kobo`},
        ${nowIso}
      )
    `;

    return {
      payment: formatBankTransferPayment(created, account),
      reused: false,
    };
  });
}

/**
 * Customer submits transfer proof ("I have made the transfer").
 * Enforces rate limiting, ownership/token check, receipt magic-byte validation,
 * free-tier storage budget check, and permanent-allocation duplicate reference detection.
 * NEVER activates access or treats receipt as proof of cleared funds.
 */
export async function submitBankTransferProof(
  sql: SqlClient,
  params: {
    paymentId: number;
    userId: number | null;
    printedOrderToken?: string;
    bulkOrderToken?: string;
    ip: string;
    senderName: string;
    senderBank: string;
    submittedAmountKobo: number;
    transactionReference: string;
    transferDate: string;
    customerNote?: string;
    receipt?: {
      fileName: string;
      mimeType: string;
      contentBase64: string;
    } | null;
    maxStorageBytes?: number;
  },
) {
  const nowIso = new Date().toISOString();
  const oneHourAgoIso = new Date(Date.now() - 3600_000).toISOString();
  const actorKey = params.userId ? `user:${params.userId}` : `ip:${sha256Hex(params.ip)}`;
  const ipHash = sha256Hex(params.ip);

  const normalizedTxRef = normalizeTxReference(params.transactionReference);
  if (normalizedTxRef && normalizedTxRef.length < 4) {
    throw new HttpError(400, "Please provide a valid bank transaction reference or NIP session ID.");
  }

  const validatedReceipt = params.receipt ? validateReceiptUpload(params.receipt) : null;
  if (!validatedReceipt && (normalizedTxRef.length < 4 || params.senderBank.trim().length < 2)) {
    throw new HttpError(400, "Upload your payment receipt, or provide your sending bank and bank transaction reference.");
  }

  return await sql.begin(async (tx) => {
    // Advisory-locked per-actor hourly submission rate limit (max 10 submissions/hour)
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-rate:${actorKey}`}))`;
    const recentCount = await tx`
      SELECT id FROM public.bank_transfer_rate_events
      WHERE actor_key = ${actorKey} AND created_at > ${oneHourAgoIso}
    `;
    if (recentCount.length >= 10) {
      throw new HttpError(429, "Too many transfer proof submissions. Please try again later.");
    }
    await tx`
      INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
      VALUES (${actorKey}, ${ipHash}, ${nowIso})
    `;

    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!payment) throw new HttpError(404, "Bank transfer payment request not found.");

    // Strict ownership or expiring order access token verification
    const isOwner = Boolean(params.userId && payment.user_id && Number(payment.user_id) === params.userId);
    let hasValidPrintedToken = false;
    let hasValidBulkToken = false;
    if (!isOwner && payment.printed_order_id && params.printedOrderToken) {
      hasValidPrintedToken =
        (
          await tx`
            SELECT 1 FROM public.printed_order_access_tokens
            WHERE token_hash = ${tokenHash(params.printedOrderToken)}
              AND order_id = ${Number(payment.printed_order_id)}
              AND expires_at > ${nowIso}
            LIMIT 1
          `
        ).length > 0;
    }
    if (!isOwner && payment.bulk_order_id && params.bulkOrderToken) {
      hasValidBulkToken =
        (
          await tx`
            SELECT 1 FROM public.bulk_order_access_tokens
            WHERE token_hash = ${tokenHash(params.bulkOrderToken)}
              AND bulk_order_id = ${Number(payment.bulk_order_id)}
              AND expires_at > ${nowIso}
            LIMIT 1
          `
        ).length > 0;
    }
    if (!isOwner && !hasValidPrintedToken && !hasValidBulkToken) {
      throw new HttpError(403, "You are not authorized to submit transfer proof for this payment.");
    }

    const currentStatus = String(payment.status) as BankTransferStatus;
    const submittableStatuses: BankTransferStatus[] = [
      "awaiting_transfer",
      "clarification_requested",
      "partial_payment",
      "rejected",
    ];
    if (!submittableStatuses.includes(currentStatus)) {
      throw new HttpError(
        409,
        `Transfer details cannot be submitted while payment status is '${currentStatus}'.`,
      );
    }

    // Check permanent allocation ledger (blocks reuse even after refunds/revocations)
    const allocatedConflict = await tx`
      SELECT id FROM public.bank_transaction_allocations
      WHERE bank_account_id = ${Number(payment.bank_account_id)}
        AND normalized_bank_tx_ref = ${normalizedTxRef}
        AND payment_id <> ${params.paymentId}
      LIMIT 1
    `;
    if (allocatedConflict.length > 0) {
      throw new HttpError(
        409,
        "This bank transaction reference has already been permanently allocated to another payment.",
      );
    }

    // Concurrency-safe free-tier receipt storage safeguard (accounts for actual base64 encoded DB bytes)
    if (validatedReceipt) {
      await tx`SELECT pg_advisory_xact_lock(hashtext('btp-receipt-storage-quota'))`;
      const storageCeiling =
        params.maxStorageBytes && params.maxStorageBytes > 0
          ? params.maxStorageBytes
          : MAX_TOTAL_RECEIPT_STORAGE_BYTES;
      const incomingEncodedBytes = utf8ByteLength(validatedReceipt.contentBase64);
      const [storageUsage] = await tx`
        SELECT COALESCE(SUM(octet_length(content_base64)), 0)::bigint AS total_encoded_bytes
        FROM public.bank_transfer_receipts
        WHERE payment_id <> ${params.paymentId}
      `;
      if (Number(storageUsage?.total_encoded_bytes || 0) + incomingEncodedBytes > storageCeiling) {
        throw new HttpError(
          507,
          "Receipt storage quota reached. Please submit your transfer reference without an attachment and contact support.",
        );
      }
    }

    const expected = Number(payment.expected_amount_kobo);
    let nextStatus: BankTransferStatus = "submitted";
    if (params.submittedAmountKobo < expected) {
      nextStatus = "partial_payment";
    } else if (params.submittedAmountKobo > expected) {
      nextStatus = "overpayment_review";
    }

    const duplicateReceipt = validatedReceipt
      ? (
          await tx`
            SELECT id FROM public.bank_transfer_payments
            WHERE receipt_sha256 = ${validatedReceipt.sha256}
              AND id <> ${params.paymentId}
            LIMIT 1
          `
        ).length > 0
      : false;

    const [updated] = await tx`
      UPDATE public.bank_transfer_payments
      SET sender_name = ${params.senderName.trim()},
          sender_bank = ${params.senderBank.trim()},
          submitted_amount_kobo = ${params.submittedAmountKobo},
          transaction_reference = ${params.transactionReference.trim()},
          normalized_tx_ref = ${normalizedTxRef},
          transfer_date = ${params.transferDate.trim()},
          customer_note = ${String(params.customerNote || "").trim()},
          submitted_at = ${nowIso},
          submission_count = submission_count + 1,
          status = ${nextStatus},
          has_receipt = ${Boolean(validatedReceipt || payment.has_receipt)},
          receipt_file_name = ${validatedReceipt ? validatedReceipt.fileName : String(payment.receipt_file_name || "")},
          receipt_mime_type = ${validatedReceipt ? validatedReceipt.mimeType : String(payment.receipt_mime_type || "")},
          receipt_size_bytes = ${validatedReceipt ? validatedReceipt.sizeBytes : Number(payment.receipt_size_bytes || 0)},
          receipt_sha256 = ${validatedReceipt ? validatedReceipt.sha256 : String(payment.receipt_sha256 || "")},
          receipt_uploaded_at = ${validatedReceipt ? nowIso : payment.receipt_uploaded_at},
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    if (validatedReceipt) {
      await tx`
        INSERT INTO public.bank_transfer_receipts (
          payment_id, file_name, mime_type, size_bytes, sha256, content_base64, uploaded_at
        ) VALUES (
          ${params.paymentId}, ${validatedReceipt.fileName}, ${validatedReceipt.mimeType},
          ${validatedReceipt.sizeBytes}, ${validatedReceipt.sha256}, ${validatedReceipt.contentBase64}, ${nowIso}
        )
        ON CONFLICT (payment_id) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          mime_type = EXCLUDED.mime_type,
          size_bytes = EXCLUDED.size_bytes,
          sha256 = EXCLUDED.sha256,
          content_base64 = EXCLUDED.content_base64,
          uploaded_at = EXCLUDED.uploaded_at
      `;
    }

    if (payment.digital_purchase_id) {
      await tx`
        UPDATE public.digital_purchases
        SET status = 'verifying_transfer',
            transfer_reference = ${params.transactionReference.trim()},
            payer_note = ${`${params.senderName.trim()} (${params.senderBank.trim()})`},
            updated_at = ${nowIso}
        WHERE id = ${Number(payment.digital_purchase_id)}
      `;
    }
    if (payment.printed_order_id) {
      await tx`
        UPDATE public.printed_orders
        SET payment_status = 'awaiting_verification',
            transfer_reference = ${params.transactionReference.trim()},
            payer_note = ${`${params.senderName.trim()} (${params.senderBank.trim()})`},
            updated_at = ${nowIso}
        WHERE id = ${Number(payment.printed_order_id)}
      `;
    }

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'reader', ${params.userId}, ${String(payment.customer_email || "guest")},
        'proof_submitted', ${currentStatus}, ${nextStatus},
        ${`Submitted ${params.submittedAmountKobo} kobo from ${params.senderBank.trim()} (ref: ${params.transactionReference.trim()})${duplicateReceipt ? " [DUPLICATE_RECEIPT_FLAG]" : ""}`},
        ${nowIso}
      )
    `;

    const [account] = await tx`
      SELECT * FROM public.bank_accounts WHERE id = ${Number(updated.bank_account_id)} LIMIT 1
    `;
    return {
      payment: formatBankTransferPayment(updated, account),
      duplicateReceiptDetected: duplicateReceipt,
    };
  });
}

/**
 * Atomic, idempotent MFA-gated administrator verification & access activation.
 * Enforces:
 * - Eligible payment status (never rejected/refunded/cancelled; never awaiting_transfer without statement line)
 * - Explicit fundsReceivedConfirmed = true
 * - Confirmed receiving bank account ID matching payment.bank_account_id
 * - Authoritative confirmedBankTxRef + verifiedAmountKobo + verifiedCurrency (never silently defaulting)
 * - Explicit overpayment acknowledgement + handling note when verifiedAmount > expectedAmount
 * - Permanent non-reusable allocation in bank_transaction_allocations
 * - Individual entitlement period history in digital_entitlement_periods
 */
export async function verifyAndActivateBankTransfer(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: {
    paymentId: number;
    admin: PublicAdmin;
    fundsReceivedConfirmed: boolean;
    receivingBankAccountId?: number;
    confirmedBankTxRef?: string;
    verifiedAmountKobo?: number;
    verifiedCurrency?: string;
    overpaymentApproved?: boolean;
    overpaymentHandlingNote?: string;
    adminNotes?: string;
    statementLineId?: number;
  },
) {
  if (!params.fundsReceivedConfirmed) {
    throw new HttpError(
      400,
      "Administrator must explicitly confirm that cleared funds were received in the bank account.",
    );
  }

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");

  const settled = await sql.begin(async (tx) => {
    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");

    const currentStatus = String(payment.status) as BankTransferStatus;
    // Idempotent replay protection for already-activated payments
    if (currentStatus === "access_activated" || currentStatus === "verified") {
      return {
        replayed: true,
        payment,
        entitlement: null,
        isRenewal: false,
      };
    }

    // Block normal access activation for unverifiable manual reconciliation payments
    if (currentStatus === "manual_reconciliation") {
      throw new HttpError(
        409,
        "This payment requires manual reconciliation because its claimed historical amount or bank account could not be verified against a server-issued quote. Normal access activation is blocked.",
        { code: "MANUAL_RECONCILIATION_REQUIRED" },
      );
    }

    // Strict eligible status check
    const eligibleStatuses: BankTransferStatus[] = params.statementLineId
      ? [
          "awaiting_transfer",
          "submitted",
          "under_verification",
          "clarification_requested",
          "partial_payment",
          "overpayment_review",
        ]
      : [
          "submitted",
          "under_verification",
          "clarification_requested",
          "partial_payment",
          "overpayment_review",
        ];

    if (!eligibleStatuses.includes(currentStatus)) {
      throw new HttpError(
        409,
        `Payment with status '${currentStatus}' is not eligible for verification.`,
      );
    }

    const expectedAmount = Number(payment.expected_amount_kobo);
    const paymentCurrency = String(payment.currency || "NGN");
    const paymentBankAccountId = Number(payment.bank_account_id);

    let verifiedAmount: number;
    let verifiedCurrency: string;
    let confirmedBankTxRef: string;
    let statementLineFingerprint: string | null = null;

    if (params.statementLineId) {
      // Authoritative statement-line reconciliation
      const [line] = await tx`
        SELECT l.*, i.bank_account_id AS import_bank_account_id
        FROM public.bank_statement_lines l
        INNER JOIN public.bank_statement_imports i ON i.id = l.import_id
        WHERE l.id = ${params.statementLineId}
        FOR UPDATE OF l
      `;
      if (!line) throw new HttpError(404, "Bank statement line not found.");
      if (Number(line.import_bank_account_id) !== paymentBankAccountId) {
        throw new HttpError(
          400,
          "Bank statement belongs to a different bank account than this payment's destination account.",
        );
      }
      if (
        params.receivingBankAccountId !== undefined &&
        params.receivingBankAccountId !== paymentBankAccountId
      ) {
        throw new HttpError(
          400,
          "Confirmed receiving bank account does not match the payment's destination bank account.",
        );
      }
      if (line.allocated_payment_id && Number(line.allocated_payment_id) !== params.paymentId) {
        throw new HttpError(
          409,
          "This bank statement transaction is already allocated to another purchase.",
        );
      }
      verifiedAmount = Number(line.amount_kobo);
      if (
        params.verifiedAmountKobo !== undefined &&
        params.verifiedAmountKobo !== verifiedAmount
      ) {
        throw new HttpError(
          400,
          "Verified amount must match the authoritative bank statement credit amount.",
        );
      }
      verifiedCurrency = String(line.currency || "NGN");
      statementLineFingerprint = String(line.line_fingerprint || "").trim() || null;
      const rawLineRef = String(line.reference_token || "").trim();
      confirmedBankTxRef =
        normalizeTxReference(rawLineRef).length >= 4
          ? rawLineRef
          : `STMTFP-${String(line.line_fingerprint).slice(0, 24).toUpperCase()}`;

      await tx`
        UPDATE public.bank_statement_lines
        SET allocated_payment_id = ${params.paymentId},
            allocated_by_admin_id = ${params.admin.id},
            allocated_at = ${nowIso}
        WHERE id = ${params.statementLineId}
      `;
    } else {
      // Manual administrator verification — NEVER silently default amount, currency, account, or bank tx ref
      if (
        params.receivingBankAccountId === undefined ||
        params.receivingBankAccountId !== paymentBankAccountId
      ) {
        throw new HttpError(
          400,
          "Administrator must explicitly confirm the receiving bank account matching this payment.",
        );
      }
      if (params.verifiedAmountKobo === undefined || !Number.isFinite(params.verifiedAmountKobo)) {
        throw new HttpError(
          400,
          "Administrator must explicitly enter the verified credit amount received in the bank account.",
        );
      }
      verifiedAmount = Math.trunc(params.verifiedAmountKobo);

      if (!params.verifiedCurrency || params.verifiedCurrency.toUpperCase() !== paymentCurrency) {
        throw new HttpError(
          400,
          `Administrator must explicitly confirm the received currency (${paymentCurrency}).`,
        );
      }
      verifiedCurrency = params.verifiedCurrency.toUpperCase();

      confirmedBankTxRef = String(params.confirmedBankTxRef || "").trim();
      if (normalizeTxReference(confirmedBankTxRef).length < 4) {
        throw new HttpError(
          400,
          "Administrator must enter the confirmed bank transaction identifier from the bank statement/alert.",
        );
      }
    }

    if (verifiedCurrency !== paymentCurrency) {
      throw new HttpError(400, "Verified currency does not match payment currency.");
    }
    if (verifiedAmount < expectedAmount) {
      throw new HttpError(
        400,
        "Verified amount is less than the expected payable amount. Partial payments cannot activate access.",
      );
    }

    // Explicit overpayment handling — never silently approve overpayments
    let overpaymentHandlingNote = "";
    if (verifiedAmount > expectedAmount) {
      overpaymentHandlingNote = String(params.overpaymentHandlingNote || "").trim();
      if (!params.overpaymentApproved || overpaymentHandlingNote.length < 5) {
        throw new HttpError(
          400,
          `Verified amount (${verifiedAmount} kobo) exceeds expected amount (${expectedAmount} kobo). Overpayments require explicit overpaymentApproved=true and a handling note.`,
        );
      }
    }

    const normalizedConfirmedRef = normalizeTxReference(confirmedBankTxRef);

    // Permanent non-reusable transaction allocation check (blocks reuse even after refund/revocation
    // and even when statement references are missing/inconsistent via statement_line_fingerprint)
    const existingAllocation = await tx`
      SELECT id, payment_id, status FROM public.bank_transaction_allocations
      WHERE (bank_account_id = ${paymentBankAccountId} AND normalized_bank_tx_ref = ${normalizedConfirmedRef})
         OR (${statementLineFingerprint}::text IS NOT NULL AND statement_line_fingerprint = ${statementLineFingerprint})
      LIMIT 1
    `;
    if (existingAllocation.length > 0 && Number(existingAllocation[0].payment_id) !== params.paymentId) {
      throw new HttpError(
        409,
        `Bank transaction identifier '${confirmedBankTxRef}' is already permanently allocated to payment #${existingAllocation[0].payment_id} (${existingAllocation[0].status}) and cannot be reused.`,
      );
    }

    // Insert permanent allocation record (enforced by UNIQUE(bank_account_id, normalized_bank_tx_ref) & UNIQUE(statement_line_fingerprint))
    try {
      await tx`
        INSERT INTO public.bank_transaction_allocations (
          bank_account_id, normalized_bank_tx_ref, raw_bank_tx_ref,
          payment_id, statement_line_id, statement_line_fingerprint,
          verified_amount_kobo, currency,
          status, allocated_by_admin_id, allocated_at, updated_at
        ) VALUES (
          ${paymentBankAccountId}, ${normalizedConfirmedRef}, ${confirmedBankTxRef},
          ${params.paymentId}, ${params.statementLineId ?? null}, ${statementLineFingerprint},
          ${verifiedAmount}, ${verifiedCurrency},
          'allocated', ${params.admin.id}, ${nowIso}, ${nowIso}
        )
      `;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "23505") {
        throw new HttpError(
          409,
          "Duplicate bank transaction allocation: this bank transaction identifier is already permanently claimed.",
        );
      }
      throw err;
    }

    const receiptNumber =
      payment.receipt_number ||
      `BLR-${dateCompact}-${String(params.paymentId).padStart(6, "0")}`;

    let entitlement: Record<string, unknown> | null = null;
    let isRenewal = false;
    let accountCreated = false;
    let setupCode: string | null = null;
    let resolvedUserId: number | null = payment.user_id ? Number(payment.user_id) : null;
    let resolvedPurchaseId: number | null = payment.digital_purchase_id
      ? Number(payment.digital_purchase_id)
      : null;
    const orderKind = String(payment.order_kind) as BankTransferOrderKind;

    if (orderKind === "digital_edition") {
      const durationMonths = 12;
      const cleanCustomerEmail = String(payment.customer_email || "").trim().toLowerCase();
      if (!resolvedUserId) {
        if (!cleanCustomerEmail) {
          throw new HttpError(400, "Customer email is required to activate Online Access.");
        }
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-email:${cleanCustomerEmail}`}))`;
        const existingUsers = await tx`
          SELECT * FROM public.users
          WHERE lower(email) = ${cleanCustomerEmail} AND role = 'reader'
          LIMIT 1
          FOR UPDATE
        `;
        if (existingUsers.length > 0) {
          resolvedUserId = Number(existingUsers[0].id);
        } else {
          accountCreated = true;
          const fallbackName =
            String(payment.customer_name || "").trim() ||
            cleanCustomerEmail
              .split("@")[0]
              .replace(/[._-]+/g, " ")
              .replace(/\b\w/g, (ch) => ch.toUpperCase())
              .slice(0, 80) ||
            "Reader";
          const unguessableHash = await hashPassword(newToken(32));
          const [createdUser] = await tx`
            INSERT INTO public.users (
              name, email, password_hash, role, legacy_admin_status, status,
              suspended_reason, age_group, guardian_consent_confirmed, created_at, updated_at
            ) VALUES (
              ${fallbackName}, ${cleanCustomerEmail}, ${unguessableHash}, 'reader', 'none', 'active',
              '', '18_25', true, ${nowIso}, ${nowIso}
            )
            RETURNING id, name, email
          `;
          resolvedUserId = Number(createdUser.id);
          await tx`
            INSERT INTO public.notification_preferences (user_id, updated_at)
            VALUES (${resolvedUserId}, ${nowIso})
            ON CONFLICT (user_id) DO NOTHING
          `;

          const secret = requirePasswordResetHmacKey(config);
          setupCode = generateSixDigitCode();
          const challengeSalt = newToken(16);
          const codeHmac = hmacHex(
            "sha256",
            secret,
            `reader:${cleanCustomerEmail}:${challengeSalt}:${setupCode}`,
          );
          const setupExpiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
          await tx`
            UPDATE public.password_reset_codes
            SET status = 'invalidated', invalidated_at = ${nowIso}
            WHERE actor_type = 'reader' AND email = ${cleanCustomerEmail} AND status = 'active'
          `;
          await tx`
            INSERT INTO public.password_reset_codes (
              actor_type, user_id, admin_id, email, code_hmac, challenge_salt,
              attempt_count, max_attempts, status, request_ip, expires_at, created_at
            ) VALUES (
              'reader', ${resolvedUserId}, NULL, ${cleanCustomerEmail}, ${codeHmac}, ${challengeSalt},
              0, 5, 'active', 'admin-payment-verification', ${setupExpiresAt}, ${nowIso}
            )
          `;
        }
      }

      const userId = resolvedUserId;
      // Serialize ALL concurrent settlements/refunds for this reader so paid periods can NEVER overwrite or be lost
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-entitlement:${userId}:2027`}))`;

      const existingEnts = await tx`
        SELECT * FROM public.digital_entitlements
        WHERE user_id = ${userId} AND edition_year = 2027 AND status = 'active'
        ORDER BY id DESC LIMIT 1
        FOR UPDATE
      `;
      const currentEnt = existingEnts[0];
      const latestActivePeriod = await tx`
        SELECT period_ends_at FROM public.digital_entitlement_periods
        WHERE user_id = ${userId} AND edition_year = 2027 AND status = 'active'
        ORDER BY period_ends_at DESC
        LIMIT 1
      `;
      const latestEndIso = String(
        latestActivePeriod[0]?.period_ends_at || currentEnt?.expires_at || "",
      );
      isRenewal = Boolean(latestEndIso && latestEndIso > nowIso);

      let periodStartsAt: string;
      let periodEndsAt: string;
      let entitlementStartsAt: string;
      let entitlementExpiresAt: string;

      if (isRenewal && currentEnt) {
        entitlementStartsAt = String(currentEnt.starts_at);
        periodStartsAt = latestEndIso;
        periodEndsAt = addCalendarMonths(
          new Date(latestEndIso),
          durationMonths,
        ).toISOString();
        entitlementExpiresAt = periodEndsAt;
      } else {
        const win = computeEntitlementWindow(new Date(nowIso), durationMonths);
        entitlementStartsAt = win.startsAt;
        entitlementExpiresAt = win.expiresAt;
        periodStartsAt = win.startsAt;
        periodEndsAt = win.expiresAt;
      }

      const payCountry = String(
        payment.payment_country ||
          CURRENCY_COUNTRY_MAP[verifiedCurrency as PaymentCurrency] ||
          "NG",
      );

      if (!resolvedPurchaseId) {
        const [createdPurchase] = await tx`
          INSERT INTO public.digital_purchases (
            user_id, product_code, product_name, amount_kobo, currency, payment_country,
            payment_method, reference, transfer_reference, payer_note, status,
            admin_notes, verified_by_admin_id, verified_at, duration_months,
            is_renewal, period_start_at, period_end_at, created_at, updated_at
          ) VALUES (
            ${userId}, 'digital_2027',
            'The Balanced Life Devotional — 2027 Digital Edition (12-Month Online Access)',
            ${verifiedAmount}, ${verifiedCurrency}, ${payCountry},
            'bank_transfer', ${String(payment.payment_reference)}, ${confirmedBankTxRef},
            ${String(payment.customer_note || "")}, 'succeeded',
            ${params.adminNotes || ""}, ${params.admin.id}, ${nowIso}, ${durationMonths},
            ${isRenewal}, ${periodStartsAt}, ${periodEndsAt}, ${nowIso}, ${nowIso}
          )
          RETURNING id
        `;
        resolvedPurchaseId = Number(createdPurchase.id);
      } else {
        await tx`
          UPDATE public.digital_purchases
          SET status = 'succeeded',
              transfer_reference = ${confirmedBankTxRef},
              verified_by_admin_id = ${params.admin.id},
              verified_at = ${nowIso},
              is_renewal = ${isRenewal},
              period_start_at = ${periodStartsAt},
              period_end_at = ${periodEndsAt},
              admin_notes = ${params.adminNotes || ""},
              updated_at = ${nowIso}
          WHERE id = ${resolvedPurchaseId}
        `;
      }

      if (isRenewal && currentEnt) {
        const [ent] = await tx`
          UPDATE public.digital_entitlements
          SET expires_at = ${entitlementExpiresAt},
              purchase_id = COALESCE(${resolvedPurchaseId}, purchase_id),
              status = 'active',
              renewal_count = renewal_count + 1,
              updated_at = ${nowIso}
          WHERE id = ${Number(currentEnt.id)}
          RETURNING *
        `;
        entitlement = (ent as Record<string, unknown>) || null;
      } else {
        const [ent] = await tx`
          INSERT INTO public.digital_entitlements (
            user_id, purchase_id, edition_year, access_type, access_scope, status,
            starts_at, expires_at, duration_months, renewal_count,
            legacy_persistent, legacy_review_required,
            granted_by_admin_id, grant_reason, granted_at, updated_at
          ) VALUES (
            ${userId}, ${resolvedPurchaseId}, 2027, 'paid', 'edition_2027', 'active',
            ${entitlementStartsAt}, ${entitlementExpiresAt}, ${durationMonths}, 0,
            false, false, ${params.admin.id},
            ${params.adminNotes || `Verified bank transfer ${receiptNumber}`},
            ${nowIso}, ${nowIso}
          )
          ON CONFLICT (user_id, edition_year) DO UPDATE SET
            purchase_id = EXCLUDED.purchase_id,
            access_type = 'paid',
            status = 'active',
            starts_at = EXCLUDED.starts_at,
            expires_at = EXCLUDED.expires_at,
            duration_months = EXCLUDED.duration_months,
            granted_by_admin_id = EXCLUDED.granted_by_admin_id,
            grant_reason = EXCLUDED.grant_reason,
            granted_at = EXCLUDED.granted_at,
            revoked_at = NULL,
            revoke_reason = '',
            updated_at = EXCLUDED.updated_at
          RETURNING *
        `;
        entitlement = (ent as Record<string, unknown>) || null;
      }

      // Record individual paid entitlement period so refunding a renewal never revokes prior paid periods
      await tx`
        INSERT INTO public.digital_entitlement_periods (
          user_id, entitlement_id, purchase_id, bank_transfer_payment_id,
          edition_year, period_starts_at, period_ends_at, duration_months,
          status, created_at
        ) VALUES (
          ${userId}, ${entitlement ? Number(entitlement.id) : null}, ${resolvedPurchaseId}, ${params.paymentId},
          2027, ${periodStartsAt}, ${periodEndsAt}, ${durationMonths},
          'active', ${nowIso}
        )
      `;
    } else if (orderKind === "printed_order" && payment.printed_order_id) {
      const orderId = Number(payment.printed_order_id);
      await tx`
        UPDATE public.printed_orders
        SET payment_status = 'paid',
            transfer_reference = ${confirmedBankTxRef},
            fulfillment_status = CASE
              WHEN fulfillment_status IN ('new', 'awaiting_delivery_quotation', 'awaiting_payment')
              THEN 'processing'
              ELSE fulfillment_status
            END,
            verified_by_admin_id = ${params.admin.id},
            paid_at = COALESCE(paid_at, ${nowIso}),
            updated_at = ${nowIso}
        WHERE id = ${orderId}
      `;
      await tx`SELECT public.deduct_printed_book_stock_if_available(${orderId})`;
    } else if (orderKind === "bulk_order" && payment.bulk_order_id) {
      const bulkId = Number(payment.bulk_order_id);
      await tx`
        UPDATE public.bulk_orders
        SET status = 'approved',
            fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'processing' ELSE fulfillment_status END,
            updated_at = ${nowIso}
        WHERE id = ${bulkId}
      `;
    }

    const [updatedPayment] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = 'access_activated',
          user_id = COALESCE(${resolvedUserId}, user_id),
          digital_purchase_id = COALESCE(${resolvedPurchaseId}, digital_purchase_id),
          verified_amount_kobo = ${verifiedAmount},
          confirmed_bank_tx_ref = ${confirmedBankTxRef},
          normalized_confirmed_bank_tx_ref = ${normalizedConfirmedRef},
          funds_received_confirmed = true,
          verified_by_admin_id = ${params.admin.id},
          verified_at = ${nowIso},
          activated_at = ${nowIso},
          receipt_number = ${receiptNumber},
          overpayment_handling_note = ${overpaymentHandlingNote},
          admin_notes = ${params.adminNotes || String(payment.admin_notes || "")},
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    await tx`
      INSERT INTO public.admin_audit_logs (
        admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
      ) VALUES (
        ${params.admin.id}, ${params.admin.name}, ${params.admin.email}, ${params.admin.role},
        'bank_transfer_payment', ${String(params.paymentId)},
        ${`Verified bank transfer ${String(payment.payment_reference)} (${receiptNumber}) and activated access (${verifiedAmount} ${verifiedCurrency}, tx ${confirmedBankTxRef})`},
        ${nowIso}
      )
    `;

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'admin', ${params.admin.id}, ${params.admin.email},
        'verified', ${currentStatus}, 'access_activated',
        ${`Verified cleared funds (${verifiedAmount} ${verifiedCurrency}, bank tx: ${confirmedBankTxRef}, account #${paymentBankAccountId}), receipt ${receiptNumber}${overpaymentHandlingNote ? ` [OVERPAYMENT: ${overpaymentHandlingNote}]` : ""}${params.statementLineId ? ` via statement line #${params.statementLineId}` : ""}`},
        ${nowIso}
      )
    `;

    // In-app notification + eligible push event
    if (updatedPayment.user_id) {
      const notifTitle =
        orderKind === "digital_edition"
          ? isRenewal
            ? "Online reading access renewed"
            : "2027 Online reading access activated"
          : "Bank transfer payment verified";
      const notifBody =
        orderKind === "digital_edition"
          ? `Your bank transfer (${receiptNumber}) has been verified and your 12-month devotional access is now active.`
          : `Your bank transfer (${receiptNumber}) has been verified and your order is moving into fulfillment.`;
      await tx`
        INSERT INTO public.notification_events (
          user_id, category, title, body, action_url, dedupe_key, push_status, created_at
        ) VALUES (
          ${Number(updatedPayment.user_id)},
          ${orderKind === "digital_edition" ? "digital_purchase" : "printed_order"},
          ${notifTitle},
          ${notifBody},
          ${orderKind === "digital_edition" ? "/dashboard" : "/subscription"},
          ${`btp-verified:${params.paymentId}`},
          'pending',
          ${nowIso}
        )
        ON CONFLICT (dedupe_key) DO NOTHING
      `;
    }

    return {
      replayed: false,
      payment: updatedPayment,
      entitlement,
      isRenewal,
      accountCreated,
      setupCode,
    };
  });

  // Queue transactional email confirmation outside transaction (failures NEVER roll back or duplicate activation)
  let emailStatus: "queued" | "skipped_replay" | "failed" = settled.replayed
    ? "skipped_replay"
    : "queued";
  if (!settled.replayed && settled.payment.customer_email) {
    const orderKind = String(settled.payment.order_kind) as BankTransferOrderKind;
    const payCurrency = String(settled.payment.currency || "NGN") as PaymentCurrency;
    const payCountry = String(
      settled.payment.payment_country || CURRENCY_COUNTRY_MAP[payCurrency] || "NG",
    ) as PaymentCountry;
    const fmtAmount = formatCurrencyAmount(
      Number(settled.payment.verified_amount_kobo || settled.payment.expected_amount_kobo),
      payCurrency,
    );
    const customerEmail = String(settled.payment.customer_email).trim().toLowerCase();
    try {
      if (orderKind === "digital_edition") {
        const templateKey = settled.accountCreated
          ? "online_access_account_setup"
          : settled.isRenewal
            ? "online_access_renewed"
            : "online_access_confirmed";
        const setupUrl = `${config.appOrigin.replace(/\/$/, "")}/forgot-password?email=${encodeURIComponent(customerEmail)}&setup=1`;
        const rendered = renderEmailTemplate(
          templateKey,
          {
            name: String(settled.payment.customer_name || "Reader"),
            email: customerEmail,
            expiresAt: String(settled.entitlement?.expires_at || "").slice(0, 10),
            receiptNumber: String(settled.payment.receipt_number || ""),
            reference: String(settled.payment.payment_reference || ""),
            amount: fmtAmount,
            country: COUNTRY_NAME_MAP[payCountry],
            paymentMethod: "Direct Bank Transfer",
            setupCode: settled.setupCode || "",
            setupUrl,
          },
          config.appOrigin,
        );
        await enqueueEmail(sql, {
          userId: settled.payment.user_id ? Number(settled.payment.user_id) : null,
          createdByAdminId: params.admin.id,
          recipientEmail: customerEmail,
          recipientName: String(settled.payment.customer_name || ""),
          templateKey,
          channelKind: "transactional",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `btp-email:${params.paymentId}:${templateKey}`,
        });
      } else if (orderKind === "printed_order") {
        const rendered = renderEmailTemplate(
          "printed_payment_confirmed",
          {
            name: String(settled.payment.customer_name || "Reader"),
            orderNumber: String(settled.payment.payment_reference || ""),
            receiptNumber: String(settled.payment.receipt_number || ""),
            totalAmount: fmtAmount,
            amount: fmtAmount,
            paymentMethod: "Direct Bank Transfer",
          },
          config.appOrigin,
        );
        await enqueueEmail(sql, {
          userId: settled.payment.user_id ? Number(settled.payment.user_id) : null,
          createdByAdminId: params.admin.id,
          recipientEmail: customerEmail,
          recipientName: String(settled.payment.customer_name || ""),
          templateKey: "printed_payment_confirmed",
          channelKind: "transactional",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `btp-email:${params.paymentId}:printed_payment_confirmed`,
        });
      }
      emailStatus = "queued";
    } catch (err) {
      emailStatus = "failed";
      logStructuredError({
        service: "balanced-life-api",
        requestId: `btp-verify-${params.paymentId}`,
        route: `/api/v1/admin/bank-transfers/${params.paymentId}/verify`,
        statusCode: 502,
        error: err,
      });
    }
  }

  return {
    replayed: settled.replayed,
    accountCreated: settled.accountCreated ?? false,
    isRenewal: settled.isRenewal ?? false,
    emailStatus,
    payment: formatBankTransferPayment(settled.payment),
    entitlement: settled.entitlement,
  };
}

/**
 * Controlled non-approval admin actions: under_verification, request_clarification, reject, refund.
 * - Refund requires explicit refundTransferConfirmed=true + refundReference.
 * - Refund marks bank_transaction_allocations.status = 'refunded' (permanently blocking reuse).
 * - Refunding a renewal revokes ONLY that period and preserves any unrelated earlier paid period!
 */
export async function reviewBankTransferAction(
  sql: SqlClient,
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
  return await sql.begin(async (tx) => {
    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");
    const currentStatus = String(payment.status) as BankTransferStatus;

    let nextStatus: BankTransferStatus;
    if (params.action === "under_verification") {
      if (currentStatus === "manual_reconciliation") {
        throw new HttpError(
          409,
          "Payments in manual_reconciliation cannot be moved to normal verification. Review the discrepancy, request clarification, or reject.",
          { code: "MANUAL_RECONCILIATION_REQUIRED" },
        );
      }
      if (["verified", "access_activated", "refunded", "cancelled"].includes(currentStatus)) {
        throw new HttpError(409, "Cannot move a finalized payment back to under_verification.");
      }
      nextStatus = "under_verification";
    } else if (params.action === "request_clarification") {
      if (["verified", "access_activated", "refunded", "cancelled"].includes(currentStatus)) {
        throw new HttpError(409, "Cannot request clarification on a finalized payment.");
      }
      // Never launder a manual_reconciliation payment into clarification_requested
      nextStatus =
        currentStatus === "manual_reconciliation"
          ? "manual_reconciliation"
          : "clarification_requested";
    } else if (params.action === "reject") {
      if (["verified", "access_activated", "refunded"].includes(currentStatus)) {
        throw new HttpError(409, "Use refund instead of reject for a verified payment.");
      }
      nextStatus = "rejected";
    } else {
      if (!["verified", "access_activated", "overpayment_review", "partial_payment"].includes(currentStatus)) {
        throw new HttpError(409, "Only verified or received-funds payments can be refunded.");
      }
      const refundRef = String(params.refundReference || "").trim();
      if (!params.refundTransferConfirmed || refundRef.length < 3) {
        throw new HttpError(
          400,
          "Refunding a payment requires explicit refundTransferConfirmed=true and the bank refund reference proving funds were returned to the customer.",
        );
      }
      nextStatus = "refunded";
    }

    const refundRefClean = String(params.refundReference || "").trim();
    const [updated] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = ${nextStatus},
          clarification_message = CASE WHEN ${params.action === "request_clarification"} THEN ${params.message || "Please re-check your transfer reference and upload a clearer receipt."} ELSE clarification_message END,
          rejection_reason = CASE WHEN ${params.action === "reject"} THEN ${params.message || "Transfer could not be confirmed in bank account."} ELSE rejection_reason END,
          refunded_at = CASE WHEN ${params.action === "refund"} THEN ${nowIso} ELSE refunded_at END,
          refund_reason = CASE WHEN ${params.action === "refund"} THEN ${params.message || "Administrator refund"} ELSE refund_reason END,
          refund_transfer_confirmed = CASE WHEN ${params.action === "refund"} THEN true ELSE refund_transfer_confirmed END,
          refund_reference = CASE WHEN ${params.action === "refund"} THEN ${refundRefClean} ELSE refund_reference END,
          admin_notes = COALESCE(${params.adminNotes ?? null}, admin_notes),
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    if (params.action === "reject" && payment.digital_purchase_id) {
      await tx`
        UPDATE public.digital_purchases
        SET status = 'failed',
            admin_notes = COALESCE(${params.adminNotes ?? null}, admin_notes),
            updated_at = ${nowIso}
        WHERE id = ${Number(payment.digital_purchase_id)}
      `;
    }

    await tx`
      INSERT INTO public.admin_audit_logs (
        admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
      ) VALUES (
        ${params.admin.id}, ${params.admin.name}, ${params.admin.email}, ${params.admin.role},
        'bank_transfer_payment', ${String(params.paymentId)},
        ${`Payment ${String(payment.payment_reference)} ${params.action}: ${params.message || nextStatus}`},
        ${nowIso}
      )
    `;

    if (params.action === "refund") {
      // Permanently retain bank transaction allocation as 'refunded' so it can NEVER be reused
      await tx`
        UPDATE public.bank_transaction_allocations
        SET status = 'refunded', updated_at = ${nowIso}
        WHERE payment_id = ${params.paymentId}
      `;

      if (payment.digital_purchase_id) {
        await tx`
          UPDATE public.digital_purchases
          SET status = 'refunded', updated_at = ${nowIso}
          WHERE id = ${Number(payment.digital_purchase_id)}
        `;

        // Mark ONLY this payment's entitlement period as refunded
        await tx`
          UPDATE public.digital_entitlement_periods
          SET status = 'refunded',
              revoked_at = ${nowIso},
              revoke_reason = ${params.message || `Refunded (${refundRefClean})`}
          WHERE bank_transfer_payment_id = ${params.paymentId}
        `;

        // Recompute user's active digital entitlement from contiguous active periods
        // Never bridge across a refunded unpaid gap!
        if (payment.user_id) {
          const userId = Number(payment.user_id);
          await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-entitlement:${userId}:2027`}))`;
          const remainingActive = await tx`
            SELECT * FROM public.digital_entitlement_periods
            WHERE user_id = ${userId}
              AND edition_year = 2027
              AND status = 'active'
            ORDER BY period_starts_at ASC, period_ends_at ASC
          `;
          if (remainingActive.length > 0) {
            // Merge adjacent/overlapping paid periods into disjoint contiguous intervals
            const intervals: Array<{
              startsAt: string;
              endsAt: string;
              latestPurchaseId: number | null;
              count: number;
            }> = [];
            for (const p of remainingActive) {
              const s = String(p.period_starts_at);
              const e = String(p.period_ends_at);
              const pid = p.purchase_id ? Number(p.purchase_id) : null;
              const prev = intervals[intervals.length - 1];
              if (prev && Date.parse(s) <= Date.parse(prev.endsAt) + 1000) {
                if (e > prev.endsAt) prev.endsAt = e;
                if (pid) prev.latestPurchaseId = pid;
                prev.count += 1;
              } else {
                intervals.push({ startsAt: s, endsAt: e, latestPurchaseId: pid, count: 1 });
              }
            }

            // Pick interval covering nowIso; if nowIso is in an unpaid gap, pick the earliest future paid interval
            // so starts_at > nowIso keeps access LOCKED ('scheduled') during the unpaid gap!
            const coveringNow = intervals.find((iv) => iv.startsAt <= nowIso && iv.endsAt > nowIso);
            const nextFuture = intervals.find((iv) => iv.startsAt > nowIso);
            const chosen = coveringNow || nextFuture || intervals[intervals.length - 1];
            const isExpired = chosen.endsAt <= nowIso;

            await tx`
              UPDATE public.digital_entitlements
              SET status = ${isExpired ? "expired" : "active"},
                  starts_at = ${chosen.startsAt},
                  expires_at = ${chosen.endsAt},
                  purchase_id = COALESCE(${chosen.latestPurchaseId}, purchase_id),
                  renewal_count = ${Math.max(0, remainingActive.length - 1)},
                  revoked_at = NULL,
                  revoke_reason = '',
                  updated_at = ${nowIso}
              WHERE user_id = ${userId} AND edition_year = 2027
            `;
          } else {
            await tx`
              UPDATE public.digital_entitlements
              SET status = 'revoked',
                  revoked_at = ${nowIso},
                  revoke_reason = ${params.message || `Bank transfer refunded (${refundRefClean})`},
                  updated_at = ${nowIso}
              WHERE user_id = ${userId} AND edition_year = 2027
            `;
          }
        }
      }
      if (payment.printed_order_id) {
        await tx`
          UPDATE public.printed_orders
          SET payment_status = 'refunded', refunded_at = ${nowIso}, updated_at = ${nowIso}
          WHERE id = ${Number(payment.printed_order_id)}
        `;
      }
    }

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'admin', ${params.admin.id}, ${params.admin.email},
        ${params.action}, ${currentStatus}, ${nextStatus},
        ${params.action === "refund"
          ? `Refund transfer confirmed (ref: ${refundRefClean}): ${params.message || "Administrator refund"}`
          : params.message || params.adminNotes || params.action},
        ${nowIso}
      )
    `;

    return { payment: formatBankTransferPayment(updated) };
  });
}

/**
 * Receipt retention safeguard: prunes binary base64 payloads for finalized payments
 * older than `retentionDays` (default 90 days) while preserving receipt_sha256, metadata,
 * and immutable audit history.
 */
export async function pruneExpiredBankTransferReceipts(
  sql: SqlClient,
  retentionDays = 90,
): Promise<{ prunedCount: number; freedBytes: number }> {
  const cutoffIso = new Date(Date.now() - Math.max(7, retentionDays) * 86400_000).toISOString();
  const nowIso = new Date().toISOString();
  return await sql.begin(async (tx) => {
    const victims = await tx`
      SELECT r.payment_id, r.size_bytes
      FROM public.bank_transfer_receipts r
      INNER JOIN public.bank_transfer_payments p ON p.id = r.payment_id
      WHERE p.status IN ('access_activated', 'verified', 'rejected', 'refunded', 'cancelled')
        AND r.uploaded_at < ${cutoffIso}
    `;
    if (victims.length === 0) return { prunedCount: 0, freedBytes: 0 };
    const ids = victims.map((v) => Number(v.payment_id));
    const freedBytes = victims.reduce((acc, v) => acc + Number(v.size_bytes || 0), 0);
    await tx`DELETE FROM public.bank_transfer_receipts WHERE payment_id = ANY(${ids})`;
    await tx`
      UPDATE public.bank_transfer_payments
      SET receipt_pruned_at = ${nowIso}, updated_at = ${nowIso}
      WHERE id = ANY(${ids})
    `;
    return { prunedCount: ids.length, freedBytes };
  });
}

// --- CSV Bank Statement Parser & Reconciliation Matcher ---

export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

export function parseCurrencyAmountToKobo(raw: string): number {
  const cleaned = String(raw || "")
    .replace(/[₦$£,\s]/g, "")
    .replace(/NGN|USD|GBP/gi, "")
    .trim();
  if (!cleaned || cleaned.startsWith("-")) return 0;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export async function importAndReconcileBankStatementCsv(
  sql: SqlClient,
  params: {
    admin: PublicAdmin;
    bankAccountId: number;
    fileName: string;
    csvText: string;
    dryRun: boolean;
    columnMap: {
      dateColumn: string;
      creditColumn: string;
      referenceColumn?: string;
      narrationColumn?: string;
      senderColumn?: string;
    };
  },
) {
  const [account] = await sql`
    SELECT * FROM public.bank_accounts WHERE id = ${params.bankAccountId} LIMIT 1
  `;
  if (!account) throw new HttpError(404, "Selected bank account not found.");

  const fileSha256 = sha256Hex(params.csvText);
  const existingImport = await sql`
    SELECT id, file_name, created_at FROM public.bank_statement_imports
    WHERE file_sha256 = ${fileSha256}
    LIMIT 1
  `;
  if (existingImport.length > 0 && !params.dryRun) {
    throw new HttpError(
      409,
      `This exact bank statement file was already imported on ${existingImport[0].created_at} (${existingImport[0].file_name}).`,
    );
  }

  const rows = parseCsvRows(params.csvText);
  if (rows.length < 2) {
    throw new HttpError(400, "CSV file must contain a header row and at least one transaction row.");
  }

  const headers = rows[0].map((h) => h.trim());
  const findCol = (name?: string) => {
    if (!name) return -1;
    const target = name.trim().toLowerCase();
    return headers.findIndex((h) => h.toLowerCase() === target);
  };

  const dateIdx = findCol(params.columnMap.dateColumn);
  const creditIdx = findCol(params.columnMap.creditColumn);
  const refIdx = findCol(params.columnMap.referenceColumn);
  const narrationIdx = findCol(params.columnMap.narrationColumn);
  const senderIdx = findCol(params.columnMap.senderColumn);

  if (dateIdx < 0 || creditIdx < 0) {
    throw new HttpError(400, "Mapped date column and credit amount column must exist in CSV headers.");
  }

  // Load candidate payments FOR THIS SPECIFIC BANK ACCOUNT, existing statement lines, and permanent allocations
  const [openPayments, existingLines, permanentAllocations] = await Promise.all([
    sql`
      SELECT * FROM public.bank_transfer_payments
      WHERE bank_account_id = ${params.bankAccountId}
        AND status IN ('awaiting_transfer', 'submitted', 'under_verification', 'clarification_requested', 'partial_payment', 'overpayment_review')
      ORDER BY id DESC
      LIMIT 300
    `,
    sql`
      SELECT l.line_fingerprint, l.normalized_ref
      FROM public.bank_statement_lines l
      INNER JOIN public.bank_statement_imports i ON i.id = l.import_id
      WHERE i.bank_account_id = ${params.bankAccountId}
    `,
    sql`
      SELECT normalized_bank_tx_ref, statement_line_fingerprint FROM public.bank_transaction_allocations
      WHERE bank_account_id = ${params.bankAccountId}
    `,
  ]);

  const seenFingerprints = new Set([
    ...existingLines.map((r) => String(r.line_fingerprint)),
    ...permanentAllocations.map((r) => String(r.statement_line_fingerprint || "")).filter(Boolean),
  ]);
  const allocatedRefs = new Set([
    ...existingLines.map((r) => String(r.normalized_ref || "")).filter(Boolean),
    ...permanentAllocations.map((r) => String(r.normalized_bank_tx_ref || "")).filter(Boolean),
  ]);

  const currency = String(account.currency || "NGN");
  const parsedLines: Array<{
    txDate: string;
    amountKobo: number;
    currency: string;
    referenceToken: string;
    normalizedRef: string;
    senderHint: string;
    narrationSummary: string;
    lineFingerprint: string;
    classification: StatementMatchClassification;
    suggestedPaymentId: number | null;
    suggestedPaymentReference: string | null;
  }> = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const amountKobo = parseCurrencyAmountToKobo(r[creditIdx] || "");
    if (amountKobo <= 0) continue; // Ignore debit/zero rows

    const txDate = (r[dateIdx] || "").slice(0, 32);
    const referenceToken = (refIdx >= 0 ? r[refIdx] || "" : "").slice(0, 80);
    const narrationSummary = (narrationIdx >= 0 ? r[narrationIdx] || "" : "").slice(0, 180);
    const senderHint = (senderIdx >= 0 ? r[senderIdx] || "" : "").slice(0, 80);
    const normalizedRef = normalizeTxReference(referenceToken);
    const normalizedNarrationKey = narrationSummary
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, " ")
      .trim()
      .slice(0, 80);
    const lineFingerprint = sha256Hex(
      `${params.bankAccountId}|${txDate}|${amountKobo}|${normalizedRef || normalizedNarrationKey}`,
    );
    const syntheticFpRef = `STMTFP${lineFingerprint.slice(0, 24).toUpperCase()}`;

    let classification: StatementMatchClassification = "unmatched";
    let suggestedPaymentId: number | null = null;
    let suggestedPaymentReference: string | null = null;

    if (
      seenFingerprints.has(lineFingerprint) ||
      allocatedRefs.has(syntheticFpRef) ||
      (normalizedRef && allocatedRefs.has(normalizedRef))
    ) {
      classification = "duplicate_transaction";
    } else {
      const hay = `${referenceToken} ${narrationSummary}`.toUpperCase();
      const refCandidate = openPayments.find((p) => {
        const payRef = String(p.payment_reference || "").toUpperCase();
        const txNorm = String(p.normalized_tx_ref || "");
        return (
          (payRef && hay.includes(payRef)) ||
          (normalizedRef && txNorm && normalizedRef === txNorm)
        );
      });

      if (refCandidate) {
        suggestedPaymentId = Number(refCandidate.id);
        suggestedPaymentReference = String(refCandidate.payment_reference);
        if (Number(refCandidate.expected_amount_kobo) === amountKobo) {
          classification = "strong_match";
        } else {
          classification = "amount_mismatch";
        }
      } else {
        const amtCandidate = openPayments.find((p) => Number(p.expected_amount_kobo) === amountKobo);
        if (amtCandidate) {
          suggestedPaymentId = Number(amtCandidate.id);
          suggestedPaymentReference = String(amtCandidate.payment_reference);
          classification = "possible_match";
        }
      }
    }

    parsedLines.push({
      txDate,
      amountKobo,
      currency,
      referenceToken,
      normalizedRef,
      senderHint,
      narrationSummary,
      lineFingerprint,
      classification,
      suggestedPaymentId,
      suggestedPaymentReference,
    });
  }

  const summary = {
    totalRows: rows.length - 1,
    creditRows: parsedLines.length,
    strongMatches: parsedLines.filter((l) => l.classification === "strong_match").length,
    possibleMatches: parsedLines.filter((l) => l.classification === "possible_match").length,
    amountMismatches: parsedLines.filter((l) => l.classification === "amount_mismatch").length,
    duplicates: parsedLines.filter((l) => l.classification === "duplicate_transaction").length,
    unmatched: parsedLines.filter((l) => l.classification === "unmatched").length,
    duplicateFileWarning: existingImport.length > 0,
  };

  if (params.dryRun) {
    return {
      dryRun: true,
      headers,
      summary,
      lines: parsedLines,
    };
  }

  const nowIso = new Date().toISOString();
  const saved = await sql.begin(async (tx) => {
    const [imp] = await tx`
      INSERT INTO public.bank_statement_imports (
        bank_account_id, uploaded_by_admin_id, file_name, file_sha256,
        total_rows, credit_rows, matched_rows, created_at
      ) VALUES (
        ${params.bankAccountId}, ${params.admin.id}, ${params.fileName.slice(0, 140)}, ${fileSha256},
        ${summary.totalRows}, ${summary.creditRows}, ${summary.strongMatches + summary.possibleMatches}, ${nowIso}
      )
      RETURNING *
    `;

    const insertedLines: Array<Record<string, unknown>> = [];
    for (const line of parsedLines) {
      if (line.classification === "duplicate_transaction" && seenFingerprints.has(line.lineFingerprint)) {
        continue;
      }
      const rowsIns = await tx`
        INSERT INTO public.bank_statement_lines (
          import_id, tx_date, amount_kobo, currency, reference_token, normalized_ref,
          sender_hint, narration_summary, line_fingerprint, match_classification,
          suggested_payment_id, created_at
        ) VALUES (
          ${Number(imp.id)}, ${line.txDate}, ${line.amountKobo}, ${line.currency},
          ${line.referenceToken}, ${line.normalizedRef}, ${line.senderHint},
          ${line.narrationSummary}, ${line.lineFingerprint}, ${line.classification},
          ${line.suggestedPaymentId}, ${nowIso}
        )
        ON CONFLICT (line_fingerprint) DO NOTHING
        RETURNING *
      `;
      if (rowsIns[0]) insertedLines.push(rowsIns[0]);
    }
    return { importRecord: imp, lines: insertedLines };
  });

  return {
    dryRun: false,
    summary,
    importRecord: saved.importRecord,
    lines: saved.lines,
  };
}

/**
 * Safely cancels an incomplete, unsubmitted digital bank transfer so the customer
 * can restart checkout with a fresh reference when no transfer has been made yet.
 * Retains both bank_transfer_payments and digital_purchases permanently for audit
 * and reconciliation, and blocks cancellation if proof, verification, or bank
 * statement allocation already exists.
 */
export async function cancelIncompleteBankTransfer(
  sql: SqlClient,
  params: {
    paymentId: number;
    userId: number;
    userEmail: string;
    reason?: string;
  },
) {
  const nowIso = new Date().toISOString();
  const note =
    (params.reason || "").trim().slice(0, 240) ||
    "Cancelled incomplete checkout by customer before transfer proof submission.";

  return await sql.begin(async (tx) => {
    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments
      WHERE id = ${params.paymentId}
      FOR UPDATE
    `;
    if (!payment) {
      throw new HttpError(404, "Bank transfer payment not found.");
    }
    if (!payment.user_id || Number(payment.user_id) !== params.userId) {
      throw new HttpError(403, "You do not have permission to cancel this payment.");
    }
    if (String(payment.order_kind) !== "digital_edition") {
      throw new HttpError(400, "Only incomplete digital edition bank transfers can be cancelled here.");
    }
    const currentStatus = String(payment.status || "");
    if (!["awaiting_transfer", "clarification_requested"].includes(currentStatus)) {
      throw new HttpError(
        409,
        "Only incomplete transfers awaiting submission can be cancelled. Contact support if you need assistance.",
      );
    }
    if (
      Number(payment.submission_count || 0) > 0 ||
      Boolean(payment.funds_received_confirmed) ||
      Boolean(payment.verified_at) ||
      Boolean(payment.activated_at)
    ) {
      throw new HttpError(
        409,
        "Transfer details or verification already exist for this reference, so it cannot be cancelled.",
      );
    }

    const allocations = await tx`
      SELECT id FROM public.bank_transaction_allocations
      WHERE payment_id = ${params.paymentId}
      LIMIT 1
    `;
    if (allocations.length > 0) {
      throw new HttpError(
        409,
        "This payment reference already has a bank reconciliation record and cannot be cancelled.",
      );
    }

    const [updated] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = 'cancelled',
          customer_note = CASE
            WHEN COALESCE(customer_note, '') = '' THEN ${note}
            ELSE customer_note || ' | ' || ${note}
          END,
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    if (payment.digital_purchase_id) {
      await tx`
        UPDATE public.digital_purchases
        SET status = 'failed',
            payer_note = ${note},
            updated_at = ${nowIso}
        WHERE id = ${Number(payment.digital_purchase_id)}
          AND status IN ('pending', 'verifying_transfer')
      `;
    }

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label, event_type,
        from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'reader', ${params.userId}, ${params.userEmail},
        'cancelled_by_customer', ${currentStatus}, 'cancelled', ${note}, ${nowIso}
      )
    `;

    const [account] = await tx`
      SELECT * FROM public.bank_accounts WHERE id = ${Number(updated.bank_account_id)} LIMIT 1
    `;

    return {
      ok: true,
      payment: formatBankTransferPayment(updated, account),
      message:
        "Previous incomplete reference cancelled and retained for reconciliation. You may now start a fresh transfer checkout.",
    };
  });
}


/**
 * Streamlined Admin Manual Payment Verification & Online Access Activation (WhatsApp-Assisted Bank Transfer).
 * - Atomic & idempotent: activates/extends 12-month subscription, records verified payment + allocation in one DB transaction.
 * - Prevents duplicate transaction reference reuse permanently via bank_transaction_allocations.
 * - Locates existing customer account or securely provisions a new account (never emails passwords; issues secure 6-digit setup code).
 * - Decouples Resend email delivery outside the transaction so email failures never duplicate or roll back payments/entitlements.
 */
export async function manualVerifyAndActivateOnlineAccess(
  sql: SqlClient,
  config: EdgeEnvConfig,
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
    receipt?: {
      fileName: string;
      mimeType: string;
      contentBase64: string;
    } | null;
    emailSenderOverride?: (payload: {
      recipientEmail: string;
      templateKey: "online_access_confirmed" | "online_access_renewed" | "online_access_account_setup";
      subject: string;
      htmlBody: string;
      textBody: string;
      idempotencyKey: string;
    }) => Promise<void>;
  },
) {
  const expectedCurrency = COUNTRY_CURRENCY_MAP[params.paymentCountry];
  if (params.currency !== expectedCurrency) {
    throw new HttpError(
      400,
      `${COUNTRY_NAME_MAP[params.paymentCountry]} payments must use ${expectedCurrency} currency.`,
    );
  }

  const email = params.customerEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid customer email address.");
  }

  const amountMinor = Math.trunc(params.amountMinor);
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    throw new HttpError(400, "Actual amount received must be greater than zero.");
  }

  const rawTxRef = params.transactionReference.trim();
  const normalizedTxRef = normalizeTxReference(rawTxRef);
  if (normalizedTxRef.length < 4) {
    throw new HttpError(
      400,
      "Enter a valid verified bank transaction reference (at least 4 alphanumeric characters).",
    );
  }

  const parsedDate = new Date(params.paymentDate);
  if (Number.isNaN(parsedDate.getTime())) {
    throw new HttpError(400, "Enter a valid payment date.");
  }
  const paymentDateIso = parsedDate.toISOString();

  const validatedReceipt = params.receipt ? validateReceiptUpload(params.receipt) : null;
  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const settings = await getAppSettings(sql);
  const durationMonths = Math.max(1, settings.digitalAccessDurationMonths || 12);
  const configuredPriceMinor = getDigitalPriceForCurrency(settings, params.currency);
  const idempotencyHash = params.idempotencyKey?.trim()
    ? sha256Hex(`manual:${params.idempotencyKey.trim()}`).slice(0, 12).toUpperCase()
    : null;

  const committed = await sql.begin(async (tx) => {
    // Resolve receiving bank account matching country/currency
    let account: Record<string, unknown> | undefined;
    if (params.bankAccountId) {
      const [found] = await tx`
        SELECT * FROM public.bank_accounts WHERE id = ${params.bankAccountId} LIMIT 1
      `;
      if (!found) throw new HttpError(404, "Selected receiving bank account was not found.");
      if (String(found.currency) !== params.currency) {
        throw new HttpError(
          400,
          `Selected bank account currency (${String(found.currency)}) does not match payment currency (${params.currency}).`,
        );
      }
      account = found;
    } else {
      const candidates = await tx`
        SELECT * FROM public.bank_accounts
        WHERE currency = ${params.currency}
          AND country = ${params.paymentCountry}
        ORDER BY enabled DESC, is_default DESC, id ASC
        LIMIT 1
      `;
      account = candidates[0];
    }

    if (!account) {
      throw new HttpError(
        400,
        `No receiving bank account is configured for ${COUNTRY_NAME_MAP[params.paymentCountry]} (${params.currency}). Add one in Payment Settings first.`,
      );
    }

    const bankAccountId = Number(account.id);

    // Serialize concurrent manual verifications on the same (bankAccount, txRef) and customer email
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`manual-tx:${bankAccountId}:${normalizedTxRef}`}))`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`manual-email:${email}`}))`;

    // Check permanent non-reusable bank transaction allocation ledger
    const existingAllocs = await tx`
      SELECT a.*, p.customer_email, p.currency AS p_currency, p.verified_amount_kobo, p.payment_reference,
             p.payment_country AS p_country, p.receipt_number, p.user_id, p.digital_purchase_id
      FROM public.bank_transaction_allocations a
      INNER JOIN public.bank_transfer_payments p ON p.id = a.payment_id
      WHERE a.bank_account_id = ${bankAccountId}
        AND a.normalized_bank_tx_ref = ${normalizedTxRef}
      LIMIT 1
    `;
    if (existingAllocs.length > 0) {
      const existing = existingAllocs[0];
      const sameIdempotency =
        Boolean(idempotencyHash) &&
        String(existing.payment_reference || "") === `BLT-WA-${idempotencyHash}` &&
        String(existing.customer_email || "").toLowerCase() === email &&
        String(existing.p_currency || "") === params.currency &&
        Number(existing.verified_amount_kobo || 0) === amountMinor;
      if (sameIdempotency) {
        const [existingPayment] = await tx`
          SELECT * FROM public.bank_transfer_payments WHERE id = ${Number(existing.payment_id)} LIMIT 1
        `;
        const [existingEnt] = existing.user_id
          ? await tx`
              SELECT * FROM public.digital_entitlements
              WHERE user_id = ${Number(existing.user_id)} AND edition_year = 2027
              ORDER BY id DESC LIMIT 1
            `
          : [];
        return {
          replayed: true,
          accountCreated: false,
          isRenewal: false,
          setupCode: null as string | null,
          user: {
            id: Number(existing.user_id),
            email,
            name: String(existingPayment?.customer_name || "Reader"),
          },
          payment: existingPayment,
          account,
          entitlement: existingEnt || null,
        };
      }
      throw new HttpError(
        409,
        `Bank transaction reference '${rawTxRef}' is already permanently allocated to payment #${existing.payment_id} (${String(existing.status)}) and cannot be reused.`,
      );
    }

    // Check receipt storage quota if receipt attached
    if (validatedReceipt) {
      const [quotaRow] = await tx`
        SELECT COALESCE(SUM(octet_length(content_base64)), 0)::bigint AS used_bytes
        FROM public.bank_transfer_receipts
      `;
      const usedBytes = Number(quotaRow?.used_bytes || 0);
      if (usedBytes + utf8ByteLength(validatedReceipt.contentBase64) > MAX_TOTAL_RECEIPT_STORAGE_BYTES) {
        throw new HttpError(
          507,
          "Receipt storage quota has been reached. Prune archived receipts before uploading new attachments.",
        );
      }
    }

    // Locate existing reader or securely provision a new reader account (never emailing passwords)
    const existingUsers = await tx`
      SELECT * FROM public.users
      WHERE lower(email) = ${email} AND role = 'reader'
      LIMIT 1
      FOR UPDATE
    `;

    let userId: number;
    let userName: string;
    let accountCreated = false;
    let setupCode: string | null = null;

    if (existingUsers.length > 0) {
      const u = existingUsers[0];
      userId = Number(u.id);
      userName = String(u.name || params.customerName || email.split("@")[0] || "Reader");
    } else {
      accountCreated = true;
      const fallbackName = email
        .split("@")[0]
        .replace(/[._-]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase())
        .slice(0, 80) || "Reader";
      userName = (params.customerName || "").trim() || fallbackName;
      // High-entropy random secret hashed immediately — never logged, returned, or sent via email
      const unguessableHash = await hashPassword(newToken(32));
      const [createdUser] = await tx`
        INSERT INTO public.users (
          name, email, password_hash, role, legacy_admin_status, status,
          suspended_reason, age_group, guardian_consent_confirmed, created_at, updated_at
        ) VALUES (
          ${userName}, ${email}, ${unguessableHash}, 'reader', 'none', 'active',
          '', '18_25', true, ${nowIso}, ${nowIso}
        )
        RETURNING id, name, email
      `;
      userId = Number(createdUser.id);
      await tx`
        INSERT INTO public.notification_preferences (user_id, updated_at)
        VALUES (${userId}, ${nowIso})
        ON CONFLICT (user_id) DO NOTHING
      `;

      // Issue a secure single-use 6-digit setup verification code (valid 24 hours) for passwordless onboarding
      const secret = requirePasswordResetHmacKey(config);
      setupCode = generateSixDigitCode();
      const challengeSalt = newToken(16);
      const codeHmac = hmacHex("sha256", secret, `reader:${email}:${challengeSalt}:${setupCode}`);
      const setupExpiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
      await tx`
        UPDATE public.password_reset_codes
        SET status = 'invalidated', invalidated_at = ${nowIso}
        WHERE actor_type = 'reader' AND email = ${email} AND status = 'active'
      `;
      await tx`
        INSERT INTO public.password_reset_codes (
          actor_type, user_id, admin_id, email, code_hmac, challenge_salt,
          attempt_count, max_attempts, status, request_ip, expires_at, created_at
        ) VALUES (
          'reader', ${userId}, NULL, ${email}, ${codeHmac}, ${challengeSalt},
          0, 5, 'active', 'admin-manual-activation', ${setupExpiresAt}, ${nowIso}
        )
      `;
    }

    const paymentReference = idempotencyHash
      ? `BLT-WA-${idempotencyHash}`
      : `BLT-WA-${dateCompact}-${newToken(3).toUpperCase()}`;

    // Serialize entitlement window updates for this reader
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-entitlement:${userId}:2027`}))`;

    const existingEnts = await tx`
      SELECT * FROM public.digital_entitlements
      WHERE user_id = ${userId} AND edition_year = 2027 AND status = 'active'
      ORDER BY id DESC LIMIT 1
      FOR UPDATE
    `;
    const currentEnt = existingEnts[0];
    const latestActivePeriod = await tx`
      SELECT period_ends_at FROM public.digital_entitlement_periods
      WHERE user_id = ${userId} AND edition_year = 2027 AND status = 'active'
      ORDER BY period_ends_at DESC
      LIMIT 1
    `;
    const latestEndIso = String(
      latestActivePeriod[0]?.period_ends_at || currentEnt?.expires_at || "",
    );
    const isRenewal = Boolean(latestEndIso && latestEndIso > nowIso);

    let periodStartsAt: string;
    let periodEndsAt: string;
    let entitlementStartsAt: string;
    let entitlementExpiresAt: string;

    if (isRenewal && currentEnt) {
      entitlementStartsAt = String(currentEnt.starts_at);
      periodStartsAt = latestEndIso;
      periodEndsAt = addCalendarMonths(new Date(latestEndIso), durationMonths).toISOString();
      entitlementExpiresAt = periodEndsAt;
    } else {
      const win = computeEntitlementWindow(new Date(nowIso), durationMonths);
      entitlementStartsAt = win.startsAt;
      entitlementExpiresAt = win.expiresAt;
      periodStartsAt = win.startsAt;
      periodEndsAt = win.expiresAt;
    }

    const adminNotes = (params.adminNotes || "").trim();

    // Create verified digital_purchases row
    const [purchase] = await tx`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency, payment_country,
        payment_method, reference, transfer_reference, payer_note, status,
        admin_notes, verified_by_admin_id, verified_at, duration_months,
        is_renewal, period_start_at, period_end_at, created_at, updated_at
      ) VALUES (
        ${userId}, 'digital_2027', 'The Balanced Life Devotional — 2027 Digital Edition',
        ${amountMinor}, ${params.currency}, ${params.paymentCountry},
        'bank_transfer', ${paymentReference}, ${rawTxRef},
        ${`WhatsApp-assisted bank transfer (${COUNTRY_NAME_MAP[params.paymentCountry]})`},
        'succeeded', ${adminNotes}, ${params.admin.id}, ${nowIso}, ${durationMonths},
        ${isRenewal}, ${periodStartsAt}, ${periodEndsAt}, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    const purchaseId = Number(purchase.id);

    // Create verified bank_transfer_payments row
    const [insertedPayment] = await tx`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, payment_country, payment_channel,
        user_id, digital_purchase_id, bank_account_id,
        customer_name, customer_email, expected_amount_kobo, currency,
        submitted_amount_kobo, verified_amount_kobo, status,
        sender_name, sender_bank, transaction_reference, normalized_tx_ref,
        confirmed_bank_tx_ref, normalized_confirmed_bank_tx_ref,
        transfer_date, customer_note, submitted_at, submission_count,
        has_receipt, receipt_file_name, receipt_mime_type, receipt_size_bytes,
        receipt_sha256, receipt_uploaded_at, funds_received_confirmed,
        verified_by_admin_id, verified_at, activated_at, admin_notes,
        created_at, updated_at
      ) VALUES (
        ${paymentReference}, 'digital_edition', ${params.paymentCountry}, 'whatsapp_manual',
        ${userId}, ${purchaseId}, ${bankAccountId},
        ${userName}, ${email}, ${configuredPriceMinor || amountMinor}, ${params.currency},
        ${amountMinor}, ${amountMinor}, 'access_activated',
        ${userName}, ${String(account.bank_name || "")}, ${rawTxRef}, ${normalizedTxRef},
        ${rawTxRef}, ${normalizedTxRef},
        ${paymentDateIso}, 'Verified manually by administrator via WhatsApp bank transfer', ${nowIso}, 1,
        ${Boolean(validatedReceipt)}, ${validatedReceipt?.fileName || ""}, ${validatedReceipt?.mimeType || ""},
        ${validatedReceipt?.sizeBytes || 0}, ${validatedReceipt?.sha256 || ""},
        ${validatedReceipt ? nowIso : null}, true,
        ${params.admin.id}, ${nowIso}, ${nowIso}, ${adminNotes},
        ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    const paymentId = Number(insertedPayment.id);
    const receiptNumber = `BLR-${dateCompact}-${String(paymentId).padStart(6, "0")}`;

    const [payment] = await tx`
      UPDATE public.bank_transfer_payments
      SET receipt_number = ${receiptNumber}
      WHERE id = ${paymentId}
      RETURNING *
    `;

    // Permanent non-reusable bank transaction allocation
    try {
      await tx`
        INSERT INTO public.bank_transaction_allocations (
          bank_account_id, normalized_bank_tx_ref, raw_bank_tx_ref,
          payment_id, verified_amount_kobo, currency,
          status, allocated_by_admin_id, allocated_at, updated_at
        ) VALUES (
          ${bankAccountId}, ${normalizedTxRef}, ${rawTxRef},
          ${paymentId}, ${amountMinor}, ${params.currency},
          'allocated', ${params.admin.id}, ${nowIso}, ${nowIso}
        )
      `;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "23505") {
        throw new HttpError(
          409,
          `Duplicate bank transaction allocation: '${rawTxRef}' has already been permanently claimed.`,
        );
      }
      throw err;
    }

    if (validatedReceipt) {
      await tx`
        INSERT INTO public.bank_transfer_receipts (
          payment_id, file_name, mime_type, size_bytes, sha256, content_base64, uploaded_at
        ) VALUES (
          ${paymentId}, ${validatedReceipt.fileName}, ${validatedReceipt.mimeType},
          ${validatedReceipt.sizeBytes}, ${validatedReceipt.sha256},
          ${validatedReceipt.contentBase64}, ${nowIso}
        )
      `;
    }

    // Activate or extend 12-calendar-month digital entitlement (identical across NGN, USD, GBP)
    let entitlement: Record<string, unknown> | null = null;
    if (isRenewal && currentEnt) {
      const [ent] = await tx`
        UPDATE public.digital_entitlements
        SET expires_at = ${entitlementExpiresAt},
            purchase_id = ${purchaseId},
            status = 'active',
            renewal_count = renewal_count + 1,
            updated_at = ${nowIso}
        WHERE id = ${Number(currentEnt.id)}
        RETURNING *
      `;
      entitlement = (ent as Record<string, unknown>) || null;
    } else {
      const [ent] = await tx`
        INSERT INTO public.digital_entitlements (
          user_id, purchase_id, edition_year, access_type, access_scope, status,
          starts_at, expires_at, duration_months, renewal_count,
          legacy_persistent, legacy_review_required,
          granted_by_admin_id, grant_reason, granted_at, updated_at
        ) VALUES (
          ${userId}, ${purchaseId}, 2027, 'paid', 'edition_2027', 'active',
          ${entitlementStartsAt}, ${entitlementExpiresAt}, ${durationMonths}, 0,
          false, false, ${params.admin.id},
          ${adminNotes || `Manual WhatsApp bank transfer ${receiptNumber}`},
          ${nowIso}, ${nowIso}
        )
        ON CONFLICT (user_id, edition_year) DO UPDATE SET
          purchase_id = EXCLUDED.purchase_id,
          access_type = 'paid',
          status = 'active',
          starts_at = EXCLUDED.starts_at,
          expires_at = EXCLUDED.expires_at,
          duration_months = EXCLUDED.duration_months,
          granted_by_admin_id = EXCLUDED.granted_by_admin_id,
          grant_reason = EXCLUDED.grant_reason,
          granted_at = EXCLUDED.granted_at,
          revoked_at = NULL,
          revoke_reason = '',
          updated_at = EXCLUDED.updated_at
        RETURNING *
      `;
      entitlement = (ent as Record<string, unknown>) || null;
    }

    await tx`
      INSERT INTO public.digital_entitlement_periods (
        user_id, entitlement_id, purchase_id, bank_transfer_payment_id,
        edition_year, period_starts_at, period_ends_at, duration_months,
        status, created_at
      ) VALUES (
        ${userId}, ${entitlement ? Number(entitlement.id) : null}, ${purchaseId}, ${paymentId},
        2027, ${periodStartsAt}, ${periodEndsAt}, ${durationMonths},
        'active', ${nowIso}
      )
    `;

    // Immutable bank transfer audit event
    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${paymentId}, 'admin', ${params.admin.id}, ${params.admin.email},
        'manual_whatsapp_verified', 'none', 'access_activated',
        ${`Manual WhatsApp bank transfer verified (${formatCurrencyAmount(amountMinor, params.currency)}, ${COUNTRY_NAME_MAP[params.paymentCountry]}, bank tx: ${rawTxRef}, receipt ${receiptNumber}, account ${accountCreated ? "provisioned" : "existing"}${isRenewal ? ", renewed +12m" : ""})`},
        ${nowIso}
      )
    `;

    // In-app notification for the reader
    await tx`
      INSERT INTO public.notification_events (
        user_id, category, title, body, action_url, dedupe_key, push_status, created_at
      ) VALUES (
        ${userId},
        'digital_purchase',
        ${isRenewal ? "Online reading access renewed" : "2027 Online reading access activated"},
        ${`Your bank transfer (${receiptNumber}) has been verified and your ${durationMonths}-month devotional access is now active.`},
        '/dashboard',
        ${`btp-verified:${paymentId}`},
        'pending',
        ${nowIso}
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;

    return {
      replayed: false,
      accountCreated,
      isRenewal,
      setupCode,
      user: { id: userId, email, name: userName },
      payment,
      account,
      entitlement,
    };
  });

  // Decoupled post-commit transactional email delivery (failures NEVER roll back or duplicate payment/subscription)
  let emailStatus: "queued" | "skipped_replay" | "failed" = committed.replayed
    ? "skipped_replay"
    : "queued";
  let emailError = "";

  if (!committed.replayed) {
    const fmtAmount = formatCurrencyAmount(amountMinor, params.currency);
    const templateKey:
      | "online_access_account_setup"
      | "online_access_renewed"
      | "online_access_confirmed" = committed.accountCreated
      ? "online_access_account_setup"
      : committed.isRenewal
        ? "online_access_renewed"
        : "online_access_confirmed";

    const setupUrl = `${config.appOrigin.replace(/\/$/, "")}/forgot-password?email=${encodeURIComponent(email)}&setup=1`;
    const rendered = renderEmailTemplate(
      templateKey,
      {
        name: committed.user.name,
        email,
        amount: fmtAmount,
        country: COUNTRY_NAME_MAP[params.paymentCountry],
        paymentMethod: "WhatsApp-Assisted Bank Transfer",
        receiptNumber: String(committed.payment.receipt_number || ""),
        reference: String(committed.payment.payment_reference || ""),
        expiresAt: String(committed.entitlement?.expires_at || "").slice(0, 10),
        setupCode: committed.setupCode || "",
        setupUrl,
      },
      config.appOrigin,
    );
    const emailIdempotencyKey = `btp-manual-email:${Number(committed.payment.id)}:${templateKey}`;

    try {
      if (params.emailSenderOverride) {
        await params.emailSenderOverride({
          recipientEmail: email,
          templateKey,
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: emailIdempotencyKey,
        });
      } else {
        await enqueueEmail(sql, {
          userId: committed.user.id,
          createdByAdminId: params.admin.id,
          recipientEmail: email,
          recipientName: committed.user.name,
          templateKey,
          channelKind: "transactional",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: emailIdempotencyKey,
        });
      }
      emailStatus = "queued";
    } catch (err) {
      emailStatus = "failed";
      emailError = err instanceof Error ? err.message : "Email dispatch failed";
      logStructuredError({
        service: "balanced-life-api",
        requestId: `manual-pay-${Number(committed.payment.id)}`,
        route: "/api/v1/admin/payments/manual-activate",
        statusCode: 502,
        error: err,
      });
    }
  }

  const resolvedEmailTemplate:
    | "online_access_confirmed"
    | "online_access_renewed"
    | "online_access_account_setup" = committed.accountCreated
    ? "online_access_account_setup"
    : committed.isRenewal
      ? "online_access_renewed"
      : "online_access_confirmed";

  return {
    replayed: committed.replayed,
    accountCreated: committed.accountCreated,
    isRenewal: committed.isRenewal,
    user: committed.user,
    payment: formatBankTransferPayment(committed.payment, committed.account),
    entitlement: committed.entitlement
      ? {
          id: Number(committed.entitlement.id),
          status: String(committed.entitlement.status || "active"),
          startsAt: String(committed.entitlement.starts_at || ""),
          expiresAt: String(committed.entitlement.expires_at || ""),
          durationMonths: Number(committed.entitlement.duration_months || durationMonths),
          renewalCount: Number(committed.entitlement.renewal_count || 0),
        }
      : null,
    emailStatus,
    emailTemplate: resolvedEmailTemplate,
    emailError: emailError || undefined,
  };
}

export function buildGuestPaymentWhatsAppMessage(params: {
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

export function mapCustomerPaymentStatus(rawStatus: string): {
  displayStatus:
    | "awaiting_verification"
    | "clarification_requested"
    | "manual_reconciliation"
    | "verified"
    | "rejected"
    | "refunded"
    | "cancelled";
  statusLabel: string;
} {
  if (rawStatus === "verified" || rawStatus === "access_activated") {
    return { displayStatus: "verified", statusLabel: "Payment Verified" };
  }
  if (rawStatus === "manual_reconciliation") {
    return {
      displayStatus: "manual_reconciliation",
      statusLabel: "Manual Reconciliation Required",
    };
  }
  if (rawStatus === "clarification_requested") {
    return {
      displayStatus: "clarification_requested",
      statusLabel: "Clarification Requested",
    };
  }
  if (rawStatus === "rejected") {
    return { displayStatus: "rejected", statusLabel: "Payment Rejected" };
  }
  if (rawStatus === "refunded") {
    return { displayStatus: "refunded", statusLabel: "Payment Refunded" };
  }
  if (rawStatus === "cancelled") {
    return { displayStatus: "cancelled", statusLabel: "Cancelled" };
  }
  return {
    displayStatus: "awaiting_verification",
    statusLabel: "Awaiting Verification",
  };
}

/**
 * Phase 1: Persistent guest Online Access payment request.
 * - Requires NO registration or login.
 * - Saves a persistent bank_transfer_payments row (status = 'submitted', channel = 'online_access_guest')
 *   with a unique reference BEFORE the customer opens WhatsApp.
 * - Prevents duplicates via idempotencyKey and open-request deduplication within 30 minutes.
 * - Issues a scoped statusToken for secure status polling without exposing any other customer's records.
 * - Creates an admin in-app notification for new pending payments.
 */
function formatGuestPaymentResponse(params: {
  reused: boolean;
  payment: Record<string, unknown>;
  bankAccount: ReturnType<typeof formatBankAccount>;
  statusToken?: string;
  whatsappDigits: string;
  whatsappDisplay: string;
  fallbackNowIso?: string;
}) {
  const { payment, bankAccount, whatsappDigits, whatsappDisplay } = params;
  const currency = String(payment.currency || bankAccount.currency || "NGN") as PaymentCurrency;
  const rawCountry = String(payment.payment_country || bankAccount.country || "").toUpperCase();
  const country = (
    rawCountry === "NG" || rawCountry === "US" || rawCountry === "GB"
      ? rawCountry
      : CURRENCY_COUNTRY_MAP[currency] || "NG"
  ) as PaymentCountry;
  const email = String(payment.customer_email || "").trim().toLowerCase();
  const paymentRef = String(payment.payment_reference || "");
  const expectedAmountMinor = Number(payment.expected_amount_kobo || 0);
  const formattedAmount = formatCurrencyAmount(expectedAmountMinor, currency);
  const statusInfo = mapCustomerPaymentStatus(String(payment.status || "submitted"));
  const whatsappMessage = buildGuestPaymentWhatsAppMessage({
    email,
    paymentReference: paymentRef,
    countryName: COUNTRY_NAME_MAP[country],
    currency,
    formattedAmount,
  });
  const whatsappUrl = `https://wa.me/${whatsappDigits}?text=${encodeURIComponent(whatsappMessage)}`;

  return {
    reused: params.reused,
    paymentId: Number(payment.id),
    paymentReference: paymentRef,
    status: statusInfo.displayStatus,
    statusLabel: statusInfo.statusLabel,
    rawStatus: String(payment.status || "submitted"),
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
    createdAt: String(payment.created_at || params.fallbackNowIso || ""),
    verifiedAt: payment.verified_at ? String(payment.verified_at) : null,
    receiptNumber: payment.receipt_number ? String(payment.receipt_number) : null,
    clarificationMessage:
      statusInfo.displayStatus === "clarification_requested" ||
      statusInfo.displayStatus === "manual_reconciliation"
        ? String(payment.clarification_message || "")
        : "",
    rejectionReason:
      statusInfo.displayStatus === "rejected"
        ? String(payment.rejection_reason || "")
        : "",
    whatsappMessage,
    whatsappUrl,
    whatsappDisplay,
  };
}

export async function createGuestOnlineAccessPaymentRequest(
  sql: SqlClient,
  config: EdgeEnvConfig,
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

  // Enforce pilot/eligibility restrictions consistently with other bank-transfer endpoints
  if (!isBankTransferAllowedForUser(config, params.user ?? null)) {
    throw new HttpError(
      403,
      "Direct bank transfer checkout is currently restricted to authorized accounts.",
    );
  }

  const cleanIdempotencyKey = (params.idempotencyKey || "").trim();
  if (cleanIdempotencyKey && cleanIdempotencyKey.length < 16) {
    throw new HttpError(400, "Invalid payment attempt idempotency key.");
  }
  const idempotencyKeyHash = cleanIdempotencyKey
    ? tokenHash(`guest-oa-req:${email}:${country}:${cleanIdempotencyKey}`)
    : "";

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const ipHash = tokenHash(`guest-pay-ip:${params.ip || "unknown"}`);
  const emailActorHash = tokenHash(`guest-pay-email:${email}`);
  const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
  const emailActorKey = `guest_payment_request:${emailActorHash}`;

  const settings = await getAppSettings(sql);
  const whatsappDigits =
    normalizeWhatsappDigits(settings.whatsappSupportNumber || "+2349055002143") ||
    "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  // 1. Exact idempotency key replay FIRST — always returns the ORIGINAL saved payment details
  //    (amount, bank account, reference) even if admin later updated pricing/accounts or paused checkout.
  if (idempotencyKeyHash) {
    const existingRows = await sql`
      SELECT * FROM public.bank_transfer_payments
      WHERE idempotency_key_hash = ${idempotencyKeyHash}
      LIMIT 1
    `;
    if (existingRows.length > 0) {
      const existing = existingRows[0];
      const [savedAccountRow] = await sql`
        SELECT * FROM public.bank_accounts
        WHERE id = ${Number(existing.bank_account_id)}
        LIMIT 1
      `;
      if (!savedAccountRow) {
        throw new HttpError(500, "Original receiving bank account record could not be loaded.");
      }
      const freshToken = newToken(24);
      await sql`
        UPDATE public.bank_transfer_payments
        SET status_token_hash = ${tokenHash(freshToken)}, updated_at = ${nowIso}
        WHERE id = ${Number(existing.id)}
      `;
      return formatGuestPaymentResponse({
        reused: true,
        payment: existing,
        bankAccount: formatBankAccount(savedAccountRow),
        statusToken: freshToken,
        whatsappDigits,
        whatsappDisplay,
        fallbackNowIso: nowIso,
      });
    }
  }

  // 2. Abuse rate limits (per IP & per email)
  const [ipRateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key LIKE 'guest_payment_request:%' AND ip_hash = ${ipHash} AND created_at > ${oneHourAgo}
  `;
  if (Number(ipRateRow?.cnt || 0) >= 15) {
    throw new HttpError(429, "Too many payment requests from this network. Please wait a few minutes and try again.");
  }
  const [emailRateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key = ${emailActorKey} AND created_at > ${oneHourAgo}
  `;
  if (Number(emailRateRow?.cnt || 0) >= 8) {
    throw new HttpError(429, "Too many payment requests for this email address. Please check your existing payment status or wait a few minutes.");
  }

  // 3. Enforce availability & bank-transfer enablement consistently with /api/v1/config
  if (settings.digitalEditionAvailability !== "available" || !settings.bankTransferEnabled) {
    throw new HttpError(400, "Online Access bank transfer payments are currently paused.");
  }

  const priceMinor = getDigitalPriceForCurrency(settings, currency);
  if (!priceMinor || priceMinor <= 0) {
    throw new HttpError(400, `${COUNTRY_NAME_MAP[country]} (${currency}) pricing is currently unavailable.`);
  }

  const accounts = await sql`
    SELECT * FROM public.bank_accounts
    WHERE enabled = true AND country = ${country} AND currency = ${currency}
    ORDER BY is_default DESC, id ASC
  `;
  const matchingAccount = accounts.find((acc) => {
    const formatted = formatBankAccount(acc);
    return isBankAccountCompleteForCustomer(formatted, priceMinor).complete;
  });
  if (!matchingAccount) {
    throw new HttpError(
      400,
      `${COUNTRY_NAME_MAP[country]} (${currency}) bank transfer account is currently unavailable.`,
    );
  }

  const currentFormattedAccount = formatBankAccount(matchingAccount);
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
    ? verifyOnlineAccessPaymentQuote(config, rawQuoteToken, country, currency)
    : null;

  const quoteDiffersFromCurrent = Boolean(
    verifiedQuote &&
      (verifiedQuote.bankAccountId !== Number(matchingAccount.id) ||
        verifiedQuote.amountMinor !== priceMinor),
  );
  const clientDiffersFromCurrent =
    (hasDisplayedAccount && params.displayedBankAccountId !== Number(matchingAccount.id)) ||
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

  let resolvedAccountRow: Record<string, unknown> = matchingAccount;
  let resolvedFormattedAccount = currentFormattedAccount;
  let resolvedAmountMinor = priceMinor;
  let submittedAmountMinor = priceMinor;
  let initialStatus: BankTransferStatus = "submitted";
  let reconciliationNote = "";
  let auditEventType = "guest_payment_requested";
  let isVerifiedPriorQuote = false;
  let isManualReconciliation = false;

  if (needsPriorTermsCheck) {
    let verifiedQuoteAccountRow: Record<string, unknown> | null = null;
    if (verifiedQuote && !clientContradictsQuote) {
      const prevRows = await sql`
        SELECT * FROM public.bank_accounts
        WHERE id = ${verifiedQuote.bankAccountId}
          AND country = ${country}
          AND currency = ${currency}
        LIMIT 1
      `;
      verifiedQuoteAccountRow = prevRows[0] ?? null;
    }

    const quoteAuthoritative = Boolean(
      verifiedQuote && !clientContradictsQuote && verifiedQuoteAccountRow,
    );

    if (!params.confirmAlreadyTransferred) {
      const latestQuote = signOnlineAccessPaymentQuote(config, {
        country,
        currency,
        bankAccountId: Number(matchingAccount.id),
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
              id: currentFormattedAccount.id,
              bankName: currentFormattedAccount.bankName,
              accountName: currentFormattedAccount.accountName,
              accountNumber: currentFormattedAccount.accountNumber,
              accountType:
                currentFormattedAccount.accountType || currentFormattedAccount.accountRailLabel,
            },
          },
        },
      );
    }

    if (quoteAuthoritative && verifiedQuote && verifiedQuoteAccountRow) {
      // Legitimate historical payment verified against an authentic, unexpired server-signed quote.
      // Use ONLY the server-signed quote values (never raw client inputs).
      resolvedAccountRow = verifiedQuoteAccountRow;
      resolvedFormattedAccount = formatBankAccount(verifiedQuoteAccountRow);
      resolvedAmountMinor = verifiedQuote.amountMinor;
      submittedAmountMinor = verifiedQuote.amountMinor;
      initialStatus = "submitted";
      isVerifiedPriorQuote = true;
      auditEventType = "guest_payment_requested_prior_terms_verified_quote";
      const quotedFormattedAmount = formatCurrencyAmount(resolvedAmountMinor, currency);
      reconciliationNote = `[VERIFIED_QUOTE_PRIOR_TERMS] Customer confirmed transfer using authentic server-signed quote (${quotedFormattedAmount} to ${resolvedFormattedAccount.bankName} ${resolvedFormattedAccount.accountNumber} [#${resolvedFormattedAccount.id}], issued ${new Date(verifiedQuote.iat * 1000).toISOString()}; current active config is ${currentFormattedAmount} / acct #${currentFormattedAccount.id}).`;
    } else {
      // Unverifiable historical payment (missing, tampered, expired, or mismatched quote).
      // NEVER accept client-supplied amount or bank account as expected_amount_kobo / bank_account_id.
      // Route to separate 'manual_reconciliation' state where normal access activation is strictly blocked.
      resolvedAccountRow = matchingAccount;
      resolvedFormattedAccount = currentFormattedAccount;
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
      reconciliationNote = `[UNVERIFIED_PRIOR_TERMS] Unverifiable historical payment claim (claimed ${claimedFormatted}${claimedAcctText}; authoritative current price is ${currentFormattedAmount} to ${currentFormattedAccount.bankName} ${currentFormattedAccount.accountNumber} [#${currentFormattedAccount.id}]; server quote missing, expired, or invalid). Normal access activation is blocked — manual finance reconciliation required.`;
    }
  }

  const resolvedFormattedAmount = formatCurrencyAmount(resolvedAmountMinor, currency);

  const result = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp-guest-req:${email}:${country}`}))`;

    // Re-check exact idempotency key inside lock to handle concurrent duplicate clicks atomically
    if (idempotencyKeyHash) {
      const existingByKey = await tx`
        SELECT * FROM public.bank_transfer_payments
        WHERE idempotency_key_hash = ${idempotencyKeyHash}
        LIMIT 1
      `;
      if (existingByKey.length > 0) {
        const row = existingByKey[0];
        const [savedAcc] = await tx`
          SELECT * FROM public.bank_accounts WHERE id = ${Number(row.bank_account_id)} LIMIT 1
        `;
        const freshToken = newToken(24);
        await tx`
          UPDATE public.bank_transfer_payments
          SET status_token_hash = ${tokenHash(freshToken)}, updated_at = ${nowIso}
          WHERE id = ${Number(row.id)}
        `;
        return {
          reused: true,
          payment: row,
          bankAccount: savedAcc ? formatBankAccount(savedAcc) : resolvedFormattedAccount,
          statusToken: freshToken,
        };
      }
    }

    // Create a new persistent payment request (NEVER deduplicate across different callers by email+country)
    const paymentReference = `BLT-DIG-${dateCompact}-${newToken(3).toUpperCase()}`;
    const statusToken = newToken(24);
    const fallbackName =
      (params.customerName || "").trim() ||
      email
        .split("@")[0]
        .replace(/[._-]+/g, " ")
        .replace(/\b\w/g, (ch) => ch.toUpperCase())
        .slice(0, 80) ||
      "Reader";

    const [created] = await tx`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, payment_country, payment_channel,
        user_id, digital_purchase_id, printed_order_id, bulk_order_id,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, submitted_amount_kobo, status,
        customer_note, submitted_at, submission_count,
        status_token_hash, idempotency_key_hash,
        created_at, updated_at
      ) VALUES (
        ${paymentReference}, 'digital_edition', ${country}, 'online_access_guest',
        NULL, NULL, NULL, NULL,
        ${Number(resolvedAccountRow.id)}, ${fallbackName}, ${email},
        ${resolvedAmountMinor}, ${currency}, ${submittedAmountMinor}, ${initialStatus},
        ${reconciliationNote}, ${nowIso}, 1,
        ${tokenHash(statusToken)}, ${idempotencyKeyHash},
        ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;

    await tx`
      INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
      VALUES (${emailActorKey}, ${ipHash}, ${nowIso})
    `;

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${Number(created.id)}, 'reader', NULL, ${email},
        ${auditEventType},
        '', ${initialStatus},
        ${reconciliationNote
          ? `${reconciliationNote} Ref ${paymentReference}`
          : `Guest Online Access payment request created (${country}/${currency}, expected ${resolvedFormattedAmount}, ref ${paymentReference})`},
        ${nowIso}
      )
    `;

    const notifTitle = isManualReconciliation
      ? "Manual reconciliation required — unverified payment terms"
      : isVerifiedPriorQuote
        ? "New payment awaiting verification (prior quote)"
        : "New payment awaiting verification";
    const notifBody = isManualReconciliation
      ? `Online Access (${COUNTRY_NAME_MAP[country]} · authoritative ${resolvedFormattedAmount}) request ${paymentReference} claimed unverifiable historical terms. Normal activation is blocked.`
      : `Online Access (${COUNTRY_NAME_MAP[country]} · ${resolvedFormattedAmount}) request ${paymentReference} is awaiting bank verification.${isVerifiedPriorQuote ? ` [Verified prior quote; current price ${currentFormattedAmount}]` : ""}`;

    await tx`
      INSERT INTO public.admin_notifications (
        admin_id, required_permission, category, title, body, action_url, entity_type, entity_id, created_at
      ) VALUES (
        NULL, 'payments.read', 'payment_request',
        ${notifTitle},
        ${notifBody},
        ${`/payments?ref=${encodeURIComponent(paymentReference)}`}, 'bank_transfer_payment', ${String(created.id)}, ${nowIso}
      )
    `;

    // Transactionally enqueue durable admin push jobs inside the same transaction as payment creation.
    // Either payment + audit + admin_notifications + admin_push_jobs all commit together, or none do.
    await enqueueAdminPaymentRequestPushJobs(tx as unknown as SqlClient, {
      paymentId: Number(created.id),
      paymentReference,
      country,
      currency,
      requiresManualReconciliation: isManualReconciliation,
    });

    await tx`
      UPDATE public.bank_transfer_payments
      SET admin_push_enqueued_at = ${nowIso}
      WHERE id = ${Number(created.id)}
    `;

    return {
      reused: false,
      payment: created,
      bankAccount: resolvedFormattedAccount,
      statusToken,
    };
  });

  return formatGuestPaymentResponse({
    reused: result.reused,
    payment: result.payment,
    bankAccount: result.bankAccount,
    statusToken: result.statusToken,
    whatsappDigits,
    whatsappDisplay,
    fallbackNowIso: nowIso,
  });
}

/**
 * Phase 1 (Hardened): Secure customer payment verification status lookup.
 * Requires EITHER (paymentReference + valid secret statusToken) OR an authenticated
 * reader session whose verified email owns the payment.
 * Unverified email-only lookups are rejected to prevent disclosing another customer's status.
 */
export async function lookupGuestOnlineAccessPaymentStatus(
  sql: SqlClient,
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

  const ipHash = tokenHash(`guest-status-ip:${params.ip || "unknown"}`);
  const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
  const statusRateKey = `guest_status_lookup:${tokenHash(refClean)}`;
  const [rateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key LIKE 'guest_status_lookup:%' AND ip_hash = ${ipHash} AND created_at > ${oneHourAgo}
  `;
  if (Number(rateRow?.cnt || 0) >= 30) {
    throw new HttpError(429, "Too many status lookup attempts. Please wait a few minutes.");
  }

  const rows = await sql`
    SELECT p.*, ba.id AS ba_id, ba.bank_name, ba.account_name, ba.account_number,
           ba.account_type, ba.account_rail, ba.routing_number, ba.sort_code,
           ba.iban, ba.swift_bic, ba.instructions, ba.version AS ba_version,
           ba.is_default AS ba_is_default, ba.enabled AS ba_enabled,
           ba.country AS ba_country, ba.currency AS ba_currency, ba.updated_at AS ba_updated_at
    FROM public.bank_transfer_payments p
    INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
    WHERE upper(p.payment_reference) = ${refClean}
      AND p.order_kind = 'digital_edition'
    LIMIT 1
  `;

  if (rows.length === 0) {
    await sql`
      INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
      VALUES (${statusRateKey}, ${ipHash}, ${new Date().toISOString()})
    `;
    throw new HttpError(404, "No matching payment request was found for those details.");
  }

  const row = rows[0];
  const rowEmail = String(row.customer_email || "").trim().toLowerCase();
  const tokenMatches = Boolean(
    tokenClean &&
      row.status_token_hash &&
      safeEqualStrings(String(row.status_token_hash), tokenHash(tokenClean)),
  );
  const authedOwnerMatches = Boolean(authedEmail && rowEmail && authedEmail === rowEmail);

  if (!tokenMatches && !authedOwnerMatches) {
    await sql`
      INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
      VALUES (${statusRateKey}, ${ipHash}, ${new Date().toISOString()})
    `;
    throw new HttpError(404, "No matching payment request was found for those details.");
  }

  const settings = await getAppSettings(sql);
  const whatsappDigits =
    normalizeWhatsappDigits(settings.whatsappSupportNumber || "+2349055002143") ||
    "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  const bankAcc = formatBankAccount({
    id: row.ba_id,
    bank_name: row.bank_name,
    account_name: row.account_name,
    account_number: row.account_number,
    account_type: row.account_type,
    account_rail: row.account_rail,
    routing_number: row.routing_number,
    sort_code: row.sort_code,
    iban: row.iban,
    swift_bic: row.swift_bic,
    instructions: row.instructions,
    version: row.ba_version,
    is_default: row.ba_is_default,
    enabled: row.ba_enabled,
    country: row.ba_country,
    currency: row.ba_currency,
    updated_at: row.ba_updated_at,
  });

  return formatGuestPaymentResponse({
    reused: false,
    payment: row,
    bankAccount: bankAcc,
    whatsappDigits,
    whatsappDisplay,
  });
}

/**
 * Verified Email Recovery (Step 1): Sends a short-lived 6-digit verification code to the customer's
 * email so they can securely view their payment status on any device without exposing anything to others.
 * Always returns a neutral response to prevent email/payment enumeration.
 */
export async function requestGuestPaymentStatusRecovery(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: {
    email: string;
    paymentReference?: string;
    ip?: string;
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
  const ipHash = tokenHash(`guest-status-rec-ip:${params.ip || "unknown"}`);
  const emailActorKey = `guest_status_recovery:${tokenHash(email)}`;

  const [ipRateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key LIKE 'guest_status_recovery:%' AND ip_hash = ${ipHash} AND created_at > ${oneHourAgo}
  `;
  if (Number(ipRateRow?.cnt || 0) >= 15) {
    throw new HttpError(429, "Too many verification code requests. Please wait a few minutes.");
  }
  const [emailRateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key = ${emailActorKey} AND created_at > ${oneHourAgo}
  `;
  if (Number(emailRateRow?.cnt || 0) >= 5) {
    throw new HttpError(429, "Too many verification codes requested for this email. Please wait a few minutes.");
  }

  await sql`
    INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
    VALUES (${emailActorKey}, ${ipHash}, ${nowIso})
  `;

  const neutral = {
    ok: true,
    expiresInSeconds: 600,
    message:
      "If a matching payment request exists for that email address, we have sent a 6-digit verification code.",
  };

  const rows = refClean
    ? await sql`
        SELECT id, payment_reference, customer_name, customer_email
        FROM public.bank_transfer_payments
        WHERE order_kind = 'digital_edition'
          AND lower(customer_email) = ${email}
          AND upper(payment_reference) = ${refClean}
        ORDER BY id DESC
        LIMIT 1
      `
    : await sql`
        SELECT id, payment_reference, customer_name, customer_email
        FROM public.bank_transfer_payments
        WHERE order_kind = 'digital_edition'
          AND lower(customer_email) = ${email}
        ORDER BY id DESC
        LIMIT 1
      `;

  if (rows.length === 0) {
    return neutral;
  }

  const payment = rows[0];
  const code = generateSixDigitCode();
  const salt = newToken(16);
  const codeHash = sha256Hex(`${salt}:${code}`);
  const expiresAt = new Date(nowMs + 10 * 60_000).toISOString();

  const challengeId = await sql.begin(async (tx) => {
    await tx`
      UPDATE public.guest_payment_status_recoveries
      SET status = 'invalidated'
      WHERE lower(email) = ${email} AND status = 'active'
    `;
    const [inserted] = await tx`
      INSERT INTO public.guest_payment_status_recoveries (
        payment_id, email, code_hash, salt, attempt_count, max_attempts,
        status, ip_hash, expires_at, created_at
      ) VALUES (
        ${Number(payment.id)}, ${email}, ${codeHash}, ${salt}, 0, 5,
        'active', ${ipHash}, ${expiresAt}, ${nowIso}
      )
      RETURNING id
    `;
    return Number(inserted.id);
  });

  const rendered = renderEmailTemplate(
    "password_reset_code",
    {
      name: String(payment.customer_name || "Reader"),
      code,
      expiresMinutes: "10",
      portalLabel: "The Balanced Life Devotional · Payment Status Verification",
    },
    config.appOrigin,
  );
  const subject = `Your payment status verification code: ${code}`;

  try {
    const delivery = await sendViaProvider(config, {
      to: email,
      subject,
      html: rendered.html,
      text: `Your verification code to check payment status (${String(payment.payment_reference)}) is: ${code}\n\nThis code expires in 10 minutes. If you did not request this, you can safely ignore this email.`,
      idempotencyKey: `guest-payment-status-code:${challengeId}`,
    });
    if (!delivery.ok) {
      await sql`
        UPDATE public.guest_payment_status_recoveries
        SET status = 'invalidated'
        WHERE id = ${challengeId}
      `;
    }
  } catch {
    await sql`
      UPDATE public.guest_payment_status_recoveries
      SET status = 'invalidated'
      WHERE id = ${challengeId}
    `;
  }

  return neutral;
}

/**
 * Verified Email Recovery (Step 2): Validates the 6-digit code sent to the customer's email,
 * rotates & returns a fresh secret statusToken, and returns the customer's payment status.
 */
export async function verifyGuestPaymentStatusRecovery(
  sql: SqlClient,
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
  const ipHash = tokenHash(`guest-status-ver-ip:${params.ip || "unknown"}`);
  const verifyRateKey = `guest_status_verify:${tokenHash(email)}`;

  const [ipRateRow] = await sql`
    SELECT COUNT(*)::int AS cnt FROM public.bank_transfer_rate_events
    WHERE actor_key LIKE 'guest_status_verify:%' AND ip_hash = ${ipHash} AND created_at > ${oneHourAgo}
  `;
  if (Number(ipRateRow?.cnt || 0) >= 15) {
    throw new HttpError(429, "Too many verification attempts. Please wait a few minutes.");
  }

  const outcome = await sql.begin(async (tx) => {
    const challenges = await tx`
      SELECT * FROM public.guest_payment_status_recoveries
      WHERE lower(email) = ${email} AND status = 'active'
      ORDER BY id DESC
      LIMIT 1
      FOR UPDATE
    `;
    if (challenges.length === 0) {
      await tx`
        INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
        VALUES (${verifyRateKey}, ${ipHash}, ${nowIso})
      `;
      return { ok: false as const, status: 400, message: "Invalid or expired verification code." };
    }

    const ch = challenges[0];
    if (String(ch.expires_at) <= nowIso) {
      await tx`
        UPDATE public.guest_payment_status_recoveries SET status = 'expired' WHERE id = ${Number(ch.id)}
      `;
      return {
        ok: false as const,
        status: 400,
        message: "Verification code has expired. Please request a new code.",
      };
    }

    const expectedHash = String(ch.code_hash || "");
    const actualHash = sha256Hex(`${String(ch.salt || "")}:${cleanCode}`);
    if (!safeEqualStrings(expectedHash, actualHash)) {
      const nextAttempts = Number(ch.attempt_count || 0) + 1;
      const locked = nextAttempts >= Number(ch.max_attempts || 5);
      await tx`
        UPDATE public.guest_payment_status_recoveries
        SET attempt_count = ${nextAttempts},
            status = ${locked ? "locked" : "active"}
        WHERE id = ${Number(ch.id)}
      `;
      await tx`
        INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
        VALUES (${verifyRateKey}, ${ipHash}, ${nowIso})
      `;
      return {
        ok: false as const,
        status: 400,
        message: locked
          ? "Too many incorrect attempts. Please request a new verification code."
          : "Invalid verification code.",
      };
    }

    await tx`
      UPDATE public.guest_payment_status_recoveries
      SET status = 'used', used_at = ${nowIso}
      WHERE id = ${Number(ch.id)}
    `;

    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${Number(ch.payment_id)} LIMIT 1
    `;
    if (!payment) {
      return { ok: false as const, status: 404, message: "Payment request not found." };
    }
    const [bankAccRow] = await tx`
      SELECT * FROM public.bank_accounts WHERE id = ${Number(payment.bank_account_id)} LIMIT 1
    `;
    if (!bankAccRow) {
      return { ok: false as const, status: 500, message: "Receiving bank account record not found." };
    }

    const freshToken = newToken(24);
    await tx`
      UPDATE public.bank_transfer_payments
      SET status_token_hash = ${tokenHash(freshToken)}, updated_at = ${nowIso}
      WHERE id = ${Number(payment.id)}
    `;
    return {
      ok: true as const,
      payment,
      bankAccount: formatBankAccount(bankAccRow),
      statusToken: freshToken,
    };
  });

  if (!outcome.ok) {
    throw new HttpError(outcome.status, outcome.message);
  }

  const settings = await getAppSettings(sql);
  const whatsappDigits =
    normalizeWhatsappDigits(settings.whatsappSupportNumber || "+2349055002143") ||
    "2349055002143";
  const whatsappDisplay = settings.whatsappSupportDisplay || "0905 500 2143";

  return formatGuestPaymentResponse({
    reused: false,
    payment: outcome.payment,
    bankAccount: outcome.bankAccount,
    statusToken: outcome.statusToken,
    whatsappDigits,
    whatsappDisplay,
    fallbackNowIso: nowIso,
  });
}
