import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAnalytics, detectDevice, trackingAllowed, timeBucket, uuid, firestoreBody, posthogBody, CLIENT_EVENTS,
} from '../js/analytics.js';

class Store { constructor() { this.m = new Map(); } getItem(k) { return this.m.has(k) ? this.m.get(k) : null; } setItem(k, v) { this.m.set(k, String(v)); } removeItem(k) { this.m.delete(k); } }
const CFG = { enabled: true, firebase: { projectId: 'proj', apiKey: 'key', collection: 'paid_events' }, posthog: { host: 'https://ph.example', projectKey: 'phc_x' }, cloudflare: {}, maxEventsPerSession: 50, batchSize: 10, flushIntervalMs: 5000 };
const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  ipadMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
  androidPhone: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0 Mobile Safari/537.36',
  androidTab: 'Mozilla/5.0 (Linux; Android 14; SM-X710) Chrome/131.0 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0',
};
let seed = 0;
const rnd = (b) => { for (let i = 0; i < b.length; i++) b[i] = (seed++ * 37 + i * 11) & 255; return b; };

function harness(over = {}) {
  const calls = [], beacons = [], timers = [];
  let ok = true, t = Date.UTC(2026, 11, 13, 17, 0, 0);
  const a = createAnalytics({
    config: over.config || CFG,
    nav: over.nav || { userAgent: UA.win, maxTouchPoints: 0 },
    win: over.win || { location: { pathname: '/paid/3d.html' }, navigator: { onLine: true } },
    local: over.local || new Store(), session: over.session || new Store(),
    now: () => t, random: rnd,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: url.includes('posthog') || url.includes('ph.example') ? true : ok, status: ok ? 200 : 503 }; },
    sendBeacon: (u, d) => { beacons.push({ u, d }); return true; },
    timers: { set: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clear: () => {} },
    getState: () => 'trial',
  });
  return { a, calls, beacons, timers, setOk: (v) => { ok = v; }, tick: (ms) => { t += ms; } };
}
const fsCalls = (h) => h.calls.filter((c) => c.url.includes('firestore'));
const phCalls = (h) => h.calls.filter((c) => c.url.includes('ph.example'));

test('DNT and GPC switch tracking off entirely', () => {
  assert.equal(trackingAllowed({ doNotTrack: '1' }, {}), false);
  assert.equal(trackingAllowed({ globalPrivacyControl: true }, {}), false);
  assert.equal(trackingAllowed({}, { doNotTrack: '1' }), false);
  assert.equal(trackingAllowed({ doNotTrack: 'unspecified' }, {}), true);
  const h = harness({ nav: { userAgent: UA.win, globalPrivacyControl: true } });
  assert.equal(h.a.enabled, false);
  assert.equal(h.a.track('page_view'), null);
  return h.a.flush().then(() => assert.equal(h.calls.length, 0));
});

test('disabled config sends nothing', async () => {
  const h = harness({ config: { ...CFG, enabled: false } });
  assert.equal(h.a.track('page_view'), null);
  await h.a.flush();
  assert.equal(h.calls.length, 0);
});

test('OS / device detection incl. iPad reporting as Mac and userAgentData', () => {
  assert.deepEqual(detectDevice({ userAgent: UA.iphone, maxTouchPoints: 5 }), { os: 'ios', device_class: 'phone' });
  assert.deepEqual(detectDevice({ userAgent: UA.ipadMac, maxTouchPoints: 5 }), { os: 'ios', device_class: 'tablet' });
  assert.deepEqual(detectDevice({ userAgent: UA.ipadMac, maxTouchPoints: 0 }), { os: 'macos', device_class: 'desktop' });
  assert.deepEqual(detectDevice({ userAgent: UA.androidPhone }), { os: 'android', device_class: 'phone' });
  assert.deepEqual(detectDevice({ userAgent: UA.androidTab }), { os: 'android', device_class: 'tablet' });
  assert.deepEqual(detectDevice({ userAgent: UA.win }), { os: 'windows', device_class: 'desktop' });
  assert.deepEqual(detectDevice({ userAgent: 'x', userAgentData: { platform: 'Android', mobile: true } }), { os: 'android', device_class: 'phone' });
  assert.deepEqual(detectDevice({ userAgent: 'x', userAgentData: { platform: 'macOS', mobile: false }, maxTouchPoints: 0 }), { os: 'macos', device_class: 'desktop' });
});

test('event shape: event_id, session_id, timestamp, os/device_class, state; anonymous', () => {
  const h = harness();
  const e = h.a.track('lake_open', { lake: 'bartlett' });
  assert.match(e.event_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(e.session_id, h.a.sessionId);
  assert.equal(typeof e.ts, 'number');
  assert.equal(e.os, 'windows'); assert.equal(e.device_class, 'desktop'); assert.equal(e.state, 'trial');
  assert.equal(e.day, '2026-12-13');
  const s = JSON.stringify(e);
  assert.ok(!/ip|fingerprint|userAgent|email/i.test(Object.keys(e).join(',')), s);
  assert.equal(h.a.track('paid'), null, 'paid is server-side only');
  assert.equal(h.a.track('made_up'), null);
  assert.ok(CLIENT_EVENTS.includes('checkout_start'));
});

test('session id persists within the tab session only', () => {
  const session = new Store();
  const a = harness({ session }).a, b = harness({ session }).a, c = harness().a;
  assert.equal(a.sessionId, b.sessionId);
  assert.notEqual(a.sessionId, c.sessionId);
});

test('batched: one Firestore batchWrite + one PostHog batch for 10 events; uuid = event_id', async () => {
  const h = harness();
  const ids = [];
  for (let i = 0; i < 9; i++) ids.push(h.a.track('scroll_depth', { pct: i }).event_id);
  assert.equal(h.calls.length, 0, 'waits for the batch or the timer');
  assert.equal(h.timers[0].ms, 5000);
  ids.push(h.a.track('cta_click', { id: 'x' }).event_id);
  await new Promise((r) => setImmediate(r));
  assert.equal(fsCalls(h).length, 1);
  assert.match(fsCalls(h)[0].url, /documents:batchWrite\?key=key$/);
  const fs = JSON.parse(fsCalls(h)[0].init.body);
  assert.equal(fs.writes.length, 10);
  assert.ok(fs.writes[0].update.name.endsWith('/paid_events/' + ids[0]));
  assert.deepEqual(fs.writes[0].currentDocument, { exists: false });
  const ph = JSON.parse(phCalls(h)[0].init.body);
  assert.deepEqual(ph.batch.map((b) => b.uuid), ids);
  assert.equal(ph.batch[0].properties.$process_person_profile, false);
  assert.equal(h.a._queue().length, 0);
});

test('failure keeps the queue and retries with exponential backoff; online flush', async () => {
  const h = harness();
  h.setOk(false);
  h.a.track('page_view');
  await h.a.flush();
  assert.equal(h.a._queue().length, 1);
  assert.equal(h.a._retryMs(), 1000);
  await h.a.flush(); assert.equal(h.a._retryMs(), 2000);
  await h.a.flush(); assert.equal(h.a._retryMs(), 4000);
  for (let i = 0; i < 10; i++) await h.a.flush();
  assert.equal(h.a._retryMs(), 60000, 'capped');
  h.setOk(true);
  await h.a.flush();
  assert.equal(h.a._queue().length, 0);
  assert.equal(h.a._retryMs(), 0);
});

test('offline: no send until online', async () => {
  const win = { location: { pathname: '/' }, navigator: { onLine: false } };
  const h = harness({ win });
  h.a.track('page_view');
  await h.a.flush();
  assert.equal(h.calls.length, 0);
  win.navigator.onLine = true;
  await h.a.flush();
  assert.equal(fsCalls(h).length, 1);
});

test('queue survives a reload (localStorage) and is sent by the next page', async () => {
  const local = new Store(), session = new Store();
  const h1 = harness({ local, session });
  h1.setOk(false);
  h1.a.track('page_view'); await h1.a.flush();
  const h2 = harness({ local, session });
  await h2.a.flush();
  assert.equal(JSON.parse(fsCalls(h2)[0].init.body).writes.length, 1);
  assert.equal(h2.a._queue().length, 0);
});

test('cap of 50 events per session', () => {
  const h = harness();
  let n = 0;
  for (let i = 0; i < 70; i++) if (h.a.track('scroll_depth', { i })) n++;
  assert.equal(n, 50);
});

test('pagehide: keepalive fetch to Firestore + sendBeacon to PostHog', () => {
  const h = harness();
  h.a.track('time_bucket', { bucket: timeBucket(45000) });
  h.a.flushOnExit();
  assert.equal(fsCalls(h)[0].init.keepalive, true);
  assert.equal(h.beacons.length, 1);
  assert.equal(h.beacons[0].u, 'https://ph.example/batch/');
  assert.equal(JSON.parse(h.beacons[0].d).batch[0].properties.bucket, '30-60s');
});

test('fail-silent: throwing storage and fetch never throw to the page', async () => {
  const bad = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  const a = createAnalytics({ config: CFG, nav: { userAgent: UA.win }, win: {}, local: bad, session: bad, random: rnd, fetch: () => { throw new Error('boom'); }, timers: { set: () => 0 } });
  assert.doesNotThrow(() => a.track('page_view'));
  await a.flush();
  assert.doesNotThrow(() => a.flushOnExit());
});

test('helpers: time buckets, uuid v4, body encoders', () => {
  assert.deepEqual([5e3, 15e3, 45e3, 90e3, 300e3, 9e5].map(timeBucket), ['0-10s', '10-30s', '30-60s', '1-3m', '3-10m', '10m+']);
  assert.match(uuid(rnd), /^[0-9a-f-]{36}$/);
  const ev = { event_id: 'e1', session_id: 's', ts: 0, name: 'n', props: { lake: 'x', n: 2, f: 1.5, b: true } };
  const fs = firestoreBody(CFG, [ev]).writes[0].update.fields;
  assert.deepEqual(fs.p_n, { integerValue: '2' });
  assert.deepEqual(fs.p_f, { doubleValue: 1.5 });
  assert.deepEqual(fs.p_b, { booleanValue: true });
  assert.equal(posthogBody(CFG, [ev]).batch[0].timestamp, '1970-01-01T00:00:00.000Z');
});
