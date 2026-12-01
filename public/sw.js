/* CT ROBOT EDU offline app-shell cache. API requests and build jobs are never cached. */
const CACHE_NAME = "ct-robot-edu-shell-v3";
const APP_SHELL = ["/", "/index.html", "/sw.js"];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);

    // Vite emits fingerprinted JS/CSS references into index.html. Pre-cache those
    // bundles during installation: they were normally requested before this SW
    // controlled the first page load, so a runtime-only cache would miss them.
    try {
      const htmlResponse = await cache.match("/index.html");
      const html = htmlResponse ? await htmlResponse.text() : "";
      const references = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
        .map(match => match[1])
        .filter(value => value.startsWith("/") && !value.startsWith("//"));
      await Promise.all(references.map(async path => {
        try { await cache.add(path); } catch (_) { /* One optional asset must not abort SW install. */ }
      }));
    } catch (_) {
      // The app shell itself remains cached even if an optional asset is unavailable.
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith("ct-robot-edu-") && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/.netlify/functions/") || url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put("/index.html", response.clone());
        }
        return response;
      } catch (_) {
        return (await caches.match(request)) || (await caches.match("/index.html")) || Response.error();
      }
    })());
    return;
  }

  // Bundled JS/CSS, icons and Blockly media are cache-first after first visit.
  event.respondWith((async () => {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok && response.type === "basic") {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(request, response.clone());
      }
      return response;
    } catch (_) {
      return Response.error();
    }
  })());
});
