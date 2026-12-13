// Two-device limit, client side: device id + header on every Worker call, the device_removed
// notice on the pass page (jsdom), the 3D / bite / free-page notices, and the
// "Not you? Sign out other devices" confirm flow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('devices.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const MESSAGE = 'You were signed out because your pass was used on another device';
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const ACCT = '0123456789abcdef0123456789abcdef';
const live = (st = 'trial') => tok({ sub: ACCT, st, exp: Math.floor(Date.now() / 1000) + 86400 });

class Mem {
  constructor(o = {}) { this.m = new Map(Object.entries(o)); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

const P = await import('../js/pass.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');

test('device id: random, persisted, well-formed; header name and exact message', () => {
  const s = new Mem();
  const a = P.getDeviceId(s);
  assert.match(a, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(P.getDeviceId(s), a, 'persisted');
  assert.notEqual(P.getDeviceId(new Mem()), a, 'random per browser');
  assert.deepEqual(P.deviceHeaders(s), { 'X-B4U-Device': a });
  assert.equal(P.getDeviceId(new Mem({ b4u_device_v1: '<bad>' })).length >= 16, true, 'bad stored value replaced');
  assert.equal(P.DEVICE_REMOVED_MESSAGE, MESSAGE);
});

test('noteAuthFailure: device_removed drops the token and remembers why; a new sign-in clears it', () => {
  const s = new Mem({ b4u_pass_v1: live() });
  assert.equal(P.noteAuthFailure(401, { error: 'device_removed' }, s), 'device_removed');
  assert.equal(P.getToken(s), null);
  assert.equal(P.signedOutReason(s), 'device_removed');
  P.setToken(live(), s);
  assert.equal(P.signedOutReason(s), null);
  assert.equal(P.noteAuthFailure(401, { error: 'signin' }, s), 'signin');
  assert.equal(P.signedOutReason(s), null);
  assert.equal(P.noteAuthFailure(402, {}, s), null);
});

test('authedFetch / workerFetch / refreshPass send the device header; refresh 401 device_removed -> signedOut', async () => {
  const saved = { ls: globalThis.localStorage, f: globalThis.fetch };
  const s = new Mem({ b4u_pass_v1: live() });
  const seen = [];
  globalThis.localStorage = s;
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), init }); return new Response(JSON.stringify({ error: 'device_removed' }), { status: 401 }); };
  try {
    await P.workerFetch('/auth/confirm', { method: 'POST' });
    await P.authedFetch('/checkout', { method: 'POST' });
    const st = await P.refreshPass();
    for (const c of seen) assert.equal(c.init.headers['X-B4U-Device'], P.getDeviceId(s), c.url);
    assert.ok(seen[1].init.headers.Authorization.startsWith('Bearer '));
    assert.ok(seen[2].url.endsWith('/pass/refresh'));
    assert.equal(st.state, 'none');
    assert.equal(st.signedOut, 'device_removed');
    assert.equal(P.getToken(s), null);
  } finally { globalThis.localStorage = saved.ls; globalThis.fetch = saved.f; }
});

test('every Worker call site goes through the device header', () => {
  const page = read('paid/js/pass-page.js');
  assert.ok(!/fetch\(workerUrl/.test(page), 'pass-page: no raw Worker fetch');
  assert.match(page, /workerFetch\(path/);
  const viewer = read('paid/js/viewer.js');
  assert.match(viewer, /const headers = DEMO \? \{\} : deviceHeaders\(\);/);
  for (const f of ['paid/js/bite-page.js', 'paid/js/gate.js', 'paid/js/viewer.js', 'paid/js/pass-page.js']) {
    assert.ok(!/WORKER_BASE[^\n]*fetch|fetch\([^)]*WORKER_BASE/.test(read(f)), f);
  }
});

test('free-page bar and 3D / bite pages carry the notice with a sign-in-again link', async () => {
  globalThis.__B4U_GATE_NO_AUTORUN = true;
  const { passBar } = await import('../js/gate.js');
  const el = (tag) => ({ tag, children: [], style: {}, attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { this.children.push(...c); } });
  const bar = passBar({ createElement: el }, { state: 'none', signedOut: 'device_removed' });
  assert.equal(bar.children[0].textContent.trim(), MESSAGE);
  assert.equal(bar.children[1].href, '/paid/pass.html');
  assert.equal(bar.children[1].textContent, 'Sign in again');
  assert.equal(passBar({ createElement: el }, { state: 'none' }), null);
  assert.match(read('paid/3d.html'), /id="lock-signedout"[^>]*hidden><b id="lock-signedout-text"><\/b> <a href="\.\/pass\.html">Sign in again<\/a>/);
  assert.match(read('paid/js/viewer.js'), /noteAuthFailure\(401/);
  assert.match(read('paid/js/bite-page.js'), /pass\.signedOut === 'device_removed'/);
});

// ---------- pass.html + pass-page.js in jsdom ----------
let n = 0;
async function passPage({ hash = '', storage = {}, worker }) {
  const dom = new JSDOM(read('paid/pass.html'), { url: 'https://b4u.fish/paid/pass.html' + hash, pretendToBeVisual: true });
  const w = dom.window;
  for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, init });
    if (url.includes('premium.json')) return new Response(JSON.stringify({ paid_features: ['3D'] }), { status: 200 });
    const [status, body] = worker(url.replace(PAID_CONFIG.WORKER_BASE, ''), init);
    return new Response(JSON.stringify(body), { status });
  };
  Object.assign(globalThis, { window: w, document: w.document, location: w.location, history: w.history, localStorage: w.localStorage, fetch: fetchImpl });
  w.confirm = () => true;
  const mod = await import('../js/pass-page.js?case=' + (++n));
  await mod.ready;
  return { w, d: w.document, calls, mod };
}
const shown = (d, id) => !d.getElementById(id).hidden;

test('pass page: device_removed on refresh shows exactly the notice, then "Sign in again" shows the sign-in form', { skip: !JSDOM }, async () => {
  const { w, d, calls } = await passPage({
    storage: { b4u_pass_v1: live() },
    worker: (p) => (p === '/pass/refresh' ? [401, { error: 'device_removed' }] : [404, {}]),
  });
  const refresh = calls.find((c) => c.url.endsWith('/pass/refresh'));
  assert.match(refresh.init.headers['X-B4U-Device'], /^[A-Za-z0-9_-]{16,64}$/);
  assert.ok(shown(d, 'signedout-card'));
  assert.equal(d.getElementById('signedout-text').textContent, MESSAGE);
  assert.ok(!shown(d, 'signin-card'));
  assert.ok(!shown(d, 'status-card'));
  assert.equal(w.localStorage.getItem('b4u_pass_v1'), null, 'local token cleared');
  d.getElementById('signin-again').click();
  assert.ok(!shown(d, 'signedout-card'));
  assert.ok(shown(d, 'signin-card'));
  assert.equal(d.activeElement, d.getElementById('email'));
  assert.equal(w.localStorage.getItem('b4u_pass_signed_out'), null);
});

test('pass page: a normal sign-in error is not the device notice; a valid pass shows status', { skip: !JSDOM }, async () => {
  let r = await passPage({ storage: { b4u_pass_v1: live() }, worker: () => [401, { error: 'signin' }] });
  assert.ok(!shown(r.d, 'signedout-card'));
  assert.ok(shown(r.d, 'signin-card'));
  const t = live('paid');
  r = await passPage({ storage: { b4u_pass_v1: t }, worker: () => [200, { token: t, state: 'paid' }] });
  assert.ok(!shown(r.d, 'signedout-card'));
  assert.ok(shown(r.d, 'status-card'));
});

test('pass page: #confirm sends the device header with the nonce', { skip: !JSDOM }, async () => {
  const t = live();
  const { d, calls } = await passPage({ hash: '#confirm=abcdefghijklmnop', worker: (p) => (p === '/auth/confirm' ? [200, { token: t, state: 'trial', trial_started: true }] : [404, {}]) });
  d.getElementById('confirm').click();
  await new Promise((res) => setTimeout(res, 20));
  const c = calls.find((x) => x.url.endsWith('/auth/confirm'));
  assert.equal(JSON.parse(c.init.body).nonce, 'abcdefghijklmnop');
  assert.match(c.init.headers['X-B4U-Device'], /^[A-Za-z0-9_-]{16,64}$/);
  assert.ok(shown(d, 'status-card'));
});

test('pass page: #signout opens a confirm card (no request until tapped), then POSTs once', { skip: !JSDOM }, async () => {
  const link = `${ACCT}.1900000000.nonceNONCEnonce12.sigsig`;
  const t = live();
  const { w, d, calls } = await passPage({
    hash: '#signout=' + link, storage: { b4u_pass_v1: t },
    worker: (p) => (p === '/devices/signout' ? [200, { ok: true, kept_this_device: false }] : p === '/pass/refresh' ? [200, { token: t }] : [404, {}]),
  });
  assert.ok(shown(d, 'signout-card'));
  assert.equal(calls.filter((c) => c.url.endsWith('/devices/signout')).length, 0, 'opening the link does nothing');
  d.getElementById('signout-confirm').click();
  await new Promise((res) => setTimeout(res, 20));
  const so = calls.filter((c) => c.url.endsWith('/devices/signout'));
  assert.equal(so.length, 1);
  assert.equal(so[0].init.method, 'POST');
  assert.equal(JSON.parse(so[0].init.body).link, link);
  assert.ok(so[0].init.headers['X-B4U-Device']);
  assert.ok(so[0].init.headers.Authorization);
  assert.ok(!shown(d, 'signout-card'));
  assert.match(d.getElementById('msg').textContent, /every device was signed out/);
  assert.equal(w.localStorage.getItem('b4u_pass_v1'), null, 'this browser (same account) signed out too');
});

test('pass page: a used or expired sign-out link shows a clear error', { skip: !JSDOM }, async () => {
  for (const [error, re] of [['link_used', /already used/], ['link_expired', /expired/], ['bad_link', /not valid/]]) {
    const { d } = await passPage({ hash: '#signout=x.1.y.z', worker: (p) => (p === '/devices/signout' ? [error === 'bad_link' ? 400 : 410, { error }] : [404, {}]) });
    d.getElementById('signout-confirm').click();
    await new Promise((res) => setTimeout(res, 20));
    assert.match(d.getElementById('msg').textContent, re, error);
  }
});
