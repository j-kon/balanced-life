import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  History,
  Landmark,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";
import { api as adminApi, formatCurrency } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";
import { ErrorBox } from "./Common";

type AdminBankAccount = {
  id: number;
  bankName: string;
  accountName: string;
  accountNumber: string;
  currency: "NGN" | "USD" | "GBP";
  isDefault: boolean;
  enabled: boolean;
  instructions: string;
  updatedAt: string;
};

type AdminBankTransferItem = {
  id: number;
  paymentReference: string;
  orderKind: string;
  bankAccountId: number;
  customerName: string;
  customerEmail: string;
  expectedAmountKobo: number;
  submittedAmountKobo: number | null;
  verifiedAmountKobo: number | null;
  currency: string;
  paymentCountry?: string;
  paymentChannel?: string;
  status: string;
  senderName: string;
  senderBank: string;
  transactionReference: string;
  transferDate: string | null;
  hasReceipt: boolean;
  receiptFileName: string;
  receiptNumber: string | null;
  duplicateTxRef?: boolean;
  duplicateReceipt?: boolean;
  currentConfiguredPriceKobo?: number | null;
  amountDiscrepancy?: {
    hasDiscrepancy: boolean;
    kind: string;
    summary: string;
    expectedAmountKobo: number;
    claimedAmountKobo: number | null;
    currentConfiguredPriceKobo: number | null;
  } | null;
  customerNote?: string;
  adminNotes: string;
  createdAt: string;
};

type StatementLine = {
  id?: number;
  txDate?: string;
  tx_date?: string;
  amountKobo?: number;
  amount_kobo?: number;
  currency: string;
  referenceToken?: string;
  reference_token?: string;
  senderHint?: string;
  sender_hint?: string;
  narrationSummary?: string;
  narration_summary?: string;
  classification?: string;
  match_classification?: string;
  suggestedPaymentId?: number | null;
  suggested_payment_id?: number | null;
  suggestedPaymentReference?: string | null;
  suggested_payment_reference?: string | null;
  allocated_payment_id?: number | null;
};

const VERIFIABLE_STATUSES = [
  "submitted",
  "under_verification",
  "clarification_requested",
  "partial_payment",
  "overpayment_review",
];

function statusDescription(status: string): string {
  switch (status) {
    case "awaiting_transfer":
      return "Customer generated a payment reference and has not yet submitted transfer proof. Funds cannot be approved until transfer evidence is submitted and confirmed.";
    case "submitted":
      return "Customer submitted transfer proof. Confirm cleared funds in the receiving bank statement before approving.";
    case "under_verification":
      return "Payment is actively under finance review. Verify the bank transaction reference and credited amount before activation.";
    case "clarification_requested":
      return "Additional clarification has been requested from the customer.";
    case "manual_reconciliation":
      return "Unverifiable historical payment terms were submitted without an authentic server-signed quote. Normal access activation is strictly blocked — verify actual cleared funds against current pricing, request clarification, or reject.";
    case "partial_payment":
      return "Partial payment recorded. Full expected amount must be confirmed before activating access.";
    case "overpayment_review":
      return "Credited amount exceeds expected total. Explicit overpayment acknowledgement and handling note are required.";
    case "verified":
    case "access_activated":
      return "Payment has been verified against cleared bank funds and customer entitlement/order has been activated.";
    case "rejected":
      return "Transfer could not be verified and was rejected. No access was activated.";
    case "refunded":
      return "Payment was refunded. The original bank transaction reference remains permanently allocated.";
    default:
      return "Review payment details and audit history below.";
  }
}

export function BankTransferVerificationSection({
  onMutated,
  reviewRequest,
  refreshNonce = 0,
}: {
  onMutated?: () => void;
  reviewRequest?: { reference: string; nonce: number } | null;
  refreshNonce?: number;
}) {
  const { admin, hasPermission } = useAdminAuth();
  const canWrite = hasPermission("payments.write");
  const isOwner = admin?.role === "owner";

  const [tab, setTab] = useState<"queue" | "statements" | "accounts">("queue");
  const [items, setItems] = useState<AdminBankTransferItem[]>([]);
  const [counts, setCounts] = useState({
    pendingReview: 0,
    awaitingClarification: 0,
    verifiedTotal: 0,
    rejectedTotal: 0,
    refundedTotal: 0,
  });
  const [accounts, setAccounts] = useState<AdminBankAccount[]>([]);
  const [statementLines, setStatementLines] = useState<StatementLine[]>([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [currencyFilter, setCurrencyFilter] = useState("all");
  const [countryFilter, setCountryFilter] = useState("all");
  const [emailFilter, setEmailFilter] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Approval confirmation modal state
  const [selectedForVerify, setSelectedForVerify] = useState<AdminBankTransferItem | null>(null);
  const [fundsConfirmed, setFundsConfirmed] = useState(false);
  const [confirmedBankTxRef, setConfirmedBankTxRef] = useState("");
  const [verifiedAmountNaira, setVerifiedAmountNaira] = useState("");
  const [verifiedCurrency, setVerifiedCurrency] = useState("NGN");
  const [receivingBankAccountId, setReceivingBankAccountId] = useState<number>(0);
  const [overpaymentApproved, setOverpaymentApproved] = useState(false);
  const [overpaymentHandlingNote, setOverpaymentHandlingNote] = useState("");
  const [verifyNotes, setVerifyNotes] = useState("");

  // Refund confirmation modal state
  const [selectedForRefund, setSelectedForRefund] = useState<AdminBankTransferItem | null>(null);
  const [refundTransferConfirmed, setRefundTransferConfirmed] = useState(false);
  const [refundReference, setRefundReference] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [storageInfo, setStorageInfo] = useState<{
    receiptCount: number;
    totalBytes: number;
    limitBytes: number;
  } | null>(null);

  // Dedicated Payment Details Drawer state
  const [detailItem, setDetailItem] = useState<AdminBankTransferItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailAudit, setDetailAudit] = useState<Array<Record<string, unknown>>>([]);
  const [detailReceipt, setDetailReceipt] = useState<{
    fileName: string;
    mimeType: string;
    dataUrl: string;
    sha256: string;
  } | null>(null);
  const [detailReceiptBlobUrl, setDetailReceiptBlobUrl] = useState<string>("");

  useEffect(() => {
    if (!detailReceipt?.dataUrl) {
      setDetailReceiptBlobUrl("");
      return;
    }
    let objectUrl = "";
    try {
      const commaIdx = detailReceipt.dataUrl.indexOf(",");
      const b64 = commaIdx >= 0 ? detailReceipt.dataUrl.slice(commaIdx + 1) : detailReceipt.dataUrl;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: detailReceipt.mimeType || "application/octet-stream" });
      objectUrl = URL.createObjectURL(blob);
      setDetailReceiptBlobUrl(objectUrl);
    } catch {
      setDetailReceiptBlobUrl("");
    }
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [detailReceipt]);
  const [clarifyMessage, setClarifyMessage] = useState(
    "Please confirm your transfer reference and upload a clear receipt.",
  );
  const [rejectReason, setRejectReason] = useState(
    "Funds could not be verified in the destination bank account.",
  );

  // CSV statement import state
  const [csvAccountId, setCsvAccountId] = useState<number>(0);
  const [csvFileName, setCsvFileName] = useState("statement.csv");
  const [csvText, setCsvText] = useState("");
  const [dateCol, setDateCol] = useState("Date");
  const [creditCol, setCreditCol] = useState("Credit");
  const [refCol, setRefCol] = useState("Reference");
  const [narrCol, setNarrCol] = useState("Narration");
  const [senderCol, setSenderCol] = useState("Sender");
  const [previewLines, setPreviewLines] = useState<StatementLine[] | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (statusFilter !== "all") qs.set("status", statusFilter);
      if (currencyFilter !== "all") qs.set("currency", currencyFilter);
      if (countryFilter !== "all") qs.set("country", countryFilter);
      if (emailFilter.trim()) qs.set("email", emailFilter.trim());
      if (startDate) qs.set("startDate", startDate);
      if (endDate) qs.set("endDate", endDate);
      if (search.trim()) qs.set("search", search.trim());
      const [queueRes, accRes, stmtRes] = await Promise.all([
        adminApi<{
          items: AdminBankTransferItem[];
          counts: typeof counts;
          storage?: { receiptCount: number; totalBytes: number; limitBytes: number };
        }>(`/admin/bank-transfers${qs.toString() ? `?${qs.toString()}` : ""}`),
        adminApi<{ accounts: AdminBankAccount[] }>("/admin/bank-accounts"),
        adminApi<{ lines: StatementLine[] }>("/admin/bank-statements"),
      ]);
      setItems(queueRes.items || []);
      setCounts(queueRes.counts || counts);
      if (queueRes.storage) setStorageInfo(queueRes.storage);
      setAccounts(accRes.accounts || []);
      if (accRes.accounts?.[0] && !csvAccountId) {
        setCsvAccountId(accRes.accounts[0].id);
      }
      setStatementLines(stmtRes.lines || []);
    } catch {
      // Graceful fallback when running against legacy local SQLite server
    }
  }, [countryFilter, csvAccountId, currencyFilter, emailFilter, endDate, search, startDate, statusFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshNonce]);

  const openPaymentDetails = useCallback(async (item: AdminBankTransferItem) => {
    setDetailItem(item);
    setSelectedForVerify(null);
    setDetailAudit([]);
    setDetailReceipt(null);
    setDetailLoading(true);
    setError("");
    try {
      const [auditRes, receiptRes] = await Promise.all([
        adminApi<{ events: Array<Record<string, unknown>> }>(
          `/admin/bank-transfers/${item.id}/audit`,
        ).catch(() => ({ events: [] })),
        item.hasReceipt
          ? adminApi<{
              fileName: string;
              mimeType: string;
              dataUrl: string;
              sha256: string;
            }>(`/admin/bank-transfers/${item.id}/receipt-file`).catch(() => null)
          : Promise.resolve(null),
      ]);
      setDetailAudit(auditRes.events || []);
      setDetailReceipt(receiptRes);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!reviewRequest?.reference) return;
    let cancelled = false;
    setTab("queue");
    const targetRef = reviewRequest.reference.trim();
    const localMatch = items.find(
      (i) => i.paymentReference.toLowerCase() === targetRef.toLowerCase(),
    );
    if (localMatch) {
      void openPaymentDetails(localMatch);
      return;
    }
    adminApi<{ items: AdminBankTransferItem[] }>(
      `/admin/bank-transfers?search=${encodeURIComponent(targetRef)}`,
    )
      .then((res) => {
        if (cancelled) return;
        const found =
          (res.items || []).find(
            (i) => i.paymentReference.toLowerCase() === targetRef.toLowerCase(),
          ) || res.items?.[0];
        if (found) {
          void openPaymentDetails(found);
        } else {
          setError(`No bank transfer record found for reference ${targetRef}.`);
        }
      })
      .catch((e) => {
        if (!cancelled) setError((e as Error).message);
      });
    return () => {
      cancelled = true;
    };
  }, [items, openPaymentDetails, reviewRequest]);

  useEffect(() => {
    if (!detailItem) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setDetailItem(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [detailItem]);

  const handleVerifySubmit = async () => {
    if (!selectedForVerify || !fundsConfirmed) return;
    const parsedNaira = Number(verifiedAmountNaira);
    if (!Number.isFinite(parsedNaira) || parsedNaira <= 0) {
      setError("Enter the exact verified amount (in Naira) received in the bank account.");
      return;
    }
    if (confirmedBankTxRef.trim().length < 4) {
      setError("Enter the confirmed bank transaction identifier from the bank statement or alert.");
      return;
    }
    const verifiedAmountKobo = Math.round(parsedNaira * 100);
    const isOverpayment = verifiedAmountKobo > selectedForVerify.expectedAmountKobo;
    if (isOverpayment && (!overpaymentApproved || overpaymentHandlingNote.trim().length < 5)) {
      setError("Overpayments require explicit acknowledgement and a handling note.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await adminApi(`/admin/bank-transfers/${selectedForVerify.id}/verify`, {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: receivingBankAccountId || selectedForVerify.bankAccountId,
        confirmedBankTxRef: confirmedBankTxRef.trim(),
        verifiedAmountKobo,
        verifiedCurrency,
        overpaymentApproved: isOverpayment ? overpaymentApproved : undefined,
        overpaymentHandlingNote: isOverpayment ? overpaymentHandlingNote.trim() : undefined,
        adminNotes: verifyNotes,
      });
      setNotice(`Payment ${selectedForVerify.paymentReference} verified and activated.`);
      setSelectedForVerify(null);
      setDetailItem(null);
      setFundsConfirmed(false);
      setConfirmedBankTxRef("");
      setVerifiedAmountNaira("");
      setOverpaymentApproved(false);
      setOverpaymentHandlingNote("");
      setVerifyNotes("");
      await loadAll();
      onMutated?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRefundSubmit = async () => {
    if (!selectedForRefund || !refundTransferConfirmed || refundReference.trim().length < 3) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await adminApi(`/admin/bank-transfers/${selectedForRefund.id}/review`, {
        action: "refund",
        message: refundReason.trim() || "Administrator refund",
        refundTransferConfirmed: true,
        refundReference: refundReference.trim(),
      });
      setNotice(`Payment ${selectedForRefund.paymentReference} marked refunded (${refundReference.trim()}).`);
      setSelectedForRefund(null);
      setDetailItem(null);
      setRefundTransferConfirmed(false);
      setRefundReference("");
      setRefundReason("");
      await loadAll();
      onMutated?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handlePruneReceipts = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await adminApi<{ prunedCount: number; freedBytes: number }>(
        "/admin/bank-transfers/prune-receipts",
        { retentionDays: 90 },
      );
      setNotice(
        `Retention cleanup complete: pruned ${res.prunedCount} receipt(s), freed ${(res.freedBytes / 1024).toFixed(1)} KB (SHA-256 hashes & audit trail preserved).`,
      );
      await loadAll();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleReviewAction = async (
    paymentId: number,
    action: "under_verification" | "request_clarification" | "reject" | "refund",
    message?: string,
  ) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await adminApi(`/admin/bank-transfers/${paymentId}/review`, {
        action,
        message,
      });
      setNotice(`Payment #${paymentId} updated (${action.replace(/_/g, " ")}).`);
      setDetailItem(null);
      await loadAll();
      onMutated?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCsvImport = async (dryRun: boolean) => {
    if (!csvAccountId || !csvText.trim()) {
      setError("Select a bank account and provide CSV statement text.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await adminApi<{
        dryRun: boolean;
        lines: StatementLine[];
        matchedRows?: number;
      }>("/admin/bank-statements/import", {
        bankAccountId: csvAccountId,
        fileName: csvFileName,
        csvText,
        dryRun,
        columnMap: {
          dateColumn: dateCol,
          creditColumn: creditCol,
          referenceColumn: refCol,
          narrationColumn: narrCol,
          senderColumn: senderCol,
        },
      });
      if (dryRun) {
        setPreviewLines(res.lines || []);
        setNotice(`Preview ready: ${(res.lines || []).length} credit lines analyzed.`);
      } else {
        setPreviewLines(null);
        setCsvText("");
        setNotice("Bank statement imported. Review and confirm suggested matches below.");
        await loadAll();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmStatementLine = async (lineId: number, paymentId: number) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await adminApi(`/admin/bank-statements/lines/${lineId}/confirm`, {
        paymentId,
        fundsReceivedConfirmed: true,
        adminNotes: `Reconciled via bank statement line #${lineId}`,
      });
      setNotice(`Statement line #${lineId} allocated and payment #${paymentId} activated.`);
      await loadAll();
      onMutated?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAccount = async (acc: AdminBankAccount) => {
    if (!isOwner) return;
    setBusy(true);
    setError("");
    try {
      await adminApi(
        `/admin/bank-accounts/${acc.id}`,
        { enabled: !acc.enabled },
        "PATCH",
      );
      setNotice(
        `${acc.bankName} (${acc.currency} ${acc.accountNumber}) ${!acc.enabled ? "enabled" : "disabled"}.`,
      );
      await loadAll();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-labelledby="bt-admin-heading">
      <div className="panel-head-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem" }}>
        <div>
          <span className="pill">
            <Landmark size={14} aria-hidden="true" /> Direct Bank Transfer &amp; Verification
          </span>
          <h2 id="bt-admin-heading" style={{ marginTop: "0.4rem" }}>
            Payment Verification &amp; Bank Reconciliation
          </h2>
        </div>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className={`button small ${tab === "queue" ? "" : "outline"}`}
            onClick={() => setTab("queue")}
          >
            Verification Queue ({counts.pendingReview})
          </button>
          <button
            type="button"
            className={`button small ${tab === "statements" ? "" : "outline"}`}
            onClick={() => setTab("statements")}
          >
            <FileSpreadsheet size={14} aria-hidden="true" /> CSV Reconciliation
          </button>
          <button
            type="button"
            className={`button small ${tab === "accounts" ? "" : "outline"}`}
            onClick={() => setTab("accounts")}
          >
            <ShieldCheck size={14} aria-hidden="true" /> Bank Accounts ({accounts.length})
          </button>
          <button
            type="button"
            className="button outline small"
            onClick={() => void loadAll()}
            aria-label="Refresh bank transfer queue"
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <ErrorBox message={error} />
      {notice && (
        <p className="pill" role="status" style={{ marginTop: "0.75rem" }}>
          <CheckCircle2 size={14} aria-hidden="true" /> {notice}
        </p>
      )}

      {tab === "queue" && (
        <div style={{ marginTop: "1rem", display: "grid", gap: "1rem" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "0.65rem" }}>
            <input
              type="search"
              placeholder="Search reference, customer, sender, tx ref…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <input
              type="email"
              placeholder="Filter by customer email…"
              aria-label="Filter bank transfers by customer email"
              value={emailFilter}
              onChange={(e) => setEmailFilter(e.target.value)}
            />
            <select
              value={countryFilter}
              onChange={(e) => setCountryFilter(e.target.value)}
              aria-label="Filter bank transfers by country"
            >
              <option value="all">All countries</option>
              <option value="NG">Nigeria (NG)</option>
              <option value="US">United States (US)</option>
              <option value="GB">United Kingdom (GB)</option>
            </select>
            <select
              value={currencyFilter}
              onChange={(e) => setCurrencyFilter(e.target.value)}
              aria-label="Filter bank transfers by currency"
            >
              <option value="all">All currencies</option>
              <option value="NGN">NGN</option>
              <option value="USD">USD</option>
              <option value="GBP">GBP</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter bank transfers by status"
            >
              <option value="all">All statuses</option>
              <option value="awaiting_transfer">Awaiting Transfer</option>
              <option value="submitted">Submitted</option>
              <option value="under_verification">Under Verification</option>
              <option value="partial_payment">Partial Payment</option>
              <option value="overpayment_review">Overpayment Review</option>
              <option value="clarification_requested">Clarification Requested</option>
              <option value="manual_reconciliation">Manual Reconciliation Required</option>
              <option value="access_activated">Verified &amp; Activated</option>
              <option value="rejected">Rejected</option>
              <option value="refunded">Refunded</option>
            </select>
            <input
              type="date"
              aria-label="Filter payments from date"
              title="From date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <input
              type="date"
              aria-label="Filter payments to date"
              title="To date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Customer</th>
                  <th>Expected / Submitted</th>
                  <th>Sender &amp; NIP Ref</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: "center", padding: "1.5rem" }}>
                      No direct bank transfer submissions match the current filter.
                    </td>
                  </tr>
                ) : (
                  items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <strong className="mono">{item.paymentReference}</strong>
                        <div className="muted">
                          {item.orderKind.replace(/_/g, " ")}
                          {item.paymentCountry ? ` · ${item.paymentCountry}` : ""}
                          {item.paymentChannel === "whatsapp_manual" ? " · WhatsApp" : ""}
                        </div>
                        {item.receiptNumber && (
                          <div className="muted mono">{item.receiptNumber}</div>
                        )}
                      </td>
                      <td>
                        <strong>{item.customerName}</strong>
                        <div className="muted">{item.customerEmail}</div>
                      </td>
                      <td>
                        <strong>{formatCurrency(item.expectedAmountKobo, item.currency)}</strong>
                        {item.submittedAmountKobo !== null && (
                          <div className="muted">
                            Submitted: {formatCurrency(item.submittedAmountKobo, item.currency)}
                          </div>
                        )}
                        {item.amountDiscrepancy?.hasDiscrepancy && (
                          <div
                            className="pill"
                            title={item.amountDiscrepancy.summary}
                            style={{ background: "#fef3c7", color: "#92400e", marginTop: "4px" }}
                          >
                            <AlertTriangle size={12} aria-hidden="true" />{" "}
                            {item.status === "manual_reconciliation"
                              ? "Unverified terms (blocked)"
                              : "Amount discrepancy"}
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{item.senderName || "—"}</div>
                        <div className="muted">
                          {item.senderBank} · <span className="mono">{item.transactionReference || "—"}</span>
                        </div>
                        {(item.duplicateTxRef || item.duplicateReceipt) && (
                          <span className="pill" style={{ background: "#fef3c7", color: "#92400e", marginTop: "4px" }}>
                            <AlertTriangle size={12} aria-hidden="true" />{" "}
                            {item.duplicateTxRef ? "Duplicate Tx Ref" : "Duplicate Receipt"}
                          </span>
                        )}
                      </td>
                      <td>
                        <span className="pill">{item.status.replace(/_/g, " ")}</span>
                      </td>
                      <td>
                        <div className="bt-row-actions">
                          <button
                            type="button"
                            className="button outline small"
                            onClick={() => void openPaymentDetails(item)}
                          >
                            <Eye size={13} aria-hidden="true" /> Review Payment
                          </button>
                          {canWrite && VERIFIABLE_STATUSES.includes(item.status) && (
                            <button
                              type="button"
                              className="button small"
                              disabled={busy}
                              onClick={() => {
                                void openPaymentDetails(item);
                                setSelectedForVerify(item);
                                setFundsConfirmed(false);
                                setConfirmedBankTxRef("");
                                setVerifiedAmountNaira("");
                                setVerifiedCurrency(item.currency || "NGN");
                                setReceivingBankAccountId(item.bankAccountId);
                                setOverpaymentApproved(false);
                                setOverpaymentHandlingNote("");
                                setVerifyNotes("");
                              }}
                            >
                              <CheckCircle2 size={13} aria-hidden="true" /> Verify
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {storageInfo && (
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "0.75rem", marginTop: "0.75rem", padding: "0.6rem 0.9rem", borderRadius: "8px", background: "#faf5ed", border: "1px solid #e6d8c3" }}>
              <span className="muted" style={{ fontSize: "0.85rem" }}>
                Private Receipt Storage: <strong>{storageInfo.receiptCount}</strong> file(s) ·{" "}
                <strong>{(storageInfo.totalBytes / (1024 * 1024)).toFixed(2)} MB</strong> /{" "}
                {(storageInfo.limitBytes / (1024 * 1024)).toFixed(0)} MB free-tier safeguard
              </span>
              {isOwner && (
                <button
                  type="button"
                  className="button outline small"
                  disabled={busy}
                  onClick={() => void handlePruneReceipts()}
                >
                  Prune 90d+ Finalized Receipts
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {tab === "statements" && (
        <div style={{ marginTop: "1rem", display: "grid", gap: "1rem" }}>
          <p className="muted">
            Import a CSV bank statement exported from your bank portal. No bank
            passwords, OTPs, or third-party bank APIs are used. Every suggested
            match requires explicit administrator confirmation before activation.
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "0.65rem" }}>
            <label>
              <span>Bank Account</span>
              <select
                value={csvAccountId}
                onChange={(e) => setCsvAccountId(Number(e.target.value))}
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.bankName} · {a.currency} · {a.accountNumber}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Date Column</span>
              <input value={dateCol} onChange={(e) => setDateCol(e.target.value)} />
            </label>
            <label>
              <span>Credit Amount Column</span>
              <input value={creditCol} onChange={(e) => setCreditCol(e.target.value)} />
            </label>
            <label>
              <span>Reference Column</span>
              <input value={refCol} onChange={(e) => setRefCol(e.target.value)} />
            </label>
            <label>
              <span>Narration Column</span>
              <input value={narrCol} onChange={(e) => setNarrCol(e.target.value)} />
            </label>
            <label>
              <span>Sender Column</span>
              <input value={senderCol} onChange={(e) => setSenderCol(e.target.value)} />
            </label>
          </div>

          <label>
            <span>Upload CSV Statement File</span>
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setCsvFileName(f.name);
                const reader = new FileReader();
                reader.onload = () => setCsvText(String(reader.result || ""));
                reader.readAsText(f);
              }}
            />
          </label>

          <textarea
            rows={4}
            placeholder="Or paste CSV statement rows here (Date,Credit,Reference,Narration,Sender)..."
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
          />

          <div style={{ display: "flex", gap: "0.6rem" }}>
            <button
              type="button"
              className="button outline"
              disabled={busy || !canWrite}
              onClick={() => void handleCsvImport(true)}
            >
              Preview Matches (Dry Run)
            </button>
            <button
              type="button"
              className="button"
              disabled={busy || !canWrite}
              onClick={() => void handleCsvImport(false)}
            >
              Import Statement
            </button>
          </div>

          {(previewLines || statementLines).length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Credit</th>
                    <th>Reference / Narration</th>
                    <th>Classification</th>
                    <th>Suggested Payment</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {(previewLines || statementLines).map((l, idx) => {
                    const cls = l.classification || l.match_classification || "unmatched";
                    const payId = l.suggestedPaymentId ?? l.suggested_payment_id ?? null;
                    const payRef = l.suggestedPaymentReference || l.suggested_payment_reference || "—";
                    return (
                      <tr key={l.id || idx}>
                        <td>{l.txDate || l.tx_date}</td>
                        <td>
                          <strong>{formatCurrency(l.amountKobo ?? l.amount_kobo ?? 0, l.currency || "NGN")}</strong>
                        </td>
                        <td>
                          <div className="mono">{l.referenceToken || l.reference_token || "—"}</div>
                          <div className="muted">{l.narrationSummary || l.narration_summary}</div>
                        </td>
                        <td>
                          <span className="pill">{cls.replace(/_/g, " ")}</span>
                        </td>
                        <td className="mono">{payRef}</td>
                        <td>
                          {l.allocated_payment_id ? (
                            <span className="pill">Allocated</span>
                          ) : !previewLines &&
                            l.id &&
                            payId &&
                            canWrite &&
                            ["strong_match", "possible_match"].includes(cls) ? (
                            <button
                              type="button"
                              className="button small"
                              disabled={busy}
                              onClick={() => void handleConfirmStatementLine(l.id!, payId)}
                            >
                              Confirm &amp; Activate
                            </button>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === "accounts" && (
        <div style={{ marginTop: "1rem", display: "grid", gap: "0.75rem" }}>
          <p className="muted">
            Only the MFA-authenticated Owner can modify or enable destination
            bank accounts. All changes are recorded in the bank account audit
            log. Keep USD and GBP accounts disabled until international pricing
            is approved.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Currency</th>
                  <th>Bank</th>
                  <th>Account Name</th>
                  <th>Account Number</th>
                  <th>Status</th>
                  <th>Owner Control</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((acc) => (
                  <tr key={acc.id}>
                    <td>
                      <strong>{acc.currency}</strong>
                    </td>
                    <td>{acc.bankName}</td>
                    <td>{acc.accountName}</td>
                    <td className="mono">{acc.accountNumber}</td>
                    <td>
                      <span className="pill">
                        {acc.enabled ? "Enabled" : "Disabled (Pending Confirmation)"}
                      </span>
                    </td>
                    <td>
                      {isOwner ? (
                        <button
                          type="button"
                          className="button outline small"
                          disabled={busy}
                          onClick={() => void handleToggleAccount(acc)}
                        >
                          {acc.enabled ? "Disable" : "Enable"}
                        </button>
                      ) : (
                        <span className="muted">Owner MFA required</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedForRefund && (
        <div className="panel" style={{ marginTop: "1rem", border: "2px solid #991b1b" }} role="dialog" aria-label="Confirm refund transfer">
          <h3>Refund Payment {selectedForRefund.paymentReference}</h3>
          <p>
            Customer: <strong>{selectedForRefund.customerName}</strong> · Verified Amount:{" "}
            <strong>{formatCurrency(selectedForRefund.verifiedAmountKobo || selectedForRefund.expectedAmountKobo, selectedForRefund.currency)}</strong>.
            The original bank transaction reference will remain permanently allocated and cannot be reused.
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0.75rem", margin: "0.75rem 0" }}>
            <label>
              <span>Bank Refund Transfer Reference *</span>
              <input
                value={refundReference}
                onChange={(e) => setRefundReference(e.target.value)}
                placeholder="e.g. REF-NIP-20261201-9921"
                required
              />
            </label>
            <label>
              <span>Refund Reason *</span>
              <input
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="e.g. Customer requested refund"
                required
              />
            </label>
          </div>
          <label style={{ display: "flex", gap: "0.6rem", alignItems: "center", margin: "0.75rem 0" }}>
            <input
              type="checkbox"
              checked={refundTransferConfirmed}
              onChange={(e) => setRefundTransferConfirmed(e.target.checked)}
            />
            <strong>
              I confirm that the refund has actually been transferred back to the customer&apos;s bank account.
            </strong>
          </label>
          <div style={{ display: "flex", gap: "0.6rem", marginTop: "0.75rem" }}>
            <button
              type="button"
              className="button"
              disabled={busy || !refundTransferConfirmed || refundReference.trim().length < 3}
              onClick={() => void handleRefundSubmit()}
            >
              Confirm Refund &amp; Update Entitlement
            </button>
            <button
              type="button"
              className="button outline"
              onClick={() => setSelectedForRefund(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {detailItem && (
        <div
          className="bt-drawer-backdrop"
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) setDetailItem(null);
          }}
        >
          <aside
            className="bt-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={`Payment Details ${detailItem.paymentReference}`}
          >
            <div className="bt-drawer-head">
              <div>
                <span className="pill">{detailItem.status.replace(/_/g, " ")}</span>
                <h3 className="mono" style={{ margin: "0.35rem 0 0" }}>
                  {detailItem.paymentReference}
                </h3>
                <p className="muted" style={{ margin: "0.2rem 0 0", fontSize: "0.85rem" }}>
                  {detailItem.orderKind.replace(/_/g, " ")} · Created{" "}
                  {new Date(detailItem.createdAt).toLocaleString("en-GB")}
                </p>
              </div>
              <button
                type="button"
                className="button outline small"
                onClick={() => setDetailItem(null)}
                aria-label="Close payment details"
              >
                <X size={16} aria-hidden="true" /> Close
              </button>
            </div>

            <div className="bt-drawer-body">
              <div className="bt-status-banner" role="status">
                <Clock size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: "2px" }} />
                <span>{statusDescription(detailItem.status)}</span>
              </div>

              {(detailItem.duplicateTxRef || detailItem.duplicateReceipt) && (
                <div className="bt-dup-alert" role="alert">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <span>
                    {detailItem.duplicateTxRef
                      ? "Warning: Duplicate bank transaction reference detected."
                      : "Warning: Duplicate receipt SHA-256 hash detected."}
                  </span>
                </div>
              )}

              <div className="bt-detail-grid">
                <div>
                  <span className="bt-detail-label">Customer</span>
                  <strong>{detailItem.customerName}</strong>
                  <div className="muted">{detailItem.customerEmail}</div>
                </div>
                <div>
                  <span className="bt-detail-label">Expected Amount</span>
                  <strong>
                    {formatCurrency(detailItem.expectedAmountKobo, detailItem.currency)} ({detailItem.currency})
                  </strong>
                  {detailItem.submittedAmountKobo !== null && (
                    <div className="muted">
                      Submitted: {formatCurrency(detailItem.submittedAmountKobo, detailItem.currency)}
                    </div>
                  )}
                  {detailItem.verifiedAmountKobo !== null && (
                    <div className="muted">
                      Verified: {formatCurrency(detailItem.verifiedAmountKobo, detailItem.currency)}
                    </div>
                  )}
                </div>
                <div>
                  <span className="bt-detail-label">Receiving Bank Account</span>
                  {(() => {
                    const acc = accounts.find((a) => a.id === detailItem.bankAccountId);
                    return acc ? (
                      <>
                        <strong>{acc.bankName}</strong>
                        <div className="muted">
                          {acc.accountName} · <span className="mono">{acc.accountNumber}</span> ({acc.currency})
                        </div>
                      </>
                    ) : (
                      <span className="muted">Account #{detailItem.bankAccountId}</span>
                    );
                  })()}
                </div>
                <div>
                  <span className="bt-detail-label">Transfer Reference &amp; Sender</span>
                  <div className="mono">
                    <strong>{detailItem.transactionReference || "Not submitted yet"}</strong>
                  </div>
                  <div className="muted">
                    {detailItem.senderName || "—"}
                    {detailItem.senderBank ? ` · ${detailItem.senderBank}` : ""}
                    {detailItem.transferDate ? ` · ${detailItem.transferDate}` : ""}
                  </div>
                </div>
                {detailItem.receiptNumber && (
                  <div>
                    <span className="bt-detail-label">Official Receipt Number</span>
                    <strong className="mono">{detailItem.receiptNumber}</strong>
                  </div>
                )}
                {detailItem.adminNotes && (
                  <div>
                    <span className="bt-detail-label">Administrator Notes</span>
                    <div>{detailItem.adminNotes}</div>
                  </div>
                )}
              </div>

              <div className="bt-drawer-section">
                <h4>
                  <Eye size={15} aria-hidden="true" /> Payment Receipt
                </h4>
                {detailLoading ? (
                  <p className="muted">Loading receipt &amp; audit details…</p>
                ) : detailReceipt ? (
                  <div className="stack" style={{ gap: "0.5rem" }}>
                    <div className="muted mono" style={{ fontSize: "0.78rem", overflowWrap: "anywhere" }}>
                      {detailReceipt.fileName} · SHA-256: {detailReceipt.sha256}
                    </div>
                    <div className="actions" style={{ gap: "0.5rem" }}>
                      <a
                        className="button outline small"
                        href={detailReceiptBlobUrl || detailReceipt.dataUrl}
                        download={detailReceipt.fileName || "payment-receipt"}
                      >
                        <Download size={14} aria-hidden="true" /> Download Receipt
                      </a>
                      {detailReceiptBlobUrl && (
                        <a
                          className="button outline small"
                          href={detailReceiptBlobUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <ExternalLink size={14} aria-hidden="true" /> Open in New Tab
                        </a>
                      )}
                    </div>
                    {detailReceipt.mimeType === "application/pdf" ? (
                      <iframe
                        title="Uploaded payment receipt PDF"
                        src={detailReceiptBlobUrl || detailReceipt.dataUrl}
                        style={{ width: "100%", height: "360px", border: "1px solid var(--border)", borderRadius: "8px" }}
                      />
                    ) : (
                      <img
                        src={detailReceiptBlobUrl || detailReceipt.dataUrl}
                        alt="Uploaded bank transfer receipt"
                        style={{ maxWidth: "100%", maxHeight: "380px", borderRadius: "8px", border: "1px solid var(--border)" }}
                      />
                    )}
                  </div>
                ) : (
                  <p className="muted" style={{ margin: 0 }}>
                    No payment receipt uploaded yet.
                  </p>
                )}
              </div>

      {selectedForVerify && (
        <div className="panel" style={{ marginTop: "1rem", border: "2px solid #570008" }} role="region" aria-label="Confirm funds received">
          <h3>Verify &amp; Activate {selectedForVerify.paymentReference}</h3>
          <p>
            Customer: <strong>{selectedForVerify.customerName}</strong> (
            {selectedForVerify.customerEmail}) · Expected:{" "}
            <strong>{formatCurrency(selectedForVerify.expectedAmountKobo, selectedForVerify.currency)}</strong> ({selectedForVerify.currency}) ·
            Customer-Submitted Ref:{" "}
            <strong className="mono">{selectedForVerify.transactionReference || "—"}</strong>
          </p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "0.75rem", margin: "0.75rem 0" }}>
            <label>
              <span>Confirmed Bank Transaction ID / NIP Session ID *</span>
              <input
                value={confirmedBankTxRef}
                onChange={(e) => setConfirmedBankTxRef(e.target.value)}
                placeholder="Enter exact reference from bank statement/alert"
                required
              />
            </label>
            <label>
              <span>Verified Credit Amount Received (₦) *</span>
              <input
                type="number"
                min="1"
                step="0.01"
                value={verifiedAmountNaira}
                onChange={(e) => setVerifiedAmountNaira(e.target.value)}
                placeholder="Enter exact amount credited in bank"
                required
              />
            </label>
            <label>
              <span>Receiving Bank Account *</span>
              <select
                value={receivingBankAccountId}
                onChange={(e) => setReceivingBankAccountId(Number(e.target.value))}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.bankName} · {acc.currency} · {acc.accountNumber}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Verified Currency *</span>
              <select
                value={verifiedCurrency}
                onChange={(e) => setVerifiedCurrency(e.target.value)}
              >
                <option value="NGN">NGN</option>
                <option value="USD">USD</option>
                <option value="GBP">GBP</option>
              </select>
            </label>
          </div>
          {Number(verifiedAmountNaira) > 0 &&
            Math.round(Number(verifiedAmountNaira) * 100) > selectedForVerify.expectedAmountKobo && (
              <div className="panel" style={{ background: "#fffbeb", border: "1px solid #f59e0b", marginBottom: "0.75rem" }}>
                <strong>Overpayment Detected</strong>
                <p className="muted" style={{ margin: "0.25rem 0 0.5rem" }}>
                  Verified amount exceeds expected payable amount ({formatCurrency(selectedForVerify.expectedAmountKobo, selectedForVerify.currency)}). Explicit acknowledgement and handling instructions are required.
                </p>
                <label style={{ display: "flex", gap: "0.5rem", alignItems: "center", marginBottom: "0.5rem" }}>
                  <input
                    type="checkbox"
                    checked={overpaymentApproved}
                    onChange={(e) => setOverpaymentApproved(e.target.checked)}
                  />
                  <span>I explicitly acknowledge this overpayment and have recorded the resolution plan.</span>
                </label>
                <input
                  value={overpaymentHandlingNote}
                  onChange={(e) => setOverpaymentHandlingNote(e.target.value)}
                  placeholder="e.g. Excess ₦500 queued for customer refund to GTBank account"
                />
              </div>
            )}
          <label style={{ display: "flex", gap: "0.6rem", alignItems: "center", margin: "0.75rem 0" }}>
            <input
              type="checkbox"
              checked={fundsConfirmed}
              onChange={(e) => setFundsConfirmed(e.target.checked)}
            />
            <strong>
              I confirm that cleared funds have actually been received in Cossy
              Teens Consult&apos;s bank account.
            </strong>
          </label>
          <textarea
            rows={2}
            placeholder="Verification notes (e.g. matched on Access Bank alert/statement)"
            value={verifyNotes}
            onChange={(e) => setVerifyNotes(e.target.value)}
          />
          <div style={{ display: "flex", gap: "0.6rem", marginTop: "0.75rem" }}>
            <button
              type="button"
              className="button"
              disabled={busy || !fundsConfirmed || !confirmedBankTxRef.trim() || !verifiedAmountNaira.trim()}
              onClick={() => void handleVerifySubmit()}
            >
              Confirm Funds &amp; Activate Access
            </button>
            <button
              type="button"
              className="button outline"
              onClick={() => setSelectedForVerify(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

              {canWrite && VERIFIABLE_STATUSES.includes(detailItem.status) && (
                <div className="bt-drawer-section">
                  <h4>Verification Actions</h4>
                  <div className="bt-drawer-actions">
                    <button
                      type="button"
                      className="button small"
                      disabled={busy}
                      onClick={() => {
                        const target = detailItem;
                        setSelectedForVerify(target);
                        setFundsConfirmed(false);
                        setConfirmedBankTxRef("");
                        setVerifiedAmountNaira("");
                        setVerifiedCurrency(target.currency || "NGN");
                        setReceivingBankAccountId(target.bankAccountId);
                        setOverpaymentApproved(false);
                        setOverpaymentHandlingNote("");
                        setVerifyNotes("");
                      }}
                    >
                      <CheckCircle2 size={14} aria-hidden="true" /> Verify &amp; Confirm Funds
                    </button>
                    {detailItem.status === "submitted" && (
                      <button
                        type="button"
                        className="button outline small"
                        disabled={busy}
                        onClick={() =>
                          void handleReviewAction(
                            detailItem.id,
                            "under_verification",
                            "Finance review started.",
                          )
                        }
                      >
                        Mark Under Verification
                      </button>
                    )}
                  </div>

                  <div className="bt-drawer-inline-form">
                    <label>
                      <span>Clarification Message</span>
                      <input
                        type="text"
                        value={clarifyMessage}
                        onChange={(e) => setClarifyMessage(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="button outline small"
                      disabled={busy || clarifyMessage.trim().length < 4}
                      onClick={() =>
                        void handleReviewAction(
                          detailItem.id,
                          "request_clarification",
                          clarifyMessage.trim(),
                        )
                      }
                    >
                      Request Clarification
                    </button>
                  </div>

                  <div className="bt-drawer-inline-form">
                    <label>
                      <span>Rejection Reason</span>
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="button outline small"
                      disabled={busy || rejectReason.trim().length < 4}
                      onClick={() =>
                        void handleReviewAction(
                          detailItem.id,
                          "reject",
                          rejectReason.trim(),
                        )
                      }
                    >
                      <XCircle size={14} aria-hidden="true" /> Reject Payment
                    </button>
                  </div>
                </div>
              )}

              {canWrite && ["verified", "access_activated"].includes(detailItem.status) && (
                <div className="bt-drawer-section">
                  <h4>Post-Verification Actions</h4>
                  <button
                    type="button"
                    className="button outline small"
                    disabled={busy}
                    onClick={() => {
                      const target = detailItem;
                      setDetailItem(null);
                      setSelectedForRefund(target);
                      setRefundTransferConfirmed(false);
                      setRefundReference("");
                      setRefundReason("");
                    }}
                  >
                    Initiate Refund
                  </button>
                </div>
              )}

              <div className="bt-drawer-section">
                <h4>
                  <History size={15} aria-hidden="true" /> Audit History ({detailAudit.length})
                </h4>
                {detailLoading ? (
                  <p className="muted">Loading audit history…</p>
                ) : detailAudit.length === 0 ? (
                  <p className="muted" style={{ margin: 0 }}>
                    No audit events recorded yet.
                  </p>
                ) : (
                  <ul className="bt-audit-list">
                    {detailAudit.map((ev) => (
                      <li key={String(ev.id)}>
                        <div>
                          <strong>{String(ev.event_type)}</strong>{" "}
                          <span className="muted">
                            ({String(ev.from_status || "—")} → {String(ev.to_status)})
                          </span>
                        </div>
                        <div className="muted" style={{ fontSize: "0.82rem" }}>
                          {String(ev.actor_label)} · {String(ev.detail || "No note")}
                        </div>
                        <div className="muted mono" style={{ fontSize: "0.75rem" }}>
                          {String(ev.created_at)}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </aside>
        </div>
      )}
    </section>
  );
}
