self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.claim());
