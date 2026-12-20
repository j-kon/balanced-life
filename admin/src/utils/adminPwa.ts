import { api } from "../api";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const DISMISS_KEY = "bl_admin_pwa_install_dismissed_at";
const ALERT_PREFS_KEY = "bl_admin_push_alert_prefs_v1";
const DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type LocalAlertPrefs = {
  soundEnabled: boolean;
  vibrationEnabled: boolean;
};

let deferredPrompt: BeforeInstallPromptEvent | null = null;
const promptListeners = new Set<() => void>();

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    for (const cb of promptListeners) cb();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    for (const cb of promptListeners) cb();
  });
}

export function subscribeInstallPrompt(cb: () => void): () => void {
  promptListeners.add(cb);
  return () => promptListeners.delete(cb);
}

export function getDeferredInstallPrompt(): BeforeInstallPromptEvent | null {
  return deferredPrompt;
}

export async function triggerNativeAdminInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  if (!deferredPrompt) return "unavailable";
  const promptEvt = deferredPrompt;
  deferredPrompt = null;
  for (const cb of promptListeners) cb();
  await promptEvt.prompt();
  const choice = await promptEvt.userChoice;
  return choice.outcome;
}

export function isAdminStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function detectAdminPlatform(): "ios" | "android" | "desktop" {
  if (typeof navigator === "undefined") return "desktop";
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "desktop";
}

export function isInstallBannerDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(DISMISS_KEY);
    if (!raw) return false;
    return Date.now() - Number(raw) < DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

export function dismissInstallBanner() {
  try {
    window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
  } catch {
    // ignore
  }
}

export function getLocalAlertPrefs(): LocalAlertPrefs {
  try {
    const raw = window.localStorage.getItem(ALERT_PREFS_KEY);
    if (!raw) return { soundEnabled: true, vibrationEnabled: true };
    const parsed = JSON.parse(raw) as Partial<LocalAlertPrefs>;
    return {
      soundEnabled: parsed.soundEnabled !== false,
      vibrationEnabled: parsed.vibrationEnabled !== false,
    };
  } catch {
    return { soundEnabled: true, vibrationEnabled: true };
  }
}

export function setLocalAlertPrefs(prefs: LocalAlertPrefs) {
  try {
    window.localStorage.setItem(
      ALERT_PREFS_KEY,
      JSON.stringify({
        soundEnabled: Boolean(prefs.soundEnabled),
        vibrationEnabled: Boolean(prefs.vibrationEnabled),
      }),
    );
  } catch {
    // ignore
  }
}

/**
 * Plays a gentle two-tone chime and/or triggers subtle haptic vibration when a
 * push notification arrives while the Admin app is in the foreground.
 */
export function playAdminAlertFeedback(override?: Partial<LocalAlertPrefs>) {
  if (typeof window === "undefined") return;
  const prefs = { ...getLocalAlertPrefs(), ...override };
  if (prefs.vibrationEnabled && typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      navigator.vibrate([180, 90, 180]);
    } catch {
      // Vibration blocked or unsupported
    }
  }
  if (!prefs.soundEnabled) return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, now);
    osc.frequency.setValueAtTime(880, now + 0.11);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.34);
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // Autoplay policy or Web Audio unavailable
  }
}

const SAFE_ADMIN_RETURN_PREFIXES = [
  "/dashboard",
  "/payments",
  "/online-access",
  "/printed-orders",
  "/readers",
  "/devotionals",
  "/bulk-orders",
  "/payment-settings",
  "/team",
  "/notifications",
  "/email",
  "/activity",
  "/settings",
];

export function sanitizeAdminReturnPath(raw?: string | null): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/dashboard";
  if (/[\s<>'"\\]/.test(trimmed)) return "/dashboard";
  const basePath = trimmed.split("?")[0].split("#")[0];
  const allowed = SAFE_ADMIN_RETURN_PREFIXES.some(
    (p) => basePath === p || basePath.startsWith(`${p}/`),
  );
  return allowed ? trimmed : "/dashboard";
}

export function getAdminNotificationPermission(): NotificationPermission | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

export function isAdminPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

export async function getCurrentAdminPushSubscription(): Promise<PushSubscription | null> {
  if (!isAdminPushSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.pushManager) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function subscribeAdminPushNotifications(
  vapidPublicKey: string,
  prefs?: Partial<LocalAlertPrefs>,
): Promise<string> {
  if (!isAdminPushSupported()) {
    throw new Error("Push notifications are not supported on this browser or device.");
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      permission === "denied"
        ? "Notifications are blocked in your browser or device settings. Allow notifications for Balanced Life Admin and try again."
        : "Notification permission was not granted.",
    );
  }
  const registration = await navigator.serviceWorker.ready;
  let sub = await registration.pushManager.getSubscription();
  if (!sub) {
    sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
    throw new Error("Could not read browser push subscription keys.");
  }
  const resolvedPrefs = { ...getLocalAlertPrefs(), ...prefs };
  await api("/admin/me/push-subscribe", {
    endpoint: json.endpoint,
    keys: {
      p256dh: json.keys.p256dh,
      auth: json.keys.auth,
    },
    paymentAlertsEnabled: true,
    soundEnabled: resolvedPrefs.soundEnabled,
    vibrationEnabled: resolvedPrefs.vibrationEnabled,
  });
  return json.endpoint;
}

export async function unsubscribeCurrentAdminBrowserPush(): Promise<string | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const sub = await registration?.pushManager?.getSubscription();
    if (!sub) return null;
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    return endpoint;
  } catch {
    return null;
  }
}
