import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Download, RefreshCw, Smartphone, Wifi, WifiOff, X } from "lucide-react";
import { useApp } from "../context/AppContext";
import { detectPwaPlatform, isStandaloneDisplayMode } from "../utils/pwa";

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
  prompt(): Promise<void>;
}

const DISMISS_KEY = "bl_pwa_install_dismissed_at";
const DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_PATHS = ["/login", "/register", "/forgot-password", "/reset-password", "/unsubscribe"];

let deferredInstallEvent: BeforeInstallPromptEvent | null = null;
const installListeners = new Set<() => void>();

export function getDeferredInstallPrompt(): BeforeInstallPromptEvent | null {
  return deferredInstallEvent;
}

export function subscribeInstallPrompt(cb: () => void): () => void {
  installListeners.add(cb);
  return () => installListeners.delete(cb);
}

export async function triggerNativeInstallPrompt(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferredInstallEvent) return "unavailable";
  const evt = deferredInstallEvent;
  await evt.prompt();
  const choice = await evt.userChoice;
  if (choice.outcome === "accepted") {
    deferredInstallEvent = null;
    installListeners.forEach((fn) => fn());
  }
  return choice.outcome;
}

function wasRecentlyDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && Date.now() - ts < DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

function markDismissed() {
  try {
    window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
  } catch {
    // Ignore storage restrictions
  }
}

export function PwaManager() {
  const { user } = useApp();
  const { pathname } = useLocation();
  const [standalone, setStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const [canInstall, setCanInstall] = useState<boolean>(() => Boolean(deferredInstallEvent));
  const [dismissed, setDismissed] = useState<boolean>(() => wasRecentlyDismissed());
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [reconnectedBanner, setReconnectedBanner] = useState(false);

  // 1. Capture beforeinstallprompt & appinstalled
  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      deferredInstallEvent = e as BeforeInstallPromptEvent;
      setCanInstall(true);
      installListeners.forEach((fn) => fn());
    };
    const onInstalled = () => {
      deferredInstallEvent = null;
      setCanInstall(false);
      setStandalone(true);
      installListeners.forEach((fn) => fn());
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  // 2. Service worker registration & safe update detection
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;

    const onControllerChange = () => {
      // Only reload when replacing an existing controller (explicit app update).
      // First-time clients.claim() transitions controller from null -> active and
      // must never trigger a disruptive reload during initial navigation.
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    const registerSw = async () => {
      try {
        const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
        if (reg.waiting && navigator.serviceWorker.controller) {
          setWaitingWorker(reg.waiting);
        }
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              setWaitingWorker(installing);
            }
          });
        });
      } catch {
        // Ignore in unsupported contexts
      }
    };

    if (document.readyState === "complete") {
      void registerSw();
    } else {
      window.addEventListener("load", registerSw, { once: true });
    }

    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  // 3. Offline / Reconnected detection
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onOffline = () => {
      setIsOffline(true);
      setReconnectedBanner(false);
    };
    const onOnline = () => {
      setIsOffline(false);
      setReconnectedBanner(true);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setReconnectedBanner(false), 4000);
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      if (timer) clearTimeout(timer);
    };
  }, []);

  const platform = detectPwaPlatform();
  const isAuthPage = AUTH_PATHS.some((p) => pathname.startsWith(p));
  const awaitingOnboarding = Boolean(user && !user.onboardingCompletedAt);
  const showInstallBanner =
    !standalone &&
    !dismissed &&
    !awaitingOnboarding &&
    !isAuthPage &&
    pathname !== "/install" &&
    (canInstall || platform === "ios");

  return (
    <>
      {isOffline && (
        <div className="pwa-status-strip offline" role="status" aria-live="polite">
          <WifiOff size={15} />
          <span>You are offline. Public pages remain available; reconnect to sync readings &amp; journals.</span>
        </div>
      )}
      {!isOffline && reconnectedBanner && (
        <div className="pwa-status-strip online" role="status" aria-live="polite">
          <Wifi size={15} />
          <span>Connection restored.</span>
        </div>
      )}

      {waitingWorker && (
        <div className="pwa-floating-banner" role="status" aria-live="polite">
          <div className="pwa-floating-copy">
            <strong>New version ready</strong>
            <span>Refresh to load the latest Balanced Life improvements.</span>
          </div>
          <div className="pwa-floating-actions">
            <button
              type="button"
              className="button small"
              onClick={() => waitingWorker.postMessage({ type: "SKIP_WAITING" })}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
        </div>
      )}

      {!waitingWorker && showInstallBanner && (
        <div className="pwa-floating-banner" role="region" aria-label="Install app">
          <div className="pwa-floating-copy">
            <strong>
              <Smartphone size={14} /> Install The Balanced Life App
            </strong>
            <span>
              {canInstall
                ? "Add to your home screen for one-tap daily reading and reminder alerts."
                : "On iPhone/iPad Safari, tap Share → Add to Home Screen for app mode and push reminders."}
            </span>
          </div>
          <div className="pwa-floating-actions">
            {canInstall ? (
              <button
                type="button"
                className="button small"
                onClick={async () => {
                  const outcome = await triggerNativeInstallPrompt();
                  if (outcome === "dismissed") {
                    markDismissed();
                    setDismissed(true);
                  }
                }}
              >
                <Download size={14} /> Install
              </button>
            ) : (
              <Link className="button small" to="/install">
                How to install
              </Link>
            )}
            <button
              type="button"
              className="button outline small"
              aria-label="Dismiss install prompt"
              onClick={() => {
                markDismissed();
                setDismissed(true);
              }}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
