import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  Check,
  Copy,
  Globe,
  Landmark,
  LogIn,
  MessageCircle,
  Paperclip,
  ShieldCheck,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { formatCurrency } from "../api";
import type { OnlineAccessPaymentCountryOption } from "../types";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function buildOnlineAccessWhatsAppMessage(params: {
  email: string;
  countryName: string;
  currency: string;
  formattedAmount: string;
}): string {
  return [
    "Hello, I have made a bank transfer for The Balanced Life Devotional (2027 Online Access).",
    `Email: ${params.email}`,
    `Payment Country: ${params.countryName}`,
    `Currency: ${params.currency}`,
    `Expected Amount: ${params.formattedAmount}`,
    "",
    "I am attaching my payment receipt below for verification and activation.",
  ].join("\n");
}

export function OnlineAccessPaymentCard({
  compact = false,
  id,
}: {
  compact?: boolean;
  id?: string;
}) {
  const { config, user, toast } = useApp();
  const paymentCfg = config.onlineAccessPayment;

  const countries: OnlineAccessPaymentCountryOption[] = useMemo(() => {
    if (paymentCfg && Array.isArray(paymentCfg.countries)) {
      return paymentCfg.countries;
    }
    return [];
  }, [paymentCfg]);

  const [selectedCountry, setSelectedCountry] = useState<"NG" | "US" | "GB">("NG");
  const [email, setEmail] = useState(user?.email || "");
  const [emailTouched, setEmailTouched] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [handoffNotice, setHandoffNotice] = useState(false);

  useEffect(() => {
    if (user?.email && !email) {
      setEmail(user.email);
    }
  }, [user?.email, email]);

  useEffect(() => {
    if (countries.length > 0 && !countries.some((c) => c.country === selectedCountry)) {
      setSelectedCountry(countries[0].country);
    }
  }, [countries, selectedCountry]);

  const activeOption =
    countries.find((c) => c.country === selectedCountry) || countries[0] || null;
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

  if (!paymentCfg?.enabled || !activeOption) {
    return (
      <div className="panel oa-payment-card" id={id}>
        <div className="oa-payment-head">
          <span className="pill">
            <Landmark size={13} aria-hidden="true" /> Online Access · WhatsApp Bank Transfer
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
              <LogIn size={14} aria-hidden="true" /> Sign in to your account
            </Link>
          </div>
        )}
      </div>
    );
  }

  const formattedAmount =
    activeOption.formattedPrice ||
    formatCurrency(activeOption.priceMinor, activeOption.currency);
  const amountCopyValue =
    activeOption.priceMinor % 100 === 0
      ? String(activeOption.priceMinor / 100)
      : (activeOption.priceMinor / 100).toFixed(2);

  const whatsappMessage = buildOnlineAccessWhatsAppMessage({
    email: cleanEmail || "[your-email@example.com]",
    countryName: activeOption.countryName,
    currency: activeOption.currency,
    formattedAmount,
  });
  const whatsappUrl = `https://wa.me/${whatsappDigits}?text=${encodeURIComponent(whatsappMessage)}`;

  const handleOpenWhatsApp = () => {
    setEmailTouched(true);
    if (!emailValid) return;
    setHandoffNotice(true);
    window.open(whatsappUrl, "_blank", "noopener,noreferrer");
  };

  const bank = activeOption.bankAccount;

  return (
    <div
      className={`panel oa-payment-card${compact ? " oa-payment-compact" : ""}`}
      id={id}
      data-testid="online-access-payment-card"
    >
      <div className="oa-payment-head">
        <span className="pill">
          <Landmark size={13} aria-hidden="true" /> WhatsApp-Assisted Bank Transfer
        </span>
        <h3>Get 2027 Online Access · {formattedAmount}</h3>
        <p className="oa-payment-sub">
          No registration or login required before payment. Transfer{" "}
          <strong>{formattedAmount}</strong> ({activeOption.currency}) for{" "}
          {durationMonths} calendar months of online access, then send your receipt on WhatsApp.
        </p>
      </div>

      {/* Country Selector (only enabled & complete countries are shown) */}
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
            return (
              <button
                key={opt.country}
                type="button"
                role="radio"
                aria-checked={active}
                className={`oa-country-btn${active ? " active" : ""}`}
                onClick={() => {
                  setSelectedCountry(opt.country);
                  setHandoffNotice(false);
                }}
              >
                <span>{opt.countryName}</span>
                <small>
                  {opt.currency} · {opt.formattedPrice}
                </small>
              </button>
            );
          })}
        </div>
      </div>

      {/* Dynamic Bank Account Details with Copy Buttons */}
      <div className="oa-bank-box" aria-label={`${activeOption.countryName} bank transfer details`}>
        <div className="oa-kv">
          <span className="oa-kv-label">Amount to Transfer ({activeOption.currency})</span>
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
          <span className="oa-kv-label">Bank Name</span>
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

        {activeOption.country === "US" && bank.routingNumber && (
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

        {activeOption.country === "GB" && bank.sortCode && (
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

        {bank.accountType && (
          <div className="oa-kv">
            <span className="oa-kv-label">Account Type</span>
            <strong>{bank.accountType}</strong>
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
      </div>

      {/* Email Requirement & WhatsApp Receipt Handoff */}
      <div className="oa-whatsapp-step">
        <label className="oa-email-label">
          <span>Your email address (for activating your Online Access) *</span>
          <input
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setHandoffNotice(false);
            }}
            onBlur={() => setEmailTouched(true)}
            aria-invalid={emailTouched && !emailValid}
            required
          />
        </label>
        {emailTouched && !emailValid && (
          <p className="oa-field-error" role="alert">
            Please enter a valid email address before opening WhatsApp so we can activate your account.
          </p>
        )}

        <div className="oa-receipt-reminder">
          <Paperclip size={16} aria-hidden="true" />
          <span>
            <strong>Important:</strong> WhatsApp will open with your payment summary pre-filled. Please{" "}
            <strong>attach your payment receipt screenshot or PDF manually</strong> before sending the message.
          </span>
        </div>

        <button
          type="button"
          className="button oa-whatsapp-cta"
          onClick={handleOpenWhatsApp}
          disabled={!emailValid}
          data-whatsapp-url={emailValid ? whatsappUrl : ""}
        >
          <MessageCircle size={18} aria-hidden="true" />
          <span>Send Payment Receipt on WhatsApp</span>
        </button>

        <p className="oa-verification-note">
          <ShieldCheck size={15} aria-hidden="true" />
          <span>
            Official WhatsApp: <strong>{whatsappDisplay}</strong>. Your {durationMonths}-month access is activated after our team confirms cleared funds and sends your confirmation email.
          </span>
        </p>

        {handoffNotice && (
          <div className="notice" role="status">
            <MessageCircle size={17} aria-hidden="true" />
            <div>
              <strong>WhatsApp opened for {cleanEmail}.</strong>
              <p style={{ margin: "4px 0 0" }}>
                Remember to attach your payment receipt before pressing send. Once verified, we will email your activation confirmation (and secure password setup instructions if you are new).
              </p>
            </div>
          </div>
        )}
      </div>

      {!user && (
        <div className="oa-payment-signin">
          Already have an account or Online Access?{" "}
          <Link to="/login">Sign in here</Link>
        </div>
      )}
    </div>
  );
}
