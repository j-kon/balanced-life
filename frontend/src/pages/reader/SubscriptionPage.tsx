import { WhatsAppSupport } from "../../components/WhatsAppSupport";
import { Link } from "react-router-dom";
import { ArrowRight, CheckCircle2, CreditCard, ShoppingBag } from "lucide-react";
import { useApp } from "../../context/AppContext";
import { useData } from "../../hooks/useData";
import { Empty, ErrorBox, Loading } from "../../components/Common";
import { BankTransferPanel } from "../../components/BankTransferCheckout";
import { money } from "../../api";
import type {
  SubscriptionDetails,
  PaymentRecord,
  DigitalEntitlementRecord,
  DigitalPurchaseRecord,
  PrintedOrderRecord,
} from "../../types";

const ACTIONABLE_TRANSFER_STATUSES = new Set([
  "awaiting_transfer",
  "clarification_requested",
  "partial_payment",
  "rejected",
]);

function formatDateSafe(value?: string | null): string {
  if (!value) return "—";
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return "—";
  return new Date(ts).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function formatPurchaseStatus(p: DigitalPurchaseRecord): string {
  const raw = (p.bankTransferStatus || p.status || "pending").toLowerCase();
  const labels: Record<string, string> = {
    awaiting_transfer: "Awaiting Transfer",
    submitted: "Submitted",
    under_verification: "Under Verification",
    clarification_requested: "Clarification Requested",
    partial_payment: "Partial Payment",
    overpayment_review: "Overpayment Review",
    verified: "Verified",
    access_activated: "Access Activated",
    rejected: "Rejected",
    refunded: "Refunded",
    cancelled: "Cancelled",
    pending: "Pending",
    verifying_transfer: "Under Verification",
    succeeded: "Confirmed",
    failed: "Cancelled / Incomplete",
    revoked: "Revoked",
  };
  return labels[raw] || raw.replace(/_/g, " ");
}

export function SubscriptionPage() {
  const { config } = useApp();
  const digital = useData<{
    active: boolean;
    entitlement: DigitalEntitlementRecord | null;
    purchases: DigitalPurchaseRecord[];
  }>("/me/digital-edition");
  const legacy = useData<{
    subscription: SubscriptionDetails | null;
    payments: PaymentRecord[];
    printedOrders?: PrintedOrderRecord[];
  }>("/me/subscription");
  const verificationError = "";

  const scrollToTransferPanel = () => {
    const el = document.getElementById("bank-transfer-panel");
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      const firstInput = el.querySelector<HTMLInputElement>("form input");
      if (firstInput) {
        setTimeout(() => firstInput.focus({ preventScroll: true }), 350);
      }
    }
  };

  const active = digital.data?.active || legacy.data?.subscription?.active;
  const ent = digital.data?.entitlement;
  const isScheduled = ent?.status === "scheduled" && !active;
  const durationMonths = config.settings.digitalAccessDurationMonths || 12;

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">Your Balanced Life account</span>
          <h1>My online access &amp; orders</h1>
          <p>
            Manage your {durationMonths}-month 2027 Digital Devotional access
            and printed book orders.
          </p>
        </div>
      </div>
      <ErrorBox
        message={digital.error || legacy.error || verificationError}
      />
      {!digital.data || !legacy.data ? (
        <Loading />
      ) : (
        <>
          <section className="panel membership-panel">
            <span className="pill">
              {active
                ? "Online Access Active"
                : isScheduled
                  ? "Scheduled (Starts Jan 1, 2027)"
                  : ent?.status === "revoked" || ent?.status === "refunded"
                    ? "Access Revoked"
                    : ent?.status === "expired"
                      ? "Access Expired"
                      : "Free Account"}
            </span>
            <h2>
              {digital.data.active
                ? "2027 Digital Devotional Access"
                : isScheduled
                  ? "2027 Digital Access Confirmed"
                  : ent?.status === "revoked" || ent?.status === "refunded"
                    ? "Online Access Support Notice"
                    : legacy.data.subscription?.active
                      ? "Existing Account Access"
                      : ent?.status === "expired"
                        ? "Renew Your 2027 Digital Access"
                        : "Begin your 2027 journey"}
            </h2>
            {isScheduled && ent ? (
              <>
                <p>
                  <CheckCircle2 size={18} /> Your 12-month 2027 Digital Edition
                  access is confirmed and scheduled to begin on{" "}
                  <strong>
                    {ent.startsAt
                      ? new Date(ent.startsAt).toLocaleDateString("en-GB")
                      : "01/01/2027"}
                  </strong>
                  {ent.expiresAt && (
                    <>
                      {" "}
                      through{" "}
                      <strong>
                        {new Date(ent.expiresAt).toLocaleDateString("en-GB")}
                      </strong>
                    </>
                  )}
                  . Free sample readings remain accessible now, and full 2027
                  reading unlocks on your start date.
                </p>
                <div className="actions">
                  <Link className="button" to="/library">
                    Browse library &amp; sample <ArrowRight size={17} />
                  </Link>
                  <Link className="button outline" to="/digital-edition">
                    Extend by {durationMonths} Months (
                    {money(config.settings.digitalEditionPriceKobo)})
                  </Link>
                </div>
              </>
            ) : digital.data.active && ent ? (
              <>
                <p>
                  <CheckCircle2 size={18} /> Your account has active online
                  access to all published 2027 devotionals.{" "}
                  {ent.legacyPersistent ? (
                    <strong>Persistent 2027 Edition Entitlement.</strong>
                  ) : (
                    <>
                      Activated{" "}
                      <strong>
                        {new Date(
                          ent.startsAt || ent.grantedAt,
                        ).toLocaleDateString("en-GB")}
                      </strong>
                      {ent.expiresAt && (
                        <>
                          {" "}
                          · Expires{" "}
                          <strong>
                            {new Date(ent.expiresAt).toLocaleDateString(
                              "en-GB",
                            )}
                          </strong>{" "}
                          ({ent.daysRemaining ?? 0} days remaining)
                        </>
                      )}
                      .
                    </>
                  )}
                </p>
                <div className="actions">
                  <Link className="button" to="/library">
                    Open your library <ArrowRight size={17} />
                  </Link>
                  {!ent.legacyPersistent && (
                    <Link className="button outline" to="/digital-edition">
                      Extend by {durationMonths} Months (
                      {money(config.settings.digitalEditionPriceKobo)})
                    </Link>
                  )}
                </div>
              </>
            ) : ent?.status === "revoked" || ent?.status === "refunded" ? (
              <>
                <p>
                  Online access associated with this previous entitlement has
                  been revoked
                  {ent.revokeReason ? ` (${ent.revokeReason})` : ""}. Your
                  Growth Journal reflections and saved bookmarks remain safe.
                  Please reach out to support for clarification or renewal
                  assistance.
                </p>
                <WhatsAppSupport />
                <div className="actions">
                  <Link className="button" to="/contact">
                    Contact support <ArrowRight size={17} />
                  </Link>
                  <Link className="button outline" to="/journal">
                    Open Growth Journal
                  </Link>
                </div>
              </>
            ) : (
              <>
                {ent?.status === "expired" && (
                  <p>
                    Your 12-month online access expired on{" "}
                    <strong>
                      {ent.expiresAt
                        ? new Date(ent.expiresAt).toLocaleDateString("en-GB")
                        : "your account"}
                    </strong>
                    . Your Growth Journal reflections, saved bookmarks, and
                    reading progress remain safely preserved on your account.
                  </p>
                )}
                {legacy.data.subscription?.active && (
                  <p>
                    Your existing access remains valid until{" "}
                    {new Date(
                      legacy.data.subscription.expiresAt,
                    ).toLocaleDateString("en-GB")}
                    . Previous purchases are preserved.
                  </p>
                )}
                <p>
                  Get {durationMonths} calendar months of 2027 online access for{" "}
                  <strong>
                    {money(config.settings.digitalEditionPriceKobo)}
                  </strong>
                  , paid once with no automatic recurring charge.
                </p>
                <div className="actions">
                  <Link className="button" to="/digital-edition">
                    {ent?.status === "expired"
                      ? `Renew ${durationMonths}-Month Access`
                      : "Get online access"}{" "}
                    <ArrowRight size={17} />
                  </Link>
                  <Link className="button outline" to="/bookstore">
                    <ShoppingBag size={16} /> Order Printed Book (
                    {money(config.settings.hardcoverPriceKobo)})
                  </Link>
                </div>
              </>
            )}
          </section>

          <h2>2027 Digital Access Purchases</h2>
          {digital.data.purchases.length ? (
            <div
              className="table-wrap responsive-cards"
              tabIndex={0}
              role="region"
              aria-label="2027 Digital Access Purchases"
            >
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Reference</th>
                    <th>Method</th>
                    <th>Amount</th>
                    <th>Access Window</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {digital.data.purchases.map((p) => {
                    const effectiveStatus = (p.bankTransferStatus || p.status || "pending").toLowerCase();
                    const isActionable =
                      ACTIONABLE_TRANSFER_STATUSES.has(effectiveStatus) ||
                      (p.status === "pending" && !p.bankTransferStatus);
                    const isVerified = ["verified", "access_activated", "succeeded"].includes(effectiveStatus);
                    return (
                      <tr key={p.id}>
                        <td data-label="Date">{formatDateSafe(p.createdAt)}</td>
                        <td data-label="Reference" className="reference">{p.reference || "—"}</td>
                        <td data-label="Method">
                          {p.paymentMethod === "complimentary"
                            ? "Complimentary"
                            : "Bank Transfer"}
                        </td>
                        <td data-label="Amount">{money(p.amountKobo)}</td>
                        <td data-label="Access Window">
                          {p.startsAt && p.expiresAt
                            ? `${formatDateSafe(p.startsAt)} → ${formatDateSafe(p.expiresAt)}`
                            : effectiveStatus === "cancelled" || p.status === "failed"
                              ? "Not activated"
                              : "Upon verification"}
                        </td>
                        <td data-label="Status">
                          <div className="table-status-cell">
                            <span className="pill">{formatPurchaseStatus(p)}</span>
                            {p.clarificationMessage && isActionable && (
                              <span className="muted table-status-note">
                                {p.clarificationMessage}
                              </span>
                            )}
                          </div>
                        </td>
                        <td data-label="Action">
                          {isActionable ? (
                            <button
                              type="button"
                              className="button small"
                              onClick={scrollToTransferPanel}
                            >
                              {effectiveStatus === "clarification_requested"
                                ? "Submit Transfer Proof"
                                : "Resume Payment"}
                            </button>
                          ) : isVerified ? (
                            <button
                              type="button"
                              className="button outline small"
                              onClick={scrollToTransferPanel}
                            >
                              View Receipt
                            </button>
                          ) : effectiveStatus === "submitted" || effectiveStatus === "under_verification" ? (
                            <button
                              type="button"
                              className="button outline small"
                              onClick={scrollToTransferPanel}
                            >
                              View Status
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
          ) : (
            <Empty
              compact
              icon={<CreditCard size={24} />}
              title="No digital access purchases yet"
              action={
                <Link className="button outline small" to="/digital-edition">
                  Get 2027 Online Access ({money(config.settings.digitalEditionPriceKobo)})
                </Link>
              }
            >
              When you unlock 12-month online reading or submit a bank transfer
              reference, your payment history will appear here.
            </Empty>
          )}

          <BankTransferPanel
            orderKind="digital_edition"
            onCompleted={() => {
              digital.reload();
              legacy.reload();
            }}
          />

          <h2 id="orders">Your Printed Book Orders</h2>
          {legacy.data.printedOrders &&
          legacy.data.printedOrders.length > 0 ? (
            <div
              className="table-wrap responsive-cards"
              tabIndex={0}
              role="region"
              aria-label="Your Printed Book Orders"
            >
              <table>
                <thead>
                  <tr>
                    <th>Order #</th>
                    <th>Date</th>
                    <th>Copies</th>
                    <th>Total</th>
                    <th>Payment</th>
                    <th>Fulfillment</th>
                  </tr>
                </thead>
                <tbody>
                  {legacy.data.printedOrders.map((po) => (
                    <tr key={po.id}>
                      <td data-label="Order #">
                        <Link to="/bookstore">
                          <strong>{po.orderNumber}</strong>
                        </Link>
                      </td>
                      <td data-label="Date">
                        {formatDateSafe(po.createdAt)}
                      </td>
                      <td data-label="Copies">{po.quantity}</td>
                      <td data-label="Total">
                        {po.finalTotalKobo !== null
                          ? money(po.finalTotalKobo)
                          : `${money(po.subtotalKobo)} + delivery`}
                      </td>
                      <td data-label="Payment">
                        <span className="pill">
                          {po.paymentStatus.replace(/_/g, " ")}
                        </span>
                      </td>
                      <td data-label="Fulfillment">
                        <span className="pill">
                          {po.fulfillmentStatus.replace(/_/g, " ")}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty
              compact
              icon={<ShoppingBag size={24} />}
              title="No printed book orders yet"
              action={
                <Link className="button outline small" to="/bookstore">
                  Order Printed Book ({money(config.settings.hardcoverPriceKobo)})
                </Link>
              }
            >
              Order physical hardcover copies anytime and manage delivery
              quotes and status updates here.
            </Empty>
          )}

          {legacy.data.payments.length > 0 && (
            <details className="panel">
              <summary>Earlier payment history</summary>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Plan</th>
                      <th>Amount</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {legacy.data.payments.map((p) => (
                      <tr key={p.id}>
                        <td>{p.planName}</td>
                        <td>{money(p.amountKobo)}</td>
                        <td>{p.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <Link className="text-link" to="/install">
            Add Balanced Life to your home screen <ArrowRight size={16} />
          </Link>
        </>
      )}
    </>
  );
}
