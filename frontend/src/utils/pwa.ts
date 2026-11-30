export type PwaPlatform = "ios" | "android" | "desktop" | "other";

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  return (
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function detectPwaPlatform(): PwaPlatform {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent || "";
  const isIpadOs =
    navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1;
  if (/iPhone|iPad|iPod/i.test(ua) || isIpadOs) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/Macintosh|Windows|Linux/i.test(ua)) return "desktop";
  return "other";
}

/**
 * Unsubscribes the current browser's Web Push subscription on logout so that
 * notifications for the signed-out account never reach a shared device.
 * Returns the unsubscribed endpoint (if any) so the backend can delete it too.
 */
export async function unsubscribeCurrentBrowserPush(): Promise<string | null> {
  if (
    typeof window === "undefined" ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in window)
  ) {
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (!sub) return null;
    const endpoint = sub.endpoint || null;
    await sub.unsubscribe().catch(() => {});
    return endpoint;
  } catch {
    return null;
  }
}
