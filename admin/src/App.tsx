import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { CheckCircle2, X } from "lucide-react";
import { api, invalidatePendingApiRequests, setApiSessionScope } from "./api";
import {
  AdminAuthContext,
  useAdminAuth,
  type AdminAuthMeResponse,
} from "./context/AdminAuthContext";
import { ThemeProvider } from "./context/ThemeContext";
import { AdminPwaProvider } from "./components/AdminPwaManager";
import {
  playAdminAlertFeedback,
  sanitizeAdminReturnPath,
  unsubscribeCurrentAdminBrowserPush,
} from "./utils/adminPwa";
import { Empty, ErrorBox, Loading } from "./components/Common";
import { useData } from "./hooks/useData";
import { AdminShell, SECTION_TO_PATH } from "./layouts/AdminShell";
import {
  AdminAcceptInvitePage,
  AdminForgotPasswordPage,
  AdminLoginPage,
  AdminMfaChallengePage,
  AdminMfaEnrollPage,
  AdminResetPasswordPage,
} from "./pages/AdminAuthPages";
import type { AdminOverviewData, AdminSectionId } from "./pages/AdminTypes";
import type { AdminPermission } from "./types";
import { DashboardOverview } from "./pages/DashboardOverview";
import { DigitalOrdersPage } from "./pages/DigitalOrdersPage";
import { PrintedOrdersPage } from "./pages/PrintedOrdersPage";
import { ReadersPage } from "./pages/ReadersPage";
import { DevotionalsPage } from "./pages/DevotionalsPage";
import { BulkOrdersPage } from "./pages/BulkOrdersPage";
import { PaymentsPage } from "./pages/PaymentsPage";
import { PaymentSettingsPage } from "./pages/PaymentSettingsPage";
import { TeamManagementPage } from "./pages/TeamManagementPage";
import { NotificationsPage } from "./pages/NotificationsPage";
import { EmailManagementPage } from "./pages/EmailManagementPage";
import { SettingsPage } from "./pages/SettingsPage";
import { ActivitySecurityPage } from "./pages/ActivitySecurityPage";

function AdminWorkspace({ section }: { section: AdminSectionId }) {
  const { hasPermission, toast } = useAdminAuth();
  const navigate = useNavigate();
  const { data, error, reload } = useData<AdminOverviewData>("/admin/overview");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState("");

  useEffect(() => {
    const onPushReceived = () => {
      reload();
    };
    window.addEventListener("bl-admin-push-received", onPushReceived);
    return () => {
      window.removeEventListener("bl-admin-push-received", onPushReceived);
    };
  }, [reload]);

  async function save(
    path: string,
    body: unknown,
    method = "PATCH",
    customToast = "Changes saved.",
  ): Promise<boolean> {
    setBusy(true);
    setFormError("");
    try {
      await api(path, body, method);
      reload();
      toast(customToast);
      return true;
    } catch (e) {
      setFormError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const onNavigate = (target: AdminSectionId) => {
    setFormError("");
    navigate(SECTION_TO_PATH[target] || "/dashboard");
  };

  const alertCount =
    data?.operationalAlerts?.length ??
    data?.metrics?.activeAlertsCount ??
    0;

  const pendingPaymentsCount =
    data?.metrics?.paymentsAwaitingVerification ??
    data?.pendingPayments?.length ??
    0;

  return (
    <AdminShell
      organizationName={data?.settings?.organizationName}
      alertCount={alertCount}
      pendingPaymentsCount={pendingPaymentsCount}
    >
      {section === "Activity & Security" ? (
        <ActivitySecurityPage />
      ) : section === "Team Management" ? (
        <TeamManagementPage />
      ) : (
        <>
          <ErrorBox message={error || formError} />
          {!data && !error ? (
            <Loading />
          ) : (
            data && (
              <>
                {section === "Overview" && (
                  <DashboardOverview
                    data={data}
                    onNavigate={onNavigate}
                    onRefresh={reload}
                  />
                )}
                {section === "Online Access" &&
                  (hasPermission("digital_orders.read") ? (
                    <DigitalOrdersPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Printed Orders" &&
                  (hasPermission("printed_orders.read") ? (
                    <PrintedOrdersPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Readers" &&
                  (hasPermission("readers.read") ? (
                    <ReadersPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Devotionals" &&
                  (hasPermission("devotionals.read") ? (
                    <DevotionalsPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Bulk Orders" &&
                  (hasPermission("bulk_orders.read") ? (
                    <BulkOrdersPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Payments" &&
                  (hasPermission("payments.read") ? (
                    <PaymentsPage
                      data={data}
                      busy={busy}
                      formError={formError}
                      setFormError={setFormError}
                      save={save}
                      onRefresh={reload}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Payment Settings" &&
                  (hasPermission("payments.read") || hasPermission("settings.read") ? (
                    <PaymentSettingsPage onRefreshOverview={reload} />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Notifications" &&
                  (hasPermission("notifications.read") ? (
                    <NotificationsPage
                      data={data}
                      busy={busy}
                      save={save}
                      reload={reload}
                      onNavigate={onNavigate}
                    />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Email Management" &&
                  (hasPermission("notifications.read") ? (
                    <EmailManagementPage setMessage={(msg) => toast(msg)} />
                  ) : (
                    <PermissionDenied />
                  ))}
                {section === "Settings" &&
                  (hasPermission("settings.read") ? (
                    <SettingsPage data={data} busy={busy} save={save} />
                  ) : (
                    <PermissionDenied />
                  ))}
              </>
            )
          )}
        </>
      )}
    </AdminShell>
  );
}

function PermissionDenied() {
  return (
    <Empty title="Access restricted">
      Your administrator role does not include permission for this operational
      section. Contact the portal owner if access is required.
    </Empty>
  );
}

function isAdminSessionReady(admin: AdminAuthMeResponse["admin"]): boolean {
  return Boolean(admin && (!admin.mfaEnabled || admin.mfaVerified));
}

function RequireVerifiedAdmin({
  children,
}: {
  children: ReactNode;
}) {
  const { admin, mfaChallengeRequired } = useAdminAuth();
  const location = useLocation();
  const currentTarget = sanitizeAdminReturnPath(
    `${location.pathname}${location.search || ""}`,
  );
  const nextQuery =
    currentTarget && currentTarget !== "/dashboard"
      ? `?next=${encodeURIComponent(currentTarget)}`
      : "";
  if (!admin) return <Navigate to={`/login${nextQuery}`} replace />;
  if (mfaChallengeRequired || (admin.mfaEnabled && !admin.mfaVerified)) {
    return <Navigate to={`/mfa-verify${nextQuery}`} replace />;
  }
  return <>{children}</>;
}

function RequirePendingAdmin({
  mode,
  children,
}: {
  mode: "enroll" | "verify";
  children: ReactNode;
}) {
  const { admin, mfaChallengeRequired } = useAdminAuth();
  if (!admin) return <Navigate to="/login" replace />;
  if (mode === "verify") {
    if (!admin.mfaEnabled || (!mfaChallengeRequired && admin.mfaVerified)) {
      return <Navigate to="/dashboard" replace />;
    }
    return <>{children}</>;
  }
  // mode === "enroll": optional 2FA setup for signed-in admins (block if awaiting existing MFA challenge)
  if (admin.mfaEnabled && !admin.mfaVerified) {
    return <Navigate to="/mfa-verify" replace />;
  }
  return <>{children}</>;
}

function RootRedirect() {
  const { admin, mfaChallengeRequired } = useAdminAuth();
  if (!admin) return <Navigate to="/login" replace />;
  if (mfaChallengeRequired || (admin.mfaEnabled && !admin.mfaVerified)) {
    return <Navigate to="/mfa-verify" replace />;
  }
  return <Navigate to="/dashboard" replace />;
}

function LoginRedirectIfAuthenticated() {
  const [searchParams] = useSearchParams();
  const nextPath = sanitizeAdminReturnPath(searchParams.get("next"));
  return <Navigate to={nextPath} replace />;
}

function AdminServiceWorkerBridge({
  sessionReady,
  toast,
}: {
  sessionReady: boolean;
  toast: (message: string) => void;
}) {
  const navigate = useNavigate();

  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as
        | {
            type?: string;
            actionUrl?: string;
            payload?: {
              title?: string;
              body?: string;
              actionUrl?: string;
              soundEnabled?: boolean;
              vibrationEnabled?: boolean;
            };
          }
        | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ADMIN_NOTIFICATION_NAVIGATE" && msg.actionUrl) {
        const target = sanitizeAdminReturnPath(msg.actionUrl);
        if (sessionReady) {
          navigate(target);
        } else {
          navigate(`/login?next=${encodeURIComponent(target)}`);
        }
      } else if (msg.type === "ADMIN_PUSH_RECEIVED") {
        playAdminAlertFeedback({
          soundEnabled: msg.payload?.soundEnabled,
          vibrationEnabled: msg.payload?.vibrationEnabled,
        });
        if (sessionReady && msg.payload?.title) {
          toast(msg.payload.title);
        }
        window.dispatchEvent(
          new CustomEvent("bl-admin-push-received", { detail: msg.payload || {} }),
        );
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [navigate, sessionReady, toast]);

  return null;
}

export default function App() {
  const [authState, setAuthState] = useState<AdminAuthMeResponse | null>(null);
  const [bootError, setBootError] = useState("");
  const [notice, setNotice] = useState("");

  const toast = (message: string) => {
    setNotice(message);
    window.setTimeout(
      () => setNotice((current) => (current === message ? "" : current)),
      3800,
    );
  };

  const refresh = useCallback(async () => {
    try {
      const me = await api<AdminAuthMeResponse>("/admin/auth/me");
      setApiSessionScope(me.admin ? `admin:${me.admin.id}` : "guest");
      setAuthState(me);
      setBootError("");
      return me;
    } catch (err) {
      setBootError((err as Error).message);
      return null;
    }
  }, []);

  const logout = useCallback(async () => {
    invalidatePendingApiRequests("guest");
    try {
      const pushEndpoint = await unsubscribeCurrentAdminBrowserPush();
      if (pushEndpoint) {
        await api("/admin/me/push-unsubscribe", { endpoint: pushEndpoint }).catch(() => {});
      }
      await api("/admin/auth/logout", {});
    } catch {
      // Clear local state regardless
    } finally {
      invalidatePendingApiRequests("guest");
      setAuthState((prev) => ({
        admin: null,
        mfaEnrollmentRequired: false,
        mfaChallengeRequired: false,
        unusedRecoveryCodesCount: 0,
        idleTimeoutMinutes: prev?.idleTimeoutMinutes || 30,
      }));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const admin = authState?.admin ?? null;
  const sessionReady = isAdminSessionReady(admin);
  const hasPermission = (permission: AdminPermission) =>
    Boolean(sessionReady && admin?.permissions.includes(permission));

  if (bootError) {
    return (
      <ThemeProvider>
        <div className="container section">
          <ErrorBox message={bootError} />
        </div>
      </ThemeProvider>
    );
  }

  if (!authState) {
    return (
      <ThemeProvider>
        <div className="container section">
          <Loading />
        </div>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider>
      <AdminPwaProvider>
        <AdminAuthContext.Provider
          value={{
            admin,
            mfaEnrollmentRequired: false,
            mfaChallengeRequired: authState.mfaChallengeRequired,
            unusedRecoveryCodesCount: authState.unusedRecoveryCodesCount,
            idleTimeoutMinutes: authState.idleTimeoutMinutes,
            refresh,
            logout,
            toast,
            hasPermission,
          }}
        >
          {notice && (
            <div className="toast" role="status">
              <CheckCircle2 size={18} aria-hidden="true" />
              <span>{notice}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setNotice("")}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          )}

          <AdminServiceWorkerBridge sessionReady={sessionReady} toast={toast} />

          <Routes>
            <Route path="/" element={<RootRedirect />} />
            <Route
              path="/login"
              element={
                sessionReady ? (
                  <LoginRedirectIfAuthenticated />
                ) : (
                  <AdminLoginPage />
                )
              }
            />
            <Route path="/accept-invite" element={<AdminAcceptInvitePage />} />
            <Route path="/forgot-password" element={<AdminForgotPasswordPage />} />
            <Route path="/reset-password" element={<AdminResetPasswordPage />} />
            <Route
              path="/mfa-setup"
              element={
                <RequirePendingAdmin mode="enroll">
                  <AdminMfaEnrollPage />
                </RequirePendingAdmin>
              }
            />
            <Route
              path="/mfa-verify"
              element={
                <RequirePendingAdmin mode="verify">
                  <AdminMfaChallengePage />
                </RequirePendingAdmin>
              }
            />

            <Route
              path="/dashboard"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Overview" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/online-access"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Online Access" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/printed-orders"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Printed Orders" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/readers"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Readers" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/devotionals"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Devotionals" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/bulk-orders"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Bulk Orders" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/payments"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Payments" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/payment-settings"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Payment Settings" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/team"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Team Management" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/notifications"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Notifications" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/email"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Email Management" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/activity"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Activity & Security" />
                </RequireVerifiedAdmin>
              }
            />
            <Route
              path="/settings"
              element={
                <RequireVerifiedAdmin>
                  <AdminWorkspace section="Settings" />
                </RequireVerifiedAdmin>
              }
            />

            <Route path="*" element={<RootRedirect />} />
          </Routes>
        </AdminAuthContext.Provider>
      </AdminPwaProvider>
    </ThemeProvider>
  );
}
