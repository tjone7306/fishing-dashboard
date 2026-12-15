// "Who's going" client side (paid/js/plans.js, the bite page and the home lake-card chips). SOCIAL.md phase 1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('plans.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const live = (st = 'paid') => tok({ sub: '0123456789abcdef0123456789abcdef', st, exp: Math.floor(Date.now() / 1000) + 86400 });

globalThis.__B4U_GATE_NO_AUTORUN = true;
const P = await import('../js/plans.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');
const { applyGate, addGoingChips, phxToday } = await import('../js/gate.js');

test('ships ON (Tim OK Dec 13 2026 8:55 PM): client flag true, Worker var on, in step', () => {
  assert.equal(PAID_CONFIG.SOCIAL_PLANS, true);
  assert.equal(P.plansOn(PAID_CONFIG), true);
  assert.equal(P.plansOn({ SOCIAL_PLANS: true, WORKER_BASE: '' }), false, 'local demo mode: no Worker, no feature');
  assert.equal(P.plansOn({ SOCIAL_PLANS: true, WORKER_BASE: 'https://w.example' }), true);
  assert.match(read('worker/wrangler.toml'), /^SOCIAL_PLANS = "on"/m);
});

test('wording: banded only, never an exact 1 or 2', () => {
  assert.equal(P.chipText({ count: 30 }, 'Saguaro', 'tomorrow'), '30 members planning Saguaro tomorrow');
  assert.equal(P.chipText({ few: true }, 'Lake Pleasant', 'today'), 'A few members planning Lake Pleasant today');
  assert.equal(P.chipText(null, 'Saguaro', 'today'), '');
  assert.equal(P.chipText({ count: 2 }, 'Saguaro', 'today'), '', 'a bad server value below 3 is never shown');
  assert.equal(P.shortChip({ count: 1 }), '');
  assert.equal(P.shortChip({ count: 10 }), '10 going');
  assert.equal(P.shortChip({ few: true }), 'A few going');
  assert.equal(P.summaryLine({ pleasant: { few: true }, saguaro: { count: 30 }, bartlett: { count: 10 } },
    { saguaro: 'Saguaro Lake', bartlett: 'Bartlett', pleasant: 'Pleasant' }, 'tomorrow'),
  '30 members planning Saguaro Lake tomorrow, 10 at Bartlett, a few at Pleasant');
  assert.equal(P.summaryLine({}, {}, 'today'), '');
  assert.equal(P.dayWord('2026-12-13', '2026-12-13'), 'today');
  assert.equal(P.dayWord('2026-12-14', '2026-12-13'), 'tomorrow');
  assert.equal(P.dayWord('2026-12-19', '2026-12-13'), 'on Saturday');
  assert.equal(P.dayWord('2027-01-01', '2026-12-31'), 'tomorrow');
  assert.match(P.refusalText(403, { error: 'paid_only' }), /web pass members/);
  assert.match(P.refusalText(429, { error: 'rate_limited' }), /Too many/);
});

test('Arizona "today" for the home chips', () => {
  assert.equal(phxToday(Date.UTC(2026, 11, 14, 6, 59)), '2026-12-13');
  assert.equal(phxToday(Date.UTC(2026, 11, 14, 7, 0)), '2026-12-14');
});

test('home lake cards: chips only for lakes the Worker returned; idempotent', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(read('index.html'));
  const d = dom.window.document;
  let asked = null;
  const load = async (date) => { asked = date; return { ok: true, body: { lakes: { saguaro: { count: 30 }, bartlett: { few: true } } } }; };
  const now = Date.UTC(2026, 11, 13, 16);
  assert.equal(await addGoingChips(d, load, now), 2);
  assert.equal(asked, '2026-12-13');
  assert.equal(d.querySelector('#lake-saguaro .lk-name .b4u-going').textContent, '30 going today');
  assert.equal(d.querySelector('#lake-bartlett .lk-name .b4u-going').textContent, 'A few going today');
  assert.equal(d.querySelectorAll('.b4u-going').length, 2);
  assert.equal(await addGoingChips(d, load, now), 0, 'second run adds nothing');
  assert.equal(await addGoingChips(d, async () => ({ ok: false, status: 404, body: {} }), now), 0);
});

// SOCIAL_PLANS ships ON (see the first test), so this forces it off through the cfg applyGate accepts.
test('flag off: applyGate makes no /plans call even for a paid user', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(read('index.html'));
  const calls = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (u) => { calls.push(String(u)); return new Response('{}'); };
  try {
    applyGate(dom.window.document, { userAgent: 'x', maxTouchPoints: 0 }, { ...PAID_CONFIG, SOCIAL_PLANS: false }, live());
    await new Promise((r) => setTimeout(r, 10));
  } finally { globalThis.fetch = saved; }
  assert.deepEqual(calls.filter((u) => u.includes('/plans')), []);
  assert.equal(dom.window.document.querySelectorAll('.b4u-going').length, 0);
});

// ---------- bite page in jsdom ----------
const BITE = JSON.parse(read('lake/az/bite-statewide.json'));
let n = 0;
async function bitePage({ on, worker }) {
  const dom = new JSDOM(read('paid/bite.html'), { url: 'https://b4u.fish/paid/bite.html', pretendToBeVisual: true });
  const w = dom.window;
  w.localStorage.setItem('b4u_pass_v1', live('paid'));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    calls.push({ url, init });
    if (url.includes('bite-statewide.json')) return new Response(JSON.stringify(BITE), { status: 200 });
    const [status, body] = worker(url.replace(PAID_CONFIG.WORKER_BASE, ''), init);
    return new Response(JSON.stringify(body), { status });
  };
  Object.assign(globalThis, { window: w, document: w.document, location: w.location, localStorage: w.localStorage, fetch: fetchImpl });
  const saved = PAID_CONFIG.SOCIAL_PLANS;
  PAID_CONFIG.SOCIAL_PLANS = on;
  try {
    await import('../js/bite-page.js?case=' + (++n));
    for (let i = 0; i < 100 && !/^Updated/.test(w.document.getElementById('status').textContent); i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
  } finally { PAID_CONFIG.SOCIAL_PLANS = saved; }
  return { w, d: w.document, calls };
}

test('bite page, flag off: no button, no chip, no /plans call', { skip: !JSDOM }, async () => {
  const { d, calls } = await bitePage({ on: false, worker: (p) => (p === '/pass/refresh' ? [200, { token: live('paid') }] : [404, {}]) });
  assert.match(d.getElementById('status').textContent, /^Updated/);
  assert.ok(d.getElementById('going').hidden);
  assert.equal(d.getElementById('going').innerHTML, '');
  assert.equal(d.querySelectorAll('.going-chip').length, 0);
  assert.deepEqual(calls.filter((c) => c.url.includes('/plans')), []);
});

test('bite page, flag on: chip in the table, "Planning to go" marks and cancels', { skip: !JSDOM }, async () => {
  const today = BITE.today;
  let mine = [];
  const counts = { [(BITE.ranking_today[0] || BITE.lakes[0]).key]: { count: 12 } };
  const worker = (p, init) => {
    if (p === '/pass/refresh') return [200, { token: live('paid') }];
    if (p === '/plans/mine') return [200, { plans: mine }];
    if (p.startsWith('/plans/counts')) return [200, { date: today, lakes: counts }];
    if (p === '/plans/set') { const b = JSON.parse(init.body); mine = [b]; return [200, { ...b, moved_from: null }]; }
    if (p === '/plans/cancel') { mine = []; return [200, { cancelled: true }]; }
    return [404, {}];
  };
  const { d, calls } = await bitePage({ on: true, worker });
  const going = d.getElementById('going');
  assert.ok(!going.hidden);
  assert.equal(d.querySelectorAll('.going-chip').length, 1);
  assert.equal(d.querySelector('.going-chip').textContent, '12 going');
  assert.match(going.textContent, /12 members planning .+ today/);
  assert.match(going.textContent, /never who/);
  const auth = calls.find((c) => c.url.endsWith('/plans/mine'));
  assert.match(auth.init.headers['X-B4U-Device'], /^[A-Za-z0-9_-]{16,64}$/);
  assert.match(auth.init.headers.Authorization, /^Bearer /);
  d.getElementById('going-btn').click();
  for (let i = 0; i < 50 && !d.getElementById('going-cancel'); i++) await new Promise((r) => setTimeout(r, 5));
  const set = calls.find((c) => c.url.endsWith('/plans/set'));
  assert.deepEqual(JSON.parse(set.init.body), { lake: (BITE.ranking_today[0] || BITE.lakes[0]).key, date: today });
  assert.match(d.getElementById('going-btn').textContent, /Planning to go ✓/);
  d.getElementById('going-cancel').click();
  for (let i = 0; i < 50 && d.getElementById('going-cancel'); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(calls.some((c) => c.url.endsWith('/plans/cancel')));
  assert.equal(d.getElementById('going-btn').textContent, 'Planning to go');
});

test('bite page, flag on but Worker side off (404): nothing shown', { skip: !JSDOM }, async () => {
  const { d } = await bitePage({ on: true, worker: (p) => (p === '/pass/refresh' ? [200, { token: live('paid') }] : [404, { error: 'not_found' }]) });
  assert.ok(d.getElementById('going').hidden);
  assert.equal(d.querySelectorAll('.going-chip').length, 0);
});
