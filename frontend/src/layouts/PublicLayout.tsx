import { WhatsAppSupport } from "../components/WhatsAppSupport";
import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  ArrowUpRight,
  Bell,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Sun,
  X,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { useTheme } from "../context/ThemeContext";
import { Brand } from "../components/Common";
import {
  useIsCompactViewport,
  useIsStandalonePwa,
} from "../hooks/useViewport";
import { api } from "../api";
import { unsubscribeCurrentBrowserPush } from "../utils/pwa";

export function Header({ minimal = false }: { minimal?: boolean }) {
  const { user, unreadNotificationsCount, refresh, toast } = useApp();
  const { preference, resolvedTheme, cyclePreference } = useTheme();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location]);

  const ThemeIcon =
    preference === "system" ? Monitor : preference === "dark" ? Moon : Sun;
  const themeButtonLabel =
    preference === "system"
      ? `Theme: System (${resolvedTheme}). Activate to switch.`
      : `Theme: ${preference}. Activate to switch.`;

  const handleSignOut = async () => {
    setOpen(false);
    try {
      const pushEndpoint = await unsubscribeCurrentBrowserPush();
      await api("/auth/logout", pushEndpoint ? { pushEndpoint } : {});
      await refresh();
      navigate("/");
    } catch (error) {
      toast((error as Error).message);
    }
  };

  return (
    <header className="header public-header">
      <div className="container header-inner">
        <Brand />
        <nav
          className={open ? "public-nav open" : "public-nav"}
          aria-label="Primary"
        >
          <NavLink to="/about">The devotional</NavLink>
          {!minimal && <NavLink to="/about-author">The author</NavLink>}
          {!minimal && <NavLink to="/library">Library</NavLink>}
          {!minimal && <NavLink to="/pricing">Get access</NavLink>}
          {minimal && <NavLink to="/sample">Sample</NavLink>}
          <NavLink to="/bookstore">Printed Book</NavLink>
          {!minimal && <NavLink to="/install">Install App</NavLink>}
          <NavLink to="/contact">Contact</NavLink>
          <div className="mobile-nav-legal">
            <NavLink to="/privacy">Privacy policy</NavLink>
            <NavLink to="/terms">Terms of use</NavLink>
          </div>
          <div className="public-nav-mobile-actions">
            {!user ? (
              <>
                {!minimal && (
                  <NavLink className="button outline small" to="/register">
                    Register
                  </NavLink>
                )}
                <Link className="button small" to="/login">
                  Sign in <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
              </>
            ) : (
              <>
                <Link className="button small" to="/dashboard">
                  My journey <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  className="button outline small"
                  onClick={handleSignOut}
                >
                  <LogOut size={16} aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </>
            )}
          </div>
        </nav>

        <div className="header-quick-actions">
          <button
            type="button"
            className="icon-button theme-quick-btn"
            aria-label={themeButtonLabel}
            onClick={cyclePreference}
          >
            <ThemeIcon size={18} aria-hidden="true" />
            <span className="sr-only">
              {preference === "system"
                ? `System theme (${resolvedTheme})`
                : `${preference} theme`}
            </span>
          </button>

          {user ? (
            <>
              <Link
                to="/notifications"
                className="icon-button notif-bell-link"
                aria-label={
                  unreadNotificationsCount > 0
                    ? `Notifications (${unreadNotificationsCount} unread)`
                    : "Notifications"
                }
              >
                <Bell size={18} aria-hidden="true" />
                {unreadNotificationsCount > 0 && (
                  <span className="notif-badge" aria-hidden="true">
                    {unreadNotificationsCount > 99
                      ? "99+"
                      : unreadNotificationsCount}
                  </span>
                )}
              </Link>
              <div className="header-desktop-auth">
                <Link className="button small" to="/dashboard">
                  My journey
                  <ArrowUpRight size={15} aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  className="button outline small header-signout-btn"
                  onClick={handleSignOut}
                >
                  <LogOut size={15} aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </div>
            </>
          ) : (
            <div className="header-desktop-auth">
              {!minimal && (
                <NavLink className="header-register-link" to="/register">
                  Register
                </NavLink>
              )}
              <Link className="button small" to="/login">
                Sign in <ArrowUpRight size={15} aria-hidden="true" />
              </Link>
            </div>
          )}

          <button
            type="button"
            className="icon-button menu-toggle"
            aria-label="Toggle site menu"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
          </button>
        </div>
      </div>
    </header>
  );
}

export function Footer({ minimal = false }: { minimal?: boolean }) {
  const { config } = useApp();
  if (minimal) {
    return (
      <footer className="marketing-footer marketing-footer-minimal">
        <div className="container footer-inner">
          <div className="footer-brand-block">
            <Brand />
          </div>

          <nav className="footer-nav-col" aria-label="Footer">
            <div className="footer-links">
              <Link to="/about">About</Link>
              <Link to="/about-author">Author</Link>
              <Link to="/bookstore">Printed Book</Link>
              <Link to="/install">Install App</Link>
              <Link to="/contact">Contact</Link>
              <Link to="/privacy">Privacy</Link>
              <Link to="/terms">Terms</Link>
            </div>
          </nav>

          <div className="footer-contact-block">
            <WhatsAppSupport />
            <p className="footer-copyright">
              © 2027 {config.settings.organizationName}
            </p>
            <p className="footer-contact-meta">
              <span>
                {config.settings.contactEmail} · {config.settings.contactAddress}
              </span>
            </p>
          </div>
        </div>
      </footer>
    );
  }
  return (
    <footer className="marketing-footer">
      <div className="container footer-inner">
        <div className="footer-brand-block">
          <Brand />
          <p className="footer-brand-statement">
            <strong>{config.settings.brandStatement}</strong>
          </p>
          <p className="footer-tagline">{config.settings.siteTagline}</p>
        </div>

        <nav className="footer-nav-col" aria-label="Footer">
          <span className="footer-col-title">Explore</span>
          <div className="footer-links">
            <Link to="/about">About the devotional</Link>
            <Link to="/about-author">About the author</Link>
            <Link to="/themes">2027 themes</Link>
            <Link to="/digital-edition">Online access · ₦3,500</Link>
            <Link to="/bookstore">Printed Book · ₦5,000</Link>
            <Link to="/install">Install the app</Link>
            <Link to="/contact">Contact</Link>
            <Link to="/privacy">Privacy policy</Link>
            <Link to="/terms">Terms of use</Link>
          </div>
        </nav>

        <div className="footer-contact-block">
          <span className="footer-col-title">Cossy Teens Consult</span>
          <WhatsAppSupport />
          <p className="footer-copyright">
            © 2027 {config.settings.organizationName} ·{" "}
            {config.settings.authorName}
          </p>
          <p className="footer-contact-meta">
            <span>{config.settings.contactEmail}</span>
            <span>
              {config.settings.contactPhone}
              {config.settings.contactSecondaryPhone
                ? ` · ${config.settings.contactSecondaryPhone}`
                : ""}
            </span>
            <span>
              {config.settings.contactAddress} ·{" "}
              {config.settings.contactWebsite}
            </span>
          </p>
        </div>
      </div>
    </footer>
  );
}

export function PublicLayout({
  children,
  minimal = false,
}: {
  children: ReactNode;
  minimal?: boolean;
}) {
  const isStandalone = useIsStandalonePwa();
  const isCompact = useIsCompactViewport();
  const showFooter = !isStandalone && !isCompact;

  return (
    <div className="app-shell public-shell">
      <a href="#main" className="skip-link">
        Skip to main content
      </a>
      <Header minimal={minimal} />
      <main id="main" className="app-main" tabIndex={-1}>
        {children}
      </main>
      {showFooter && <Footer minimal={minimal} />}
    </div>
  );
}
