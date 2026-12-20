/* Balanced Life Administration Portal Service Worker (strictly isolated from Reader PWA)
 * Security contract:
 * - Caches ONLY public static branding/icon/manifest assets and a static offline fallback page.
 * - NEVER caches /api/*, authenticated HTML pages, payment records, customer data, or admin profiles.
 * - NEVER queues offline payment approvals or mutations for background replay.
 */
const CACHE_NAME = "balanced-admin-public-v3";
const OFFLINE_URL = "/offline";
const PUBLIC_STATIC_ASSETS = [
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/manifest.webmanifest",
  "/theme-init.js",
];

const ALLOWED_ADMIN_ACTION_PREFIXES = [
  "/dashboard",
  "/payments",
  "/readers",
  "/printed-orders",
  "/online-access",
  "/devotionals",
  "/bulk-orders",
  "/payment-settings",
  "/team",
  "/notifications",
  "/email",
  "/activity",
  "/settings",
];

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#570008" />
  <meta name="robots" content="noindex,nofollow" />
  <title>Offline · Balanced Life Admin</title>
  <style>
    body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#FAF5ED;color:#2E2420;}
    .card{max-width:420px;width:100%;background:#FFFFFF;border:1px solid #E5D9C8;border-radius:14px;padding:24px;box-sizing:border-box;text-align:center;}
    h1{margin:0 0 10px;font-family:Georgia,serif;color:#570008;font-size:1.35rem;}
    p{margin:0 0 18px;font-size:.92rem;line-height:1.55;color:#5C4D47;}
    button{background:#570008;color:#FAF5ED;border:0;border-radius:10px;padding:12px 20px;font-size:.92rem;font-weight:600;cursor:pointer;width:100%;}
  </style>
</head>
<body>
  <main class="card">
    <h1>You are offline</h1>
    <p>An active internet connection is required to view live records, verify bank transfers, or manage administrator settings. Sensitive admin data is never stored offline.</p>
    <button type="button" onclick="window.location.reload()">Try Again</button>
  </main>
</body>
</html>`;

function sanitizeAdminActionUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    return "/payments";
  }
  if (/[\s<>'"\\]/.test(rawUrl)) {
    return "/payments";
  }
  const clean = rawUrl.split(/[?#]/)[0];
  if (ALLOWED_ADMIN_ACTION_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(prefix + "/"))) {
    return rawUrl;
  }
  return "/payments";
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.all(
        PUBLIC_STATIC_ASSETS.map((asset) =>
          fetch(asset, { redirect: "follow", cache: "no-cache" })
            .then((res) => (res.ok ? cache.put(asset, res.clone()) : undefined))
            .catch(() => undefined),
        ),
      );
      await cache.put(
        OFFLINE_URL,
        new Response(OFFLINE_HTML, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      );
      if (!self.registration.active) {
        await self.skipWaiting();
      }
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // NEVER cache API requests, payment data, customer records, or auth endpoints
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  // Cache-first strictly for public static PWA shell icons/manifest
  if (PUBLIC_STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(url.pathname).then((cached) => {
        if (cached) return cached;
        return fetch(req, { redirect: "follow" }).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(url.pathname, copy));
          }
          return res;
        });
      }),
    );
    return;
  }

  // Network-only with static offline fallback for navigations (never cache authenticated HTML)
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => caches.match(OFFLINE_URL)),
    );
  }
});

self.addEventListener("push", (event) => {
  // Unique fallback tag so consecutive payment notifications never overwrite one another
  const uniqueFallbackTag = "admin-payment-" + Date.now();
  let payload = {
    title: "New Payment Awaiting Verification",
    body: "Open Balanced Life Admin to review pending bank transfers.",
    actionUrl: "/payments",
    tag: uniqueFallbackTag,
    eventType: "payment_request",
    soundEnabled: true,
    vibrationEnabled: true,
    vibrate: [180, 90, 180],
    silent: false,
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      const soundEnabled = parsed.soundEnabled !== false && parsed.silent !== true;
      const vibrationEnabled = soundEnabled && parsed.vibrationEnabled !== false;
      const vibratePattern =
        !soundEnabled || !vibrationEnabled
          ? []
          : Array.isArray(parsed.vibrate)
            ? parsed.vibrate.filter((n) => typeof n === "number" && n >= 0 && n <= 1000).slice(0, 6)
            : [180, 90, 180];
      payload = {
        title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.slice(0, 120) : payload.title,
        body: typeof parsed.body === "string" && parsed.body.trim() ? parsed.body.slice(0, 200) : payload.body,
        actionUrl: sanitizeAdminActionUrl(parsed.actionUrl),
        tag: typeof parsed.tag === "string" && parsed.tag.trim() ? parsed.tag.slice(0, 80) : uniqueFallbackTag,
        eventType: typeof parsed.eventType === "string" ? parsed.eventType : "payment_request",
        soundEnabled,
        vibrationEnabled,
        vibrate: vibratePattern,
        silent: !soundEnabled,
      };
    }
  } catch {
    // Fallback to safe PII-free generic payload
  }

  const notificationOptions = {
    body: payload.body,
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: payload.tag,
    renotify: true,
    silent: payload.silent,
    data: {
      actionUrl: payload.actionUrl,
      eventType: payload.eventType,
    },
  };
  // W3C Notification spec forbids specifying `vibrate` when `silent` is true
  // (browsers throw TypeError and drop the notification).
  if (!payload.silent && payload.vibrationEnabled && payload.vibrate.length > 0) {
    notificationOptions.vibrate = payload.vibrate;
  }

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(payload.title, notificationOptions),
      self.clients
        .matchAll({ type: "window", includeUncontrolled: true })
        .then((clients) => {
          for (const client of clients) {
            if (client.url.startsWith(self.location.origin)) {
              try {
                client.postMessage({
                  type: "ADMIN_PUSH_RECEIVED",
                  payload: {
                    title: payload.title,
                    body: payload.body,
                    actionUrl: payload.actionUrl,
                    tag: payload.tag,
                    eventType: payload.eventType,
                    soundEnabled: payload.soundEnabled,
                    vibrationEnabled: payload.vibrationEnabled,
                  },
                });
              } catch {
                // Ignore client messaging failure
              }
            }
          }
        })
        .catch(() => {}),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = sanitizeAdminActionUrl(event.notification?.data?.actionUrl);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if ("focus" in client && client.url.startsWith(self.location.origin)) {
          try {
            client.postMessage({
              type: "ADMIN_NOTIFICATION_NAVIGATE",
              actionUrl: targetUrl,
            });
          } catch {
            // Fall through to navigate/focus
          }
          if ("navigate" in client) {
            try {
              await client.navigate(targetUrl);
            } catch {
              // SPA message already triggered navigation
            }
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
