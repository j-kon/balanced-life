import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Globe,
  Landmark,
  MessageSquareWarning,
  Search,
  WifiOff,
  XCircle,
} from "lucide-react";
import { api, formatCurrency } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";
import { useAdminPwa } from "./AdminPwaManager";
import type { AdminPendingPaymentItem } from "../pages/AdminTypes";

const COUNTRY_LABELS: Record<string, string> = {
  NG: "Nigeria",
  US: "United States",
  GB: "United Kingdom",
};

function statusLabel(status: string): { text: string; tone: "pending" | "warning" | "verified" | "rejected" } {
  if (status === "verified" || status === "access_activated") {
    return { text: "Verified", tone: "verified" };
  }
  if (status === "manual_reconciliation") {
    return { text: "Manual Reconciliation", tone: "warning" };
  }
  if (status === "clarification_requested") {
    return { text: "Clarification Requested", tone: "warning" };
  }
  if (status === "rejected") {
    return { text: "Rejected", tone: "rejected" };
  }
  if (status === "under_verification") {
    return { text: "Under Review", tone: "pending" };
  }
  return { text: "Awaiting Verification", tone: "pending" };
}

export function PendingPaymentsQueue({
  items,
  onUpdated,
  title = "Pending Payments",
  showEmptyState = true,
  initialReference = "",
}: {
  items: AdminPendingPaymentItem[];
  onUpdated: () => void;
  title?: string;
  showEmptyState?: boolean;
  initialReference?: string;
}) {
  const { hasPermission, toast } = useAdminAuth();
  const { isOnline } = useAdminPwa();
  const canVerify = hasPermission("payments.write");

  const [query, setQuery] = useState(initialReference);
  const [highlightedRef, setHighlightedRef] = useState(initialReference);

  useEffect(() => {
    const cleanRef = initialReference.trim();
    if (!cleanRef) return;
    setQuery(cleanRef);
    setHighlightedRef(cleanRef);
    const matching = items.find(
      (p) => p.paymentReference.toLowerCase() === cleanRef.toLowerCase(),
    );
    if (matching) {
      window.setTimeout(() => {
        const el = document.querySelector(
          `[data-testid="pending-payment-card-${matching.paymentReference}"]`,
        );
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 100);
    }
  }, [initialReference, items]);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [mode, setMode] = useState<"verify" | "clarify" | "reject">("verify");
  const [txRef, setTxRef] = useState("");
  const [fundsCleared, setFundsCleared] = useState(false);
  const [adminNotes, setAdminNotes] = useState("");
  const [reviewMessage, setReviewMessage] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [errorById, setErrorById] = useState<Record<number, string>>({});

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (p) =>
        p.customerEmail.toLowerCase().includes(q) ||
        p.paymentReference.toLowerCase().includes(q) ||
        p.customerName.toLowerCase().includes(q),
    );
  }, [items, query]);

  const openPanel = (p: AdminPendingPaymentItem, nextMode: "verify" | "clarify" | "reject") => {
    if (expandedId === p.id && mode === nextMode) {
      setExpandedId(null);
      return;
    }
    setExpandedId(p.id);
    setMode(nextMode);
    setTxRef(p.transactionReference || "");
    setFundsCleared(false);
    setAdminNotes("");
    setReviewMessage("");
    setErrorById((prev) => ({ ...prev, [p.id]: "" }));
  };

  const handleConfirmVerify = async (p: AdminPendingPaymentItem) => {
    if (!isOnline) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: "An active internet connection is required to verify payments.",
      }));
      return;
    }
    if (!fundsCleared) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: "Confirm that cleared funds were received in your bank account before activating access.",
      }));
      return;
    }
    const cleanRef = txRef.trim();
    if (cleanRef.replace(/[^a-zA-Z0-9]/g, "").length < 4) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: "Enter the verified bank transaction reference (at least 4 characters).",
      }));
      return;
    }

    setBusyId(p.id);
    setErrorById((prev) => ({ ...prev, [p.id]: "" }));
    try {
      const res = await api<{
        replayed?: boolean;
        accountCreated?: boolean;
        isRenewal?: boolean;
        payment?: { receiptNumber?: string };
      }>(`/admin/bank-transfers/${p.id}/verify`, {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: p.bankAccountId,
        verifiedAmountKobo: p.expectedAmountKobo,
        verifiedCurrency: p.currency,
        confirmedBankTxRef: cleanRef,
        adminNotes: adminNotes.trim() || undefined,
      });
      toast(
        res.replayed
          ? `Payment ${p.paymentReference} was already verified.`
          : `Verified ${p.paymentReference} (${res.payment?.receiptNumber || "receipt recorded"}) & activated access.`,
      );
      setExpandedId(null);
      onUpdated();
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: (err as Error).message || "Verification failed.",
      }));
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewAction = async (
    p: AdminPendingPaymentItem,
    action: "request_clarification" | "reject",
  ) => {
    if (!isOnline) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: "An active internet connection is required for this action.",
      }));
      return;
    }
    const msg = reviewMessage.trim();
    if (msg.length < 4) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]:
          action === "reject"
            ? "Enter a brief reason for rejecting this payment."
            : "Enter what clarification you need from the customer.",
      }));
      return;
    }

    setBusyId(p.id);
    setErrorById((prev) => ({ ...prev, [p.id]: "" }));
    try {
      await api(`/admin/bank-transfers/${p.id}/review`, {
        action,
        message: msg,
      });
      toast(
        action === "reject"
          ? `Payment ${p.paymentReference} marked rejected.`
          : `Clarification requested for ${p.paymentReference}.`,
      );
      setExpandedId(null);
      onUpdated();
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [p.id]: (err as Error).message || "Action failed.",
      }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="panel admin-pending-section" data-testid="admin-pending-payments">
      <div className="admin-pending-head">
        <div>
          <span className="eyebrow">Payment Verification Queue</span>
          <h2 style={{ margin: "2px 0 0" }}>
            {title} ({items.length})
          </h2>
        </div>
        <label className="admin-search-box" aria-label="Search pending payments">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            placeholder="Search email or payment ref..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>

      {!isOnline && (
        <div className="notice" role="alert">
          <WifiOff size={17} aria-hidden="true" />
          <span>Offline mode: payment approvals are disabled until you reconnect.</span>
        </div>
      )}

      {filtered.length === 0 ? (
        showEmptyState ? (
          <div className="admin-empty-inline">
            <CheckCircle2 size={20} aria-hidden="true" />
            <span>
              {query.trim()
                ? "No pending payments match that email or reference."
                : "All caught up — no payments are awaiting verification right now."}
            </span>
          </div>
        ) : null
      ) : (
        <div className="admin-payment-card-grid">
          {filtered.map((p) => {
            const st = statusLabel(p.status);
            const isOpen = expandedId === p.id;
            const isBusy = busyId === p.id;
            const cardError = errorById[p.id];
            const countryLabel = COUNTRY_LABELS[p.paymentCountry] || p.paymentCountry;
            const amountLabel = formatCurrency(p.expectedAmountKobo, p.currency);
            const submittedLabel = new Date(p.submittedAt || p.createdAt).toLocaleString("en-GB", {
              day: "2-digit",
              month: "short",
              year: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            });

            const isHighlighted =
              Boolean(highlightedRef) &&
              p.paymentReference.toLowerCase() === highlightedRef.trim().toLowerCase();

            return (
              <article
                key={p.id}
                className={`admin-payment-card${isHighlighted ? " highlighted" : ""}`}
                data-highlighted={isHighlighted ? "true" : undefined}
                data-testid={`pending-payment-card-${p.paymentReference}`}
              >
                <div className="admin-payment-card-top">
                  <div className="admin-payment-card-id">
                    <strong className="admin-payment-email">{p.customerEmail}</strong>
                    <span className="mono admin-payment-ref">{p.paymentReference}</span>
                  </div>
                  <span className={`admin-status-chip ${st.tone}`}>
                    {st.tone === "warning" ? (
                      <AlertCircle size={13} aria-hidden="true" />
                    ) : (
                      <Clock size={13} aria-hidden="true" />
                    )}
                    {st.text}
                  </span>
                </div>

                <div className="admin-payment-meta-grid">
                  <div>
                    <small>Expected Amount</small>
                    <strong>
                      {amountLabel} ({p.currency})
                    </strong>
                  </div>
                  <div>
                    <small>Country</small>
                    <span>
                      <Globe size={13} aria-hidden="true" /> {countryLabel}
                    </span>
                  </div>
                  <div>
                    <small>Receiving Bank</small>
                    <span>
                      <Landmark size={13} aria-hidden="true" />{" "}
                      {p.bankAccount
                        ? `${p.bankAccount.bankName} · ${p.bankAccount.accountNumber}`
                        : `Account #${p.bankAccountId}`}
                    </span>
                  </div>
                  <div>
                    <small>Submitted</small>
                    <span>{submittedLabel}</span>
                  </div>
                </div>

                {p.amountDiscrepancy?.hasDiscrepancy && (
                  <div
                    className="notice"
                    role="alert"
                    data-testid={`payment-discrepancy-${p.paymentReference}`}
                    style={{ marginTop: "8px", padding: "10px 12px" }}
                  >
                    <AlertCircle size={16} aria-hidden="true" />
                    <div style={{ fontSize: "0.86rem", lineHeight: 1.45 }}>
                      <strong>
                        {p.status === "manual_reconciliation"
                          ? "Amount / Terms Discrepancy — Normal Activation Blocked"
                          : "Payment Amount Discrepancy"}
                      </strong>
                      <div>{p.amountDiscrepancy.summary}</div>
                    </div>
                  </div>
                )}

                {p.clarificationMessage &&
                  (p.status === "clarification_requested" || p.status === "manual_reconciliation") && (
                  <p className="admin-payment-note-inline">
                    Clarification sent: {p.clarificationMessage}
                  </p>
                )}

                {canVerify && (
                  <div className="admin-payment-actions">
                    {p.status !== "manual_reconciliation" && (
                      <button
                        type="button"
                        className="button small admin-payment-primary-btn"
                        onClick={() => openPanel(p, "verify")}
                        disabled={!isOnline}
                      >
                        <CheckCircle2 size={15} aria-hidden="true" />
                        {isOpen && mode === "verify" ? "Hide Confirmation" : "Verify & Activate"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="button outline small"
                      onClick={() => openPanel(p, "clarify")}
                      disabled={!isOnline}
                    >
                      <MessageSquareWarning size={14} aria-hidden="true" /> Clarify
                    </button>
                    <button
                      type="button"
                      className="button outline small danger-outline"
                      onClick={() => openPanel(p, "reject")}
                      disabled={!isOnline}
                    >
                      <XCircle size={14} aria-hidden="true" /> Reject
                    </button>
                  </div>
                )}

                {canVerify && isOpen && (
                  <div className="admin-payment-drawer">
                    {mode === "verify" ? (
                      <div className="stack">
                        {p.amountDiscrepancy?.hasDiscrepancy && (
                          <div className="notice" role="alert" style={{ padding: "8px 10px" }}>
                            <AlertCircle size={15} aria-hidden="true" />
                            <span style={{ fontSize: "0.84rem" }}>
                              <strong>Discrepancy Notice:</strong> {p.amountDiscrepancy.summary}
                            </span>
                          </div>
                        )}
                        <div className="admin-autopop-summary">
                          Auto-filled: <strong>{p.customerEmail}</strong> ·{" "}
                          <strong>{amountLabel}</strong> ({countryLabel}) →{" "}
                          <strong>
                            {p.bankAccount
                              ? `${p.bankAccount.bankName} ${p.bankAccount.accountNumber}`
                              : `Account #${p.bankAccountId}`}
                          </strong>
                        </div>
                        <label className="field">
                          <span>Verified Bank Transaction Reference *</span>
                          <input
                            type="text"
                            placeholder="Enter bank alert / statement reference"
                            value={txRef}
                            onChange={(e) => setTxRef(e.target.value)}
                          />
                        </label>
                        <label className="field">
                          <span>Admin Notes (optional)</span>
                          <input
                            type="text"
                            placeholder="Optional reconciliation note"
                            value={adminNotes}
                            onChange={(e) => setAdminNotes(e.target.value)}
                          />
                        </label>
                        <label className="admin-checkbox-row">
                          <input
                            type="checkbox"
                            checked={fundsCleared}
                            onChange={(e) => setFundsCleared(e.target.checked)}
                          />
                          <span>
                            I confirm <strong>{amountLabel}</strong> has actually cleared in the
                            bank account (not just a screenshot).
                          </span>
                        </label>
                        {cardError && (
                          <p className="error" role="alert">
                            {cardError}
                          </p>
                        )}
                        <button
                          type="button"
                          className="button admin-full-btn"
                          disabled={isBusy || !isOnline}
                          onClick={() => void handleConfirmVerify(p)}
                        >
                          <CheckCircle2 size={16} aria-hidden="true" />
                          {isBusy
                            ? "Verifying & Activating..."
                            : "Confirm Payment & Activate Access"}
                        </button>
                      </div>
                    ) : (
                      <div className="stack">
                        <label className="field">
                          <span>
                            {mode === "reject"
                              ? "Reason for rejection *"
                              : "Clarification message for customer *"}
                          </span>
                          <input
                            type="text"
                            placeholder={
                              mode === "reject"
                                ? "e.g. No matching credit found in Access Bank statement"
                                : "e.g. Please share a clearer screenshot showing the transaction reference"
                            }
                            value={reviewMessage}
                            onChange={(e) => setReviewMessage(e.target.value)}
                          />
                        </label>
                        {cardError && (
                          <p className="error" role="alert">
                            {cardError}
                          </p>
                        )}
                        <button
                          type="button"
                          className={`button small admin-full-btn${mode === "reject" ? " danger-btn" : ""}`}
                          disabled={isBusy || !isOnline}
                          onClick={() =>
                            void handleReviewAction(
                              p,
                              mode === "reject" ? "reject" : "request_clarification",
                            )
                          }
                        >
                          {isBusy
                            ? "Saving..."
                            : mode === "reject"
                              ? "Confirm Reject Payment"
                              : "Send Clarification Request"}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
