/* blud console service worker: versioned shell cache for offline use.
   Bump SHELL_VERSION whenever the shell changes. Navigations are
   network-first (fresh shell when online, cached shell offline);
   static assets are stale-while-revalidate. API traffic (/v1/, /healthz)
   is never cached. */
const SHELL_VERSION = "blud-shell-v8";
const SHELL = [
  "/",
  "/index.html",
  "/privacy.html",
  "/manifest.json",
  "/mascot-blob.png",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/favicon.ico",
  "/mascot-blink/frame-0.png",
  "/mascot-blink/frame-1.png",
  "/mascot-blink/frame-2.png",
  "/mascot-blink/frame-3.png",
  "/mascot-blink/frame-4.png",
  "/mascot-blink/frame-5.png",
  "/mascot-blink/frame-6.png",
  "/mascot-blink/frame-7.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_VERSION)
      .then((cache) => Promise.allSettled(SHELL.map((path) => cache.add(path))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== SHELL_VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/v1/") || url.pathname === "/healthz") return;

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok && (url.pathname === "/" || url.pathname === "/index.html")) {
            const copy = response.clone();
            caches.open(SHELL_VERSION).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(url.pathname)) || caches.match("/index.html"))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_VERSION).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

/* Web push: payloads are JSON {title, body, url, tag} sent by the
   runtime (cron/reminder results, heartbeat check-ins). */
self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = String(payload.title || "blud").slice(0, 120);
  let url = "/";
  if (typeof payload.url === "string") {
    try {
      const parsed = new URL(payload.url, self.location.origin);
      if (parsed.origin === self.location.origin) url = parsed.pathname + parsed.search + parsed.hash;
    } catch { /* keep "/" */ }
  }
  event.waitUntil(
    self.registration.showNotification(title, {
      body: String(payload.body || "").slice(0, 500),
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: String(payload.tag || "blud").slice(0, 80),
      data: { url }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let url = (event.notification.data && event.notification.data.url) || "/";
  try {
    const parsed = new URL(url, self.location.origin);
    url = parsed.origin === self.location.origin ? parsed.pathname + parsed.search + parsed.hash : "/";
  } catch { url = "/"; }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (new URL(client.url).origin === self.location.origin && "focus" in client) {
          client.navigate(url).catch(() => undefined);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});

/* Subscription rotated/expired by the push service: re-subscribe with the
   same key and tell open clients so they can re-register it with the
   server (the worker has no auth token of its own). */
self.addEventListener("pushsubscriptionchange", (event) => {
  const key = event.oldSubscription && event.oldSubscription.options
    ? event.oldSubscription.options.applicationServerKey : null;
  event.waitUntil((async () => {
    let sub = event.newSubscription || null;
    if (!sub && key) {
      try {
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true, applicationServerKey: key
        });
      } catch { /* client will re-subscribe on next open */ }
    }
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) client.postMessage({ type: "blud:push-subscription-changed" });
  })());
});
