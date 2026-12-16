// b4u.fish service worker.
//   pages (navigations / HTML)   network first, cached copy only when offline
//   data  (*.json, *.gpx, etc.)  network first + HTTP revalidate (levels must never be stale)
//   daily lake maps (*/map.svg)  network first + HTTP revalidate (waterline updates daily)
//   date-named sat images        cache first in a bounded cache (immutable per date)
//   other same-origin assets     stale-while-revalidate (icons, scripts, CSS)
// Only complete, successful same-origin responses (status 200, basic) are stored, so an error page
// or a partial 206 response can never be replayed from the cache later.
const CACHE = 'b4u-fish-v6';
const SAT_CACHE = 'b4u-fish-sat-v1';
const SAT_MAX = 24;
const KEEP_CACHES = [CACHE, SAT_CACHE];

self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return KEEP_CACHES.indexOf(k) === -1; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});

function trimCache(cacheName, maxEntries){
  return caches.open(cacheName).then(function(ca){
    return ca.keys().then(function(keys){
      if (keys.length <= maxEntries) return;
      return Promise.all(keys.slice(0, keys.length - maxEntries).map(function(k){ return ca.delete(k); }));
    });
  }).catch(function(){});
}

function store(e, cacheName, req, r, maxEntries){
  if (r && r.status === 200 && r.type === 'basic') {
    var c = r.clone();
    var p = caches.open(cacheName).then(function(ca){ return ca.put(req, c); })
      .then(function(){ return maxEntries ? trimCache(cacheName, maxEntries) : undefined; })
      .catch(function(){});
    // waitUntil can throw InvalidStateError once the event is settled; a cache write must never turn a good
    // network response into the offline fallback.
    if (e && e.waitUntil) { try { e.waitUntil(p); } catch (_) {} }
  }
  return r;
}

function networkFirst(e, req, fallbackUrl, revalidate){
  // GitHub Pages serves Cache-Control: max-age=600 on every file. For daily data and daily lake maps,
  // revalidate via conditional request (cache: 'no-cache') so updated refreshes show immediately online.
  var fetchP = revalidate ? fetch(req.url, { cache: 'no-cache' }) : fetch(req);
  return fetchP.then(function(r){ return store(e, CACHE, req, r); })
    .catch(function(){
      return caches.match(req).then(function(m){
        if (m) return m;
        if (fallbackUrl) return caches.match(fallbackUrl).then(function(f){ return f || Response.error(); });
        return Response.error();
      });
    });
}

self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;
  var u = new URL(req.url);
  if (u.origin !== self.location.origin) return;   // third-party requests: browser default
  // Never cache the service worker script itself or the deploy-hash probe.
  if (u.pathname === '/sw.js' || u.pathname === '/deployed-hash.txt') return;
  // Range requests get 206 partial responses, which cannot be cached or replayed.
  if (req.headers.has('range')) return;
  var accept = req.headers.get('accept') || '';
  if (req.mode === 'navigate' || accept.indexOf('text/html') !== -1) {
    e.respondWith(networkFirst(e, req, './', false));
    return;
  }
  // Cache-busted data fetches (?t=<Date.now()>) are unique URLs: never cache them here,
  // or every request would add a new cache entry forever. Let the network handle them.
  if (u.searchParams.has('t')) return;
  // Daily-refreshed data files and daily lake structure maps (waterline updates every refresh).
  if (/\.(json|gpx|webmanifest|txt|xml)$/.test(u.pathname) || /\/map\.svg$/.test(u.pathname)) {
    e.respondWith(networkFirst(e, req, null, true));
    return;
  }
  // Date-named Sentinel-2 satellite images are immutable per date: cache-first with a bounded cache.
  if (/^\/sat\/[^/]+\/\d{4}-\d{2}-\d{2}\.jpg$/.test(u.pathname)) {
    e.respondWith(
      caches.open(SAT_CACHE).then(function(ca){
        return ca.match(req).then(function(m){
          if (m) return m;
          return fetch(req).then(function(r){ return store(e, SAT_CACHE, req, r, SAT_MAX); });
        });
      })
    );
    return;
  }
  // stale-while-revalidate for static assets so updated icons/scripts refresh on next load
  e.respondWith(
    caches.match(req).then(function(m){
      var fetchP = fetch(req).then(function(r){ return store(e, CACHE, req, r); });
      if (m) { e.waitUntil(fetchP.catch(function(){})); return m; }
      return fetchP;
    })
  );
});
