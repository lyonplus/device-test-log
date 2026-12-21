/* Device Test Log — app shell cache.
   The page has no CDN scripts, styles, or fonts. Precache is same-origin only.
   HTML is network-first, so an online launch picks up a new deploy, then works
   offline. Bump CACHE (and the footer version) when shipped shell files change
   and should replace the previous cache immediately. */
var CACHE = "device-test-log-v2026-12-21.2";
var SHELL = [
  "./index.html",
  "./device-test-log.html",
  "./manifest.webmanifest",
  "./sync-logic.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png"
];

function abs(path) {
  return new URL(path, self.location.href).href;
}

function cacheable(res) {
  if (!res || !res.ok) return false;
  if (res.redirected) return false;
  if (res.type === "opaque" || res.type === "opaqueredirect" || res.type === "error") return false;
  return true;
}

function offlineDocument() {
  return new Response(
    "<!DOCTYPE html><meta charset=\"utf-8\"><title>Device Test Log</title><p>This copy has not been saved for offline use yet. Connect once, open the page, then try again.</p>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

self.addEventListener("install", function(event) {
  event.waitUntil(
    caches.open(CACHE).then(function(cache) {
      return cache.addAll(SHELL.map(abs)).then(function() {
        return fetch(abs("./index.html")).then(function(res) {
          if (cacheable(res)) return cache.put(abs("./"), res);
        });
      });
    })
  );
});

self.addEventListener("activate", function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.filter(function(key) { return key !== CACHE; }).map(function(key) {
        return caches.delete(key);
      }));
    }).then(function() {
      if (self.clients && self.clients.claim) return self.clients.claim();
    })
  );
});

function isNavigation(request) {
  if (request.mode === "navigate") return true;
  var accept = "";
  try { accept = request.headers.get("accept") || ""; } catch (e) { accept = ""; }
  return accept.indexOf("text/html") !== -1;
}

function fromCache(request) {
  return caches.match(request).then(function(hit) {
    if (hit) return hit;
    return caches.match(abs("./index.html")).then(function(index) {
      if (index) return index;
      return caches.match(abs("./")).then(function(root) {
        if (root) return root;
        return caches.match(abs("./device-test-log.html")).then(function(copy) {
          return copy || offlineDocument();
        });
      });
    });
  });
}

function networkFirstNavigation(request) {
  return fetch(request).then(function(res) {
    if (cacheable(res)) {
      var copy = res.clone();
      caches.open(CACHE).then(function(cache) {
        cache.put(request, copy.clone()).catch(function() {});
        cache.put(abs("./index.html"), copy).catch(function() {});
      }).catch(function() {});
    }
    return res;
  }).catch(function() {
    return fromCache(request);
  });
}

function staleWhileRevalidate(request) {
  return caches.match(request).then(function(cached) {
    var network = fetch(request).then(function(res) {
      if (cacheable(res)) {
        var copy = res.clone();
        caches.open(CACHE).then(function(cache) {
          return cache.put(request, copy);
        }).catch(function() {});
      }
      return res;
    }).catch(function(err) {
      if (cached) return cached;
      throw err;
    });
    if (cached) {
      network.catch(function() {});
      return cached;
    }
    return network;
  });
}

function isUncachedAPI(url) {
  var path = url.pathname || "";
  if (path === "/healthz" || path.slice(-8) === "/healthz") return true;
  if (path.indexOf("/api/") !== -1) return true;
  return false;
}

self.addEventListener("fetch", function(event) {
  var request = event.request;
  if (!request) return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  /* /api and /healthz are the sync server. Never cache them, including GET pulls. */
  if (isUncachedAPI(url)) {
    event.respondWith(fetch(request));
    return;
  }
  if (request.method !== "GET") return;
  if (url.pathname.slice(-6) === "/sw.js") return;

  if (isNavigation(request)) {
    event.respondWith(networkFirstNavigation(request));
    return;
  }
  event.respondWith(staleWhileRevalidate(request));
});

self.addEventListener("message", function(event) {
  var data = event.data || {};
  if (data.type === "SKIP_WAITING" && self.skipWaiting) self.skipWaiting();
});
