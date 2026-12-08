const CACHE = 'b4u-fish-v4';
self.addEventListener('install', function(e){ self.skipWaiting(); });
self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});
self.addEventListener('fetch', function(e){
  var req = e.request;
  if (req.method !== 'GET') return;
  var accept = req.headers.get('accept') || '';
  if (req.mode === 'navigate' || accept.indexOf('text/html') !== -1) {
    e.respondWith(
      fetch(req).then(function(r){ var c = r.clone(); caches.open(CACHE).then(function(ca){ ca.put(req, c); }); return r; })
                .catch(function(){ return caches.match(req).then(function(m){ return m || caches.match('./'); }); })
    );
    return;
  }
  var u = new URL(req.url);
  // Cache-busted data fetches (?t=<Date.now()>) are unique URLs: never cache them here,
  // or every request would add a new cache entry forever. Let the network handle them.
  if (u.origin === self.location.origin && u.searchParams.has('t')) return;
  if (u.origin === self.location.origin) {
    // stale-while-revalidate for static assets so updated icons refresh on next load
    e.respondWith(
      caches.match(req).then(function(m){
        var fetchP = fetch(req).then(function(r){ var c = r.clone(); caches.open(CACHE).then(function(ca){ ca.put(req, c); }); return r; }).catch(function(){ return m; });
        return m || fetchP;
      })
    );
  }
});
