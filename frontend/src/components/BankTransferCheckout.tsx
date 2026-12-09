import { WhatsAppSupport } from "./WhatsAppSupport";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileText,
  Landmark,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { api, money } from "../api";
import { useApp } from "../context/AppContext";
import { ErrorBox } from "./Common";

export type BankAccountPublic = {
  id: number;
  bankName: string;
  accountName: string;
  accountNumber: string;
  currency: "NGN" | "USD" | "GBP";
  isDefault: boolean;
  enabled: boolean;
  instructions: string;
};

export type BankTransferPaymentItem = {
  id: number;
  paymentReference: string;
  orderKind: "digital_edition" | "printed_order" | "bulk_order";
  expectedAmountKobo: number;
  currency: string;
  submittedAmountKobo: number | null;
  verifiedAmountKobo: number | null;
  status: string;
  senderName: string;
  senderBank: string;
  transactionReference: string;
  transferDate: string | null;
  customerNote: string;
  submittedAt: string | null;
  hasReceipt: boolean;
  receiptFileName: string;
  verifiedAt: string | null;
  activatedAt: string | null;
  receiptNumber: string | null;
  clarificationMessage: string;
  rejectionReason: string;
  refundReason: string;
  createdAt: string;
  bankAccount?: BankAccountPublic;
};

type OfficialReceipt = {
  receiptNumber: string;
  paymentReference: string;
  orderKind: string;
  customerName: string;
  customerEmail: string;
  amountKobo: number;
  currency: string;
  bankName: string;
  accountName: string;
  senderName: string;
  senderBank: string;
  transactionReference: string;
  verifiedAt: string;
  activatedAt: string;
  publisher: string;
};

const TIMELINE_STEPS = [
  { key: "awaiting_transfer", label: "Awaiting Transfer" },
  { key: "submitted", label: "Submitted" },
  { key: "under_verification", label: "Under Verification" },
  { key: "verified", label: "Verified" },
  { key: "access_activated", label: "Access Activated" },
];

function timelineRank(status: string): number {
  if (status === "access_activated") return 4;
  if (status === "verified") return 3;
  if (status === "under_verification" || status === "overpayment_review") return 2;
  if (
    status === "submitted" ||
    status === "clarification_requested" ||
    status === "partial_payment" ||
    status === "rejected"
  ) {
    return 1;
  }
  return 0;
}

export function PaymentStatusTimeline({ status }: { status: string }) {
  const activeRank = timelineRank(status);
  return (
    <ol className="bt-timeline" aria-label="Bank transfer verification progress">
      {TIMELINE_STEPS.map((step, idx) => {
        const done = idx < activeRank || (idx === activeRank && status === "access_activated");
        const current = idx === activeRank && status !== "access_activated";
        return (
          <li
            key={step.key}
            className={`bt-step ${done ? "done" : current ? "current" : ""}`}
            aria-current={current ? "step" : undefined}
          >
            <span className="bt-step-dot" aria-hidden="true">
              {done ? <Check size={13} /> : idx + 1}
            </span>
            <span className="bt-step-label">{step.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function BankTransferPanel({
  orderKind = "digital_edition",
  printedOrderId,
  printedOrderToken,
  bulkOrderId,
  bulkOrderToken,
  onCompleted,
}: {
  orderKind?: "digital_edition" | "printed_order" | "bulk_order";
  printedOrderId?: number;
  printedOrderToken?: string;
  bulkOrderId?: number;
  bulkOrderToken?: string;
  onCompleted?: () => void;
}) {
  const { user, toast } = useApp();
  const [btConfig, setBtConfig] = useState<{
    enabled: boolean;
    digitalPriceKobo: number;
    printedPriceKobo: number;
    accounts: BankAccountPublic[];
    verificationNotice: string;
  } | null>(null);
  const [history, setHistory] = useState<BankTransferPaymentItem[]>([]);
  const [activePayment, setActivePayment] = useState<BankTransferPaymentItem | null>(null);
  const [copiedField, setCopiedField] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState("");

  // Submission form state
  const [senderName, setSenderName] = useState(user?.name || "");
  const [senderBank, setSenderBank] = useState("");
  const [amountNaira, setAmountNaira] = useState("");
  const [transactionReference, setTransactionReference] = useState("");
  const [transferDate, setTransferDate] = useState(() =>
    new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16),
  );
  const [customerNote, setCustomerNote] = useState("");
  const [receiptFile, setReceiptFile] = useState<{
    fileName: string;
    mimeType: string;
    contentBase64: string;
  } | null>(null);
  const [openReceipt, setOpenReceipt] = useState<OfficialReceipt | null>(null);

  const completionCallback = useRef(onCompleted);
  completionCallback.current = onCompleted;

  const loadData = useCallback(async () => {
    try {
      const cfg = await api<{
        enabled: boolean;
        digitalPriceKobo: number;
        printedPriceKobo: number;
        accounts: BankAccountPublic[];
        verificationNotice: string;
      }>("/bank-transfers/config");
      setBtConfig(cfg);
      const orderToken = orderKind === "printed_order" ? printedOrderToken : bulkOrderToken;
      const targetOrderId = orderKind === "printed_order" ? printedOrderId : bulkOrderId;

      if (orderKind !== "digital_edition" && targetOrderId && (user || orderToken)) {
        const qs = new URLSearchParams({
          orderKind,
          orderId: String(targetOrderId),
        });
        if (orderToken) qs.set("token", orderToken);
        const orderRes = await api<{ items: BankTransferPaymentItem[] }>(
          `/bank-transfers/order-status?${qs.toString()}`,
        );
        const list = orderRes.items || [];
        setHistory(list);
        const current = list.find(
          (i) =>
            ["awaiting_transfer", "submitted", "under_verification", "clarification_requested", "partial_payment", "overpayment_review", "verified", "access_activated"].includes(
              i.status,
            ),
        );
        if (current) {
          setActivePayment(current);
          setAmountNaira(String(Math.round(current.expectedAmountKobo / 100)));
        }
      } else if (user) {
        const res = await api<{ items: BankTransferPaymentItem[] }>("/me/bank-transfers");
        setHistory(res.items || []);
        const openPending = (res.items || []).find(
          (i) =>
            i.orderKind === orderKind &&
            ["awaiting_transfer", "submitted", "under_verification", "clarification_requested", "partial_payment", "overpayment_review", "rejected"].includes(
              i.status,
            ),
        );
        if (openPending) {
          setActivePayment(openPending);
          setAmountNaira(String(Math.round(openPending.expectedAmountKobo / 100)));
        }
      }
    } catch {
      // Backend may be on local SQLite dev without bank-transfer routes; keep graceful
    }
  }, [bulkOrderId, bulkOrderToken, orderKind, printedOrderId, printedOrderToken, user]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (orderKind !== "digital_edition" || !activePayment ||
        !["submitted", "under_verification", "overpayment_review"].includes(activePayment.status)) return;
    let cancelled = false;
    let checking = false;
    const check = async () => {
      if (document.visibilityState === "hidden" || checking) return;
      checking = true;
      try {
        const { items } = await api<{ items: BankTransferPaymentItem[] }>("/me/bank-transfers");
        if (cancelled) return;
        setHistory(items);
        const updated = items.find((item) => item.id === activePayment.id);
        if (updated && updated.status !== activePayment.status) {
          setActivePayment(updated);
          completionCallback.current?.();
        }
      } catch { /* Keep the pending state; retry without interrupting the reader. */ }
      finally { checking = false; }
    };
    const timer = window.setInterval(() => void check(), 10_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [activePayment?.id, activePayment?.status, orderKind]);

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(label);
      toast(`${label} copied.`);
      setTimeout(() => setCopiedField(""), 2000);
    } catch {
      toast("Copy failed — please select and copy manually.");
    }
  };

  const handleInitiate = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await api<{
        payment: BankTransferPaymentItem;
        bankAccount?: BankAccountPublic;
        reused?: boolean;
      }>("/bank-transfers/initiate", {
        orderKind,
        printedOrderId,
        printedOrderToken,
        bulkOrderId,
        bulkOrderToken,
        currency: "NGN",
      });
      setActivePayment({
        ...res.payment,
        bankAccount: res.payment.bankAccount || res.bankAccount,
      });
      setAmountNaira(String(Math.round(res.payment.expectedAmountKobo / 100)));
      toast(
        res.reused
          ? "Loaded your existing open bank transfer reference."
          : "Payment reference generated. Complete your bank transfer and submit proof below.",
      );
      await loadData();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleReceiptChange = (file: File | null) => {
    setReceiptFile(null);
    if (!file) {
      setReceiptFile(null);
      return;
    }
    if (!["image/png", "image/jpeg", "application/pdf"].includes(file.type)) {
      setError("Receipt must be a PNG, JPEG, or PDF file.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError("Receipt file must be 2 MB or smaller.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      setReceiptFile({
        fileName: file.name,
        mimeType: file.type,
        contentBase64: base64,
      });
      setError("");
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitProof = async (e: FormEvent) => {
    e.preventDefault();
    if (!activePayment) return;
    if (!receiptFile &&
        (senderBank.trim().length < 2 || transactionReference.trim().length < 4)) {
      setError("Upload your receipt, or enter your sending bank and transaction reference below.");
      return;
    }
    const parsedNaira = Number(amountNaira);
    if (!Number.isFinite(parsedNaira) || parsedNaira <= 0) {
      setError("Enter a valid transfer amount.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api<{
        payment?: BankTransferPaymentItem;
        message?: string;
      }>(`/bank-transfers/${activePayment.id}/submit`, {
        senderName,
        senderBank,
        amountKobo: Math.round(parsedNaira * 100),
        transactionReference,
        transferDate: new Date(transferDate).toISOString(),
        customerNote,
        printedOrderToken,
        bulkOrderToken,
        receipt: receiptFile,
      });
      if (!res?.payment?.id || !res.payment.submittedAt) {
        throw new Error(
          "Your transfer details could not be confirmed by the server. Your entries have been kept below — please try again.",
        );
      }
      setActivePayment(res.payment);
      setReceiptFile(null);
      setConfirmCancel(false);
      toast(
        res.message ||
          "Transfer details submitted. Our finance team will verify cleared funds in our bank account.",
      );
      await loadData();
      onCompleted?.();
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "Transfer submission failed. Your entered details have been kept below so you can retry.";
      setError(msg);
      toast("Submission failed — please review the error message and try again.");
    } finally {
      setBusy(false);
    }
  };

  const handleCancelIncomplete = async () => {
    if (!activePayment) return;
    setBusy(true);
    setError("");
    try {
      const res = await api<{ message?: string }>(
        `/bank-transfers/${activePayment.id}/cancel`,
        {
          reason: "Cancelled incomplete checkout before making transfer.",
        },
      );
      setActivePayment(null);
      setConfirmCancel(false);
      toast(
        res.message ||
          "Incomplete payment reference cancelled and retained for reconciliation.",
      );
      await loadData();
      onCompleted?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleViewReceipt = async (paymentId: number) => {
    try {
      const accessToken = orderKind === "printed_order" ? printedOrderToken : bulkOrderToken;
      const res = await api<{ receipt: OfficialReceipt }>(
        `/bank-transfers/${paymentId}/receipt${accessToken ? `?token=${encodeURIComponent(accessToken)}` : ""}`,
      );
      setOpenReceipt(res.receipt);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleDownloadReceipt = (r: OfficialReceipt) => {
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Receipt ${r.receiptNumber}</title><style>body{font-family:Georgia,serif;background:#faf5ed;color:#231416;padding:32px}.card{max-width:600px;margin:0 auto;background:#fff;border:1px solid #e6d8c3;border-radius:12px;overflow:hidden}.hdr{background:#570008;color:#faf5ed;padding:24px;border-bottom:4px solid #d5a52b}.body{padding:24px;font-family:system-ui,sans-serif}.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #f0e6d8}</style></head><body><div class="card"><div class="hdr"><div style="font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#f0c95a">Official Payment Receipt</div><h1 style="margin:6px 0 0;font-size:22px">The Balanced Life Devotional</h1></div><div class="body"><div class="row"><span>Receipt Number</span><strong>${r.receiptNumber}</strong></div><div class="row"><span>Payment Reference</span><strong>${r.paymentReference}</strong></div><div class="row"><span>Customer</span><strong>${r.customerName} (${r.customerEmail})</strong></div><div class="row"><span>Amount Verified</span><strong>${money(r.amountKobo)}</strong></div><div class="row"><span>Bank Reference</span><strong>${r.transactionReference}</strong></div><div class="row"><span>Verified At</span><strong>${r.verifiedAt}</strong></div><p style="margin-top:20px;font-size:12px;color:#6e585b">${r.publisher}</p></div></div></body></html>`;
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${r.receiptNumber || "balanced-life-receipt"}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (!btConfig) return null;

  const canSubmit =
    activePayment &&
    ["awaiting_transfer", "clarification_requested", "partial_payment", "rejected"].includes(
      activePayment.status,
    );
  const canCancelIncomplete =
    activePayment &&
    orderKind === "digital_edition" &&
    ["awaiting_transfer", "clarification_requested"].includes(activePayment.status) &&
    !activePayment.submittedAt;

  const formatCreatedDate = (iso?: string | null) => {
    if (!iso) return "—";
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return "—";
    return new Date(ts).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  };

  return (
    <section id="bank-transfer-panel" className="panel bt-panel" aria-labelledby="bt-heading">

      <div className="bt-header">
        <span className="pill">
          <Landmark size={14} aria-hidden="true" /> Direct Bank Transfer (NGN)
        </span>
        <h2 id="bt-heading">{orderKind === "digital_edition" ? `Get online access · ${money(btConfig.digitalPriceKobo)}` : "Pay by bank transfer"}</h2>
        <p>1. Get bank details → 2. Transfer → 3. Send your receipt</p>
        <p className="bt-notice">
          <Clock size={15} aria-hidden="true" />{" "}
          {btConfig.verificationNotice}
        </p>
      </div>

      <ErrorBox message={error} />

      {!btConfig.enabled ? (
        <div className="bt-disabled-note" role="status">
          <ShieldCheck size={18} aria-hidden="true" />
          <div>
            <strong>Direct Bank Transfer Checkout Pending Confirmation</strong>
            <p>
              Our Naira bank account details are currently undergoing final
              confirmation before live transfer checkout opens.
            </p>
          </div>
        </div>
      ) : !activePayment ? (
        <div className="bt-start-box">
          <p>
            Generate your unique Balanced Life payment reference to view our
            verified Access Bank account details and exact payable amount.
          </p>
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={handleInitiate}
          >
            {busy ? "Generating reference…" : "Show bank details"}
          </button>
        </div>
      ) : (
        <div className="bt-active-flow">
          <PaymentStatusTimeline status={activePayment.status} />
          {["submitted", "under_verification", "overpayment_review"].includes(activePayment.status) && (
            <div className="notice" role="status"><Clock size={20} /><div>
              <strong>Payment awaiting confirmation</strong>
              <p>Your details have been received. Our team will check the transfer against our bank account. Please do not pay again.</p>
              <p>{orderKind === "digital_edition" ? "This page checks automatically for updates. You can also leave and return later." : "You can return to this order to check its status."}</p>
            </div></div>
          )}

          {activePayment.status === "clarification_requested" && (
            <div className="bt-alert warning" role="alert">
              <AlertCircle size={18} aria-hidden="true" />
              <div>
                <strong>Clarification requested by our finance team:</strong>
                <p>{activePayment.clarificationMessage}</p>
              </div>
            </div>
          )}

          {activePayment.status === "partial_payment" && (
            <div className="bt-alert warning" role="alert">
              <AlertCircle size={18} aria-hidden="true" />
              <div>
                <strong>Partial payment recorded</strong>
                <p>
                  Access cannot be activated until the full expected amount (
                  {money(activePayment.expectedAmountKobo)}) is verified.
                </p>
              </div>
            </div>
          )}

          {activePayment.status === "rejected" && (
            <div className="bt-alert error" role="alert">
              <AlertCircle size={18} aria-hidden="true" />
              <div>
                <strong>Verification could not be completed</strong>
                <p>{activePayment.rejectionReason}</p>
              </div>
            </div>
          )}

          {activePayment.bankAccount && (
            <div className="bt-bank-card">
              <div className="bt-kv">
                <span className="bt-kv-label">Payable Amount</span>
                <div className="bt-val-row">
                  <strong className="bt-val-text">{money(activePayment.expectedAmountKobo)}</strong>
                  <button
                    type="button"
                    className="button outline small bt-copy-btn"
                    onClick={() =>
                      copyText(
                        "Amount",
                        String(Math.round(activePayment.expectedAmountKobo / 100)),
                      )
                    }
                  >
                    {copiedField === "Amount" ? <Check size={14} /> : <Copy size={14} />} Copy
                  </button>
                </div>
              </div>
              <div className="bt-kv">
                <span className="bt-kv-label">Bank Name</span>
                <strong className="bt-val-text">{activePayment.bankAccount.bankName}</strong>
              </div>
              <div className="bt-kv">
                <span className="bt-kv-label">Account Name</span>
                <strong className="bt-val-text">{activePayment.bankAccount.accountName}</strong>
              </div>
              <div className="bt-kv">
                <span className="bt-kv-label">Account Number</span>
                <div className="bt-val-row">
                  <strong className="mono bt-val-text">{activePayment.bankAccount.accountNumber}</strong>
                  <button
                    type="button"
                    className="button outline small bt-copy-btn"
                    onClick={() =>
                      copyText("Account number", activePayment.bankAccount!.accountNumber)
                    }
                  >
                    {copiedField === "Account number" ? <Check size={14} /> : <Copy size={14} />} Copy
                  </button>
                </div>
              </div>
              <div className="bt-kv">
                <span className="bt-kv-label">Unique Payment Reference (Narration)</span>
                <div className="bt-val-row">
                  <strong className="mono bt-val-text">{activePayment.paymentReference}</strong>
                  <button
                    type="button"
                    className="button outline small bt-copy-btn"
                    onClick={() => copyText("Payment reference", activePayment.paymentReference)}
                  >
                    {copiedField === "Payment reference" ? <Check size={14} /> : <Copy size={14} />} Copy
                  </button>
                </div>
              </div>
            </div>
          )}

          {canSubmit && (
            <form className="bt-form" onSubmit={handleSubmitProof}>
              <h3>Already paid? Send your receipt</h3>
              <p className="muted">
                <strong>Already transferred {money(activePayment.expectedAmountKobo)}?</strong>{" "}
                You do not need to make another transfer — enter your transfer details
                and upload your receipt below using your existing reference{" "}
                <span className="mono">{activePayment.paymentReference}</span>. Access
                is activated once our finance team confirms cleared funds in our bank account.
              </p>

              <div className="bt-form-grid">
                <label>
                  <span>Sender&apos;s Full Name *</span>
                  <input
                    type="text"
                    required
                    value={senderName}
                    onChange={(e) => setSenderName(e.target.value)}
                    placeholder="Name on the sending bank account"
                  />
                </label>
                <label>
                  <span>Amount Transferred (₦) *</span>
                  <input
                    type="number"
                    min={1}
                    step="1"
                    required
                    value={amountNaira}
                    onChange={(e) => setAmountNaira(e.target.value)}
                  />
                </label>
                <label>
                  <span>When did you transfer? (check the time below)</span>
                  <input
                    type="datetime-local"
                    required
                    value={transferDate}
                    onChange={(e) => setTransferDate(e.target.value)}
                  />
                </label>
                <label>
                  <span>Upload payment receipt (PNG, JPG, PDF · max 2 MB)</span>
                  <div className="bt-file-input">
                    <Upload size={15} aria-hidden="true" />
                    <input
                      type="file"
                      accept="image/png,image/jpeg,application/pdf"
                      onChange={(e) =>
                        handleReceiptChange(e.target.files?.[0] || null)
                      }
                    />
                  </div>
                  {receiptFile && (
                    <small className="muted">Selected: {receiptFile.fileName}</small>
                  )}
                </label>
              </div>

              <details className="bt-extra-details">
                <summary>No receipt? Add bank details, or leave a note</summary>
                <p>Without a receipt, enter both your sending bank and bank transaction reference.</p>
                <label>
                  <span>Sending bank (optional with receipt)</span>
                  <input
                    type="text"
                    value={senderBank}
                    onChange={(e) => setSenderBank(e.target.value)}
                    placeholder="e.g. GTBank, Access Bank, OPay, Zenith"
                  />
                </label>
                <label>
                  <span>Bank reference (optional with receipt)</span>
                  <input
                    type="text"
                    value={transactionReference}
                    onChange={(e) => setTransactionReference(e.target.value)}
                    placeholder="Bank session ID or transfer reference"
                  />
                </label>
              <label>
                <span>Optional Note</span>
                <textarea
                  rows={2}
                  value={customerNote}
                  onChange={(e) => setCustomerNote(e.target.value)}
                  placeholder="Any helpful context for our finance team"
                />
              </label>

              </details>

              <ErrorBox message={error} />

              <button type="submit" className="button" disabled={busy}>
                {busy ? "Submitting…" : "I’ve paid — send for confirmation"}
              </button>
            </form>
          )}

          {canCancelIncomplete && (
            <div style={{ marginTop: "1rem", paddingTop: "1rem", borderTop: "1px solid var(--border)" }}>
              {!confirmCancel ? (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "0.75rem" }}>
                  <span className="muted" style={{ fontSize: "0.88rem" }}>
                    Haven&apos;t sent a transfer yet and want a fresh reference?
                  </span>
                  <button
                    type="button"
                    className="button outline small"
                    disabled={busy}
                    onClick={() => setConfirmCancel(true)}
                  >
                    Cancel &amp; Restart Checkout
                  </button>
                </div>
              ) : (
                <div className="bt-alert warning" role="alert">
                  <AlertCircle size={18} aria-hidden="true" />
                  <div>
                    <strong>Only cancel if you have NOT made a transfer yet.</strong>
                    <p>
                      If you already transferred {money(activePayment.expectedAmountKobo)},
                      keep reference <strong className="mono">{activePayment.paymentReference}</strong>{" "}
                      and submit your transfer details above. Cancelling retains this
                      record for reconciliation and prevents duplicate allocation.
                    </p>
                    <div className="actions" style={{ marginTop: "0.65rem" }}>
                      <button
                        type="button"
                        className="button outline small"
                        disabled={busy}
                        onClick={() => setConfirmCancel(false)}
                      >
                        Keep This Reference
                      </button>
                      <button
                        type="button"
                        className="button small"
                        disabled={busy}
                        onClick={handleCancelIncomplete}
                      >
                        {busy ? "Cancelling…" : "Yes, Cancel & Start Fresh"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="bt-support-strip">
        <WhatsAppSupport prompt="Need help with your payment?" />
      </div>

      {history.length > 0 && (
        <div className="bt-history">
          <h3>Your Bank Transfer History</h3>
          <div className="bt-history-list">
            {history.map((item) => (
              <div key={item.id} className="bt-history-row">
                <div>
                  <strong className="mono">{item.paymentReference}</strong>
                  <div className="muted">
                    {formatCreatedDate(item.createdAt)} · {money(item.expectedAmountKobo)} · Status:{" "}
                    <strong>{item.status.replace(/_/g, " ")}</strong>
                  </div>
                </div>
                {["verified", "access_activated"].includes(item.status) ? (
                  <button
                    type="button"
                    className="button outline small"
                    onClick={() => handleViewReceipt(item.id)}
                  >
                    <FileText size={14} aria-hidden="true" /> Receipt
                  </button>
                ) : ["awaiting_transfer", "clarification_requested", "partial_payment", "rejected"].includes(item.status) ? (
                  <button
                    type="button"
                    className="button small"
                    onClick={() => {
                      setActivePayment(item);
                      setAmountNaira(String(Math.round(item.expectedAmountKobo / 100)));
                      setConfirmCancel(false);
                    }}
                  >
                    Resume
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      )}

      {openReceipt && (
        <div className="bt-receipt-card" role="region" aria-label="Official Digital Receipt">
          <div className="bt-receipt-head">
            <div>
              <span className="pill">
                <CheckCircle2 size={14} aria-hidden="true" /> Verified Receipt
              </span>
              <h3>{openReceipt.receiptNumber}</h3>
            </div>
            <button
              type="button"
              className="button small"
              onClick={() => handleDownloadReceipt(openReceipt)}
            >
              <Download size={14} aria-hidden="true" /> Download Receipt
            </button>
          </div>
          <div className="bt-kv">
            <span>Payment Reference</span>
            <strong className="mono">{openReceipt.paymentReference}</strong>
          </div>
          <div className="bt-kv">
            <span>Verified Amount</span>
            <strong>{money(openReceipt.amountKobo)}</strong>
          </div>
          <div className="bt-kv">
            <span>Bank Transaction Ref</span>
            <strong className="mono">{openReceipt.transactionReference}</strong>
          </div>
          <div className="bt-kv">
            <span>Verified At</span>
            <strong>{openReceipt.verifiedAt}</strong>
          </div>
        </div>
      )}
    </section>
  );
}
