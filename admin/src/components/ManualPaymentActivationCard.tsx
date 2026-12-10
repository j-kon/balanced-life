import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  MailCheck,
  ShieldCheck,
  Upload,
  UserPlus,
} from "lucide-react";
import { api, formatCurrency } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";
import { ErrorBox } from "./Common";

type PaymentCountry = "NG" | "US" | "GB";
type PaymentCurrency = "NGN" | "USD" | "GBP";

const COUNTRY_TO_CURRENCY: Record<PaymentCountry, PaymentCurrency> = {
  NG: "NGN",
  US: "USD",
  GB: "GBP",
};

const COUNTRY_LABELS: Record<PaymentCountry, string> = {
  NG: "Nigeria (NGN · ₦)",
  US: "United States (USD · $)",
  GB: "United Kingdom (GBP · £)",
};

type ManualActivateResponse = {
  replayed: boolean;
  accountCreated: boolean;
  isRenewal: boolean;
  user: { id: number; email: string; name: string };
  payment: {
    id: number;
    paymentReference: string;
    receiptNumber: string | null;
    currency: string;
    paymentCountry: PaymentCountry;
    verifiedAmountKobo: number | null;
  };
  entitlement: {
    startsAt: string;
    expiresAt: string;
    durationMonths: number;
  } | null;
  emailStatus: "queued" | "skipped_replay" | "failed";
  emailError?: string;
};

type PaymentSettingsSnapshot = {
  settings: {
    digitalEditionPriceKobo: number;
    digitalPriceUsdCents: number | null;
    digitalPriceGbpPence: number | null;
    digitalAccessDurationMonths: number;
  };
  accounts: Array<{
    id: number;
    country: PaymentCountry;
    currency: PaymentCurrency;
    bankName: string;
    accountNumber: string;
    enabled: boolean;
  }>;
};

function generateKey(): string {
  return `wa_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function ManualPaymentActivationCard({
  onActivated,
}: {
  onActivated?: () => void;
}) {
  const { hasPermission, toast } = useAdminAuth();
  const canWrite = hasPermission("payments.write");

  const [settingsSnap, setSettingsSnap] = useState<PaymentSettingsSnapshot | null>(null);
  const [customerEmail, setCustomerEmail] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [paymentCountry, setPaymentCountry] = useState<PaymentCountry>("NG");
  const [amountMajor, setAmountMajor] = useState("3500");
  const [transactionReference, setTransactionReference] = useState("");
  const [paymentDate, setPaymentDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [bankAccountId, setBankAccountId] = useState<string>("");
  const [adminNotes, setAdminNotes] = useState("");
  const [receipt, setReceipt] = useState<{
    fileName: string;
    mimeType: string;
    contentBase64: string;
  } | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => generateKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ManualActivateResponse | null>(null);

  useEffect(() => {
    api<PaymentSettingsSnapshot>("/admin/payment-settings")
      .then((res) => {
        setSettingsSnap(res);
        setAmountMajor(String(Math.round((res.settings.digitalEditionPriceKobo || 350000) / 100)));
      })
      .catch(() => {
        // non-blocking default fallback
      });
  }, []);

  const currency = COUNTRY_TO_CURRENCY[paymentCountry];
  const matchingAccounts = (settingsSnap?.accounts || []).filter(
    (a) => a.country === paymentCountry && a.currency === currency,
  );

  const handleCountryChange = (next: PaymentCountry) => {
    setPaymentCountry(next);
    setBankAccountId("");
    const s = settingsSnap?.settings;
    if (next === "NG") {
      setAmountMajor(String((s?.digitalEditionPriceKobo || 350000) / 100));
    } else if (next === "US") {
      setAmountMajor(s?.digitalPriceUsdCents ? (s.digitalPriceUsdCents / 100).toFixed(2) : "5.00");
    } else {
      setAmountMajor(s?.digitalPriceGbpPence ? (s.digitalPriceGbpPence / 100).toFixed(2) : "4.00");
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setReceipt(null);
      return;
    }
    if (!["image/png", "image/jpeg", "application/pdf"].includes(file.type)) {
      setError("Receipt attachment must be a PNG, JPEG, or PDF file.");
      e.target.value = "";
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError("Receipt attachment must be 2 MB or smaller.");
      e.target.value = "";
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : dataUrl;
      setReceipt({
        fileName: file.name,
        mimeType: file.type,
        contentBase64: base64,
      });
      setError("");
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    const parsedAmount = Number(amountMajor);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError("Enter a valid actual amount received.");
      return;
    }
    const amountMinor = Math.round(parsedAmount * 100);
    setBusy(true);
    try {
      const res = await api<ManualActivateResponse>(
        "/admin/payments/manual-activate",
        {
          customerEmail: customerEmail.trim().toLowerCase(),
          customerName: customerName.trim() || undefined,
          paymentCountry,
          currency,
          amountMinor,
          transactionReference: transactionReference.trim(),
          paymentDate,
          bankAccountId: bankAccountId ? Number(bankAccountId) : undefined,
          adminNotes: adminNotes.trim() || undefined,
          idempotencyKey,
          receipt,
        },
        "POST",
      );
      setResult(res);
      toast(
        res.accountCreated
          ? `Payment verified, new account provisioned, and 12-month access activated for ${res.user.email}.`
          : `Payment verified and 12-month access activated for ${res.user.email}.`,
      );
      // Reset fields & mint fresh idempotency key for next distinct payment
      setCustomerEmail("");
      setCustomerName("");
      setTransactionReference("");
      setAdminNotes("");
      setReceipt(null);
      setIdempotencyKey(generateKey());
      onActivated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!canWrite) return null;

  return (
    <section className="panel stack" id="manual-payment-activation">
      <div className="section-title" style={{ margin: 0 }}>
        <div>
          <h3 style={{ margin: 0 }}>
            <ShieldCheck size={18} style={{ verticalAlign: "-3px", marginRight: 6 }} />
            Manual Payment Verification &amp; Access Activation
          </h3>
          <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.86rem" }}>
            Verify cleared WhatsApp bank transfers for Nigeria, United States, or United Kingdom. Automatically locates existing customers or provisions a new reader account with secure password setup email (never emails passwords).
          </p>
        </div>
      </div>

      <ErrorBox message={error} />

      {result && (
        <div className="notice success" role="status">
          <CheckCircle2 size={20} />
          <div style={{ display: "grid", gap: 4 }}>
            <strong>
              {result.replayed
                ? "Payment already confirmed (idempotent replay)"
                : result.accountCreated
                  ? "Payment Confirmed · New Account Provisioned & Access Activated"
                  : result.isRenewal
                    ? "Payment Confirmed · Existing Subscription Extended (+12 Months)"
                    : "Payment Confirmed · 12-Month Online Access Activated"}
            </strong>
            <div>
              Customer: <strong>{result.user.email}</strong> · Receipt:{" "}
              <strong className="mono">{result.payment.receiptNumber || result.payment.paymentReference}</strong> · Amount:{" "}
              <strong>{formatCurrency(result.payment.verifiedAmountKobo || 0, result.payment.currency)}</strong>
            </div>
            {result.entitlement && (
              <div style={{ fontSize: "0.85rem" }}>
                Access Window: <strong>{result.entitlement.startsAt.slice(0, 10)}</strong> →{" "}
                <strong>{result.entitlement.expiresAt.slice(0, 10)}</strong> ({result.entitlement.durationMonths} calendar months)
              </div>
            )}
            <div style={{ fontSize: "0.84rem" }}>
              {result.emailStatus === "failed" ? (
                <span style={{ color: "var(--warning, #92400e)" }}>
                  <AlertTriangle size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                  Access was activated safely without duplication, but email queuing failed: {result.emailError}
                </span>
              ) : (
                <span>
                  {result.accountCreated ? (
                    <UserPlus size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                  ) : (
                    <MailCheck size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                  )}
                  {result.accountCreated
                    ? "Confirmation & secure account setup instructions queued via Resend."
                    : "Payment confirmation email queued via Resend."}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      <form className="stack" onSubmit={handleSubmit}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 12,
          }}
        >
          <label>
            Customer Email Address *
            <input
              type="email"
              required
              placeholder="reader@example.com"
              value={customerEmail}
              onChange={(e) => setCustomerEmail(e.target.value)}
              disabled={busy}
            />
          </label>
          <label>
            Customer Name (optional)
            <input
              type="text"
              placeholder="Used if creating a new account"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              disabled={busy}
            />
          </label>
          <label>
            Payment Country &amp; Currency *
            <select
              value={paymentCountry}
              onChange={(e) => handleCountryChange(e.target.value as PaymentCountry)}
              disabled={busy}
            >
              {(["NG", "US", "GB"] as PaymentCountry[]).map((c) => (
                <option key={c} value={c}>
                  {COUNTRY_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Actual Amount Received ({currency}) *
            <input
              type="number"
              min="0.01"
              step="0.01"
              required
              value={amountMajor}
              onChange={(e) => setAmountMajor(e.target.value)}
              disabled={busy}
            />
          </label>
          <label>
            Verified Bank Transaction Reference *
            <input
              type="text"
              required
              minLength={4}
              placeholder="Exact bank alert / statement reference"
              value={transactionReference}
              onChange={(e) => setTransactionReference(e.target.value)}
              disabled={busy}
            />
          </label>
          <label>
            Payment Date *
            <input
              type="date"
              required
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              disabled={busy}
            />
          </label>
          {matchingAccounts.length > 0 && (
            <label>
              Receiving Bank Account
              <select
                value={bankAccountId}
                onChange={(e) => setBankAccountId(e.target.value)}
                disabled={busy}
              >
                <option value="">
                  Auto-select default ({matchingAccounts[0].bankName} · {matchingAccounts[0].accountNumber})
                </option>
                {matchingAccounts.map((acc) => (
                  <option key={acc.id} value={String(acc.id)}>
                    {acc.bankName} · {acc.accountNumber} {acc.enabled ? "" : "(Disabled)"}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Optional Receipt Attachment (PNG, JPG, PDF · max 2 MB)
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Upload size={15} />
              <input
                type="file"
                accept="image/png,image/jpeg,application/pdf"
                onChange={handleFileChange}
                disabled={busy}
              />
            </div>
            {receipt && (
              <small className="muted">Attached: {receipt.fileName}</small>
            )}
          </label>
        </div>

        <label>
          Administrative Notes (optional)
          <textarea
            rows={2}
            placeholder="WhatsApp sender name, bank confirmation note, etc."
            value={adminNotes}
            onChange={(e) => setAdminNotes(e.target.value)}
            disabled={busy}
          />
        </label>

        <div className="actions">
          <button type="submit" className="button" disabled={busy}>
            <CheckCircle2 size={16} />{" "}
            {busy ? "Confirming & Activating..." : "Confirm Payment & Activate Access"}
          </button>
        </div>
      </form>
    </section>
  );
}
