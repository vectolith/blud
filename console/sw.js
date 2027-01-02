/* blud console service worker: versioned shell cache for offline use.
   SHELL_VERSION embeds the first 12 hex chars of the SHA-256 of
   console/index.html; scripts/check-console.mjs enforces the match, so
   a shell change without a version bump fails the check instead of
   serving a stale shell. Navigations are network-first (fresh shell
   when online, cached shell offline); allowlisted static assets are
   stale-while-revalidate. API traffic (/v1/, /healthz) and anything
   outside the allowlist is never cached. */
const SHELL_VERSION = "blud-shell-817d46814b50";
const SHELL = [
  "/",
  "/index.html",
  "/privacy.html",
  "/terms.html",
  "/about.html",
  "/manifest.json",
  "/icon-192.png",
  "/icon-512.png",
  "/apple-touch-icon.png",
  "/favicon.ico",
  "/mascot.png",
  "/mascot-blob.png",
  "/mascot-blink/frame-0.png",
  "/mascot-blink/frame-1.png",
  "/mascot-blink/frame-2.png",
  "/mascot-blink/frame-3.png",
  "/mascot-blink/frame-4.png",
  "/mascot-blink/frame-5.png",
  "/mascot-blink/frame-6.png",
  "/mascot-blink/frame-7.png",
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

const SHELL_PATHS = new Set(SHELL);
const NAV_PATHS = new Set(["/", "/index.html", "/privacy.html", "/terms.html", "/about.html", "/about", "/terms", "/privacy"]);

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/v1/") || url.pathname === "/healthz") return;

  if (event.request.mode === "navigate") {
    if (!NAV_PATHS.has(url.pathname)) return; // not our shell: network only
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok && response.type === "basic" &&
              (url.pathname === "/" || url.pathname === "/index.html")) {
            const copy = response.clone();
            caches.open(SHELL_VERSION).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(url.pathname)) || caches.match("/index.html"))
    );
    return;
  }

  // Tight scope: only the allowlisted shell assets are ever cached;
  // downloads, previews and anything else go straight to the network.
  if (!SHELL_PATHS.has(url.pathname)) return;
  // Images/icons: cache-first (no revalidation fetch at all);
  // shell-version bumps refresh them. Manifest stays SWR.
  if (/\.(png|ico)$/.test(url.pathname)) {
    // Stale-while-revalidate: a bad cached mascot/icon self-heals on
    // the next load instead of showing a broken image forever.
    event.respondWith(
      caches.match(url.pathname).then((cached) => {
        const network = fetch(event.request).then((response) => {
          const type = response.headers.get("content-type") || "";
          if (response.ok && response.type === "basic" && type.startsWith("image/")) {
            const copy = response.clone();
            caches.open(SHELL_VERSION).then((cache) => cache.put(url.pathname, copy));
          }
          return response;
        }).catch(() => cached);
        return cached || network;
      })
    );
    return;
  }
  event.respondWith(
    caches.match(url.pathname).then((cached) => {
      const network = fetch(event.request)
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            caches.open(SHELL_VERSION).then((cache) => cache.put(url.pathname, copy));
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
          // Hand the target to the open app instead of navigate(), which
          // reloads the shell (and is unreliable in iOS PWAs) on every tap.
          client.postMessage({ type: "blud:open-url", url });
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
