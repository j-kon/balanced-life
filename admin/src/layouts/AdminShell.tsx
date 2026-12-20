import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Bell,
  BookOpen,
  Building2,
  CheckCheck,
  ChevronRight,
  CreditCard,
  Download,
  Home,
  Landmark,
  Layers,
  LogOut,
  Mail,
  Monitor,
  Moon,
  MoreHorizontal,
  Package,
  Settings,
  Shield,
  Sun,
  UserCog,
  Users,
  X,
} from "lucide-react";
import { api } from "../api";
import { AdminBrand } from "../components/Common";
import { useAdminAuth } from "../context/AdminAuthContext";
import { useTheme } from "../context/ThemeContext";
import { useAdminPwa } from "../components/AdminPwaManager";
import { sanitizeAdminReturnPath } from "../utils/adminPwa";
import type { AdminPermission } from "../types";
import type { AdminSectionId } from "../pages/AdminTypes";

type AdminBellNotificationItem = {
  id: number;
  category: string;
  title: string;
  body: string;
  actionUrl: string;
  entityType: string;
  entityId: string;
  readAt: string | null;
  createdAt: string;
};

export type AdminNavRoute = {
  id: AdminSectionId;
  path: string;
  label: string;
  shortLabel?: string;
  icon: typeof Layers;
  requiredPermission?: AdminPermission;
};

export const ADMIN_NAV_ROUTES: AdminNavRoute[] = [
  {
    id: "Overview",
    path: "/dashboard",
    label: "Executive Overview",
    shortLabel: "Home",
    icon: Layers,
    requiredPermission: "overview.read",
  },
  {
    id: "Payments",
    path: "/payments",
    label: "Payments",
    shortLabel: "Payments",
    icon: CreditCard,
    requiredPermission: "payments.read",
  },
  {
    id: "Readers",
    path: "/readers",
    label: "Readers",
    shortLabel: "Readers",
    icon: Users,
    requiredPermission: "readers.read",
  },
  {
    id: "Printed Orders",
    path: "/printed-orders",
    label: "Printed Orders",
    shortLabel: "Orders",
    icon: Package,
    requiredPermission: "printed_orders.read",
  },
  {
    id: "Online Access",
    path: "/online-access",
    label: "Online Access",
    icon: BookOpen,
    requiredPermission: "digital_orders.read",
  },
  {
    id: "Devotionals",
    path: "/devotionals",
    label: "Devotionals",
    icon: BookOpen,
    requiredPermission: "devotionals.read",
  },
  {
    id: "Bulk Orders",
    path: "/bulk-orders",
    label: "Bulk Orders",
    icon: Building2,
    requiredPermission: "bulk_orders.read",
  },
  {
    id: "Payment Settings",
    path: "/payment-settings",
    label: "Payment Settings",
    icon: Landmark,
    requiredPermission: "payments.read",
  },
  {
    id: "Team Management",
    path: "/team",
    label: "Team Management",
    icon: UserCog,
  },
  {
    id: "Notifications",
    path: "/notifications",
    label: "Notifications",
    icon: Bell,
    requiredPermission: "notifications.read",
  },
  {
    id: "Email Management",
    path: "/email",
    label: "Email Management",
    icon: Mail,
    requiredPermission: "notifications.read",
  },
  {
    id: "Activity & Security",
    path: "/activity",
    label: "Activity & Security",
    icon: Activity,
  },
  {
    id: "Settings",
    path: "/settings",
    label: "Settings",
    icon: Settings,
    requiredPermission: "settings.read",
  },
];

export const SECTION_TO_PATH: Record<AdminSectionId, string> = {
  Overview: "/dashboard",
  "Online Access": "/online-access",
  "Printed Orders": "/printed-orders",
  Readers: "/readers",
  Devotionals: "/devotionals",
  "Bulk Orders": "/bulk-orders",
  Payments: "/payments",
  "Payment Settings": "/payment-settings",
  "Team Management": "/team",
  Notifications: "/notifications",
  "Email Management": "/email",
  "Activity & Security": "/activity",
  Settings: "/settings",
};

const PRIMARY_BOTTOM_PATHS = new Set([
  "/dashboard",
  "/payments",
  "/readers",
  "/printed-orders",
]);

export function AdminShell({
  organizationName,
  alertCount,
  pendingPaymentsCount = 0,
  children,
}: {
  organizationName?: string;
  alertCount: number;
  pendingPaymentsCount?: number;
  children: ReactNode;
}) {
  const { admin, hasPermission, logout } = useAdminAuth();
  const { preference, resolvedTheme, cyclePreference } = useTheme();
  const { isOnline, isStandalone, promptInstall, openInstallGuide } = useAdminPwa();
  const location = useLocation();
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  const [bellOpen, setBellOpen] = useState(false);
  const [bellItems, setBellItems] = useState<AdminBellNotificationItem[]>([]);
  const [bellUnread, setBellUnread] = useState(0);
  const [bellBusy, setBellBusy] = useState(false);
  const bellRef = useRef<HTMLDivElement | null>(null);

  const loadBellNotifications = useCallback(async () => {
    if (!admin) return;
    try {
      const res = await api<{
        unreadCount: number;
        items: AdminBellNotificationItem[];
      }>("/admin/me/notifications");
      setBellItems(res.items || []);
      setBellUnread(Number(res.unreadCount || 0));
    } catch {
      // Ignore transient network errors
    }
  }, [admin]);

  useEffect(() => {
    void loadBellNotifications();
    if (!isOnline) return;
    const timer = window.setInterval(() => {
      void loadBellNotifications();
    }, 30_000);
    const onPushReceived = () => {
      void loadBellNotifications();
    };
    window.addEventListener("bl-admin-push-received", onPushReceived);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("bl-admin-push-received", onPushReceived);
    };
  }, [loadBellNotifications, isOnline]);

  useEffect(() => {
    if (!bellOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBellOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (bellRef.current && !bellRef.current.contains(e.target as Node)) {
        setBellOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onClickOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onClickOutside);
    };
  }, [bellOpen]);

  const markBellItemReadAndOpen = async (item: AdminBellNotificationItem) => {
    setBellOpen(false);
    if (!item.readAt) {
      setBellItems((prev) =>
        prev.map((n) => (n.id === item.id ? { ...n, readAt: new Date().toISOString() } : n)),
      );
      setBellUnread((c) => Math.max(0, c - 1));
      api("/admin/me/notifications/read", { id: item.id }).catch(() => {});
    }
    navigate(sanitizeAdminReturnPath(item.actionUrl || "/payments"));
  };

  const markAllBellRead = async () => {
    if (bellUnread === 0) return;
    setBellBusy(true);
    try {
      await api("/admin/me/notifications/read", {});
      const nowIso = new Date().toISOString();
      setBellItems((prev) => prev.map((n) => ({ ...n, readAt: n.readAt || nowIso })));
      setBellUnread(0);
    } catch {
      // ignore
    } finally {
      setBellBusy(false);
    }
  };

  const visibleRoutes = ADMIN_NAV_ROUTES.filter(
    (r) => !r.requiredPermission || hasPermission(r.requiredPermission),
  );

  const moreRoutes = visibleRoutes.filter((r) => !PRIMARY_BOTTOM_PATHS.has(r.path));

  const activeRoute =
    ADMIN_NAV_ROUTES.find((r) => location.pathname === r.path) ||
    visibleRoutes[0];

  const ThemeIcon =
    preference === "system" ? Monitor : preference === "dark" ? Moon : Sun;

  const isInMore = moreRoutes.some((r) => location.pathname === r.path);

  const handleSignOut = async () => {
    setMoreOpen(false);
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="admin-app-shell">
      <header className="admin-header-bar">
        <div className="admin-header-inner">
          <AdminBrand to="/dashboard" />
          <div className="actions admin-header-actions">
            <span className="role-pill admin-desktop-role">
              <Shield size={13} aria-hidden="true" />
              {admin?.role.replace(/_/g, " ")}
            </span>
            <div className="admin-bell-wrap" ref={bellRef}>
              <button
                type="button"
                className="icon-button admin-bell-btn"
                data-testid="admin-notification-bell"
                aria-label={
                  bellUnread > 0
                    ? `Notifications (${bellUnread} unread)`
                    : "Notifications (no unread alerts)"
                }
                aria-expanded={bellOpen}
                aria-haspopup="dialog"
                onClick={() => {
                  setBellOpen((open) => {
                    const next = !open;
                    if (next) void loadBellNotifications();
                    return next;
                  });
                }}
              >
                <Bell size={17} aria-hidden="true" />
                {bellUnread > 0 && (
                  <span
                    className="admin-bell-badge"
                    data-testid="admin-notification-bell-badge"
                  >
                    {bellUnread > 99 ? "99+" : bellUnread}
                  </span>
                )}
              </button>

              {bellOpen && (
                <div
                  className="admin-bell-popover"
                  role="dialog"
                  aria-label="Admin notifications"
                  data-testid="admin-notification-popover"
                >
                  <div className="admin-bell-popover-head">
                    <strong>
                      Alerts {bellUnread > 0 ? `(${bellUnread} unread)` : ""}
                    </strong>
                    <div className="actions" style={{ gap: 6 }}>
                      {bellUnread > 0 && (
                        <button
                          type="button"
                          className="text-link"
                          style={{ fontSize: "0.78rem", display: "inline-flex", alignItems: "center", gap: 4 }}
                          disabled={bellBusy}
                          onClick={() => void markAllBellRead()}
                        >
                          <CheckCheck size={14} aria-hidden="true" /> Mark all read
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-button"
                        style={{ width: 28, height: 28 }}
                        aria-label="Close notifications"
                        onClick={() => setBellOpen(false)}
                      >
                        <X size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {bellItems.length === 0 ? (
                    <div className="admin-bell-empty">
                      No payment or security alerts yet.
                    </div>
                  ) : (
                    <div className="admin-bell-list">
                      {bellItems.slice(0, 12).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={`admin-bell-item${item.readAt ? "" : " unread"}`}
                          onClick={() => void markBellItemReadAndOpen(item)}
                        >
                          <div className="admin-bell-item-top">
                            <strong>{item.title}</strong>
                            {!item.readAt && (
                              <span className="admin-bell-dot" aria-label="Unread" />
                            )}
                          </div>
                          <p>{item.body}</p>
                          <small className="muted">
                            {new Date(item.createdAt).toLocaleString("en-GB", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </small>
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="admin-bell-popover-foot">
                    <button
                      type="button"
                      className="text-link"
                      style={{ fontSize: "0.8rem" }}
                      onClick={() => {
                        setBellOpen(false);
                        navigate("/activity#push-alerts");
                      }}
                    >
                      Push Alert &amp; Device Settings
                    </button>
                    {hasPermission("payments.read") && (
                      <button
                        type="button"
                        className="text-link"
                        style={{ fontSize: "0.8rem" }}
                        onClick={() => {
                          setBellOpen(false);
                          navigate("/payments");
                        }}
                      >
                        Open Payments
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label={`Theme: ${preference} (${resolvedTheme}). Switch theme.`}
              onClick={cyclePreference}
            >
              <ThemeIcon size={17} aria-hidden="true" />
            </button>
            {!isStandalone && (
              <button
                type="button"
                className="icon-button admin-install-header-btn"
                aria-label="Install Admin App"
                title="Install Admin App"
                onClick={() => void promptInstall()}
              >
                <Download size={17} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="button outline small admin-desktop-signout"
              onClick={() => void handleSignOut()}
            >
              <LogOut size={15} aria-hidden="true" /> Sign out
            </button>
          </div>
        </div>
      </header>

      <div className="admin-layout admin-standalone">
        <aside className="admin-sidebar" aria-label="Administration navigation">
          <div className="admin-sidebar-header">
            <Shield size={24} strokeWidth={1.6} aria-hidden="true" />
            <div>
              <strong>Operations Desk</strong>
              <small>
                {organizationName || "Cossy Teens Consult Enterprises"}
              </small>
            </div>
          </div>

          <nav className="admin-sidebar-nav">
            {visibleRoutes.map((item) => {
              const Icon = item.icon;
              const isAlertTab = item.id === "Notifications";
              const isPaymentsTab = item.id === "Payments";
              return (
                <NavLink
                  key={item.path}
                  to={item.path}
                  className={({ isActive }) =>
                    "admin-sidebar-item " + (isActive ? "active" : "")
                  }
                >
                  <Icon size={18} aria-hidden="true" />
                  <span>{item.label}</span>
                  {isPaymentsTab && pendingPaymentsCount > 0 && (
                    <span className="pill alert-pill">{pendingPaymentsCount}</span>
                  )}
                  {isAlertTab && alertCount > 0 && (
                    <span className="pill alert-pill">{alertCount}</span>
                  )}
                </NavLink>
              );
            })}
          </nav>

          <div className="admin-sidebar-footer">
            <div className="admin-user-badge">
              <span className="avatar-dot" />
              <div style={{ minWidth: 0 }}>
                <strong>{admin?.name || "Administrator"}</strong>
                <small>{admin?.email}</small>
              </div>
            </div>
          </div>
        </aside>

        <main className="admin-main">
          <div className="admin-topbar">
            <div className="admin-breadcrumbs">
              <span>Administration</span>
              <ChevronRight size={14} aria-hidden="true" />
              <strong>{activeRoute?.label || "Dashboard"}</strong>
            </div>
            <span className="muted" style={{ fontSize: "0.8rem" }}>
              {admin?.mfaEnabled ? "2FA enabled · " : ""}Isolated admin session
            </span>
          </div>

          <div className="page-heading admin-page-heading">
            <div>
              <span className="eyebrow">
                {organizationName || "Cossy Teens Consult Enterprises"}
              </span>
              <h1>{activeRoute?.label || "Administration Dashboard"}</h1>
            </div>
          </div>

          {children}
        </main>
      </div>

      {/* Phase 6: Mobile Bottom Navigation (Home, Payments, Readers, Orders, More) */}
      <nav
        className="admin-mobile-bottom"
        aria-label="Mobile admin navigation"
        data-testid="admin-mobile-bottom-nav"
      >
        <button
          type="button"
          className={`admin-bottom-item${location.pathname === "/dashboard" ? " active" : ""}`}
          onClick={() => {
            setMoreOpen(false);
            navigate("/dashboard");
          }}
        >
          <Home size={20} aria-hidden="true" />
          <span>Home</span>
        </button>

        {hasPermission("payments.read") && (
          <button
            type="button"
            className={`admin-bottom-item${location.pathname === "/payments" ? " active" : ""}`}
            onClick={() => {
              setMoreOpen(false);
              navigate("/payments");
            }}
          >
            <span className="admin-bottom-icon-wrap">
              <CreditCard size={20} aria-hidden="true" />
              {pendingPaymentsCount > 0 && (
                <span className="admin-bottom-badge" aria-label={`${pendingPaymentsCount} pending`}>
                  {pendingPaymentsCount > 99 ? "99+" : pendingPaymentsCount}
                </span>
              )}
            </span>
            <span>Payments</span>
          </button>
        )}

        {hasPermission("readers.read") && (
          <button
            type="button"
            className={`admin-bottom-item${location.pathname === "/readers" ? " active" : ""}`}
            onClick={() => {
              setMoreOpen(false);
              navigate("/readers");
            }}
          >
            <Users size={20} aria-hidden="true" />
            <span>Readers</span>
          </button>
        )}

        {hasPermission("printed_orders.read") && (
          <button
            type="button"
            className={`admin-bottom-item${location.pathname === "/printed-orders" ? " active" : ""}`}
            onClick={() => {
              setMoreOpen(false);
              navigate("/printed-orders");
            }}
          >
            <Package size={20} aria-hidden="true" />
            <span>Orders</span>
          </button>
        )}

        <button
          type="button"
          className={`admin-bottom-item${moreOpen || isInMore ? " active" : ""}`}
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((v) => !v)}
        >
          <MoreHorizontal size={20} aria-hidden="true" />
          <span>More</span>
        </button>
      </nav>

      {/* Mobile "More" Drawer Sheet */}
      {moreOpen && (
        <div
          className="admin-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="More administration sections"
          onClick={() => setMoreOpen(false)}
        >
          <div className="admin-more-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-head">
              <div>
                <strong>{admin?.name || "Administrator"}</strong>
                <small className="muted" style={{ display: "block" }}>
                  {admin?.email} · {admin?.role.replace(/_/g, " ")}
                </small>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close more menu"
                onClick={() => setMoreOpen(false)}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>

            <div className="admin-more-grid">
              {moreRoutes.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={`admin-more-link${location.pathname === item.path ? " active" : ""}`}
                    onClick={() => {
                      setMoreOpen(false);
                      navigate(item.path);
                    }}
                  >
                    <Icon size={18} aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="admin-more-footer">
              {!isStandalone && (
                <button
                  type="button"
                  className="button outline small"
                  onClick={() => {
                    setMoreOpen(false);
                    openInstallGuide();
                  }}
                >
                  <Download size={15} aria-hidden="true" /> Install Admin App
                </button>
              )}
              <button
                type="button"
                className="button outline small"
                onClick={cyclePreference}
              >
                <ThemeIcon size={15} aria-hidden="true" /> Theme: {preference}
              </button>
              <button
                type="button"
                className="button outline small danger-outline"
                onClick={() => void handleSignOut()}
              >
                <LogOut size={15} aria-hidden="true" /> Sign Out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
