// "Your lake turned on" alerts, web client (paid/js/alerts-core.js, alerts.js, alerts-boot.js, paid/alerts-sw.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('alerts.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

globalThis.__B4U_ALERTS_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/alerts-core.js');
const { shouldLoad } = await import('../js/alerts-boot.js');
const { mountAlerts } = await import('../js/alerts.js');

const ON = { ...PAID_CONFIG, SOCIAL_ALERTS: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error) => ({ ok: false, status, body: { error } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

const LAKES = [{ key: 'saguaro', name: 'Saguaro' }, { key: 'roosevelt', name: 'Roosevelt' }, { key: 'apache', name: 'Apache' }];
function meBody(over = {}) {
  return {
    subscriptions: [], prefs: { quiet: null, paused: false }, can_subscribe: true, blocked_reason: null,
    channels: { email: true, push: false, apns: false }, push: { vapid_public_key: null, devices: 0 },
    lakes: LAKES, presets: [55, 70, 85], threshold: { min: 40, max: 95, default: 70, hysteresis: 8 },
    limits: { max_subscriptions: 10, alerts_per_day: 3 }, ...over,
  };
}
/** A fake Worker API that records calls and keeps state like the real one. */
function fakeApi(start = meBody()) {
  const st = structuredClone(start);
  const calls = [];
  let n = 0;
  const rec = (name, ...a) => calls.push([name, ...a]);
  return {
    calls, st,
    me: async () => { rec('me'); return ok(structuredClone(st)); },
    create: async (b) => { rec('create', b); const s = { id: `s${++n}`, lake: b.lake, threshold: b.threshold, channels: b.channels, quiet: null, paused: false }; st.subscriptions.push(s); return ok({ subscription: s }); },
    update: async (id, b) => { rec('update', id, b); const s = st.subscriptions.find((x) => x.id === id); Object.assign(s, b); return ok({ subscription: s }); },
    remove: async (id) => { rec('remove', id); st.subscriptions = st.subscriptions.filter((x) => x.id !== id); return ok({ deleted: true }); },
    prefs: async (b) => { rec('prefs', b); Object.assign(st.prefs, b); return ok({ prefs: st.prefs }); },
    stopAll: async () => { rec('stopAll'); st.subscriptions = []; return ok({ deleted: true }); },
    pushOn: async (s) => { rec('pushOn', s); st.push.devices++; return ok({ devices: st.push.devices }); },
    pushOff: async (e) => { rec('pushOff', e); st.push.devices = Math.max(0, st.push.devices - 1); return ok({}); },
    test: async (ch) => { rec('test', ch); return ok({ sent: true }); },
  };
}
function biteDom(selected = 'saguaro', hash = '') {
  const dom = new JSDOM(read('paid/bite.html'), { url: `https://b4u.fish/paid/bite.html${hash}` });
  const d = dom.window.document;
  d.getElementById('table').innerHTML = LAKES.map((l) => `<button class="row${l.key === selected ? ' sel' : ''}" data-key="${l.key}" type="button">${l.name}</button>`).join('');
  return dom;
}
function passDom(hash = '') {
  return new JSDOM(read('paid/pass.html'), { url: `https://b4u.fish/paid/pass.html${hash}` });
}

// ---------- flags ----------
test('ships OFF in the web config and the Worker, and both pages load only the boot file', () => {
  assert.equal(PAID_CONFIG.SOCIAL_ALERTS, false);
  assert.equal(C.alertsOn(PAID_CONFIG), false);
  assert.equal(shouldLoad(PAID_CONFIG), false);
  assert.equal(shouldLoad({ SOCIAL_ALERTS: true, WORKER_BASE: '' }), false, 'local demo mode: no Worker, no alerts');
  assert.equal(shouldLoad(ON), true);
  assert.match(read('worker/wrangler.toml'), /^SOCIAL_ALERTS = "off"/m);
  for (const f of ['paid/pass.html', 'paid/bite.html']) assert.match(read(f), /<script type="module" src="\.\/js\/alerts-boot\.js"><\/script>/, f);
  // nothing else in the shipped HTML mentions alerts (no markup to hide, no CSS link)
  for (const f of ['paid/pass.html', 'paid/bite.html']) assert.equal((read(f).match(/alert/gi) || []).length, 1, f);
  assert.doesNotMatch(read('index.html'), /alerts-boot|alerts-sw/);
});

test('boot file: flag off imports nothing (only the config import)', () => {
  const src = read('paid/js/alerts-boot.js');
  assert.deepEqual(src.match(/import\b[ (]'?[^'\n]*'?/g).length, 2); assert.match(src, /^import { PAID_CONFIG } from '.\/paid-config.js';$/m); assert.match(src, /import\('.\/alerts.js'\)/);
  assert.match(src, /if \(shouldLoad\(\) &&/);
});

test('flag off / signed out / not allowed: nothing changes and no request', { skip: !JSDOM }, async () => {
  for (const dom of [biteDom(), passDom()]) {
    const d = dom.window.document;
    const before = d.documentElement.outerHTML;
    const api = fakeApi();
    assert.equal(await mountAlerts(d, { config: PAID_CONFIG, api, signedIn: true, win: dom.window }), null);
    assert.equal(await mountAlerts(d, { config: ON, api, signedIn: false, win: dom.window }), null);
    assert.equal(api.calls.length, 0);
    const blocked = { me: async () => ok(meBody({ can_subscribe: false, blocked_reason: 'paid_only' })) };
    assert.equal(await mountAlerts(d, { config: ON, api: blocked, signedIn: true, win: dom.window }), null);
    assert.equal(await mountAlerts(d, { config: ON, api: { me: async () => no(404, 'not_found') }, signedIn: true, win: dom.window }), null);
    assert.equal(d.documentElement.outerHTML, before);
  }
});

// ---------- pure helpers ----------
test('words: tiers, thresholds, clock, quiet hours, bell, channels, errors', () => {
  assert.equal(C.tierWord(85), 'Drop everything');
  assert.equal(C.tierWord(70), 'Solid bite');
  assert.equal(C.tierWord(55), 'Workable');
  assert.equal(C.tierWord(40), 'Tough day');
  const opts = C.thresholdOptions(meBody());
  assert.equal(opts[0].value, 40);
  assert.equal(opts.at(-1).value, 95);
  assert.equal(opts.length, 12);
  assert.equal(opts.find((o) => o.value === 70).label, '70+ (Solid bite)');
  assert.equal(C.clock(0), '12:00 AM');
  assert.equal(C.clock(750), '12:30 PM');
  assert.equal(C.clock(1260), '9:00 PM');
  assert.equal(C.halfHours().length, 48);
  assert.equal(C.quietText(null), 'No quiet hours');
  assert.equal(C.quietText({ start: 1260, end: 360 }), 'Quiet 9:00 PM to 6:00 AM (Arizona time)');
  assert.deepEqual(C.bellText(null, 'Saguaro'), { on: false, text: 'Alert me when it turns on', label: 'Alert me when Saguaro turns on' });
  assert.equal(C.bellText({ threshold: 70, paused: true }, 'Saguaro').text, 'Alert on: 70+ (paused)');
  assert.equal(C.channelsText(['email', 'push']), 'email + browser');
  assert.equal(C.lakeName(meBody(), 'roosevelt'), 'Roosevelt');
  assert.equal(C.lakeName(meBody(), 'zzz'), 'zzz');
  assert.equal(C.errorText(no(409, 'too_many')), 'You have the most lake alerts allowed. Remove one to add another.');
  assert.equal(C.errorText({ ok: false, status: 0, body: {} }), 'No connection. Try again.');
  assert.equal(C.errorText(no(500, 'x')), 'Something went wrong. Try again.');
});

test('VAPID key bytes and push support detection', () => {
  const raw = Uint8Array.from({ length: 65 }, (_, i) => (i * 37) & 255);
  const b64 = Buffer.from(raw).toString('base64url');
  assert.deepEqual([...C.keyBytes(b64)], [...raw]);
  assert.equal(C.pushSupported({}), false);
  assert.equal(C.pushSupported({ navigator: { serviceWorker: {} }, PushManager: function () {}, Notification: function () {} }), true);
});

test('api paths and bodies', async () => {
  const seen = [];
  const f = async (p, init) => { seen.push([p, init.method, init.body || null]); return { ok: true, status: 200, json: async () => ({}) }; };
  const api = C.alertsApi(f);
  await api.me(); await api.create({ lake: 'saguaro', threshold: 70, channels: ['email'] });
  await api.update('a/b', { paused: true }); await api.remove('s1'); await api.prefs({ paused: true });
  await api.stopAll(); await api.pushOff('https://x'); await api.test('email');
  assert.deepEqual(seen.map((s) => `${s[1]} ${s[0]}`), [
    'GET /alerts/me', 'POST /alerts/subscriptions', 'POST /alerts/subscriptions/a%2Fb', 'POST /alerts/subscriptions/s1/delete',
    'POST /alerts/prefs', 'POST /alerts/unsubscribe-all', 'POST /alerts/push/unsubscribe', 'POST /alerts/test']);
  assert.deepEqual(JSON.parse(seen[1][2]), { lake: 'saguaro', threshold: 70, channels: ['email'] });
  const down = await C.call('/alerts/me', { fetchFn: async () => { throw new Error('offline'); } });
  assert.deepEqual(down, { ok: false, status: 0, body: {} });
});

test('enablePush: permission, scoped worker, subscription sent to the Worker', async () => {
  const reg = { pushManager: { getSubscription: async () => null, subscribe: async (o) => { reg.opts = o; return { toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'p', auth: 'a' } }) }; } } };
  let scope = null;
  const win = { navigator: { serviceWorker: { register: async (u, o) => { scope = [u, o.scope]; return reg; } } }, PushManager: function () {},
    Notification: { requestPermission: async () => 'granted' } };
  const api = fakeApi();
  const key = Buffer.from(new Uint8Array(65).fill(4)).toString('base64url');
  const r = await C.enablePush(api, key, win);
  assert.equal(r.ok, true);
  assert.deepEqual(scope, ['./alerts-sw.js', './alerts-push/']);
  assert.equal(reg.opts.userVisibleOnly, true);
  assert.equal(reg.opts.applicationServerKey.length, 65);
  assert.equal(api.calls[0][0], 'pushOn');
  win.Notification.requestPermission = async () => 'denied';
  assert.deepEqual(await C.enablePush(api, key, win), { ok: false, reason: 'denied' });
  assert.deepEqual(await C.enablePush(api, '', win), { ok: false, reason: 'unsupported' });
});

// ---------- bite page bell ----------
test('bite page: bell follows the picked lake; create, edit, remove', { skip: !JSDOM }, async () => {
  const dom = biteDom('saguaro');
  const d = dom.window.document;
  const api = fakeApi();
  const ui = await mountAlerts(d, { config: ON, api, signedIn: true, win: dom.window });
  assert.ok(ui);
  assert.ok(d.getElementById('b4u-alerts-css'), 'stylesheet added only when mounted');
  const bell = d.getElementById('b4u-alert-bell');
  assert.equal(bell.textContent, 'Alert me when it turns on');
  assert.equal(bell.getAttribute('aria-label'), 'Alert me when Saguaro turns on');
  assert.equal(bell.getAttribute('aria-expanded'), 'false');
  bell.click();
  assert.equal(bell.getAttribute('aria-expanded'), 'true');
  const panel = d.getElementById('b4u-alert-panel');
  assert.equal(panel.hidden, false);
  assert.equal(d.getElementById('b4u-alert-threshold').value, '70');
  assert.equal(d.activeElement.id, 'b4u-alert-threshold');
  assert.equal(d.getElementById('b4u-alert-email').checked, true);
  assert.equal(d.getElementById('b4u-alert-push').disabled, true, 'push off on the Worker: box disabled');
  d.getElementById('b4u-alert-threshold').value = '85';
  [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Turn on alert').click();
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'create')[1], { lake: 'saguaro', threshold: 85, channels: ['email'] });
  assert.equal(panel.hidden, true);
  assert.equal(bell.textContent, 'Alert on: 85+');
  assert.ok(bell.classList.contains('on'));
  assert.match(d.querySelector('.b4u-alert-status').textContent, /Saguaro reaches 85/);
  // no channel picked: refuses locally
  bell.click();
  d.getElementById('b4u-alert-email').checked = false;
  [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  await settle();
  assert.equal(d.querySelector('.b4u-alert-err').textContent, 'Pick email, this browser, or both.');
  assert.equal(api.calls.filter((c) => c[0] === 'update').length, 0);
  // remove
  [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Remove alert').click();
  await settle();
  assert.equal(api.calls.find((c) => c[0] === 'remove')[1], 's1');
  assert.equal(bell.textContent, 'Alert me when it turns on');
  // picking another lake in the table moves the bell (MutationObserver on the class change)
  d.querySelector('button.row.sel').classList.remove('sel');
  d.querySelector('button.row[data-key="roosevelt"]').classList.add('sel');
  await settle();
  assert.equal(bell.getAttribute('aria-label'), 'Alert me when Roosevelt turns on');
});

test('bite page: server error is shown, push box enabled only when the Worker and the browser can', { skip: !JSDOM }, async () => {
  const dom = biteDom('apache');
  const d = dom.window.document;
  const api = fakeApi(meBody({ channels: { email: true, push: true, apns: false }, push: { vapid_public_key: 'BAAA', devices: 0 } }));
  api.create = async () => no(409, 'too_many');
  await mountAlerts(d, { config: ON, api, signedIn: true, win: dom.window });
  d.getElementById('b4u-alert-bell').click();
  assert.equal(d.getElementById('b4u-alert-push').disabled, true, 'jsdom has no PushManager');
  assert.match(d.getElementById('b4u-alert-panel').textContent, /add b4u\.fish to your Home Screen/);
  [...d.querySelectorAll('#b4u-alert-panel button')].find((b) => b.textContent === 'Turn on alert').click();
  await settle();
  assert.equal(d.querySelector('.b4u-alert-err').textContent, 'You have the most lake alerts allowed. Remove one to add another.');
});

test('bite page: #lake=<key> from an alert picks that lake', { skip: !JSDOM }, async () => {
  const dom = biteDom('saguaro', '#lake=roosevelt');
  const d = dom.window.document;
  const clicked = [];
  for (const b of d.querySelectorAll('button.row')) b.addEventListener('click', () => {
    clicked.push(b.dataset.key);
    d.querySelector('button.row.sel').classList.remove('sel'); b.classList.add('sel');
  });
  await mountAlerts(d, { config: ON, api: fakeApi(), signedIn: true, win: dom.window });
  await settle();
  assert.deepEqual(clicked, ['roosevelt']);
  assert.equal(d.getElementById('b4u-alert-bell').getAttribute('aria-label'), 'Alert me when Roosevelt turns on');
  // a hostile hash is ignored
  const d2 = biteDom('saguaro', '#lake="]x').window.document;
  await mountAlerts(d2, { config: ON, api: fakeApi(), signedIn: true, win: d2.defaultView });
});

test('bite page: lake not in the alert list hides the bell', { skip: !JSDOM }, async () => {
  const dom = biteDom('saguaro');
  const d = dom.window.document;
  await mountAlerts(d, { config: ON, api: fakeApi(meBody({ lakes: [{ key: 'apache', name: 'Apache' }] })), signedIn: true, win: dom.window });
  assert.equal(d.getElementById('b4u-alert-bell').hidden, true);
});

// ---------- pass page card ----------
test('pass page: card lists, adds, pauses, edits and removes alerts', { skip: !JSDOM }, async () => {
  const dom = passDom();
  const d = dom.window.document;
  const api = fakeApi(meBody({ subscriptions: [{ id: 'a1', lake: 'roosevelt', threshold: 70, channels: ['email'], quiet: null, paused: false }] }));
  await mountAlerts(d, { config: ON, api, signedIn: true, win: dom.window });
  await settle();
  const card = d.getElementById('alerts');
  assert.ok(card);
  assert.equal(d.getElementById('status-card').nextElementSibling, card, 'right after the pass status');
  assert.equal(card.getAttribute('aria-labelledby'), 'b4u-alerts-h');
  assert.match(card.textContent, /Roosevelt/);
  assert.match(card.textContent, /never sell or share/);
  assert.match(card.textContent, /At most 3 alerts a day/);
  // add
  const lk = d.getElementById('b4u-alert-add-lake');
  assert.deepEqual([...lk.options].map((o) => o.value), ['saguaro', 'apache'], 'lakes already followed are not offered');
  lk.value = 'apache';
  d.getElementById('b4u-alert-add-t').value = '55';
  card.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'create')[1], { lake: 'apache', threshold: 55, channels: ['email'] });
  assert.match(d.getElementById('alerts').textContent, /Alert added for Apache\./);
  // threshold change
  const t = d.getElementById('b4u-alert-t-a1');
  t.value = '85'; t.dispatchEvent(new dom.window.Event('change'));
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'update'), ['update', 'a1', { threshold: 85 }]);
  // pause
  [...d.querySelectorAll('#alerts button')].find((b) => b.getAttribute('aria-label') === 'Pause Roosevelt alert').click();
  await settle();
  assert.deepEqual(api.calls.filter((c) => c[0] === 'update').at(-1), ['update', 'a1', { paused: true }]);
  assert.ok([...d.querySelectorAll('#alerts button')].some((b) => b.getAttribute('aria-label') === 'Resume Roosevelt alert'));
  // remove
  [...d.querySelectorAll('#alerts button')].find((b) => b.getAttribute('aria-label') === 'Remove Roosevelt alert').click();
  await settle();
  assert.ok(api.calls.some((c) => c[0] === 'remove' && c[1] === 'a1'));
  // stop all
  [...d.querySelectorAll('#alerts button')].find((b) => b.textContent === 'Stop all alerts').click();
  await settle();
  assert.ok(api.calls.some((c) => c[0] === 'stopAll'));
  assert.match(d.getElementById('alerts').textContent, /No lake alerts yet/);
  assert.equal([...d.querySelectorAll('#alerts button')].some((b) => b.textContent === 'Stop all alerts'), false);
});

test('pass page: quiet hours, pause all, test email', { skip: !JSDOM }, async () => {
  const dom = passDom();
  const d = dom.window.document;
  const api = fakeApi();
  await mountAlerts(d, { config: ON, api, signedIn: true, win: dom.window });
  await settle();
  assert.equal(d.getElementById('b4u-alert-quiet-start').disabled, true);
  const q = d.getElementById('b4u-alert-quiet-on');
  q.checked = true; q.dispatchEvent(new dom.window.Event('change'));
  await settle();
  assert.deepEqual(api.calls.find((c) => c[0] === 'prefs')[1], { quiet: { start: 1260, end: 360 } });
  assert.equal(d.getElementById('b4u-alert-quiet-start').disabled, false);
  const p = d.getElementById('b4u-alert-pause');
  p.checked = true; p.dispatchEvent(new dom.window.Event('change'));
  await settle();
  assert.deepEqual(api.calls.filter((c) => c[0] === 'prefs').at(-1)[1], { paused: true });
  assert.match(d.getElementById('alerts').textContent, /All alerts paused\./);
  [...d.querySelectorAll('#alerts button')].find((b) => b.textContent === 'Send me a test email').click();
  await settle();
  assert.deepEqual(api.calls.filter((c) => c[0] === 'test').at(-1), ['test', 'email']);
  assert.match(d.getElementById('alerts').textContent, /Test email sent\./);
});

test('pass page: limit reached hides "Add"; Worker strings never become markup', { skip: !JSDOM }, async () => {
  const dom = passDom();
  const d = dom.window.document;
  const evil = '<img src=x onerror=alert(1)>';
  const subs = [{ id: 'z', lake: 'saguaro', threshold: 70, channels: ['email'], quiet: null, paused: false }];
  await mountAlerts(d, { config: ON, api: fakeApi(meBody({ subscriptions: subs, lakes: [{ key: 'saguaro', name: evil }, ...LAKES.slice(1)], limits: { max_subscriptions: 1, alerts_per_day: 3 } })), signedIn: true, win: dom.window });
  await settle();
  assert.equal(d.getElementById('b4u-alert-add-lake'), null);
  assert.equal(d.querySelector('#alerts img'), null);
  assert.ok(d.getElementById('alerts').textContent.includes(evil));
});

// ---------- service worker ----------
function loadSw(origin = 'https://b4u.fish') {
  const on = {};
  const shown = [], opened = [];
  const self = {
    location: { origin },
    addEventListener: (t, f) => { on[t] = f; },
    skipWaiting: () => {},
    registration: { showNotification: async (title, o) => { shown.push({ title, ...o }); } },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async (u) => { opened.push(u); } },
  };
  const ctx = { self, URL, module: { exports: {} } };
  vm.runInNewContext(read('paid/alerts-sw.js'), ctx);
  return { on, shown, opened, mod: ctx.module.exports };
}
test('service worker: only push + notification taps, never fetch; opens only this site', async () => {
  const src = read('paid/alerts-sw.js');
  assert.doesNotMatch(src, /addEventListener\('fetch'/);
  assert.doesNotMatch(src, /caches\./);
  const sw = loadSw();
  assert.deepEqual(Object.keys(sw.on).sort(), ['activate', 'install', 'notificationclick', 'push']);
  let wait;
  sw.on.push({ data: { json: () => ({ title: 'Saguaro turned on', body: 'Bite score 82 today.', url: '/paid/bite.html#lake=saguaro', tag: 'b4u-alert-saguaro-2026-12-14' }) }, waitUntil: (p) => { wait = p; } });
  await wait;
  assert.equal(sw.shown[0].title, 'Saguaro turned on');
  assert.equal(sw.shown[0].tag, 'b4u-alert-saguaro-2026-12-14');
  assert.equal(sw.shown[0].data.url, 'https://b4u.fish/paid/bite.html#lake=saguaro');
  sw.on.notificationclick({ notification: { close() {}, data: sw.shown[0].data }, waitUntil: (p) => { wait = p; } });
  await wait;
  assert.deepEqual(sw.opened, ['https://b4u.fish/paid/bite.html#lake=saguaro']);
  // off-site links and junk payloads fall back to the bite page
  assert.equal(sw.mod.safeUrl('https://evil.example/x', 'https://b4u.fish'), 'https://b4u.fish/paid/bite.html');
  assert.equal(sw.mod.safeUrl('javascript:alert(1)', 'https://b4u.fish'), 'https://b4u.fish/paid/bite.html');
  assert.deepEqual({ ...sw.mod.parse({ json: () => { throw new Error('bad'); } }) }, { title: 'b4u.fish', body: 'A lake you follow turned on.', url: '', tag: 'b4u-alert' });
  assert.equal(sw.mod.parse({ json: () => ({ title: 'x'.repeat(500) }) }).title.length, 120);
  assert.equal(sw.mod.parse(null).title, 'b4u.fish');
});

test('the push worker is published with the site (not excluded by the build) and the site sw.js is unchanged', () => {
  assert.doesNotMatch(read('scripts/build_site.sh'), /alerts-sw|paid\/js'/);
  assert.doesNotMatch(read('sw.js'), /alert/i);
});
