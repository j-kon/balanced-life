/**
 * Privacy-preserving structured error telemetry and request correlation helpers
 * for Supabase Edge Functions. Strictly redacts credentials, tokens, emails,
 * and private user content before emitting compact JSON logs.
 */

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_KV_RE =
  /\b(password|passphrase|secret|token|authorization|cookie|p256dh|auth|api[_-]?key)\s*[:=]\s*[^\s,;}"']+/gi;

export function sanitizeRequestId(raw: string | null | undefined): string {
  const trimmed = (raw || "").trim();
  if (trimmed && SAFE_REQUEST_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return crypto.randomUUID();
}

export function redactSensitiveText(input: unknown, maxLen = 280): string {
  const text =
    typeof input === "string"
      ? input
      : input instanceof Error
        ? input.message
        : String(input ?? "");
  const redacted = text
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(SECRET_KV_RE, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

export type StructuredErrorEvent = {
  service: "balanced-life-api" | "balanced-life-worker";
  requestId: string;
  route?: string;
  method?: string;
  statusCode: number;
  error: unknown;
};

export function logStructuredError(event: StructuredErrorEvent): void {
  const errObj = event.error instanceof Error ? event.error : null;
  const payload = {
    level: "error",
    timestamp: new Date().toISOString(),
    service: event.service,
    requestId: event.requestId,
    method: event.method || undefined,
    route: event.route ? event.route.split("?")[0] : undefined,
    statusCode: event.statusCode,
    errorName: errObj?.name || "Error",
    message: redactSensitiveText(errObj?.message ?? event.error),
  };
  console.error(JSON.stringify(payload));
}
