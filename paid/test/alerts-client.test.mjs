// Lake alerts, web client: which channels an edit saves, push registration, sign-in changes on the pass page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('alerts-client.test: jsdom missing. Run: cd paid/test && npm install'); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
globalThis.__B4U_ALERTS_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/alerts-core.js');
const { startAlerts } = await import('../js/alerts.js');
const ON = { ...PAID_CONFIG, SOCIAL_ALERTS: true, WORKER_BASE: 'https://w.example' };
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0)); };
const sub = (...channels) => ({ channels });

test('channelsToSave: what this browser cannot show or never had on is kept, an explicit "off" is not', () => {
  const s = (a, boxes, wasOn) => C.channelsToSave(a, boxes, wasOn).join('+');
  assert.equal(s(null, { email: true, push: null }, false), 'email', 'new alert');
  assert.equal(s(null, { email: false, push: null }, false), '', 'nothing picked');
  assert.equal(s(sub('email', 'push'), { email: true, push: null }, false), 'email+push', 'no push support here: another browser keeps it');
  assert.equal(s(sub('email', 'push'), { email: true, push: false }, false), 'email+push', 'never on here: kept for the other browser');
  assert.equal(s(sub('email', 'push'), { email: true, push: false }, true), 'email', 'was on here and unticked: off');
  assert.equal(s(sub('email'), { email: true, push: true }, false), 'email+push');
  assert.equal(s(sub('email', 'apns'), { email: false, push: false }, false), 'apns', 'the iPhone app stays');
  assert.equal(s(sub('email'), { email: null, push: null }, false), 'email', 'email unavailable here is not "off"');
});

test('reachable and thresholdOptions', () => {
  const me = (devices, ch = {}) => ({ channels: { email: true, push: true, ...ch }, push: { devices } });
  assert.equal(C.reachable(me(0), sub('push')), false);
  assert.equal(C.reachable(me(1), sub('push')), true);
  assert.equal(C.reachable(me(1, { push: false }), sub('push')), false);
  assert.equal(C.reachable(me(0), sub('push', 'email')), true);
  assert.equal(C.reachable(me(0, { email: false }), sub('email')), false);
  const v = (cur) => C.thresholdOptions({ threshold: { min: 40, max: 95 } }, cur).map((o) => o.value);
  assert.equal(v(null).length, 12);
  assert.deepEqual(v(72).slice(5, 9), [65, 70, 72, 75]);
  assert.equal(v(70).length, 12, 'no duplicate');
  assert.equal(C.bellText({ threshold: 70 }, 'Saguaro', true).text, 'Alert on: 70+ (paused)');
});

function fakePush({ key = null } = {}) {
  const log = [];
  const mk = (k) => ({ endpoint: 'https://fcm.googleapis.com/x', options: { applicationServerKey: k && k.buffer }, unsubscribe: async () => { log.push('unsubscribe'); cur = null; return true; }, toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x' }) });
  let cur = key ? mk(key) : null;
  const reg = { pushManager: { getSubscription: async () => cur, subscribe: async (o) => { log.push('subscribe'); cur = mk(o.applicationServerKey); return cur; } } };
  return { log, on: () => !!cur, PushManager: function () {}, Notification: { requestPermission: async () => 'granted' }, navigator: { serviceWorker: { register: async () => reg, getRegistration: async () => reg } } };
}
test('enablePush: reuses a subscription for the same site key, replaces one made for an older key', async () => {
  const key = new Uint8Array(65).fill(4), b64 = Buffer.from(key).toString('base64url');
  const api = { pushOn: async () => ({ ok: true, body: { devices: 1 } }) };
  const same = fakePush({ key });
  assert.equal((await C.enablePush(api, b64, same)).ok, true);
  assert.deepEqual(same.log, []);
  const old = fakePush({ key: new Uint8Array(65).fill(9) });
  assert.equal((await C.enablePush(api, b64, old)).ok, true);
  assert.deepEqual(old.log, ['unsubscribe', 'subscribe']);
});

test('pass page: signing in shows the card, signing out removes it and stops this browser; flag off does nothing', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(readFileSync(path.join(ROOT, 'paid/pass.html'), 'utf8'), { url: 'https://b4u.fish/paid/pass.html' });
  const d = dom.window.document, card = d.getElementById('status-card');
  const push = fakePush({ key: new Uint8Array(65).fill(4) });
  const win = { ...push, MutationObserver: dom.window.MutationObserver, location: dom.window.location };
  let signed = false, calls = 0;
  const api = { me: async () => { calls++; return { ok: true, status: 200, body: { subscriptions: [], prefs: { quiet: null, paused: false }, can_subscribe: true, channels: { email: true, push: true }, push: { vapid_public_key: 'BAAA', devices: 1 }, lakes: [{ key: 'saguaro', name: 'Saguaro' }], threshold: { min: 40, max: 95, default: 70 }, limits: { max_subscriptions: 10, alerts_per_day: 3 } } }; } };
  assert.equal(await startAlerts(d, { config: PAID_CONFIG, api, win, signedIn: () => true }), null);
  await startAlerts(d, { config: ON, api, win, signedIn: () => signed });
  assert.equal(calls, 0, 'signed out: no request');
  signed = true; card.hidden = false; await settle();
  assert.equal(d.querySelectorAll('#alerts').length, 1);
  assert.equal(push.on(), true);
  signed = false; card.hidden = true; await settle();
  assert.equal(d.getElementById('alerts'), null);
  assert.equal(push.on(), false);
  signed = true; card.hidden = false; await settle();
  assert.equal(d.querySelectorAll('#alerts').length, 1, 'back once, not twice');
});
