// b4u.fish lake alerts: push-only service worker (docs/SOCIAL-ALERTS.md).
// Registered by paid/js/alerts-core.js with scope ./alerts-push/ (a path no page uses), so it never
// handles page loads or caching; the site's own /sw.js is untouched. It only shows alert pushes and
// opens the lake when one is tapped. Registered only after the member turns on browser notifications
// (PAID_CONFIG.SOCIAL_ALERTS must be true for that button to exist).
'use strict';

const FALLBACK = { title: 'b4u.fish', body: 'A lake you follow turned on.', url: '/paid/bite.html' };

/** Only ever open pages on this site. */
function safeUrl(u, origin) {
  try {
    const x = new URL(u || FALLBACK.url, origin);
    return x.origin === origin ? x.href : new URL(FALLBACK.url, origin).href;
  } catch (e) { return new URL(FALLBACK.url, origin).href; }
}
function parse(data) {
  let m = {};
  try { m = data ? data.json() : {}; } catch (e) { m = {}; }
  const s = (v, n) => (typeof v === 'string' && v.trim() ? v.slice(0, n) : '');
  return { title: s(m.title, 120) || FALLBACK.title, body: s(m.body, 240) || FALLBACK.body, url: s(m.url, 300), tag: s(m.tag, 80) || 'b4u-alert' };
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  const m = parse(e.data);
  e.waitUntil(self.registration.showNotification(m.title, {
    body: m.body, tag: m.tag, icon: '/icon-b4u-192.png', badge: '/icon-b4u-192.png',
    data: { url: safeUrl(m.url, self.location.origin) },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = safeUrl(e.notification.data && e.notification.data.url, self.location.origin);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if (c.url === url && 'focus' in c) return c.focus();
    return self.clients.openWindow ? self.clients.openWindow(url) : undefined;
  }));
});

if (typeof module !== 'undefined') module.exports = { safeUrl, parse };
