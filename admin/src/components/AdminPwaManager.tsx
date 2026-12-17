import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Download, RefreshCw, WifiOff, X } from "lucide-react";
import {
  detectAdminPlatform,
  dismissInstallBanner,
  getDeferredInstallPrompt,
  isAdminStandalonePwa,
  isInstallBannerDismissed,
  subscribeInstallPrompt,
  triggerNativeAdminInstall,
} from "../utils/adminPwa";

type AdminPwaContextValue = {
  isOnline: boolean;
  isStandalone: boolean;
  canInstallNative: boolean;
  platform: "ios" | "android" | "desktop";
  installGuideOpen: boolean;
  openInstallGuide: () => void;
  closeInstallGuide: () => void;
  promptInstall: () => Promise<void>;
};

const AdminPwaContext = createContext<AdminPwaContextValue>({
  isOnline: true,
  isStandalone: false,
  canInstallNative: false,
  platform: "desktop",
  installGuideOpen: false,
  openInstallGuide: () => {},
  closeInstallGuide: () => {},
  promptInstall: async () => {},
});

export function AdminPwaProvider({ children }: { children: ReactNode }) {
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [isStandalone, setIsStandalone] = useState(() => isAdminStandalonePwa());
  const [canInstallNative, setCanInstallNative] = useState(() =>
    Boolean(getDeferredInstallPrompt()),
  );
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(() =>
    isInstallBannerDismissed(),
  );
  const platform = useMemo(() => detectAdminPlatform(), []);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    const unsubPrompt = subscribeInstallPrompt(() => {
      setCanInstallNative(Boolean(getDeferredInstallPrompt()));
      setIsStandalone(isAdminStandalonePwa());
    });
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      unsubPrompt();
    };
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let hadController = Boolean(navigator.serviceWorker.controller);
    const onControllerChange = () => {
      if (hadController) {
        window.location.reload();
      }
      hadController = true;
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((reg) => {
        if (reg.waiting) setWaitingWorker(reg.waiting);
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              setWaitingWorker(installing);
            }
          });
        });
      })
      .catch(() => {
        // SW registration ignored in unsupported environments
      });

    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    const outcome = await triggerNativeAdminInstall();
    if (outcome === "unavailable") {
      setInstallGuideOpen(true);
    }
  }, []);

  const value = useMemo(
    () => ({
      isOnline,
      isStandalone,
      canInstallNative,
      platform,
      installGuideOpen,
      openInstallGuide: () => setInstallGuideOpen(true),
      closeInstallGuide: () => setInstallGuideOpen(false),
      promptInstall,
    }),
    [isOnline, isStandalone, canInstallNative, platform, installGuideOpen, promptInstall],
  );

  return (
    <AdminPwaContext.Provider value={value}>
      {!isOnline && (
        <div className="admin-offline-banner" role="alert" data-testid="admin-offline-banner">
          <WifiOff size={16} aria-hidden="true" />
          <span>
            Offline — Internet connection is required to verify payments or save changes.
          </span>
        </div>
      )}

      {waitingWorker && (
        <div className="admin-sw-update-banner" role="status">
          <RefreshCw size={15} aria-hidden="true" />
          <span>A newer version of Balanced Life Admin is ready.</span>
          <button
            type="button"
            className="button small"
            onClick={() => waitingWorker.postMessage({ type: "SKIP_WAITING" })}
          >
            Refresh
          </button>
        </div>
      )}

      {!isStandalone && canInstallNative && !bannerDismissed && (
        <div className="admin-install-banner" role="region" aria-label="Install Admin App">
          <div className="admin-install-banner-copy">
            <Download size={16} aria-hidden="true" />
            <span>Install <strong>Balanced Life Admin</strong> on your phone for quick payment verification.</span>
          </div>
          <div className="admin-install-banner-actions">
            <button
              type="button"
              className="button small"
              onClick={() => void promptInstall()}
            >
              Install App
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss install banner"
              onClick={() => {
                dismissInstallBanner();
                setBannerDismissed(true);
              }}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {children}

      {installGuideOpen && (
        <div
          className="admin-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-install-guide-title"
          onClick={() => setInstallGuideOpen(false)}
        >
          <div className="admin-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-head">
              <h3 id="admin-install-guide-title">Install Balanced Life Admin</h3>
              <button
                type="button"
                className="icon-button"
                aria-label="Close install guide"
                onClick={() => setInstallGuideOpen(false)}
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            {isStandalone ? (
              <p>Balanced Life Admin is already installed and running in standalone app mode.</p>
            ) : platform === "ios" ? (
              <ol className="admin-install-steps">
                <li>Tap the <strong>Share</strong> icon in Safari&apos;s toolbar.</li>
                <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
                <li>Confirm <strong>BL Admin</strong> and tap <strong>Add</strong>.</li>
              </ol>
            ) : canInstallNative ? (
              <div className="stack">
                <p>Install Balanced Life Admin directly to your home screen or desktop.</p>
                <button
                  type="button"
                  className="button"
                  onClick={async () => {
                    await promptInstall();
                    setInstallGuideOpen(false);
                  }}
                >
                  <Download size={16} aria-hidden="true" /> Install Now
                </button>
              </div>
            ) : (
              <ol className="admin-install-steps">
                <li>Open your browser menu (<strong>⋮</strong> or address bar install icon).</li>
                <li>Select <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
                <li>Launch <strong>BL Admin</strong> directly from your home screen.</li>
              </ol>
            )}
            <p className="muted" style={{ fontSize: "0.82rem", marginTop: "12px" }}>
              For security, payment records and customer details are never cached offline, and payment approvals always require an active internet connection.
            </p>
          </div>
        </div>
      )}
    </AdminPwaContext.Provider>
  );
}

export function useAdminPwa() {
  return useContext(AdminPwaContext);
}
