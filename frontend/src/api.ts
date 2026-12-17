export type { Entry, Plan, User } from "./types";
import { reportClientError } from "./lib/telemetry";

export const money = (kobo: number) =>
  new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 0,
  }).format(kobo / 100);

export const formatCurrency = (minorUnits: number, currency = "NGN") => {
  const code = String(currency || "NGN").toUpperCase();
  const major = Number(minorUnits || 0) / 100;
  if (code === "USD") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  if (code === "GBP") {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: "GBP",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
};

export const dateLabel = (date: string) =>
  new Date(date + "T12:00:00Z").toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export const monthName = (month: number) =>
  new Date(2027, month - 1, 1).toLocaleString("en-GB", { month: "long" });

export const daysUntil2027 = (currentDate: string) => {
  const now = new Date(currentDate + "T00:00:00Z").getTime();
  const start = new Date("2027-01-01T00:00:00Z").getTime();
  return Math.max(0, Math.ceil((start - now) / 86400000));
};

const AUTH_MUTATION_PATHS = new Set([
  "/auth/login",
  "/auth/register",
  "/auth/logout",
  "/auth/reset-password",
]);

const PUBLIC_UNSCOPED_GET_PATHS = new Set(["/config"]);

let activeSessionScope = "guest";
let sessionEpoch = 0;

const inflightGets = new Map<
  string,
  { promise: Promise<unknown>; controller: AbortController; epoch: number }
>();

export class StaleSessionRequestError extends Error {
  readonly isStaleSession = true;
  constructor() {
    super("Request cancelled because the authenticated session changed.");
    this.name = "StaleSessionRequestError";
  }
}

export function isStaleSessionError(err: unknown): boolean {
  return (
    err instanceof StaleSessionRequestError ||
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: string }).name === "AbortError")
  );
}

/**
 * Increments the session epoch and aborts/evicts all pending in-flight GET
 * requests so responses from a previous authenticated session can never be
 * reused by or delivered to a subsequent account.
 */
export function invalidatePendingApiRequests(nextScope?: string): number {
  if (nextScope !== undefined) {
    activeSessionScope = nextScope;
  }
  sessionEpoch += 1;
  for (const [key, entry] of inflightGets.entries()) {
    entry.controller.abort();
    inflightGets.delete(key);
  }
  return sessionEpoch;
}

export function setApiSessionScope(nextScope: string): number {
  if (nextScope !== activeSessionScope) {
    return invalidatePendingApiRequests(nextScope);
  }
  return sessionEpoch;
}

export function getApiSessionEpoch(): number {
  return sessionEpoch;
}

async function executeRequest<T>(
  path: string,
  body: unknown,
  method: string,
  signal?: AbortSignal,
): Promise<T> {
  const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  const headers: Record<string, string> = {};
  if (isMutation) {
    headers["X-Requested-With"] = "BalancedLife";
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch("/api/v1" + path, {
    method,
    credentials: "same-origin",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const rawText = await res.text();
  let data: any = null;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch {
      // non-JSON response body
    }
  }
  if (!res.ok) {
    const requestId =
      res.headers.get("x-request-id") || data?.requestId || undefined;
    const errorMsg =
      data?.message ||
      data?.error ||
      (rawText && rawText.length < 200 ? rawText : "") ||
      `Server returned HTTP ${res.status} ${res.statusText || ""}`.trim();
    if (res.status >= 500) {
      reportClientError({
        source: "api_error",
        route: path.split("?")[0],
        statusCode: res.status,
        requestId,
        message: errorMsg,
      });
    }
    const err = new Error(errorMsg) as Error & { status?: number; data?: any };
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data as T;
}

export async function api<T = any>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const normalizedMethod = method.toUpperCase();
  const cleanPath = path.split("?")[0] || path;

  if (normalizedMethod === "GET" && body === undefined) {
    if (PUBLIC_UNSCOPED_GET_PATHS.has(cleanPath)) {
      return executeRequest<T>(path, body, normalizedMethod);
    }

    const requestEpoch = sessionEpoch;
    const dedupKey = `${requestEpoch}:${activeSessionScope}:${path}`;
    const existing = inflightGets.get(dedupKey);
    if (existing && existing.epoch === sessionEpoch) {
      const result = (await existing.promise) as T;
      if (existing.epoch !== sessionEpoch) {
        throw new StaleSessionRequestError();
      }
      return result;
    }

    const controller = new AbortController();
    const requestPromise = executeRequest<T>(
      path,
      body,
      normalizedMethod,
      controller.signal,
    ).then((result) => {
      if (requestEpoch !== sessionEpoch) {
        throw new StaleSessionRequestError();
      }
      return result;
    });

    inflightGets.set(dedupKey, {
      promise: requestPromise,
      controller,
      epoch: requestEpoch,
    });
    try {
      return await requestPromise;
    } finally {
      if (inflightGets.get(dedupKey)?.promise === requestPromise) {
        inflightGets.delete(dedupKey);
      }
    }
  }

  const isAuthTransition = AUTH_MUTATION_PATHS.has(cleanPath);
  if (isAuthTransition) {
    invalidatePendingApiRequests("guest");
  }
  try {
    return await executeRequest<T>(path, body, normalizedMethod);
  } finally {
    if (isAuthTransition) {
      invalidatePendingApiRequests();
    }
  }
}
