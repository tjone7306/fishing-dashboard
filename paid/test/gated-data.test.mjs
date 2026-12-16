// paid/js/gated-data.js on the real published pages (scripts/gated_hook.py --force-on): flag off, prompts,
// Worker data, outage. The DOM tests need jsdom (dev only):  cd paid/test && npm install
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

globalThis.__B4U_GATE_NO_AUTORUN = true;
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const G = await import('../js/gated-data.js');
const { setToken, getToken } = await import('../js/pass.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');
let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { /* DOM tests skip */ }
const dom = { skip: JSDOM ? false : 'jsdom missing' };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ON = { ...PAID_CONFIG, GATE_CORE_LAKE_DATA: true };
const NOW = Date.parse('2026-12-15T12:30:00-07:00');
const nav = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' };
const tok = (st, days, age = 0) => 'v1.' + Buffer.from(JSON.stringify({ sub: 'a', st, iat: NOW / 1000 - age * 86400, exp: NOW / 1000 + days * 86400 })).toString('base64url') + '.sig';
const LAKE = {
  key: 'bartlett', slug: 'bartlett', name: 'Bartlett', elevation_ft: 1790.5, below_full_ft: 7.5, percent_full: 91, storage_af: 160000, status: 'Near full',
  flows: { inflow_cfs: null, outflow_cfs: 1239, stale: false }, bite: { date: '2026-12-15', score: 64, verdict: 'Workable day', best_window: '5:00 AM – 7:00 AM' },
  air: { observed: { time: '2026-12-15T12:11:00-07:00', temp_f: 54 }, station: { name: 'Tonto Basin', distance_mi: 19.4 } },
  wind: { speed_mph: 3, gust_mph: 12, dir_text: 'N', as_of: '2026-12-15T12:11:00-07:00', windward_bank: 'S bank' }, level_note: 'Ramp <b>closed</b>', alerts: [],
  hourly: [12, 13, 14].map((h) => ({ time: `2026-12-15T${h}:00:00-07:00`, temp_f: 50 + h, wind_mph: 4, wind_dir: 'S' })),
};

function page(rel, scripts = false) {
  const d = mkdtempSync(path.join(tmpdir(), 'gated-'));
  try {
    mkdirSync(path.join(d, path.dirname(rel)), { recursive: true });
    mkdirSync(path.join(d, 'paid/js'), { recursive: true });
    copyFileSync(path.join(ROOT, rel), path.join(d, rel));
    copyFileSync(path.join(ROOT, 'paid/js/paid-config.js'), path.join(d, 'paid/js/paid-config.js'));
    execFileSync('python3', [path.join(ROOT, 'scripts/gated_hook.py'), '--site-dir', d, '--force-on']);
    const html = readFileSync(path.join(d, rel), 'utf8');
    return new JSDOM(html, { url: 'https://b4u.fish/' + rel.replace('index.html', '') }).window.document;
  } finally { rmSync(d, { recursive: true, force: true }); }
}
const BART = 'lake/az/bartlett/index.html';
const run = (doc, p, load, renew = () => { throw new Error('no renewal expected'); }) => G.runGate({ doc, path: p, cfg: ON, nav, nowMs: NOW, load, renew });
const never = async () => { throw new Error('no request expected'); };
const cardOf = (doc) => doc.getElementById(G.CARD_ID);
const ready = (doc) => doc.documentElement.classList.contains(G.READY_CLASS);
test.beforeEach(() => store.clear());

test('ships off: no request, no page change', async () => {
  assert.equal(PAID_CONFIG.GATE_CORE_LAKE_DATA, false);
  const touched = new Proxy({}, { get() { throw new Error('page touched'); } });
  assert.equal(await G.runGate({ doc: touched, path: '/', cfg: PAID_CONFIG, nav, load: never }), 'off');
});

test('an older cached paid-config.js cannot leave a member on the locked card', dom, async () => {
  const off = { ...PAID_CONFIG, GATE_CORE_LAKE_DATA: false };
  const gated = page(BART), plain = new JSDOM(readFileSync(path.join(ROOT, BART), 'utf8')).window.document;
  assert.equal(G.gateOn(G.liveConfig(gated, off)), true);
  assert.equal(G.gateOn(G.liveConfig(plain, off)), false); // no card = the flag was off for this deploy
  setToken(tok('paid', 5));
  assert.equal(await G.runGate({ doc: gated, path: '/lake/az/bartlett/', cfg: G.liveConfig(gated, off), nav, nowMs: NOW, load: async () => ({ status: 200, body: { lake: LAKE } }) }), 'data');
  assert.ok(ready(gated));
});

test('page paths', () => {
  assert.deepEqual(G.pageFrom('/'), { kind: 'home' });
  assert.deepEqual(G.pageFrom('/lake/az/lake-pleasant/'), { kind: 'lake', slug: 'lake-pleasant' });
  for (const p of ['/lake/az/', '/paid/pass.html', '/privacy/']) assert.equal(G.pageFrom(p), null);
});

test('refusals map to the right words; nobody whose trial ended is offered another', () => {
  for (const [s, reason, want] of [[402, 'trial_ended', 'trial_ended'], [402, 'expired', 'pass_ended'], [402, 'no_pass', 'no_pass'],
    [401, 'expired', 'signin'], [401, 'bad_token', 'signin'], [401, 'device_removed', 'device_removed'], [503, undefined, 'unavailable'], [0, undefined, 'unavailable']]) {
    assert.equal(G.reasonOf(s, { reason }), want);
  }
  for (const r of ['trial_ended', 'pass_ended', 'signin', 'device_removed', 'unavailable']) assert.ok(G.promptFor(r).link, r);
  assert.equal(G.promptFor('trial_ended').link.href, '/paid/pass.html#buy');
});

test('air temperature: reading up to 90 minutes old, then the labelled forecast hour, then a dash', () => {
  assert.deepEqual(G.airNow(LAKE, NOW), { text: '54°', label: '12:11 PM · Tonto Basin, 19 mi' });
  assert.deepEqual(G.airNow(LAKE, NOW + 80 * 60e3), { text: '63°', label: 'forecast, 1 PM' });
  assert.equal(G.airNow(LAKE, NOW + 864e5).text, '—');
});

test('wind: calm air is not "blowing onto" a bank', () => {
  assert.equal(G.windText(LAKE), 'Wind N 3 mph, gusts 12 (12:11 PM) · blowing onto the S bank');
  assert.equal(G.windText({ wind: { ...LAKE.wind, speed_mph: 0, gust_mph: null } }), 'Wind calm (12:11 PM)');
  assert.equal(G.windText({ wind: null }), '');
});

test('key facts: missing numbers say so, yesterday\'s bite score is not shown as today\'s', () => {
  const f = Object.fromEntries(G.keyFacts(LAKE, NOW).map((r) => [r.k, r]));
  assert.equal(f['Water level'].text, '1,790.50 ft');
  assert.equal(f['Water level'].label, '7.50 ft below full');
  assert.deepEqual([f.Inflow.text, f.Inflow.label, f.Outflow.text], ['—', 'not reported', '1,239 cfs']);
  assert.equal(f['Bite score'].text, '64');
  assert.equal(G.keyFacts(LAKE, NOW + 864e5).find((r) => r.k === 'Bite score').text, '—');
  assert.doesNotMatch(JSON.stringify(G.keyFacts(LAKE, NOW)), /water temp/i);
});

test('no token: prompt on the home page and a lake page, data stays hidden, no request', dom, async () => {
  for (const [rel, p] of [['index.html', '/'], [BART, '/lake/az/bartlett/']]) {
    const doc = page(rel);
    assert.equal(await run(doc, p, never), 'no_token');
    assert.equal(ready(doc), false);
    assert.match(cardOf(doc).textContent, /Try free for 7 days.*Sign in/s);
    assert.ok([...cardOf(doc).querySelectorAll('a')].every((a) => a.getAttribute('href') === '/paid/pass.html'));
  }
});

test('the hiding CSS covers the data and leaves the free preview visible', dom, () => {
  // Matches the hook's own rules instead of computed styles: jsdom ignores !important against later sheets.
  // (Checked in real Chrome on Dec 15 2026 as well, see docs/GATED-DATA.md.)
  const shown = (doc, sel) => {
    const rules = [...doc.documentElement.outerHTML.split('<!--b4u-gated-css-->')[1].split('<!--/b4u-gated-css-->')[0].matchAll(/(html:not[^{]+)\{display:none!important\}/g)].map((m) => m[1].replaceAll('&gt;', '>'));
    assert.ok(rules.length > 1);
    const e = doc.querySelector(sel);
    assert.ok(e, sel);
    return !rules.some((r) => e.closest(r));
  };
  const home = page('index.html'), lake = page(BART);
  for (const s of ['#hero-num', '#hero-hi', '#hero-hourly', '#fcst-7day', '#ws-card', '.lk-pct', '.lk-elev', '[data-habitat-btn]', '[data-wx-local]']) assert.equal(shown(home, s), false, s);
  for (const s of ['#hero-hl1', '.lk-name', '.card-sub', '[data-level-note]', '.lk-body a[href*="maps"]', '#b4u-gated-card']) assert.equal(shown(home, s), true, s);
  for (const s of ['[data-live=elev]', '[data-live=pct]', '[data-live=wx]', '#map-card']) assert.equal(shown(lake, s), false, s);
  for (const s of ['[data-live=bite]', 'h1', '#b4u-gated-card']) assert.equal(shown(lake, s), true, s);
  for (const d of [home, lake]) d.documentElement.classList.add(G.READY_CLASS);
  assert.equal(shown(home, '#hero-num') && shown(lake, '[data-live=elev]'), true);
});

test('trial ended: says so and links to buy; a removed device is signed out with the reason', dom, async () => {
  const doc = page(BART);
  setToken(tok('trial', -1));
  assert.equal(await run(doc, '/lake/az/bartlett/', async () => ({ status: 402, body: { error: 'pass_required', reason: 'trial_ended' } })), 'trial_ended');
  assert.match(cardOf(doc).textContent, /trial has ended/);
  assert.equal(cardOf(doc).querySelector('a').getAttribute('href'), '/paid/pass.html#buy');
  assert.doesNotMatch(cardOf(doc).textContent, /Try free/);
  setToken(tok('paid', 5));
  const d2 = page(BART);
  assert.equal(await run(d2, '/lake/az/bartlett/', async () => ({ status: 401, body: { error: 'device_removed', reason: 'device_removed' } })), 'device_removed');
  assert.equal(getToken(), null);
  assert.equal(ready(d2), false);
});

test('lake page with a token: Worker data is rendered as text and revealed', dom, async () => {
  const doc = page(BART);
  setToken(tok('trial', 5));
  const asked = [];
  assert.equal(await run(doc, '/lake/az/bartlett/', async (p) => { asked.push(p); return { status: 200, body: { lake: LAKE } }; }), 'data');
  assert.deepEqual(asked, ['/data/lake/bartlett']);
  assert.ok(ready(doc) && !cardOf(doc));
  assert.equal(doc.querySelector('[data-live=elev]').textContent, '1,790.50 ft (7.50 ft below full)');
  const panel = doc.querySelector('.b4u-gd');
  assert.match(panel.textContent, /Air temperature54°.*Bite score64.*Outflow1,239 cfs/s);
  assert.equal(panel.querySelectorAll('.b4u-gd-hours li').length, 3);
  assert.equal(panel.querySelector('.b4u-gd-warn').textContent, 'Ramp <b>closed</b>'); // never parsed as HTML
  assert.match(doc.getElementById('b4u-gd-css').textContent, /prefers-reduced-motion/);
});

test('a sign-in older than a day is renewed after the data shows, a fresh one is not', dom, async () => {
  assert.deepEqual([0, 0.9, 1.1].map((age) => G.needsRenewal(tok('paid', 5, age), NOW)), [false, false, true]);
  setToken(tok('paid', 5, 2));
  let n = 0;
  assert.equal(await run(page(BART), '/lake/az/bartlett/', async () => ({ status: 200, body: { lake: LAKE } }), async () => { n++; }), 'data');
  assert.equal(n, 1);
});

test('home page with a token: cards, page data and redraw; hourly rows load when a card opens', dom, async () => {
  const doc = page('index.html');
  setToken(tok('paid', 5));
  const asked = [];
  const bs = { by_day: [{ date: '2026-12-15', is_today: true, score: 77 }], today_hourly: [], note: '</script>' };
  const { hourly, ...row } = LAKE;
  const load = async (p) => { asked.push(p); return { status: 200, body: p === '/data/lakes' ? { page: { bs }, lakes: [row] } : { lake: LAKE } }; };
  assert.equal(await run(doc, '/', load), 'data');
  assert.ok(ready(doc));
  assert.equal(JSON.parse(doc.getElementById('bs-data').textContent).by_day[0].score, 77);
  const c = doc.querySelector('details[data-lake=bartlett]');
  assert.equal(c.querySelector('.lk-pct').textContent, '91%');
  assert.equal(c.querySelector('[data-habitat]').dataset.surface, '1,790.50');
  assert.equal(c.querySelector('.b4u-gd'), null);
  c.open = true; c.dispatchEvent(new doc.defaultView.Event('toggle'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(asked, ['/data/lakes', '/data/lake/bartlett']);
  assert.equal(c.querySelectorAll('.b4u-gd').length, 1);
});

test('the two redraw scripts exist once each on the page and add no listeners of their own to redo', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  for (const mark of G.REDRAW_MARKS) {
    const hit = scripts.filter((s) => s.includes(mark));
    assert.equal(hit.length, 1, mark);
    assert.doesNotMatch(hit[0].replace(/addEventListener\('DOMContentLoaded',run\)/g, ''), /addEventListener|setInterval/, mark);
  }
});

test('Worker unreachable: a member sees the page\'s own copy while it exists; otherwise try again', dom, async () => {
  const down = async () => ({ status: 0, body: null });
  setToken(tok('paid', 5));
  for (const [rel, p] of [['index.html', '/'], [BART, '/lake/az/bartlett/']]) {
    const doc = page(rel);
    assert.equal(await run(doc, p, down), 'page_copy');
    assert.ok(ready(doc));
  }
  const stripped = page(BART);
  stripped.querySelector('[data-live=elev]').textContent = '';
  assert.equal(await run(stripped, '/lake/az/bartlett/', down), 'unavailable');
  assert.match(cardOf(stripped).textContent, /Try again/);
  setToken(tok('trial', -1)); // an ended trial gets no copy during an outage
  const ended = page(BART);
  assert.equal(await run(ended, '/lake/az/bartlett/', down), 'trial_ended');
  assert.equal(ready(ended), false);
});
