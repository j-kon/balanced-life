import { reportAdminError } from "./lib/telemetry";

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
      minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(major);
  }
  if (code === "GBP") {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: "GBP",
      minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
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

const ADMIN_AUTH_MUTATION_PATHS = new Set([
  "/admin/auth/login",
  "/admin/auth/logout",
  "/admin/auth/mfa/confirm",
  "/admin/auth/mfa/verify",
  "/admin/auth/reset-password",
]);

let activeAdminSessionScope = "guest";
let adminSessionEpoch = 0;

const inflightAdminGets = new Map<
  string,
  { promise: Promise<unknown>; controller: AbortController; epoch: number }
>();

export class StaleSessionRequestError extends Error {
  readonly isStaleSession = true;
  constructor() {
    super("Request cancelled because the authenticated admin session changed.");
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

export function invalidatePendingApiRequests(nextScope?: string): number {
  if (nextScope !== undefined) {
    activeAdminSessionScope = nextScope;
  }
  adminSessionEpoch += 1;
  for (const [key, entry] of inflightAdminGets.entries()) {
    entry.controller.abort();
    inflightAdminGets.delete(key);
  }
  return adminSessionEpoch;
}

export function setApiSessionScope(nextScope: string): number {
  if (nextScope !== activeAdminSessionScope) {
    return invalidatePendingApiRequests(nextScope);
  }
  return adminSessionEpoch;
}

export function getApiSessionEpoch(): number {
  return adminSessionEpoch;
}

async function executeAdminRequest<T>(
  path: string,
  body: unknown,
  method: string,
  signal?: AbortSignal,
): Promise<T> {
  const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  const headers: Record<string, string> = {};
  if (isMutation) {
    headers["X-Requested-With"] = "BalancedLifeAdmin";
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
      reportAdminError({
        source: "api_error",
        route: path.split("?")[0],
        statusCode: res.status,
        requestId,
        message: errorMsg,
      });
    }
    throw new Error(errorMsg);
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
    const requestEpoch = adminSessionEpoch;
    const dedupKey = `${requestEpoch}:${activeAdminSessionScope}:${path}`;
    const existing = inflightAdminGets.get(dedupKey);
    if (existing && existing.epoch === adminSessionEpoch) {
      const result = (await existing.promise) as T;
      if (existing.epoch !== adminSessionEpoch) {
        throw new StaleSessionRequestError();
      }
      return result;
    }

    const controller = new AbortController();
    const requestPromise = executeAdminRequest<T>(
      path,
      body,
      normalizedMethod,
      controller.signal,
    ).then((result) => {
      if (requestEpoch !== adminSessionEpoch) {
        throw new StaleSessionRequestError();
      }
      return result;
    });

    inflightAdminGets.set(dedupKey, {
      promise: requestPromise,
      controller,
      epoch: requestEpoch,
    });
    try {
      return await requestPromise;
    } finally {
      if (inflightAdminGets.get(dedupKey)?.promise === requestPromise) {
        inflightAdminGets.delete(dedupKey);
      }
    }
  }

  const isAuthTransition = ADMIN_AUTH_MUTATION_PATHS.has(cleanPath);
  if (isAuthTransition) {
    invalidatePendingApiRequests("guest");
  }
  try {
    return await executeAdminRequest<T>(path, body, normalizedMethod);
  } finally {
    if (isAuthTransition) {
      invalidatePendingApiRequests();
    }
  }
}

