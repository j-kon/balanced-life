const CACHE = "balanced-public-v4";
const OFFLINE_URL = "/offline";
const PUBLIC_ASSETS = [
  "/icon.svg",
  "/icon-192.png",
  "/icon-512.png",
  "/manifest.webmanifest",
  "/theme-init.js",
];

const ALLOWED_ACTION_PREFIXES = [
  "/dashboard",
  "/library",
  "/read/",
  "/journal",
  "/saved",
  "/subscription",
  "/digital-edition",
  "/bookstore",
  "/account",
  "/notifications",
  "/install",
  "/sample",
  "/contact",
  "/themes",
  "/about",
  "/pricing",
];

function sanitizeActionUrl(rawUrl) {
  const url = String(rawUrl || "/dashboard").trim();
  if (!url.startsWith("/") || url.startsWith("//")) return "/dashboard";
  if (/[\s<>'"\\]/.test(url)) return "/dashboard";
  const lower = url.toLowerCase();
  if (lower.includes("javascript:") || lower.includes("data:")) return "/dashboard";
  const basePath = url.split("?")[0].split("#")[0];
  const allowed = ALLOWED_ACTION_PREFIXES.some(
    (prefix) => basePath === prefix || basePath.startsWith(prefix),
  );
  return allowed ? url : "/dashboard";
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      await cache.addAll(PUBLIC_ASSETS);
      // Fetch /offline (or /offline.html) and store a clean non-redirected 200 Response
      // so Cloudflare Pages Pretty URLs (308) never triggers ERR_FAILED on offline navigation.
      try {
        const res = await fetch(OFFLINE_URL, { redirect: "follow" });
        if (res.ok) {
          const body = await res.arrayBuffer();
          await cache.put(
            OFFLINE_URL,
            new Response(body, {
              status: 200,
              headers: { "Content-Type": "text/html; charset=utf-8" },
            }),
          );
        }
      } catch {
        // Ignore if offline during install
      }
    }),
  );
  // Activate immediately on first install; for updates over an existing controller,
  // wait for user confirmation via SKIP_WAITING message so active sessions aren't disrupted.
  if (!self.registration.active) {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)),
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
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }

  // Never cache authenticated API responses, private journals, or restricted devotionals.
  if (url.pathname.startsWith("/api/")) {
    return;
  }

  // Serve only approved static public shell assets from cache.
  if (PUBLIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches
        .match(event.request)
        .then((cached) => cached || fetch(event.request)),
    );
    return;
  }

  // For document navigations when offline, serve the static themed offline fallback.
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(OFFLINE_URL)),
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "The Balanced Life Devotional",
    body: "Take a few quiet minutes today to Connect with Jesus, Learn, Reflect, Apply, and Track Your Growth.",
    actionUrl: "/dashboard",
    tag: "balanced-life-reminder",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }
  const safeUrl = sanitizeActionUrl(payload.actionUrl || payload.url || "/dashboard");
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: payload.tag || "balanced-life-reminder",
      renotify: false,
      data: { actionUrl: safeUrl },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetPath = sanitizeActionUrl(
    event.notification.data && event.notification.data.actionUrl,
  );
  const fullTargetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if (client.url.startsWith(self.location.origin) && "focus" in client) {
            return client.navigate(fullTargetUrl).then(() => client.focus()).catch(() => client.focus());
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(fullTargetUrl);
        }
      }),
  );
});
