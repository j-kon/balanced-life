import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Globe,
  Info,
  Landmark,
  LogIn,
  MessageCircle,
  Paperclip,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { api, formatCurrency } from "../api";
import type { OnlineAccessPaymentCountryOption } from "../types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACTIVE_PAYMENT_STORAGE_KEY = "bl_oa_active_payment_v1";

const CANONICAL_COUNTRIES: Array<{
  country: "NG" | "US" | "GB";
  countryName: string;
  currency: "NGN" | "USD" | "GBP";
}> = [
  { country: "NG", countryName: "Nigeria", currency: "NGN" },
  { country: "US", countryName: "United States", currency: "USD" },
  { country: "GB", countryName: "United Kingdom", currency: "GBP" },
];

export type GuestPaymentRequestState = {
  paymentReference: string;
  status:
    | "awaiting_verification"
    | "clarification_requested"
    | "manual_reconciliation"
    | "verified"
    | "rejected"
    | "refunded"
    | "cancelled";
  statusLabel: string;
  rawStatus?: string;
  requiresManualReconciliation?: boolean;
  statusToken?: string;
  email: string;
  country: "NG" | "US" | "GB";
  countryName: string;
  currency: "NGN" | "USD" | "GBP";
  expectedAmountMinor: number;
  formattedAmount: string;
  bankAccount?: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    accountType?: string;
  };
  createdAt: string;
  verifiedAt?: string | null;
  receiptNumber?: string | null;
  clarificationMessage?: string;
  rejectionReason?: string;
  whatsappMessage: string;
  whatsappUrl: string;
  whatsappDisplay: string;
};

export function buildOnlineAccessWhatsAppMessage(params: {
  email: string;
  paymentReference?: string;
  countryName: string;
  currency: string;
  formattedAmount: string;
}): string {
  const lines = [
    "Hello, I have made a bank transfer for The Balanced Life Devotional (2027 Online Access).",
    `Email: ${params.email}`,
  ];
  if (params.paymentReference) {
    lines.push(`Payment Reference: ${params.paymentReference}`);
  }
  lines.push(
    `Country: ${params.countryName}`,
    `Currency: ${params.currency}`,
    `Expected Amount: ${params.formattedAmount}`,
    "",
    "I am attaching my payment receipt below for verification and activation.",
  );
  return lines.join("\n");
}

function readStoredPayment(): GuestPaymentRequestState | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_PAYMENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GuestPaymentRequestState;
    if (!parsed?.paymentReference || !parsed?.email) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredPayment(val: GuestPaymentRequestState | null) {
  try {
    if (!val) {
      window.localStorage.removeItem(ACTIVE_PAYMENT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ACTIVE_PAYMENT_STORAGE_KEY, JSON.stringify(val));
    }
  } catch {
    // ignore private browsing storage errors
  }
}

function getOrCreateAttemptKey(email: string, country: string): string {
  const key = `bl_oa_idem_${country}_${email}`;
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing && existing.length >= 16) return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
    window.sessionStorage.setItem(key, generated);
    return generated;
  } catch {
    return `${Date.now().toString(36)}-${country}-${email.slice(0, 16)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}

function clearAttemptKey(email: string, country: string) {
  try {
    window.sessionStorage.removeItem(`bl_oa_idem_${country}_${email}`);
  } catch {
    // ignore
  }
}

export function OnlineAccessPaymentCard({
  compact = false,
  id,
}: {
  compact?: boolean;
  id?: string;
}) {
  const { config, user, toast, refreshConfig } = useApp();
  const paymentCfg = config.onlineAccessPayment;

  // Always present Nigeria, United States, and United Kingdom in canonical order (Nigeria first)
  const countries: OnlineAccessPaymentCountryOption[] = useMemo(() => {
    const incoming = Array.isArray(paymentCfg?.countries) ? paymentCfg.countries : [];
    return CANONICAL_COUNTRIES.map((meta) => {
      const match = incoming.find((c) => c.country === meta.country);
      if (match) {
        const isAvailable =
          match.available !== undefined
            ? Boolean(match.available && match.bankAccount && match.priceMinor && match.priceMinor > 0)
            : Boolean(match.bankAccount && match.priceMinor && match.priceMinor > 0);
        return {
          ...match,
          country: meta.country,
          countryName: match.countryName || meta.countryName,
          currency: match.currency || meta.currency,
          available: isAvailable,
          unavailableReason:
            match.unavailableReason ||
            (isAvailable
              ? ""
              : `${meta.countryName} (${meta.currency}) bank transfer account is temporarily unavailable.`),
          bankAccount: isAvailable ? match.bankAccount : null,
        };
      }
      return {
        country: meta.country,
        countryName: meta.countryName,
        currency: meta.currency,
        available: false,
        unavailableReason: `${meta.countryName} (${meta.currency}) bank transfer account is temporarily unavailable. Please select another available country or contact us on WhatsApp.`,
        priceMinor: null,
        formattedPrice: "",
        bankAccount: null,
      };
    });
  }, [paymentCfg]);

  // Nigeria must always be selected by default on initial page load
  const [selectedCountry, setSelectedCountry] = useState<"NG" | "US" | "GB">("NG");
  const [email, setEmail] = useState(user?.email || "");
  const [emailTouched, setEmailTouched] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [pendingMismatch, setPendingMismatch] = useState<{
    email: string;
    country: "NG" | "US" | "GB";
    priorQuoteToken?: string;
    priorBankAccountId: number;
    priorBankLabel: string;
    priorAmountMinor: number;
    priorFormattedAmount: string;
    quoteVerified: boolean;
    previousAccountValid: boolean;
    message: string;
  } | null>(null);
  const [activeRequest, setActiveRequest] = useState<GuestPaymentRequestState | null>(() =>
    readStoredPayment(),
  );
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [whatsappOpened, setWhatsappOpened] = useState(false);

  // Verified email recovery form (for returning customers on any device without exposing other customers' data)
  const [showStatusLookup, setShowStatusLookup] = useState(false);
  const [lookupStep, setLookupStep] = useState<"request" | "verify">("request");
  const [lookupRef, setLookupRef] = useState("");
  const [lookupEmail, setLookupEmail] = useState(user?.email || "");
  const [lookupCode, setLookupCode] = useState("");
  const [lookupNotice, setLookupNotice] = useState("");
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState("");

  useEffect(() => {
    if (user?.email && !email) {
      setEmail(user.email);
    }
    if (user?.email && !lookupEmail) {
      setLookupEmail(user.email);
    }
  }, [user?.email, email, lookupEmail]);

  const refreshActiveStatus = useCallback(
    async (silent = false) => {
      if (!activeRequest?.paymentReference) return;
      if (!silent) setRefreshingStatus(true);
      try {
        const res = await api<GuestPaymentRequestState>(
          "/online-access/payment-requests/status",
          {
            paymentReference: activeRequest.paymentReference,
            statusToken: activeRequest.statusToken || undefined,
          },
          "POST",
        );
        const merged: GuestPaymentRequestState = {
          ...res,
          statusToken: activeRequest.statusToken,
        };
        setActiveRequest(merged);
        writeStoredPayment(merged);
        if (!silent) {
          toast(
            merged.status === "verified"
              ? "Your payment has been verified!"
              : `Current status: ${merged.statusLabel}.`,
          );
        }
      } catch (err) {
        if (!silent) {
          const apiErr = err as Error & { status?: number; data?: Record<string, unknown> };
          if (apiErr.status === 403 || apiErr.data?.code === "STATUS_VERIFICATION_REQUIRED") {
            toast("Please verify your email under Check payment status to refresh this payment.");
          }
        }
      } finally {
        if (!silent) setRefreshingStatus(false);
      }
    },
    [activeRequest, toast],
  );

  // Periodically check status when viewing an awaiting_verification request
  useEffect(() => {
    if (
      !activeRequest ||
      activeRequest.status === "verified" ||
      activeRequest.status === "rejected" ||
      activeRequest.status === "cancelled"
    ) {
      return;
    }
    const onFocus = () => void refreshActiveStatus(true);
    window.addEventListener("focus", onFocus);
    const interval = window.setInterval(() => void refreshActiveStatus(true), 25_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(interval);
    };
  }, [activeRequest, refreshActiveStatus]);

  const activeOption =
    countries.find((c) => c.country === selectedCountry) || countries[0];
  const anyCountryAvailable = countries.some((c) => c.available);
  const durationMonths =
    paymentCfg?.durationMonths || config.settings.digitalAccessDurationMonths || 12;
  const whatsappDigits =
    paymentCfg?.whatsappDigits ||
    (config.settings.whatsappSupportNumber || "+2349055002143").replace(/\D/g, "") ||
    "2349055002143";
  const whatsappDisplay =
    paymentCfg?.whatsappDisplay || config.settings.whatsappSupportDisplay || "0905 500 2143";

  const cleanEmail = email.trim().toLowerCase();
  const emailValid = EMAIL_RE.test(cleanEmail);

  const copyValue = async (key: string, label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toast(`${label} copied.`);
      window.setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 2000);
    } catch {
      toast(`Copy failed — please select and copy the ${label.toLowerCase()} manually.`);
    }
  };

  const handleSubmitPaymentRequest = async (confirmAlreadyTransferred = false) => {
    setEmailTouched(true);
    setSubmitError("");
    if (submitting) return;
    if (!confirmAlreadyTransferred && (!emailValid || !isSelectedAvailable || !bank || !activeOption.priceMinor)) {
      return;
    }

    const targetEmail = confirmAlreadyTransferred && pendingMismatch ? pendingMismatch.email : cleanEmail;
    const targetCountry = confirmAlreadyTransferred && pendingMismatch ? pendingMismatch.country : activeOption.country;
    const quoteToken =
      confirmAlreadyTransferred && pendingMismatch
        ? pendingMismatch.priorQuoteToken
        : activeOption.quoteToken;
    const displayedBankAccountId =
      confirmAlreadyTransferred && pendingMismatch
        ? pendingMismatch.priorBankAccountId
        : bank?.id;
    const displayedAmountMinor =
      confirmAlreadyTransferred && pendingMismatch
        ? pendingMismatch.priorAmountMinor
        : activeOption.priceMinor ?? undefined;

    setSubmitting(true);
    try {
      const idempotencyKey = getOrCreateAttemptKey(targetEmail, targetCountry);
      const created = await api<GuestPaymentRequestState>(
        "/online-access/payment-requests",
        {
          email: targetEmail,
          country: targetCountry,
          idempotencyKey,
          ...(quoteToken ? { quoteToken } : {}),
          displayedBankAccountId,
          displayedAmountMinor,
          ...(confirmAlreadyTransferred ? { confirmAlreadyTransferred: true } : {}),
        },
        "POST",
      );
      setPendingMismatch(null);
      setActiveRequest(created);
      writeStoredPayment(created);
      setWhatsappOpened(false);
      toast(`Payment request ${created.paymentReference} saved.`);
    } catch (err) {
      const apiErr = err as Error & { status?: number; data?: Record<string, unknown> };
      if (
        !confirmAlreadyTransferred &&
        apiErr.status === 409 &&
        apiErr.data?.code === "PAYMENT_DETAILS_CHANGED" &&
        bank &&
        activeOption.priceMinor
      ) {
        setPendingMismatch({
          email: cleanEmail,
          country: activeOption.country,
          priorQuoteToken: activeOption.quoteToken,
          priorBankAccountId: bank.id,
          priorBankLabel: `${bank.bankName} · ${bank.accountNumber}`,
          priorAmountMinor: activeOption.priceMinor,
          priorFormattedAmount: formattedAmount,
          quoteVerified: apiErr.data?.quoteVerified === true,
          previousAccountValid: apiErr.data?.previousAccountValid !== false,
          message:
            apiErr.message ||
            "Payment details were updated after you opened this page.",
        });
        void refreshConfig();
      } else {
        setSubmitError(apiErr.message || "Could not save your payment request. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestStatusRecovery = async (e: FormEvent) => {
    e.preventDefault();
    setLookupError("");
    setLookupNotice("");
    const em = lookupEmail.trim().toLowerCase();
    const ref = lookupRef.trim().toUpperCase();
    if (!EMAIL_RE.test(em)) {
      setLookupError("Enter the email address used for your payment.");
      return;
    }
    setLookupBusy(true);
    try {
      const res = await api<{ ok: boolean; message: string }>(
        "/online-access/payment-requests/recovery/request",
        {
          email: em,
          ...(ref.length >= 6 ? { paymentReference: ref } : {}),
        },
        "POST",
      );
      setLookupNotice(
        res.message ||
          "If a matching payment request exists for that email address, we have sent a 6-digit verification code.",
      );
      setLookupCode("");
      setLookupStep("verify");
    } catch (err) {
      setLookupError((err as Error).message || "Could not send a verification code right now.");
    } finally {
      setLookupBusy(false);
    }
  };

  const handleVerifyStatusRecovery = async (e: FormEvent) => {
    e.preventDefault();
    setLookupError("");
    const em = lookupEmail.trim().toLowerCase();
    const code = lookupCode.replace(/\D/g, "");
    if (!EMAIL_RE.test(em)) {
      setLookupError("Enter the email address used for your payment.");
      return;
    }
    if (code.length !== 6) {
      setLookupError("Enter the 6-digit verification code sent to your email.");
      return;
    }
    setLookupBusy(true);
    try {
      const found = await api<GuestPaymentRequestState>(
        "/online-access/payment-requests/recovery/verify",
        { email: em, code },
        "POST",
      );
      setActiveRequest(found);
      writeStoredPayment(found);
      setShowStatusLookup(false);
      setLookupStep("request");
      setLookupCode("");
      setLookupNotice("");
      toast(`Loaded payment ${found.paymentReference}.`);
    } catch (err) {
      setLookupError((err as Error).message || "Invalid or expired verification code.");
    } finally {
      setLookupBusy(false);
    }
  };

  const handleStartAnotherPayment = () => {
    if (activeRequest) {
      clearAttemptKey(activeRequest.email, activeRequest.country);
    }
    setActiveRequest(null);
    writeStoredPayment(null);
    setWhatsappOpened(false);
    setSubmitError("");
  };

  if (!paymentCfg?.enabled || !anyCountryAvailable) {
    return (
      <div
        className={`panel oa-payment-card${compact ? " oa-payment-compact" : ""}`}
        id={id}
        data-testid="online-access-payment-card"
      >
        <div className="oa-payment-head">
          <span className="pill">
            <Landmark size={13} aria-hidden="true" /> Online Access · Bank Transfer
          </span>
          <h3>Online Access Payment Details</h3>
        </div>
        <div className="notice">
          <AlertCircle size={18} aria-hidden="true" />
          <div>
            <strong>Online Access bank transfer details are currently being updated.</strong>
            <p style={{ margin: "6px 0 0" }}>
              Please check back shortly or contact our support team on WhatsApp ({whatsappDisplay}) for assistance.
            </p>
          </div>
        </div>
        {!user && (
          <div className="oa-payment-signin">
            Already have Online Access?{" "}
            <Link to="/login">
              <LogIn size={14} aria-hidden="true" /> Sign in
            </Link>
          </div>
        )}
      </div>
    );
  }

  const isSelectedAvailable = Boolean(
    activeOption.available &&
      activeOption.bankAccount &&
      activeOption.priceMinor &&
      activeOption.priceMinor > 0,
  );
  const bank = isSelectedAvailable ? activeOption.bankAccount : null;

  const formattedAmount =
    activeOption.formattedPrice ||
    (activeOption.priceMinor ? formatCurrency(activeOption.priceMinor, activeOption.currency) : "");
  const amountCopyValue = activeOption.priceMinor
    ? activeOption.currency === "NGN" && activeOption.priceMinor % 100 === 0
      ? String(activeOption.priceMinor / 100)
      : (activeOption.priceMinor / 100).toFixed(2)
    : "";

  const supportWhatsappUrl = `https://wa.me/${whatsappDigits}?text=${encodeURIComponent(
    `Hello, I would like to inquire about paying in ${activeOption.currency} (${activeOption.countryName}) for The Balanced Life Devotional 2027 Online Access.`,
  )}`;

  // --- Active Persisted Payment Status View (Awaiting Verification / Verified / Clarification / Rejected) ---
  if (activeRequest) {
    const isVerified = activeRequest.status === "verified";
    const isRejected = activeRequest.status === "rejected";
    const isClarification = activeRequest.status === "clarification_requested";
    const isManualReconciliation = activeRequest.status === "manual_reconciliation";
    const statusBadgeClass = isVerified
      ? "oa-status-badge verified"
      : isRejected
        ? "oa-status-badge rejected"
        : isClarification || isManualReconciliation
          ? "oa-status-badge warning"
          : "oa-status-badge pending";

    return (
      <div
        className={`panel oa-payment-card${compact ? " oa-payment-compact" : ""}`}
        id={id}
        data-testid="online-access-payment-card"
      >
        <div className="oa-payment-head">
          <div className="oa-status-top-row">
            <span className={statusBadgeClass} data-testid="oa-payment-status-badge">
              {isVerified ? (
                <CheckCircle2 size={15} aria-hidden="true" />
              ) : isRejected || isClarification || isManualReconciliation ? (
                <AlertCircle size={15} aria-hidden="true" />
              ) : (
                <Clock size={15} aria-hidden="true" />
              )}
              <span>{activeRequest.statusLabel}</span>
            </span>
            {!isVerified && (
              <button
                type="button"
                className="button outline small oa-refresh-btn"
                onClick={() => void refreshActiveStatus(false)}
                disabled={refreshingStatus}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {refreshingStatus ? "Checking..." : "Refresh status"}
              </button>
            )}
          </div>
          <h3>
            {isVerified
              ? "Payment Verified — Access Ready"
              : isRejected
                ? "Payment Not Approved"
                : isManualReconciliation
                  ? "Manual Reconciliation Required"
                  : isClarification
                    ? "Clarification Needed"
                    : "Payment Request Recorded"}
          </h3>
          <p className="oa-payment-sub">
            {isVerified
              ? "Your bank transfer has been confirmed and your 12-month 2027 Online Access is activated. Check your email for confirmation and sign-in instructions."
              : isRejected
                ? activeRequest.rejectionReason ||
                  "We could not confirm this transfer in our bank account. Contact support on WhatsApp if you need help."
                : isManualReconciliation
                  ? "Your payment details could not be matched to an active server quote and have been queued for manual finance reconciliation. Please attach your transfer receipt on WhatsApp so our team can review it."
                  : isClarification
                    ? activeRequest.clarificationMessage ||
                      "Our finance team needs a clearer receipt or transfer reference on WhatsApp to finish verifying your payment."
                    : "Your payment request is saved. Open WhatsApp below and attach your bank transfer receipt so our team can verify and activate your access."}
          </p>
        </div>

        <div className="oa-bank-box" aria-label="Payment request summary">
          <div className="oa-kv">
            <span className="oa-kv-label">Payment Reference</span>
            <div className="oa-kv-row">
              <strong className="mono" data-testid="oa-payment-reference">
                {activeRequest.paymentReference}
              </strong>
              <button
                type="button"
                className="button outline small oa-copy-btn"
                onClick={() =>
                  copyValue("paymentRef", "Payment reference", activeRequest.paymentReference)
                }
              >
                {copiedKey === "paymentRef" ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  <Copy size={14} aria-hidden="true" />
                )}{" "}
                {copiedKey === "paymentRef" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>

          <div className="oa-kv">
            <span className="oa-kv-label">Email Address</span>
            <strong>{activeRequest.email}</strong>
          </div>

          <div className="oa-kv">
            <span className="oa-kv-label">Country &amp; Expected Amount</span>
            <strong>
              {activeRequest.countryName} · {activeRequest.formattedAmount} ({activeRequest.currency})
            </strong>
          </div>

          {activeRequest.receiptNumber && (
            <div className="oa-kv">
              <span className="oa-kv-label">Official Receipt Number</span>
              <strong className="mono">{activeRequest.receiptNumber}</strong>
            </div>
          )}
        </div>

        {isVerified ? (
          <div className="oa-whatsapp-step">
            <div className="actions">
              <Link className="button" to="/login">
                <LogIn size={16} aria-hidden="true" /> Sign In to Read
              </Link>
              <Link
                className="button outline"
                to={`/forgot-password?email=${encodeURIComponent(activeRequest.email)}&setup=1`}
              >
                New customer? Set Password
              </Link>
            </div>
            <button
              type="button"
              className="text-link oa-link-btn"
              onClick={handleStartAnotherPayment}
            >
              Start another payment
            </button>
          </div>
        ) : (
          <div className="oa-whatsapp-step">
            <div className="oa-receipt-reminder">
              <Paperclip size={16} aria-hidden="true" />
              <span>
                <strong>Attach your payment receipt manually</strong> in WhatsApp before sending.
                Your email, payment reference, country, currency, and expected amount are pre-filled
                for you.
              </span>
            </div>

            <a
              className="button oa-whatsapp-cta"
              href={activeRequest.whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-whatsapp-url={activeRequest.whatsappUrl}
              onClick={() => setWhatsappOpened(true)}
            >
              <MessageCircle size={18} aria-hidden="true" />
              <span>Open WhatsApp to Send Receipt</span>
            </a>

            {whatsappOpened && (
              <div className="notice" role="status">
                <MessageCircle size={17} aria-hidden="true" />
                <div>
                  <strong>WhatsApp opened with reference {activeRequest.paymentReference}.</strong>
                  <p style={{ margin: "4px 0 0" }}>
                    Attach your receipt screenshot or PDF before sending. Once our team confirms
                    cleared funds, this page will update to <strong>Payment Verified</strong> and
                    we will email your confirmation.
                  </p>
                </div>
              </div>
            )}

            <p className="oa-verification-note">
              <ShieldCheck size={15} aria-hidden="true" />
              <span>
                WhatsApp: <strong>{activeRequest.whatsappDisplay}</strong> · Access activates only
                after bank transfer confirmation.
              </span>
            </p>

            <div className="oa-payment-secondary-actions">
              <button
                type="button"
                className="text-link oa-link-btn"
                onClick={handleStartAnotherPayment}
              >
                Use a different email or country
              </button>
            </div>
          </div>
        )}

        {!user && (
          <div className="oa-payment-signin">
            Already have Online Access? <Link to="/login">Sign in</Link>
          </div>
        )}
      </div>
    );
  }

  // --- Standard Country Selection, Bank Details & "I've Made Payment" View ---
  const headingTitle = isSelectedAvailable
    ? `Online Access · ${formattedAmount}`
    : `Online Access · ${activeOption.countryName} (${activeOption.currency})`;

  return (
    <div
      className={`panel oa-payment-card${compact ? " oa-payment-compact" : ""}`}
      id={id}
      data-testid="online-access-payment-card"
    >
      <div className="oa-payment-head">
        <span className="pill">
          <Landmark size={13} aria-hidden="true" /> Bank Transfer · WhatsApp Verification
        </span>
        <h3>{headingTitle}</h3>
        <p className="oa-payment-sub">
          {isSelectedAvailable ? (
            <>
              {durationMonths} months of 2027 online access. No account needed before
              paying—transfer <strong>{formattedAmount}</strong> below, submit your email, then send
              your receipt on WhatsApp.
            </>
          ) : (
            <>
              Choose an available country below for {durationMonths} months of 2027 online access.
            </>
          )}
        </p>
      </div>

      {/* Country Selector: Always displays Nigeria, United States, and United Kingdom (Nigeria selected by default) */}
      <div className="oa-country-block">
        <span className="oa-field-label" id="oa-country-label">
          <Globe size={14} aria-hidden="true" /> Payment Country
        </span>
        <div
          className="oa-country-tabs"
          role="radiogroup"
          aria-labelledby="oa-country-label"
        >
          {countries.map((opt) => {
            const active = opt.country === activeOption.country;
            const available = Boolean(opt.available && opt.bankAccount);
            const optPrice =
              opt.formattedPrice ||
              (opt.priceMinor ? formatCurrency(opt.priceMinor, opt.currency) : "");
            return (
              <button
                key={opt.country}
                type="button"
                role="radio"
                aria-checked={active}
                data-country={opt.country}
                data-available={available ? "true" : "false"}
                className={`oa-country-btn${active ? " active" : ""}${!available ? " unavailable" : ""}`}
                onClick={() => {
                  setSelectedCountry(opt.country);
                  setCopiedKey("");
                  setSubmitError("");
                  setPendingMismatch(null);
                }}
              >
                <span>{opt.countryName}</span>
                <small>
                  {available
                    ? `${opt.currency} · ${optPrice}`
                    : `${opt.currency} · Temporarily unavailable`}
                </small>
              </button>
            );
          })}
        </div>
      </div>

      {isSelectedAvailable && bank ? (
        <>
          {/* Dynamic Bank Account Details with Copy Buttons */}
          <div className="oa-bank-box" aria-label={`${activeOption.countryName} bank transfer details`}>
            <div className="oa-kv">
              <span className="oa-kv-label">Amount ({activeOption.currency})</span>
              <div className="oa-kv-row">
                <strong>{formattedAmount}</strong>
                <button
                  type="button"
                  className="button outline small oa-copy-btn"
                  onClick={() => copyValue("amount", "Amount", amountCopyValue)}
                >
                  {copiedKey === "amount" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                  {copiedKey === "amount" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            <div className="oa-kv">
              <span className="oa-kv-label">Bank</span>
              <div className="oa-kv-row">
                <strong>{bank.bankName}</strong>
                <button
                  type="button"
                  className="button outline small oa-copy-btn"
                  onClick={() => copyValue("bankName", "Bank name", bank.bankName)}
                >
                  {copiedKey === "bankName" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                  {copiedKey === "bankName" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            <div className="oa-kv">
              <span className="oa-kv-label">Account Name</span>
              <div className="oa-kv-row">
                <strong>{bank.accountName}</strong>
                <button
                  type="button"
                  className="button outline small oa-copy-btn"
                  onClick={() => copyValue("accountName", "Account name", bank.accountName)}
                >
                  {copiedKey === "accountName" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                  {copiedKey === "accountName" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            {bank.routingNumber && (
              <div className="oa-kv">
                <span className="oa-kv-label">Routing Number (ABA)</span>
                <div className="oa-kv-row">
                  <strong className="mono">{bank.routingNumber}</strong>
                  <button
                    type="button"
                    className="button outline small oa-copy-btn"
                    onClick={() => copyValue("routingNumber", "Routing number", bank.routingNumber)}
                  >
                    {copiedKey === "routingNumber" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                    {copiedKey === "routingNumber" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}

            {bank.sortCode && (
              <div className="oa-kv">
                <span className="oa-kv-label">Sort Code</span>
                <div className="oa-kv-row">
                  <strong className="mono">{bank.sortCode}</strong>
                  <button
                    type="button"
                    className="button outline small oa-copy-btn"
                    onClick={() => copyValue("sortCode", "Sort code", bank.sortCode)}
                  >
                    {copiedKey === "sortCode" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                    {copiedKey === "sortCode" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}

            <div className="oa-kv">
              <span className="oa-kv-label">Account Number</span>
              <div className="oa-kv-row">
                <strong className="mono">{bank.accountNumber}</strong>
                <button
                  type="button"
                  className="button outline small oa-copy-btn"
                  onClick={() => copyValue("accountNumber", "Account number", bank.accountNumber)}
                >
                  {copiedKey === "accountNumber" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                  {copiedKey === "accountNumber" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            {(bank.accountType || bank.accountRailLabel) && (
              <div className="oa-kv">
                <span className="oa-kv-label">Account Type</span>
                <strong>{bank.accountType || bank.accountRailLabel}</strong>
              </div>
            )}

            {bank.iban && (
              <div className="oa-kv">
                <span className="oa-kv-label">IBAN</span>
                <div className="oa-kv-row">
                  <strong className="mono">{bank.iban}</strong>
                  <button
                    type="button"
                    className="button outline small oa-copy-btn"
                    onClick={() => copyValue("iban", "IBAN", bank.iban)}
                  >
                    {copiedKey === "iban" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                    {copiedKey === "iban" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}

            {bank.swiftBic && (
              <div className="oa-kv">
                <span className="oa-kv-label">SWIFT / BIC</span>
                <div className="oa-kv-row">
                  <strong className="mono">{bank.swiftBic}</strong>
                  <button
                    type="button"
                    className="button outline small oa-copy-btn"
                    onClick={() => copyValue("swiftBic", "SWIFT / BIC", bank.swiftBic)}
                  >
                    {copiedKey === "swiftBic" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{" "}
                    {copiedKey === "swiftBic" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            )}

            {bank.instructions && (
              <div className="oa-bank-instructions">
                <Info size={15} aria-hidden="true" />
                <span>{bank.instructions}</span>
              </div>
            )}
          </div>

          {/* Email Requirement & Persistent Payment Request Creation */}
          <div className="oa-whatsapp-step">
            <label className="oa-email-label">
              <span>Your email address *</span>
              <input
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setSubmitError("");
                }}
                onBlur={() => setEmailTouched(true)}
                aria-invalid={emailTouched && !emailValid}
                required
              />
            </label>
            {emailTouched && !emailValid && (
              <p className="oa-field-error" role="alert">
                Enter a valid email address so we can record your payment and activate access.
              </p>
            )}
            {submitError && (
              <p className="oa-field-error" role="alert">
                {submitError}
              </p>
            )}

            {pendingMismatch && (
              <div className="notice" role="alert" data-testid="oa-payment-details-changed">
                <AlertCircle size={18} aria-hidden="true" />
                <div style={{ display: "grid", gap: "8px" }}>
                  <strong>Payment details were just updated</strong>
                  <p style={{ margin: 0 }}>{pendingMismatch.message}</p>
                  <div className="actions" style={{ marginTop: "2px" }}>
                    <button
                      type="button"
                      className="button small"
                      disabled={submitting}
                      onClick={() => void handleSubmitPaymentRequest(true)}
                    >
                      {submitting
                        ? "Saving..."
                        : pendingMismatch.quoteVerified
                          ? `I already transferred ${pendingMismatch.priorFormattedAmount} — Save for verification`
                          : `I already transferred ${pendingMismatch.priorFormattedAmount} — Submit for manual reconciliation`}
                    </button>
                    <button
                      type="button"
                      className="button outline small"
                      disabled={submitting}
                      onClick={() => {
                        clearAttemptKey(pendingMismatch.email, pendingMismatch.country);
                        setPendingMismatch(null);
                        setSubmitError("");
                      }}
                    >
                      Use updated payment details
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="oa-receipt-reminder">
              <Paperclip size={16} aria-hidden="true" />
              <span>
                After transferring, click <strong>I&apos;ve Made Payment</strong> to save your
                unique reference, then attach your receipt in WhatsApp.
              </span>
            </div>

            <button
              type="button"
              className="button oa-whatsapp-cta"
              onClick={() => void handleSubmitPaymentRequest()}
              disabled={!emailValid || submitting}
            >
              <CheckCircle2 size={18} aria-hidden="true" />
              <span>{submitting ? "Saving Payment Request..." : "I've Made Payment"}</span>
            </button>

            <p className="oa-verification-note">
              <ShieldCheck size={15} aria-hidden="true" />
              <span>
                WhatsApp: <strong>{whatsappDisplay}</strong> · {durationMonths}-month access
                activates after payment verification and email confirmation.
              </span>
            </p>
          </div>
        </>
      ) : (
        <div className="notice" role="status" data-testid="oa-country-unavailable">
          <AlertCircle size={19} aria-hidden="true" />
          <div style={{ display: "grid", gap: "8px" }}>
            <strong>
              {activeOption.countryName} ({activeOption.currency}) bank transfer is currently unavailable
            </strong>
            <p style={{ margin: 0 }}>
              {activeOption.unavailableReason ||
                `Our ${activeOption.countryName} (${activeOption.currency}) receiving account is not currently active.`}
            </p>
            <div className="actions" style={{ marginTop: "4px" }}>
              {countries.some((c) => c.country === "NG" && c.available) &&
                activeOption.country !== "NG" && (
                  <button
                    type="button"
                    className="button small"
                    onClick={() => setSelectedCountry("NG")}
                  >
                    Pay in Nigeria (NGN)
                  </button>
                )}
              <a
                className="button outline small"
                href={supportWhatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <MessageCircle size={15} aria-hidden="true" /> Ask Support on WhatsApp ({whatsappDisplay})
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Secure Payment Status Lookup & Existing Subscriber Sign-In */}
      <div className="oa-payment-signin">
        {!user && (
          <span>
            Already have Online Access? <Link to="/login">Sign in</Link>
          </span>
        )}
        <button
          type="button"
          className="text-link oa-link-btn"
          onClick={() => {
            setShowStatusLookup((v) => !v);
            setLookupError("");
          }}
        >
          <Search size={14} aria-hidden="true" />{" "}
          {showStatusLookup ? "Hide status lookup" : "Check payment status"}
        </button>
      </div>

      {showStatusLookup && (
        lookupStep === "request" ? (
          <form className="oa-lookup-form" onSubmit={handleRequestStatusRecovery}>
            <div className="oa-lookup-fields">
              <label className="oa-email-label">
                <span>Email address *</span>
                <input
                  type="email"
                  placeholder="you@example.com"
                  value={lookupEmail}
                  onChange={(e) => setLookupEmail(e.target.value)}
                  required
                />
              </label>
              <label className="oa-email-label">
                <span>Payment reference (optional)</span>
                <input
                  type="text"
                  placeholder="BLT-DIG-20261217-XXXXXX"
                  value={lookupRef}
                  onChange={(e) => setLookupRef(e.target.value)}
                />
              </label>
            </div>
            {lookupError && (
              <p className="oa-field-error" role="alert">
                {lookupError}
              </p>
            )}
            <button
              type="submit"
              className="button outline small"
              disabled={lookupBusy}
            >
              {lookupBusy ? "Sending code..." : "Email 6-Digit Verification Code"}
            </button>
          </form>
        ) : (
          <form className="oa-lookup-form" onSubmit={handleVerifyStatusRecovery}>
            {lookupNotice && (
              <p className="oa-payment-sub" role="status" style={{ margin: 0 }}>
                {lookupNotice}
              </p>
            )}
            <div className="oa-lookup-fields">
              <label className="oa-email-label">
                <span>6-digit verification code *</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="123456"
                  value={lookupCode}
                  onChange={(e) => setLookupCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  required
                />
              </label>
            </div>
            {lookupError && (
              <p className="oa-field-error" role="alert">
                {lookupError}
              </p>
            )}
            <div className="actions">
              <button
                type="submit"
                className="button small"
                disabled={lookupBusy || lookupCode.length !== 6}
              >
                {lookupBusy ? "Verifying..." : "Verify & Check Status"}
              </button>
              <button
                type="button"
                className="button outline small"
                disabled={lookupBusy}
                onClick={() => {
                  setLookupStep("request");
                  setLookupError("");
                  setLookupCode("");
                }}
              >
                Send new code
              </button>
            </div>
          </form>
        )
      )}
    </div>
  );
}
