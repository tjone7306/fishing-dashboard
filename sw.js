// b4u.fish service worker.
//   pages (navigations / HTML)   network first, cached copy only when offline
//   data  (*.json, *.gpx)        network first, cached copy only when offline (levels must never be stale)
//   other same-origin assets     stale-while-revalidate (icons, scripts, lake maps)
// Only complete, successful same-origin responses are stored, so an error page or a partial
// response can never be replayed from the cache later.
const CACHE = 'b4u-fish-v5';
self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});
function store(req, r){
  if (r && r.status === 200 && r.type === 'basic') {
    var c = r.clone();
    caches.open(CACHE).then(function(ca){ return ca.put(req, c); }).catch(function(){});
  }
  return r;
}
function networkFirst(req, fallbackUrl){
  return fetch(req).then(function(r){ return store(req, r); })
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
  // Range requests get 206 partial responses, which cannot be cached or replayed.
  if (req.headers.has('range')) return;
  var accept = req.headers.get('accept') || '';
  if (req.mode === 'navigate' || accept.indexOf('text/html') !== -1) {
    e.respondWith(networkFirst(req, './'));
    return;
  }
  // Cache-busted data fetches (?t=<Date.now()>) are unique URLs: never cache them here,
  // or every request would add a new cache entry forever. Let the network handle them.
  if (u.searchParams.has('t')) return;
  if (/\.(json|gpx|webmanifest|txt|xml)$/.test(u.pathname)) {
    e.respondWith(networkFirst(req));
    return;
  }
  // stale-while-revalidate for static assets so updated icons refresh on next load
  e.respondWith(
    caches.match(req).then(function(m){
      var fetchP = fetch(req).then(function(r){ return store(req, r); });
      if (m) { e.waitUntil(fetchP.catch(function(){})); return m; }
      return fetchP;
    })
  );
});
