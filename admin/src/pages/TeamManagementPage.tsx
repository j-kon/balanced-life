import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Copy,
  KeyRound,
  LogOut,
  Mail,
  Shield,
  Trash2,
  UserPlus,
  Users,
  XCircle,
} from "lucide-react";
import { api } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";
import { ErrorBox, Loading } from "../components/Common";
import type { AdminRole } from "../types";

type StaffMember = {
  id: number;
  name: string;
  email: string;
  role: AdminRole;
  status: "active" | "suspended";
  suspendedReason?: string;
  mfaEnabled: boolean;
  activeSessionsCount: number;
  lastLoginAt?: string | null;
  createdAt?: string;
};

type StaffInvitation = {
  id: number;
  email: string;
  name: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
};

type OwnershipTransferInfo = {
  id: number;
  fromOwnerAdminId: number;
  fromOwnerName: string;
  fromOwnerEmail: string;
  toAdminId: number;
  toAdminName: string;
  toAdminEmail: string;
  previousOwnerNewRole: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  isRecipient?: boolean;
  isInitiator?: boolean;
};

const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  finance_manager: "Finance Manager",
  content_editor: "Content Editor",
  orders_manager: "Orders Manager",
};

const NON_OWNER_ROLES: Array<{ value: Exclude<AdminRole, "owner">; label: string; summary: string }> = [
  {
    value: "finance_manager",
    label: "Finance Manager",
    summary: "Verify payments, activate paid access, and view financial records.",
  },
  {
    value: "content_editor",
    label: "Content Editor",
    summary: "Manage devotional content, review workflow, and publishing.",
  },
  {
    value: "orders_manager",
    label: "Orders Manager",
    summary: "Manage printed book orders, bulk orders, and delivery fulfillment.",
  },
];

export function TeamManagementPage() {
  const { admin, refresh, toast } = useAdminAuth();
  const isOwner = admin?.role === "owner";

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [invitations, setInvitations] = useState<StaffInvitation[]>([]);
  const [transfer, setTransfer] = useState<OwnershipTransferInfo | null>(null);
  const [busy, setBusy] = useState(false);

  // Invite form
  const [inviteName, setInviteName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Exclude<AdminRole, "owner">>("finance_manager");
  const [createdInviteUrl, setCreatedInviteUrl] = useState("");

  // Direct create form (collapsible)
  const [showDirectCreate, setShowDirectCreate] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createEmail, setCreateEmail] = useState("");
  const [createRole, setCreateRole] = useState<Exclude<AdminRole, "owner">>("finance_manager");
  const [createPassword, setCreatePassword] = useState("");

  // Ownership transfer initiate form
  const [targetAdminId, setTargetAdminId] = useState("");
  const [prevOwnerNewRole, setPrevOwnerNewRole] =
    useState<Exclude<AdminRole, "owner">>("finance_manager");
  const [ownerConfirmPassword, setOwnerConfirmPassword] = useState("");

  // Recipient accept ownership transfer form
  const [acceptPassword, setAcceptPassword] = useState("");

  // Sensitive action password prompt
  const [sensitivePassword, setSensitivePassword] = useState("");

  const loadData = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [transferRes, staffRes] = await Promise.all([
        api<{ transfer: OwnershipTransferInfo | null }>("/admin/ownership-transfer"),
        isOwner
          ? api<{
              staff: StaffMember[];
              invitations?: StaffInvitation[];
              ownershipTransfer?: OwnershipTransferInfo | null;
            }>("/admin/staff")
          : Promise.resolve(null),
      ]);
      setTransfer(transferRes.transfer || staffRes?.ownershipTransfer || null);
      if (staffRes) {
        setStaff(staffRes.staff || []);
        setInvitations(staffRes.invitations || []);
      }
    } catch (err) {
      setError((err as Error).message || "Failed to load team management.");
    } finally {
      setLoading(false);
    }
  }, [isOwner]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const eligibleRecipients = staff.filter(
    (m) => m.id !== admin?.id && m.status === "active" && m.role !== "owner",
  );

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    setCreatedInviteUrl("");
    try {
      const res = await api<{ inviteUrl?: string }>("/admin/staff/invite", {
        name: inviteName.trim(),
        email: inviteEmail.trim(),
        role: inviteRole,
        currentPassword: sensitivePassword || undefined,
      });
      setInviteName("");
      setInviteEmail("");
      setCreatedInviteUrl(res.inviteUrl || "");
      toast("Administrator invitation sent.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDirectCreate = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("/admin/staff", {
        name: createName.trim(),
        email: createEmail.trim(),
        role: createRole,
        password: createPassword,
        currentPassword: sensitivePassword || undefined,
      });
      setCreateName("");
      setCreateEmail("");
      setCreatePassword("");
      setShowDirectCreate(false);
      toast("Administrator account created.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateStaff = async (
    memberId: number,
    payload: Record<string, unknown>,
    successMsg: string,
  ) => {
    setBusy(true);
    setError("");
    try {
      await api(
        `/admin/staff/${memberId}`,
        { ...payload, currentPassword: sensitivePassword || undefined },
        "PATCH",
      );
      toast(successMsg);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeSessions = async (member: StaffMember) => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/staff/${member.id}/sessions`, undefined, "DELETE");
      toast(`Revoked active sessions for ${member.email}.`);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAdmin = async (member: StaffMember) => {
    if (!window.confirm(`Remove administrator ${member.email}? Their sessions will end immediately.`)) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api(
        `/admin/staff/${member.id}`,
        { currentPassword: sensitivePassword || undefined },
        "DELETE",
      );
      toast(`Removed ${member.email}.`);
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvite = async (invId: number) => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/staff/invitations/${invId}`, undefined, "DELETE");
      toast("Invitation revoked.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleInitiateTransfer = async (e: FormEvent) => {
    e.preventDefault();
    if (!targetAdminId || !ownerConfirmPassword) return;
    setBusy(true);
    setError("");
    try {
      await api("/admin/ownership-transfer/initiate", {
        targetAdminId: Number(targetAdminId),
        previousOwnerNewRole: prevOwnerNewRole,
        currentPassword: ownerConfirmPassword,
      });
      setOwnerConfirmPassword("");
      toast("Ownership transfer invitation sent. Ownership transfers only after acceptance.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelTransfer = async (transferId: number) => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/ownership-transfer/${transferId}/cancel`, {});
      toast("Ownership transfer cancelled.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptTransfer = async (e: FormEvent, transferId: number) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api(`/admin/ownership-transfer/${transferId}/accept`, {
        currentPassword: acceptPassword,
      });
      setAcceptPassword("");
      toast("Ownership transfer completed! You are now the Portal Owner.");
      await refresh();
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeclineTransfer = async (transferId: number) => {
    setBusy(true);
    setError("");
    try {
      await api(`/admin/ownership-transfer/${transferId}/decline`, {});
      toast("Ownership transfer declined.");
      await loadData();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Loading />;

  return (
    <div className="stack admin-team-page">
      <ErrorBox message={error} />

      {/* Pending Ownership Transfer Card for Nominated Recipient */}
      {transfer && transfer.isRecipient && (
        <section className="panel admin-transfer-highlight" data-testid="ownership-transfer-accept-card">
          <div className="admin-section-title-row">
            <ArrowRightLeft size={20} aria-hidden="true" />
            <div>
              <span className="eyebrow">Action Required</span>
              <h2 style={{ margin: 0 }}>Ownership Transfer Invitation</h2>
            </div>
          </div>
          <p>
            <strong>{transfer.fromOwnerName}</strong> ({transfer.fromOwnerEmail}) wants to transfer{" "}
            <strong>Owner</strong> privileges of The Balanced Life Administration Portal to you.
          </p>
          <div className="notice">
            <AlertTriangle size={17} aria-hidden="true" />
            <div>
              If you accept, you will immediately become the Portal Owner with full access, and{" "}
              <strong>{transfer.fromOwnerName}</strong> will move to{" "}
              <strong>{ROLE_LABELS[transfer.previousOwnerNewRole] || transfer.previousOwnerNewRole}</strong>{" "}
              with their previous owner sessions invalidated.
            </div>
          </div>
          <form className="stack" onSubmit={(e) => void handleAcceptTransfer(e, transfer.id)}>
            <label className="field">
              <span>Confirm your password to accept ownership *</span>
              <input
                type="password"
                autoComplete="current-password"
                value={acceptPassword}
                onChange={(e) => setAcceptPassword(e.target.value)}
                required
              />
            </label>
            <div className="actions">
              <button type="submit" className="button" disabled={busy || !acceptPassword}>
                <CheckCircle2 size={16} aria-hidden="true" /> Accept Ownership Transfer
              </button>
              <button
                type="button"
                className="button outline"
                disabled={busy}
                onClick={() => void handleDeclineTransfer(transfer.id)}
              >
                <XCircle size={16} aria-hidden="true" /> Decline
              </button>
            </div>
          </form>
        </section>
      )}

      {!isOwner ? (
        <section className="panel">
          <h2>Team Management</h2>
          <p className="muted">
            Only the Portal Owner can invite administrators, assign roles, or initiate ownership transfers.
          </p>
        </section>
      ) : (
        <>
          {/* Invite Administrator by Secure Link */}
          <section className="panel stack">
            <div className="admin-section-title-row">
              <Mail size={20} aria-hidden="true" />
              <div>
                <span className="eyebrow">No Plaintext Passwords</span>
                <h2 style={{ margin: 0 }}>Invite New Administrator</h2>
              </div>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              Send a secure 48-hour setup link so the invited administrator can choose their own strong password.
            </p>
            <form className="admin-form-grid" onSubmit={handleInvite}>
              <label className="field">
                <span>Full Name *</span>
                <input
                  type="text"
                  placeholder="e.g. Grace Okafor"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Administrator Email *</span>
                <input
                  type="email"
                  placeholder="finance@cossyteens.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span>Role *</span>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as Exclude<AdminRole, "owner">)}
                >
                  {NON_OWNER_ROLES.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="admin-form-submit-row">
                <button type="submit" className="button" disabled={busy}>
                  <UserPlus size={16} aria-hidden="true" /> Send Invitation
                </button>
                <button
                  type="button"
                  className="button outline small"
                  onClick={() => setShowDirectCreate((v) => !v)}
                >
                  {showDirectCreate ? "Hide Direct Create" : "Or Create Account Directly"}
                </button>
              </div>
            </form>

            {createdInviteUrl && (
              <div className="notice success">
                <CheckCircle2 size={18} aria-hidden="true" />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong>Secure one-time setup link created</strong>
                  <p className="mono" style={{ fontSize: "0.78rem", wordBreak: "break-all", margin: "6px 0" }}>
                    {createdInviteUrl}
                  </p>
                  <button
                    type="button"
                    className="button outline small"
                    onClick={() => {
                      void navigator.clipboard.writeText(createdInviteUrl);
                      toast("Setup link copied.");
                    }}
                  >
                    <Copy size={14} aria-hidden="true" /> Copy Setup Link
                  </button>
                </div>
              </div>
            )}

            {showDirectCreate && (
              <form className="admin-sub-panel stack" onSubmit={handleDirectCreate}>
                <h3 style={{ margin: 0 }}>Create Administrator Account</h3>
                <div className="admin-form-grid">
                  <label className="field">
                    <span>Full Name *</span>
                    <input
                      type="text"
                      value={createName}
                      onChange={(e) => setCreateName(e.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Email *</span>
                    <input
                      type="email"
                      value={createEmail}
                      onChange={(e) => setCreateEmail(e.target.value)}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Role *</span>
                    <select
                      value={createRole}
                      onChange={(e) => setCreateRole(e.target.value as Exclude<AdminRole, "owner">)}
                    >
                      {NON_OWNER_ROLES.map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Initial Password (12+ chars) *</span>
                    <input
                      type="password"
                      value={createPassword}
                      onChange={(e) => setCreatePassword(e.target.value)}
                      minLength={12}
                      required
                    />
                  </label>
                </div>
                <button type="submit" className="button small" disabled={busy}>
                  Create Account
                </button>
              </form>
            )}
          </section>

          {/* Pending Invitations */}
          {invitations.filter((i) => i.status === "pending").length > 0 && (
            <section className="panel stack">
              <h2 style={{ margin: 0 }}>Pending Invitations</h2>
              <div className="admin-team-card-list">
                {invitations
                  .filter((i) => i.status === "pending")
                  .map((inv) => (
                    <div key={inv.id} className="admin-team-card">
                      <div>
                        <strong>{inv.name || inv.email}</strong>
                        <p className="muted" style={{ margin: "2px 0" }}>
                          {inv.email} · {ROLE_LABELS[inv.role] || inv.role}
                        </p>
                        <small className="muted">
                          Expires {new Date(inv.expiresAt).toLocaleString("en-GB")}
                        </small>
                      </div>
                      <button
                        type="button"
                        className="button outline small danger-outline"
                        disabled={busy}
                        onClick={() => void handleRevokeInvite(inv.id)}
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
              </div>
            </section>
          )}

          {/* Active & Suspended Administrators */}
          <section className="panel stack">
            <div className="admin-section-title-row">
              <Users size={20} aria-hidden="true" />
              <div>
                <span className="eyebrow">Role-Based Access Control</span>
                <h2 style={{ margin: 0 }}>Administrators ({staff.length})</h2>
              </div>
            </div>

            <label className="field" style={{ maxWidth: "360px" }}>
              <span>Confirm your password (required if session is older than 15 min)</span>
              <input
                type="password"
                autoComplete="current-password"
                placeholder="Optional unless prompted"
                value={sensitivePassword}
                onChange={(e) => setSensitivePassword(e.target.value)}
              />
            </label>

            <div className="admin-team-card-list">
              {staff.map((m) => {
                const isSelf = m.id === admin?.id;
                return (
                  <article key={m.id} className="admin-team-card-full" data-testid={`staff-card-${m.id}`}>
                    <div className="admin-payment-card-top">
                      <div>
                        <strong>
                          {m.name} {isSelf ? "(You)" : ""}
                        </strong>
                        <p className="muted" style={{ margin: "2px 0", wordBreak: "break-all" }}>
                          {m.email}
                        </p>
                      </div>
                      <div className="admin-chip-row">
                        <span className="role-pill">
                          <Shield size={12} aria-hidden="true" /> {ROLE_LABELS[m.role] || m.role}
                        </span>
                        <span className={`admin-status-chip ${m.status === "active" ? "verified" : "rejected"}`}>
                          {m.status}
                        </span>
                      </div>
                    </div>

                    <div className="admin-team-meta">
                      <span>2FA: {m.mfaEnabled ? "Enabled" : "Optional (Off)"}</span>
                      <span>Active sessions: {m.activeSessionsCount}</span>
                    </div>

                    {!isSelf && m.role !== "owner" && (
                      <div className="admin-team-controls">
                        <select
                          aria-label={`Role for ${m.email}`}
                          value={m.role}
                          disabled={busy}
                          onChange={(e) =>
                            void handleUpdateStaff(
                              m.id,
                              { role: e.target.value },
                              `Updated ${m.email} role to ${ROLE_LABELS[e.target.value] || e.target.value}.`,
                            )
                          }
                        >
                          {NON_OWNER_ROLES.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="button outline small"
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateStaff(
                              m.id,
                              {
                                status: m.status === "active" ? "suspended" : "active",
                                suspendedReason:
                                  m.status === "active" ? "Suspended by portal owner" : "",
                              },
                              m.status === "active"
                                ? `Suspended ${m.email}.`
                                : `Reactivated ${m.email}.`,
                            )
                          }
                        >
                          {m.status === "active" ? "Suspend" : "Reactivate"}
                        </button>
                        {m.activeSessionsCount > 0 && (
                          <button
                            type="button"
                            className="button outline small"
                            disabled={busy}
                            onClick={() => void handleRevokeSessions(m)}
                          >
                            <LogOut size={14} aria-hidden="true" /> Revoke Sessions
                          </button>
                        )}
                        <button
                          type="button"
                          className="button outline small danger-outline"
                          disabled={busy}
                          onClick={() => void handleRemoveAdmin(m)}
                        >
                          <Trash2 size={14} aria-hidden="true" /> Remove
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </section>

          {/* Phase 5: Ownership Transfer Section */}
          <section className="panel stack" data-testid="ownership-transfer-section">
            <div className="admin-section-title-row">
              <ArrowRightLeft size={20} aria-hidden="true" />
              <div>
                <span className="eyebrow">Governance & Continuity</span>
                <h2 style={{ margin: 0 }}>Transfer Portal Ownership</h2>
              </div>
            </div>

            {transfer ? (
              <div className="notice">
                <AlertTriangle size={18} aria-hidden="true" />
                <div className="stack" style={{ flex: 1 }}>
                  <strong>
                    Pending Ownership Transfer to {transfer.toAdminName} ({transfer.toAdminEmail})
                  </strong>
                  <p style={{ margin: 0 }}>
                    Once accepted, you will become{" "}
                    <strong>{ROLE_LABELS[transfer.previousOwnerNewRole] || transfer.previousOwnerNewRole}</strong>.
                    Expires {new Date(transfer.expiresAt).toLocaleString("en-GB")}.
                  </p>
                  <div>
                    <button
                      type="button"
                      className="button outline small danger-outline"
                      disabled={busy}
                      onClick={() => void handleCancelTransfer(transfer.id)}
                    >
                      Cancel Transfer Request
                    </button>
                  </div>
                </div>
              </div>
            ) : eligibleRecipients.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                Invite or activate at least one other administrator before initiating an ownership transfer.
              </p>
            ) : (
              <form className="stack" onSubmit={handleInitiateTransfer}>
                <div className="notice">
                  <AlertTriangle size={18} aria-hidden="true" />
                  <div>
                    <strong>What happens during ownership transfer:</strong>
                    <ul style={{ margin: "6px 0 0", paddingLeft: "18px" }}>
                      <li>The selected administrator must sign in and explicitly accept the transfer.</li>
                      <li>Ownership transfers atomically only after acceptance — the platform is never left without an active owner.</li>
                      <li>Your account will move to the non-owner role you choose below, and your owner sessions will be invalidated.</li>
                    </ul>
                  </div>
                </div>

                <div className="admin-form-grid">
                  <label className="field">
                    <span>New Owner (Active Administrator) *</span>
                    <select
                      value={targetAdminId}
                      onChange={(e) => setTargetAdminId(e.target.value)}
                      required
                    >
                      <option value="">Select administrator...</option>
                      {eligibleRecipients.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.email}) — {ROLE_LABELS[m.role] || m.role}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Your New Role After Transfer *</span>
                    <select
                      value={prevOwnerNewRole}
                      onChange={(e) =>
                        setPrevOwnerNewRole(e.target.value as Exclude<AdminRole, "owner">)
                      }
                    >
                      {NON_OWNER_ROLES.map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Confirm Your Current Password *</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      placeholder="Required to initiate transfer"
                      value={ownerConfirmPassword}
                      onChange={(e) => setOwnerConfirmPassword(e.target.value)}
                      required
                    />
                  </label>
                </div>

                <div>
                  <button
                    type="submit"
                    className="button"
                    disabled={busy || !targetAdminId || !ownerConfirmPassword}
                  >
                    <KeyRound size={16} aria-hidden="true" /> Send Ownership Transfer Invitation
                  </button>
                </div>
              </form>
            )}
          </section>
        </>
      )}
    </div>
  );
}
