/**
 * Privacy-preserving client error reporter for the Administrator Portal.
 * Redacts credentials, tokens, email addresses, and sensitive admin payloads
 * while preserving request correlation IDs for troubleshooting.
 */

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_KV_RE =
  /\b(password|passphrase|secret|token|authorization|cookie|p256dh|auth)\s*[:=]\s*[^\s,;}"']+/gi;

const MAX_EVENTS_PER_MINUTE = 5;
const recentTimestamps: number[] = [];

export function redactAdminText(input: unknown, maxLen = 220): string {
  const text =
    typeof input === "string"
      ? input
      : input instanceof Error
        ? input.message
        : String(input ?? "");
  const clean = text
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(SECRET_KV_RE, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export type AdminErrorEvent = {
  source: "render_boundary" | "window_error" | "unhandled_rejection" | "api_error";
  message: string;
  route?: string;
  statusCode?: number;
  requestId?: string;
};

export function reportAdminError(event: AdminErrorEvent): void {
  const now = Date.now();
  while (recentTimestamps.length > 0 && now - recentTimestamps[0] > 60_000) {
    recentTimestamps.shift();
  }
  if (recentTimestamps.length >= MAX_EVENTS_PER_MINUTE) {
    return;
  }
  recentTimestamps.push(now);

  const safePayload = {
    app: "balanced-life-admin",
    timestamp: new Date(now).toISOString(),
    source: event.source,
    route:
      event.route ||
      (typeof window !== "undefined" ? window.location.pathname : "/"),
    statusCode: event.statusCode,
    requestId: event.requestId,
    message: redactAdminText(event.message),
  };

  console.error("[balanced-life-admin:error]", JSON.stringify(safePayload));
}

export function installAdminGlobalErrorHandlers(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("error", (ev) => {
    reportAdminError({
      source: "window_error",
      message: ev.error?.message || ev.message || "Unexpected runtime error",
    });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    if (
      reason &&
      typeof reason === "object" &&
      ("isStaleSession" in reason ||
        (reason as { name?: string }).name === "AbortError")
    ) {
      return;
    }
    reportAdminError({
      source: "unhandled_rejection",
      message:
        reason instanceof Error ? reason.message : String(reason || "Promise rejected"),
    });
  });
}
