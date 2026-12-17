import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Globe,
  Landmark,
  MessageCircle,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
} from "lucide-react";
import { api, formatCurrency } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";
import { ErrorBox, Loading } from "../components/Common";

type PaymentCountry = "NG" | "US" | "GB";
type PaymentCurrency = "NGN" | "USD" | "GBP";
type BankAccountRail = "ng_local" | "domiciliary" | "us_domestic" | "uk_domestic";

type ManagedBankAccount = {
  id: number;
  country: PaymentCountry;
  countryName: string;
  accountRail?: BankAccountRail;
  accountRailLabel?: string;
  currency: PaymentCurrency;
  bankName: string;
  accountName: string;
  accountNumber: string;
  routingNumber: string;
  sortCode: string;
  accountType: string;
  iban: string;
  swiftBic: string;
  version: number;
  isDefault: boolean;
  enabled: boolean;
  instructions: string;
  referenced: boolean;
  completeForCustomer: boolean;
  missingFields: string[];
  updatedAt: string;
};

type CustomerPreview = {
  enabled: boolean;
  defaultCountry?: PaymentCountry;
  durationMonths: number;
  whatsappNumber: string;
  whatsappDisplay: string;
  whatsappDigits: string;
  countries: Array<{
    country: PaymentCountry;
    countryName: string;
    currency: PaymentCurrency;
    available?: boolean;
    unavailableReason?: string;
    priceMinor: number | null;
    formattedPrice: string;
    bankAccount: {
      id: number;
      bankName: string;
      accountName: string;
      accountNumber: string;
      accountRail?: BankAccountRail;
      accountRailLabel?: string;
      routingNumber: string;
      sortCode: string;
      accountType: string;
      iban: string;
      swiftBic: string;
      instructions: string;
    } | null;
  }>;
};

type PaymentSettingsResponse = {
  settings: {
    digitalEditionPriceKobo: number;
    digitalPriceUsdCents: number | null;
    digitalPriceGbpPence: number | null;
    digitalAccessDurationMonths: number;
    whatsappSupportNumber: string;
    whatsappSupportDisplay: string;
    bankTransferEnabled: boolean;
  };
  accounts: ManagedBankAccount[];
  auditLogs: Array<{
    id: number;
    actor_email: string;
    action: string;
    created_at: string;
  }>;
  customerPreview: CustomerPreview;
};

const COUNTRY_META: Record<
  PaymentCountry,
  { name: string; currency: PaymentCurrency; symbol: string }
> = {
  NG: { name: "Nigeria", currency: "NGN", symbol: "₦" },
  US: { name: "United States", currency: "USD", symbol: "$" },
  GB: { name: "United Kingdom", currency: "GBP", symbol: "£" },
};

function minorToMajorInput(minor: number | null | undefined): string {
  if (minor === null || minor === undefined || minor <= 0) return "";
  const major = minor / 100;
  return Number.isInteger(major) ? String(major) : major.toFixed(2);
}

function majorInputToMinor(raw: string): number | null {
  const clean = raw.trim();
  if (!clean) return null;
  const num = Number(clean);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100);
}

export function PaymentSettingsPage({ onRefreshOverview }: { onRefreshOverview?: () => void }) {
  const { admin, hasPermission, toast } = useAdminAuth();
  const isOwner = admin?.role === "owner";
  const canWriteSettings = hasPermission("settings.write");

  const [data, setData] = useState<PaymentSettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Pricing & WhatsApp form state
  const [ngnPrice, setNgnPrice] = useState("3500");
  const [usdPrice, setUsdPrice] = useState("5.00");
  const [gbpPrice, setGbpPrice] = useState("4.00");
  const [durationMonths, setDurationMonths] = useState("12");
  const [whatsappNumber, setWhatsappNumber] = useState("+2349055002143");
  const [whatsappDisplay, setWhatsappDisplay] = useState("0905 500 2143");
  const [bankTransferEnabled, setBankTransferEnabled] = useState(true);

  // Add/Edit bank account state
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingAccount, setEditingAccount] = useState<ManagedBankAccount | null>(null);
  const [accCountry, setAccCountry] = useState<PaymentCountry>("US");
  const [accRail, setAccRail] = useState<BankAccountRail>("domiciliary");
  const [accBankName, setAccBankName] = useState("");
  const [accAccountName, setAccAccountName] = useState("");
  const [accAccountNumber, setAccAccountNumber] = useState("");
  const [accRoutingNumber, setAccRoutingNumber] = useState("");
  const [accSortCode, setAccSortCode] = useState("");
  const [accType, setAccType] = useState("");
  const [accIban, setAccIban] = useState("");
  const [accSwift, setAccSwift] = useState("");
  const [accInstructions, setAccInstructions] = useState("");
  const [accEnabled, setAccEnabled] = useState(false);
  const [accDefault, setAccDefault] = useState(true);
  const [bankChangePassword, setBankChangePassword] = useState("");
  const [toggleTarget, setToggleTarget] = useState<ManagedBankAccount | null>(null);
  const [togglePassword, setTogglePassword] = useState("");

  // Preview state
  const [previewCountry, setPreviewCountry] = useState<PaymentCountry>("NG");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api<PaymentSettingsResponse>("/admin/payment-settings");
      setData(res);
      setNgnPrice(minorToMajorInput(res.settings.digitalEditionPriceKobo));
      setUsdPrice(minorToMajorInput(res.settings.digitalPriceUsdCents));
      setGbpPrice(minorToMajorInput(res.settings.digitalPriceGbpPence));
      setDurationMonths(String(res.settings.digitalAccessDurationMonths || 12));
      setWhatsappNumber(res.settings.whatsappSupportNumber || "+2349055002143");
      setWhatsappDisplay(res.settings.whatsappSupportDisplay || "0905 500 2143");
      setBankTransferEnabled(Boolean(res.settings.bankTransferEnabled));
      if (res.customerPreview.countries.length > 0) {
        setPreviewCountry((prev) =>
          res.customerPreview.countries.some((c) => c.country === prev)
            ? prev
            : res.customerPreview.countries[0].country,
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleSavePricing = async (e: FormEvent) => {
    e.preventDefault();
    const ngnMinor = majorInputToMinor(ngnPrice);
    if (!ngnMinor) {
      setError("Nigeria (NGN) price must be greater than zero.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api(
        "/admin/payment-settings",
        {
          digitalEditionPriceKobo: ngnMinor,
          digitalPriceUsdCents: majorInputToMinor(usdPrice),
          digitalPriceGbpPence: majorInputToMinor(gbpPrice),
          digitalAccessDurationMonths: Math.max(1, Number(durationMonths) || 12),
          whatsappSupportNumber: whatsappNumber.trim(),
          whatsappSupportDisplay: whatsappDisplay.trim(),
          bankTransferEnabled,
        },
        "PUT",
      );
      toast("Payment settings updated.");
      await load();
      onRefreshOverview?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openAddAccount = () => {
    setEditingAccount(null);
    setAccCountry("US");
    setAccRail("domiciliary");
    setAccBankName("");
    setAccAccountName("");
    setAccAccountNumber("");
    setAccRoutingNumber("");
    setAccSortCode("");
    setAccType("");
    setAccIban("");
    setAccSwift("");
    setAccInstructions("");
    setAccEnabled(false);
    setAccDefault(true);
    setShowAddForm(true);
  };

  const openEditAccount = (acc: ManagedBankAccount) => {
    setShowAddForm(false);
    setEditingAccount(acc);
    setAccCountry(acc.country);
    setAccRail(
      acc.accountRail ||
        (acc.country === "NG"
          ? "ng_local"
          : acc.routingNumber
            ? "us_domestic"
            : acc.sortCode
              ? "uk_domestic"
              : "domiciliary"),
    );
    setAccBankName(acc.bankName);
    setAccAccountName(acc.accountName);
    setAccAccountNumber(acc.accountNumber);
    setAccRoutingNumber(acc.routingNumber || "");
    setAccSortCode(acc.sortCode || "");
    setAccType(acc.accountType || "");
    setAccIban(acc.iban || "");
    setAccSwift(acc.swiftBic || "");
    setAccInstructions(acc.instructions || "");
    setAccEnabled(acc.enabled);
    setAccDefault(acc.isDefault);
  };

  const handleCountrySelect = (nextCountry: PaymentCountry) => {
    setAccCountry(nextCountry);
    if (nextCountry === "NG") {
      setAccRail("ng_local");
    } else if (accRail === "ng_local" || (nextCountry === "US" && accRail === "uk_domestic") || (nextCountry === "GB" && accRail === "us_domestic")) {
      setAccRail("domiciliary");
    }
  };

  const handleSaveAccount = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const payload = {
        country: accCountry,
        currency: COUNTRY_META[accCountry].currency,
        accountRail: accRail,
        bankName: accBankName.trim(),
        accountName: accAccountName.trim(),
        accountNumber: accAccountNumber.trim(),
        routingNumber: accCountry === "US" && accRail === "us_domestic" ? accRoutingNumber.trim() : "",
        sortCode: accCountry === "GB" && accRail === "uk_domestic" ? accSortCode.trim() : "",
        accountType: accType.trim(),
        iban: accIban.trim(),
        swiftBic: accSwift.trim(),
        instructions: accInstructions.trim(),
        enabled: accEnabled,
        isDefault: accDefault,
        ...(bankChangePassword.trim()
          ? { currentPassword: bankChangePassword }
          : {}),
      };
      if (editingAccount) {
        if (editingAccount.referenced) {
          await api(`/admin/bank-accounts/${editingAccount.id}/replace`, payload, "POST");
          toast("Created versioned replacement bank account (historical payments preserved).");
        } else {
          await api(`/admin/bank-accounts/${editingAccount.id}`, payload, "PATCH");
          toast("Bank account updated.");
        }
        setEditingAccount(null);
      } else {
        await api("/admin/bank-accounts", payload, "POST");
        toast("Bank account added.");
        setShowAddForm(false);
      }
      setBankChangePassword("");
      await load();
      onRefreshOverview?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAccount = async (
    acc: ManagedBankAccount,
    currentPassword?: string,
  ) => {
    setBusy(true);
    setError("");
    try {
      await api(
        `/admin/bank-accounts/${acc.id}`,
        {
          enabled: !acc.enabled,
          ...(currentPassword ? { currentPassword } : {}),
        },
        "PATCH",
      );
      toast(acc.enabled ? "Bank account disabled." : "Bank account enabled.");
      setToggleTarget(null);
      setTogglePassword("");
      await load();
      onRefreshOverview?.();
    } catch (err) {
      const msg = (err as Error).message || "";
      if (/confirm your password/i.test(msg) && !currentPassword) {
        setToggleTarget(acc);
        setTogglePassword("");
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  if (loading && !data) return <Loading />;

  const preview = data?.customerPreview;
  const activePreviewOption =
    preview?.countries.find((c) => c.country === previewCountry) ||
    preview?.countries[0] ||
    null;
  const activeCountriesCount = (preview?.countries || []).filter(
    (c) => (c.available !== undefined ? c.available : Boolean(c.bankAccount)),
  ).length;
  const unavailableCountries = (preview?.countries || []).filter(
    (c) => !(c.available !== undefined ? c.available : Boolean(c.bankAccount)),
  );

  return (
    <div className="stack">
      <div className="section-title" style={{ margin: 0 }}>
        <div>
          <h2>Payment Settings</h2>
          <p className="muted" style={{ margin: 0 }}>
            Configure multi-currency Online Access prices, receiving bank accounts (Nigeria, United States, United Kingdom), and the official WhatsApp verification number without redeploying.
          </p>
        </div>
        <button type="button" className="button outline small" onClick={load} disabled={busy}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      <ErrorBox message={error} />

      {/* 1. Pricing & WhatsApp Settings */}
      <form className="panel stack" onSubmit={handleSavePricing}>
        <div className="section-title" style={{ margin: 0 }}>
          <div>
            <h3 style={{ margin: 0 }}>
              <Globe size={18} style={{ verticalAlign: "-3px", marginRight: 6 }} />
              Subscription Pricing &amp; Official WhatsApp Number
            </h3>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.86rem" }}>
              Set independent prices for NGN, USD, and GBP. Leaving a currency price empty keeps that country hidden from customers.
            </p>
          </div>
        </div>

        <div className="form-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 14 }}>
          <label>
            Nigeria Price (NGN · ₦) *
            <input
              type="number"
              min="1"
              step="1"
              value={ngnPrice}
              onChange={(e) => setNgnPrice(e.target.value)}
              disabled={!canWriteSettings || busy}
              required
            />
          </label>
          <label>
            United States Price (USD · $)
            <input
              type="number"
              min="0"
              step="0.01"
              placeholder="e.g. 3 (provisional)"
              value={usdPrice}
              onChange={(e) => setUsdPrice(e.target.value)}
              disabled={!canWriteSettings || busy}
            />
          </label>
          <label>
            United Kingdom Price (GBP · £)
            <input
              type="number"
              min="0"
              step="0.01"
              placeholder="Leave blank until set"
              value={gbpPrice}
              onChange={(e) => setGbpPrice(e.target.value)}
              disabled={!canWriteSettings || busy}
            />
          </label>
          <label>
            Access Duration (Calendar Months) *
            <input
              type="number"
              min="1"
              max="36"
              value={durationMonths}
              onChange={(e) => setDurationMonths(e.target.value)}
              disabled={!canWriteSettings || busy}
              required
            />
          </label>
          <label>
            Official WhatsApp Number (International) *
            <input
              type="text"
              placeholder="+2349055002143"
              value={whatsappNumber}
              onChange={(e) => setWhatsappNumber(e.target.value)}
              disabled={!canWriteSettings || busy}
              required
            />
          </label>
          <label>
            WhatsApp Display Number
            <input
              type="text"
              placeholder="0905 500 2143"
              value={whatsappDisplay}
              onChange={(e) => setWhatsappDisplay(e.target.value)}
              disabled={!canWriteSettings || busy}
            />
          </label>
        </div>

        <label
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-start",
            gap: 10,
            cursor: canWriteSettings ? "pointer" : "default",
          }}
        >
          <input
            type="checkbox"
            checked={bankTransferEnabled}
            onChange={(e) => setBankTransferEnabled(e.target.checked)}
            disabled={!canWriteSettings || busy}
            style={{ width: "auto", minHeight: 0, flexShrink: 0 }}
          />
          <span>Enable public Online Access WhatsApp bank transfer payments</span>
        </label>

        {canWriteSettings && (
          <div className="actions">
            <button type="submit" className="button" disabled={busy}>
              <Save size={15} /> {busy ? "Saving..." : "Save Payment Settings"}
            </button>
          </div>
        )}
      </form>

      {/* 2. Bank Accounts Management */}
      <section className="panel stack">
        <div className="section-title" style={{ margin: 0 }}>
          <div>
            <h3 style={{ margin: 0 }}>
              <Landmark size={18} style={{ verticalAlign: "-3px", marginRight: 6 }} />
              Receiving Bank Accounts (NGN, USD, GBP)
            </h3>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.86rem" }}>
              Foreign-currency domiciliary accounts (e.g. Access Bank USD/GBP) do not require ABA routing numbers or UK sort codes. Domestic US accounts require an ABA routing number; domestic UK accounts require a UK sort code.
            </p>
          </div>
          {isOwner && (
            <button type="button" className="button small" onClick={openAddAccount} disabled={busy}>
              <Plus size={14} /> Add Bank Account
            </button>
          )}
        </div>

        {!isOwner && (
          <div className="notice">
            <ShieldCheck size={16} />
            <span>Only the portal Owner (with recent password confirmation) can add, edit, enable, or disable receiving bank accounts.</span>
          </div>
        )}

        {(showAddForm || editingAccount) && isOwner && (
          <form
            className="panel stack"
            style={{ background: "var(--bg-surface-soft)" }}
            onSubmit={handleSaveAccount}
          >
            <h4 style={{ margin: 0 }}>
              {editingAccount
                ? editingAccount.referenced
                  ? `Create Versioned Replacement for ${editingAccount.countryName} (${editingAccount.currency}) Account #${editingAccount.id}`
                  : `Edit ${editingAccount.countryName} (${editingAccount.currency}) Account #${editingAccount.id}`
                : "Add Receiving Bank Account"}
            </h4>
            {editingAccount?.referenced && (
              <p className="muted" style={{ margin: 0, fontSize: "0.84rem" }}>
                This account is linked to verified payments. Saving creates a new versioned replacement and preserves the historical account record for auditing.
              </p>
            )}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 }}>
              <label>
                Country &amp; Currency *
                <select
                  value={accCountry}
                  onChange={(e) => handleCountrySelect(e.target.value as PaymentCountry)}
                  disabled={Boolean(editingAccount) || busy}
                >
                  <option value="NG">Nigeria (NGN · ₦)</option>
                  <option value="US">United States (USD · $)</option>
                  <option value="GB">United Kingdom (GBP · £)</option>
                </select>
              </label>
              <label>
                Account Type / Transfer Rail *
                <select
                  value={accRail}
                  onChange={(e) => setAccRail(e.target.value as BankAccountRail)}
                  disabled={busy}
                >
                  {accCountry === "NG" ? (
                    <option value="ng_local">Nigerian Local Bank Account (NGN)</option>
                  ) : accCountry === "US" ? (
                    <>
                      <option value="domiciliary">Foreign-Currency Domiciliary Account (USD — no ABA routing required)</option>
                      <option value="us_domestic">US Domestic Bank Account (ABA routing required)</option>
                    </>
                  ) : (
                    <>
                      <option value="domiciliary">Foreign-Currency Domiciliary Account (GBP — no UK sort code required)</option>
                      <option value="uk_domestic">UK Domestic Bank Account (UK sort code required)</option>
                    </>
                  )}
                </select>
              </label>
              <label>
                Bank Name *
                <input
                  value={accBankName}
                  onChange={(e) => setAccBankName(e.target.value)}
                  required
                  placeholder={accRail === "domiciliary" || accCountry === "NG" ? "Access Bank" : accCountry === "US" ? "e.g. Mercury / Chase" : "e.g. Monzo / Barclays"}
                />
              </label>
              <label>
                Account Name *
                <input
                  value={accAccountName}
                  onChange={(e) => setAccAccountName(e.target.value)}
                  required
                  placeholder="Cossy Teens Consult"
                />
              </label>
              <label>
                Account Number *
                <input
                  value={accAccountNumber}
                  onChange={(e) => setAccAccountNumber(e.target.value)}
                  required
                  placeholder="Account number"
                />
              </label>
              {accCountry === "US" && accRail === "us_domestic" && (
                <label>
                  US Routing Number (ABA) *
                  <input
                    value={accRoutingNumber}
                    onChange={(e) => setAccRoutingNumber(e.target.value)}
                    placeholder="9-digit ABA routing number"
                  />
                </label>
              )}
              {accCountry === "GB" && accRail === "uk_domestic" && (
                <label>
                  UK Sort Code *
                  <input
                    value={accSortCode}
                    onChange={(e) => setAccSortCode(e.target.value)}
                    placeholder="e.g. 04-00-04"
                  />
                </label>
              )}
              <label>
                Display Account Label (optional)
                <input
                  value={accType}
                  onChange={(e) => setAccType(e.target.value)}
                  placeholder={accRail === "domiciliary" ? `${COUNTRY_META[accCountry].currency} Domiciliary Account` : "Checking / Business"}
                />
              </label>
              {accCountry !== "NG" && (
                <>
                  <label>
                    IBAN (optional)
                    <input
                      value={accIban}
                      onChange={(e) => setAccIban(e.target.value)}
                      placeholder="Optional IBAN"
                    />
                  </label>
                  <label>
                    SWIFT / BIC (optional)
                    <input
                      value={accSwift}
                      onChange={(e) => setAccSwift(e.target.value)}
                      placeholder="Optional SWIFT / BIC"
                    />
                  </label>
                </>
              )}
            </div>
            <label>
              Transfer Instructions (optional)
              <textarea
                rows={2}
                value={accInstructions}
                onChange={(e) => setAccInstructions(e.target.value)}
                placeholder="Instructions shown under the bank details"
              />
            </label>
            <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={accEnabled}
                  onChange={(e) => setAccEnabled(e.target.checked)}
                  style={{ width: "auto", minHeight: 0 }}
                />
                <span>Enable for customers (requires complete details &amp; price)</span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={accDefault}
                  onChange={(e) => setAccDefault(e.target.checked)}
                  style={{ width: "auto", minHeight: 0 }}
                />
                <span>Default account for {COUNTRY_META[accCountry].name}</span>
              </label>
            </div>
            <label>
              Confirm Administrator Password (required if session confirmation expired)
              <input
                type="password"
                autoComplete="current-password"
                value={bankChangePassword}
                onChange={(e) => setBankChangePassword(e.target.value)}
                placeholder="Optional within 15 min of sign-in"
              />
            </label>
            <div className="actions">
              <button type="submit" className="button small" disabled={busy}>
                <Save size={14} /> {editingAccount ? "Save Account" : "Create Bank Account"}
              </button>
              <button
                type="button"
                className="button outline small"
                onClick={() => {
                  setShowAddForm(false);
                  setEditingAccount(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {toggleTarget && (
          <form
            className="panel stack"
            style={{ background: "var(--bg-surface-soft)" }}
            onSubmit={(e) => {
              e.preventDefault();
              void handleToggleAccount(toggleTarget, togglePassword);
            }}
          >
            <strong style={{ color: "var(--wine)" }}>
              Confirm password to {toggleTarget.enabled ? "disable" : "enable"}{" "}
              {toggleTarget.bankName} ({toggleTarget.accountNumber})
            </strong>
            <input
              type="password"
              autoComplete="current-password"
              required
              placeholder="Enter your administrator password"
              value={togglePassword}
              onChange={(e) => setTogglePassword(e.target.value)}
            />
            <div className="actions">
              <button type="submit" className="button small" disabled={busy}>
                Confirm
              </button>
              <button
                type="button"
                className="button outline small"
                onClick={() => {
                  setToggleTarget(null);
                  setTogglePassword("");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Country / Currency</th>
                <th>Bank &amp; Account Details</th>
                <th>Status</th>
                <th>Customer Visibility</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {(data?.accounts || []).map((acc) => (
                <tr key={acc.id}>
                  <td>
                    <strong>{acc.countryName}</strong>
                    <div className="muted" style={{ fontSize: "0.8rem" }}>
                      {acc.currency} · v{acc.version}
                      {acc.isDefault ? " · Default" : ""}
                    </div>
                  </td>
                  <td>
                    <strong>{acc.bankName}</strong>
                    <div>{acc.accountName}</div>
                    <div className="mono" style={{ fontSize: "0.82rem" }}>
                      Acct: {acc.accountNumber}
                      {acc.routingNumber ? ` · Routing: ${acc.routingNumber}` : ""}
                      {acc.sortCode ? ` · Sort Code: ${acc.sortCode}` : ""}
                    </div>
                    {(acc.accountRailLabel || acc.accountType) && (
                      <div className="muted" style={{ fontSize: "0.78rem" }}>
                        {acc.accountType || acc.accountRailLabel}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`pill ${acc.enabled ? "success" : ""}`}>
                      {acc.enabled ? "Enabled" : "Disabled"}
                    </span>
                  </td>
                  <td>
                    {acc.enabled && acc.completeForCustomer ? (
                      <span style={{ color: "var(--success, #166534)", fontWeight: 600, fontSize: "0.84rem" }}>
                        <CheckCircle2 size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                        Visible to customers
                      </span>
                    ) : (
                      <span className="muted" style={{ fontSize: "0.82rem" }}>
                        <AlertTriangle size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                        Hidden
                        {(acc.missingFields || []).length > 0
                          ? ` (missing: ${(acc.missingFields || []).join(", ")})`
                          : " (disabled)"}
                      </span>
                    )}
                  </td>
                  <td>
                    {isOwner ? (
                      <div className="actions" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="button outline small"
                          onClick={() => openEditAccount(acc)}
                          disabled={busy}
                        >
                          {acc.referenced ? "Replace" : "Edit"}
                        </button>
                        <button
                          type="button"
                          className={`button small ${acc.enabled ? "outline" : ""}`}
                          onClick={() => handleToggleAccount(acc)}
                          disabled={busy || (!acc.enabled && !acc.completeForCustomer)}
                          title={
                            !acc.enabled && !acc.completeForCustomer
                              ? `Complete missing fields first: ${(acc.missingFields || []).join(", ")}`
                              : undefined
                          }
                        >
                          {acc.enabled ? "Disable" : "Enable"}
                        </button>
                      </div>
                    ) : (
                      <span className="muted">Owner only</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 3. Live Customer Payment Preview */}
      <section className="panel stack">
        <div className="section-title" style={{ margin: 0 }}>
          <div>
            <h3 style={{ margin: 0 }}>
              <Eye size={18} style={{ verticalAlign: "-3px", marginRight: 6 }} />
              Live Customer Payment Preview
            </h3>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: "0.86rem" }}>
              Exact Online Access payment options customers currently see on the Homepage and Online Access page.
            </p>
          </div>
          <span className={`pill ${preview?.enabled ? "success" : ""}`}>
            {preview?.enabled
              ? `${activeCountriesCount} of ${(preview?.countries || []).length} Countries Active`
              : "Offline"}
          </span>
        </div>

        {unavailableCountries.length > 0 && (
          <div className="notice">
            <AlertTriangle size={16} />
            <span>
              Shown as temporarily unavailable to customers until bank details and pricing are enabled:{" "}
              <strong>{unavailableCountries.map((c) => c.countryName).join(", ")}</strong>.
            </span>
          </div>
        )}

        {activePreviewOption ? (
          <div className="panel stack" style={{ background: "var(--bg-surface-soft)" }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {preview!.countries.map((opt) => {
                const isAvail = opt.available !== undefined ? opt.available : Boolean(opt.bankAccount);
                return (
                  <button
                    key={opt.country}
                    type="button"
                    className={`button small ${previewCountry === opt.country ? "" : "outline"}`}
                    onClick={() => setPreviewCountry(opt.country)}
                  >
                    {opt.countryName} ({isAvail ? opt.formattedPrice : "Unavailable"})
                  </button>
                );
              })}
            </div>
            {activePreviewOption.bankAccount && activePreviewOption.priceMinor ? (
              <div style={{ display: "grid", gap: 6, fontSize: "0.9rem" }}>
                <div>
                  <strong>Amount:</strong>{" "}
                  {formatCurrency(activePreviewOption.priceMinor, activePreviewOption.currency)} (
                  {activePreviewOption.currency}) · {preview?.durationMonths || 12} calendar months
                </div>
                <div>
                  <strong>Bank Name:</strong> {activePreviewOption.bankAccount.bankName}
                </div>
                <div>
                  <strong>Account Name:</strong> {activePreviewOption.bankAccount.accountName}
                </div>
                <div>
                  <strong>Account Number:</strong>{" "}
                  <span className="mono">{activePreviewOption.bankAccount.accountNumber}</span>
                </div>
                {(activePreviewOption.bankAccount.accountType ||
                  activePreviewOption.bankAccount.accountRailLabel) && (
                  <div>
                    <strong>Account Type:</strong>{" "}
                    {activePreviewOption.bankAccount.accountType ||
                      activePreviewOption.bankAccount.accountRailLabel}
                  </div>
                )}
                {activePreviewOption.bankAccount.routingNumber && (
                  <div>
                    <strong>Routing Number:</strong>{" "}
                    <span className="mono">{activePreviewOption.bankAccount.routingNumber}</span>
                  </div>
                )}
                {activePreviewOption.bankAccount.sortCode && (
                  <div>
                    <strong>Sort Code:</strong>{" "}
                    <span className="mono">{activePreviewOption.bankAccount.sortCode}</span>
                  </div>
                )}
                {activePreviewOption.bankAccount.instructions && (
                  <div className="muted" style={{ fontSize: "0.84rem" }}>
                    <strong>Instructions:</strong> {activePreviewOption.bankAccount.instructions}
                  </div>
                )}
                <div className="muted" style={{ fontSize: "0.84rem", marginTop: 4 }}>
                  <MessageCircle size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
                  WhatsApp target: <strong>{preview?.whatsappDisplay}</strong> ({preview?.whatsappNumber}) →{" "}
                  <code>https://wa.me/{preview?.whatsappDigits}</code>
                </div>
              </div>
            ) : (
              <div className="notice">
                <AlertTriangle size={16} />
                <span>
                  {activePreviewOption.unavailableReason ||
                    `${activePreviewOption.countryName} (${activePreviewOption.currency}) is currently unavailable to customers.`}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="notice">
            <AlertTriangle size={16} />
            <span>No complete, enabled bank transfer options are currently visible to customers.</span>
          </div>
        )}
      </section>
    </div>
  );
}
