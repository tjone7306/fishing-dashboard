// b4u.fish paid-tier analytics (hardened). Used ONLY by the new paid/ pages; not wired into any
// live page. Firebase (Firestore) is the canonical store; the same events go to PostHog with
// uuid = event_id so the two can be compared and deduplicated. Cloudflare Web Analytics only
// cross-checks pageviews.
//
// Privacy: no cookies, no IP handling, no fingerprinting, no user ids. session_id is a random id
// kept in sessionStorage (gone when the tab closes). Nothing is sent when Do Not Track or Global
// Privacy Control is set. PostHog gets $process_person_profile:false (anonymous events).
//
// Reliability: deferred start, every call fail-silent, localStorage queue, batched writes, flush on
// the "online" event, exponential retry, keepalive fetch + navigator.sendBeacon on pagehide, cap of
// 50 events per session.
import { ANALYTICS_CONFIG } from './analytics-config.js';

const QKEY = 'b4u_aq_v1', SKEY = 'b4u_as_v1', CKEY = 'b4u_ac_v1';
export const EVENTS = ['page_view', 'lake_open', 'cta_click', 'scroll_depth', 'time_bucket',
  'trial_start', 'trial_verified', 'paywall_view', 'checkout_start', 'paid'];
// 'paid' is server-side only (Stripe webhook -> worker/src/analytics.js); the browser can't send it.
export const CLIENT_EVENTS = EVENTS.filter((e) => e !== 'paid');

export function trackingAllowed(nav, win) {
  try {
    const dnt = (nav && (nav.doNotTrack || nav.msDoNotTrack)) || (win && win.doNotTrack);
    if (dnt === '1' || dnt === 'yes' || dnt === 1) return false;
    if (nav && nav.globalPrivacyControl === true) return false;
  } catch (e) { return false; }
  return true;
}

/** {os, device_class}. userAgentData first, UA string fallback; iPadOS-as-Mac via maxTouchPoints. */
export function detectDevice(nav) {
  const ua = (nav && nav.userAgent) || '';
  const uad = nav && nav.userAgentData;
  let os = 'other';
  const plat = uad && uad.platform ? String(uad.platform).toLowerCase() : '';
  if (plat) {
    if (plat.includes('android')) os = 'android';
    else if (plat.includes('ios')) os = 'ios';
    else if (plat.includes('mac')) os = 'macos';
    else if (plat.includes('win')) os = 'windows';
    else if (plat.includes('chrome')) os = 'chromeos';
    else if (plat.includes('linux')) os = 'linux';
  } else if (/iPhone|iPad|iPod/.test(ua)) os = 'ios';
  else if (/Android/.test(ua)) os = 'android';
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'macos';
  else if (/Windows/.test(ua)) os = 'windows';
  else if (/CrOS/.test(ua)) os = 'chromeos';
  else if (/Linux/.test(ua)) os = 'linux';
  const touch = (nav && nav.maxTouchPoints) || 0;
  let ipadAsMac = false;
  if (os === 'macos' && touch > 1) { os = 'ios'; ipadAsMac = true; } // iPadOS desktop-class UA
  let device_class = 'desktop';
  if (ipadAsMac || /iPad|Tablet/.test(ua) || (os === 'android' && !/Mobile/.test(ua) && !(uad && uad.mobile))) device_class = 'tablet';
  else if ((uad && uad.mobile) || /iPhone|iPod|Mobile/.test(ua)) device_class = 'phone';
  return { os, device_class };
}

export function timeBucket(ms) {
  const s = ms / 1000;
  if (s < 10) return '0-10s';
  if (s < 30) return '10-30s';
  if (s < 60) return '30-60s';
  if (s < 180) return '1-3m';
  if (s < 600) return '3-10m';
  return '10m+';
}

export function uuid(rnd) {
  const b = new Uint8Array(16);
  rnd(b);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const fsValue = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v).slice(0, 200) });

export function firestoreBody(cfg, events) {
  const base = `projects/${cfg.firebase.projectId}/databases/(default)/documents/${cfg.firebase.collection}/`;
  return {
    writes: events.map((e) => {
      const fields = {};
      for (const [k, v] of Object.entries(e)) if (k !== 'props' && v != null) fields[k] = fsValue(v);
      for (const [k, v] of Object.entries(e.props || {})) if (v != null) fields['p_' + k] = fsValue(v);
      return { update: { name: base + e.event_id, fields }, currentDocument: { exists: false } };
    }),
  };
}
export function posthogBody(cfg, events) {
  return {
    api_key: cfg.posthog.projectKey,
    batch: events.map((e) => ({
      event: e.name, uuid: e.event_id, timestamp: new Date(e.ts).toISOString(),
      properties: { distinct_id: e.session_id, $process_person_profile: false, session_id: e.session_id,
        os: e.os, device_class: e.device_class, state: e.state, path: e.path, day: e.day, ...(e.props || {}) },
    })),
  };
}

/** Factory with injected globals so it can be unit-tested. */
export function createAnalytics(o) {
  const cfg = o.config || ANALYTICS_CONFIG;
  const nav = o.nav, win = o.win || {}, ls = o.local, ss = o.session;
  const now = o.now || (() => Date.now());
  const rnd = o.random || ((b) => crypto.getRandomValues(b));
  const doFetch = o.fetch;
  const beacon = o.sendBeacon;
  const timers = o.timers || { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t) };
  const getState = o.getState || (() => 'none');
  const enabled = !!cfg.enabled && trackingAllowed(nav, win);
  const dev = detectDevice(nav);
  let retryMs = 0, timer = null, flushing = false;

  const read = (s, k, d) => { try { const v = s.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
  const write = (s, k, v) => { try { s.setItem(k, JSON.stringify(v)); } catch (e) {} };
  let sid = read(ss, SKEY, null);
  if (!sid) { sid = uuid(rnd); write(ss, SKEY, sid); }

  function track(name, props = {}) {
    try {
      if (!enabled || !CLIENT_EVENTS.includes(name)) return null;
      const count = read(ss, CKEY, 0);
      if (count >= cfg.maxEventsPerSession) return null;
      write(ss, CKEY, count + 1);
      const ts = now();
      const e = {
        event_id: uuid(rnd), session_id: sid, ts, name, os: dev.os, device_class: dev.device_class,
        state: getState(), path: (win.location && win.location.pathname) || '',
        day: new Date(ts - 7 * 3600e3).toISOString().slice(0, 10), // America/Phoenix (no DST)
        props,
      };
      const q = read(ls, QKEY, []);
      q.push(e);
      write(ls, QKEY, q.slice(-200));
      if (q.length >= cfg.batchSize) flush(); else schedule(cfg.flushIntervalMs);
      return e;
    } catch (err) { return null; }
  }
  function schedule(ms) { if (!timer) timer = timers.set(() => { timer = null; flush(); }, ms); }

  async function send(batch, keepalive) {
    const fsUrl = `https://firestore.googleapis.com/v1/projects/${cfg.firebase.projectId}/databases/(default)/documents:batchWrite?key=${encodeURIComponent(cfg.firebase.apiKey)}`;
    const phUrl = cfg.posthog.host.replace(/\/$/, '') + '/batch/';
    // Firebase is canonical: its success decides whether the batch leaves the queue. batchWrite is
    // non-atomic; per-document "already exists" on a retry means it was stored the first time.
    const r = await doFetch(fsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(firestoreBody(cfg, batch)), keepalive, mode: 'cors' });
    if (!r || !r.ok) throw new Error('firestore ' + (r && r.status));
    try { await doFetch(phUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(posthogBody(cfg, batch)), keepalive }); } catch (e) { /* PostHog is secondary */ }
  }

  async function flush() {
    if (!enabled || flushing) return;
    const q = read(ls, QKEY, []);
    if (!q.length) return;
    if (win.navigator && win.navigator.onLine === false) return; // the "online" listener retries
    flushing = true;
    const batch = q.slice(0, cfg.batchSize);
    try {
      await send(batch, false);
      const ids = new Set(batch.map((e) => e.event_id));
      write(ls, QKEY, read(ls, QKEY, []).filter((e) => !ids.has(e.event_id)));
      retryMs = 0;
      if (read(ls, QKEY, []).length) schedule(0);
    } catch (e) {
      retryMs = Math.min(retryMs ? retryMs * 2 : 1000, 60000); // 1s, 2s, 4s ... 60s
      schedule(retryMs);
    } finally { flushing = false; }
  }

  /** pagehide: keepalive fetch to Firestore and sendBeacon to PostHog. The queue is kept until a
   *  later page load confirms (Firestore dedups by event_id document name), so nothing is lost. */
  function flushOnExit() {
    try {
      if (!enabled) return;
      const q = read(ls, QKEY, []);
      if (!q.length) return;
      const batch = q.slice(0, cfg.batchSize);
      const fsUrl = `https://firestore.googleapis.com/v1/projects/${cfg.firebase.projectId}/databases/(default)/documents:batchWrite?key=${encodeURIComponent(cfg.firebase.apiKey)}`;
      doFetch(fsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(firestoreBody(cfg, batch)), keepalive: true, mode: 'cors' }).catch(() => {});
      if (beacon) beacon(cfg.posthog.host.replace(/\/$/, '') + '/batch/', JSON.stringify(posthogBody(cfg, batch)));
    } catch (e) {}
  }

  return { track, flush, flushOnExit, sessionId: sid, enabled, device: dev, _retryMs: () => retryMs, _queue: () => read(ls, QKEY, []) };
}

// ---------- browser wiring (deferred, fail-silent) ----------
let inst = null;
const pending = [];
export function track(name, props) {
  if (inst) return inst.track(name, props);
  if (pending.length < 50) pending.push([name, props]);
  return null;
}

function boot() {
  try {
    if (typeof window === 'undefined' || !ANALYTICS_CONFIG.enabled) return;
    inst = createAnalytics({
      nav: navigator, win: window, local: localStorage, session: sessionStorage,
      fetch: (u, i) => fetch(u, i),
      sendBeacon: navigator.sendBeacon ? (u, d) => navigator.sendBeacon(u, new Blob([d], { type: 'text/plain' })) : null,
      getState: () => { try { const t = localStorage.getItem('b4u_pass_v1'); if (!t) return 'none'; const p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return p.exp * 1000 > Date.now() ? p.st : 'expired'; } catch (e) { return 'none'; } },
    });
    for (const [n, p] of pending.splice(0)) inst.track(n, p);
    inst.track('page_view', {});
    const t0 = Date.now();
    const seen = new Set();
    window.addEventListener('scroll', () => {
      const h = document.documentElement;
      const pct = Math.round(((h.scrollTop + window.innerHeight) / Math.max(h.scrollHeight, 1)) * 100);
      for (const m of [25, 50, 75, 100]) if (pct >= m && !seen.has(m)) { seen.add(m); inst.track('scroll_depth', { pct: m }); }
    }, { passive: true });
    document.addEventListener('click', (e) => {
      const a = e.target && e.target.closest && e.target.closest('a,button');
      if (a && (a.closest('.b4u-locked') || a.classList.contains('primary'))) inst.track('cta_click', { id: a.id || '', text: (a.textContent || '').trim().slice(0, 40) });
    }, true);
    window.addEventListener('online', () => inst.flush());
    window.addEventListener('pagehide', () => { inst.track('time_bucket', { bucket: timeBucket(Date.now() - t0) }); inst.flushOnExit(); });
    inst.flush();
    const cf = ANALYTICS_CONFIG.cloudflare.webAnalyticsToken;
    if (cf) {
      const s = document.createElement('script');
      s.defer = true; s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
      s.setAttribute('data-cf-beacon', JSON.stringify({ token: cf }));
      document.head.appendChild(s);
    }
  } catch (e) { /* analytics must never break the page */ }
}
if (typeof window !== 'undefined') {
  const go = () => (window.requestIdleCallback ? window.requestIdleCallback(boot, { timeout: 3000 }) : setTimeout(boot, 1500));
  if (document.readyState === 'complete') go(); else window.addEventListener('load', go, { once: true });
}
