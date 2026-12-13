// Round 3 (Tim's Dec 13 2026 review) on the real index.html, in jsdom:
//  1. the home dial shows the numeric bite score (0-100) with the word as the smaller line, or a clear
//     "Score unavailable: <reason>"; the 7-day tiles show the number too (or "Score n/a" with a reason);
//  2. exactly ONE Copperstate banner: the top #cst-sale-bar (the cst-sale-bubble.js pop-up is no longer
//     loaded here); x dismisses it and the dismissal is remembered for that sale; it hides itself after
//     10 s; it is hidden once the sale has ended. The app-facing copperstate-sale.json contract is unchanged.
// Only the two inline scripts under test are run (the page's other scripts call outside services).
// Needs jsdom (dev only):  cd paid/test && npm install
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('index-r3.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HTML = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SALE_JSON = JSON.parse(readFileSync(path.join(ROOT, 'copperstate-sale.json'), 'utf8'));
const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const HERO_JS = scripts.find((s) => s.includes("getElementById('hero-ring')"));
const TILES_JS = scripts.find((s) => s.includes('BITE SCORE v8 — fuel-gauge meter'));
const BANNER_JS = scripts.find((s) => s.includes("getElementById('cst-sale-bar')"));
const BEFORE_END = Date.parse('2026-12-13T11:00:00-07:00');
const AFTER_END = Date.parse('2026-12-14T00:00:01-07:00');

function bsData(score, date = '2026-12-13') {
  const day = { date, label: 'Sun', is_today: true, high_f: 63, low_f: 37, wind_dir: 'NNE', wind_mph: 8, cloud_pct_avg: 2,
    moon_phase: 'Waxing Crescent', moon_illum_pct: 19, tier: 'skip', verdict: 'Save the gas' };
  if (score !== undefined) day.score = score;
  const next = { ...day, date: '2026-12-14', label: 'Mon', is_today: false, tier: 'tough', verdict: 'Tough day' };
  if (score !== undefined) next.score = 41;
  return { generated: date + 'T06:33:04-07:00', version: 2, today_date: date, today_hourly: [], by_day: [day, next] };
}

/** A window built from the real index.html with bs-data replaced (or removed), the given scripts run in order. */
async function page({ bs, lakes, now = BEFORE_END, storage = null, run = [] }) {
  let html = HTML;
  html = bs === null ? html.replace(/<script id="bs-data"[^>]*>[\s\S]*?<\/script>/, '')
    : html.replace(/(<script id="bs-data" type="application\/json">)[\s\S]*?(<\/script>)/, (_, a, b) => a + JSON.stringify(bs) + b);
  const dom = new JSDOM(html, { url: 'https://b4u.fish/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  await new Promise((r) => (w.document.readyState === 'complete' ? r() : w.addEventListener('load', r)));
  if (storage) for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  const realDateNow = now;
  w.eval(`Date.now = function(){ return ${realDateNow}; };`);
  const timers = [];
  w.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  w.requestAnimationFrame = (fn) => { fn(0); return 1; };
  w.fetch = async (url) => {
    w.__fetched = (w.__fetched || []).concat(String(url));
    if (lakes === undefined) throw new Error('offline');
    return { ok: !!lakes, json: async () => lakes };
  };
  for (const js of run) w.eval(js);
  return { w, d: w.document, timers };
}
const tick = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------ 1. numeric bite score
test('dial markup: a number slot inside the dial, the word as the smaller line under it', () => {
  const g = HTML.match(/<div class="hx-gauge">[\s\S]*?<\/div>\s*<\/div>/)[0];
  assert.ok(g.indexOf('id="hero-num"') > 0 && g.indexOf('id="hero-num"') < g.indexOf('id="hero-tier"'));
  assert.ok(!HTML.includes('the site shows no score number'), 'the old "no number" ring code is gone');
});

test('dial shows the bite score from bs-data with the word kept under it', { skip: !JSDOM }, async () => {
  const { d } = await page({ bs: bsData(57), run: [HERO_JS] });
  const n = d.getElementById('hero-num');
  assert.equal(n.textContent, '57');
  assert.equal(n.className, 'hx-num');
  assert.equal(n.getAttribute('aria-label'), 'Bite score 57 out of 100');
  assert.equal(d.getElementById('hero-tier').textContent, 'Save the gas');
  const ring = d.getElementById('hero-ring');
  const C = 2 * Math.PI * 70;
  assert.equal(ring.getAttribute('stroke-dashoffset'), (C * (1 - 0.57)).toFixed(1), 'ring filled to the score');
});

test('no score in bs-data: uses lakes.json fishing_today for the same date', { skip: !JSDOM }, async () => {
  const lakes = { fishing_today: { score: 34, rating: 'Save the gas', as_of: '2026-12-13T06:33:04-07:00' } };
  const { w, d } = await page({ bs: bsData(undefined), lakes, run: [HERO_JS] });
  assert.equal(await w.__b4uTodayScore, 34);
  assert.equal(d.getElementById('hero-num').textContent, '34');
  assert.deepEqual(w.__fetched, ['/lakes.json']);
});

test('no number anywhere: the dial gives a reason instead of a word standing in for the number', { skip: !JSDOM }, async () => {
  const stale = { fishing_today: { score: 50, as_of: '2026-12-12T06:00:00-07:00' } };
  for (const lakes of [stale, null, undefined]) {
    const { w, d } = await page({ bs: bsData(undefined), lakes, run: [HERO_JS] });
    assert.equal(await w.__b4uTodayScore, null);
    const n = d.getElementById('hero-num');
    assert.equal(n.textContent, 'Score unavailable: today’s score not published yet');
    assert.match(n.className, /\bna\b/);
  }
  const { d } = await page({ bs: null, run: [HERO_JS] });
  assert.equal(d.getElementById('hero-num').textContent, 'Score unavailable: forecast not loaded');
  const bad = await page({ bs: { by_day: [] }, run: [HERO_JS] });
  assert.equal(bad.d.getElementById('hero-num').textContent, 'Score unavailable: forecast not loaded');
});

test('7-day tiles show the number (or "Score n/a" with a reason) above the word', { skip: !JSDOM }, async () => {
  const tiles = '<div class="fcst-tile" data-i="0"></div><div class="fcst-tile" data-i="1"></div>';
  for (const [bs, want] of [[bsData(57), ['57/100', '41/100']], [bsData(undefined), [null, null]]]) {
    const { d, w } = await page({ bs, lakes: null, run: [HERO_JS] });
    d.getElementById('fcst-7day').innerHTML = tiles;
    w.eval(TILES_JS);
    await tick();
    const got = [...d.querySelectorAll('.fcst-tile')].map((t) => t.querySelector('.bs-score-num')?.textContent ?? null);
    assert.deepEqual(got, want);
    for (const t of d.querySelectorAll('.fcst-tile')) {
      assert.ok(t.querySelector('.bs-tag2'), 'word label kept');
      const na = t.querySelector('.bs-score-na');
      if (na) assert.match(na.title, /^Score unavailable: /);
    }
  }
  // today's tile picks up the lakes.json fallback number
  const lakes = { fishing_today: { score: 34, as_of: '2026-12-13T06:33:04-07:00' } };
  const { d, w } = await page({ bs: bsData(undefined), lakes, run: [HERO_JS] });
  d.getElementById('fcst-7day').innerHTML = tiles;
  w.eval(TILES_JS);
  await w.__b4uTodayScore; await tick();
  assert.equal(d.querySelector('[data-i="0"] .bs-score-num').textContent, '34/100');
  assert.ok(d.querySelector('[data-i="1"] .bs-score-na'));
});

test('refresh.py publishes the day score in bs-data (public key), nothing else new', () => {
  const out = execFileSync('python3', ['-c', [
    'import sys; sys.path.insert(0, "scripts"); import refresh',
    'print(",".join(refresh.PUBLIC_DAY_KEYS))',
  ].join('\n')], { cwd: ROOT }).toString().trim();
  assert.equal(out, 'date,label,is_today,high_f,low_f,wind_dir,wind_mph,cloud_pct_avg,moon_phase,moon_illum_pct,score,tier,verdict');
});

// ------------------------------------------------------------------ 2. one Copperstate banner
test('exactly one Copperstate banner on the home page; the pop-up script is not loaded; paid pages show none', () => {
  assert.equal((HTML.match(/id="cst-sale-bar"/g) || []).length, 1);
  assert.equal((HTML.match(/id="cst-sale-x"/g) || []).length, 1);
  assert.ok(!/<script[^>]+cst-sale-bubble\.js/.test(HTML), 'bottom pop-up no longer loaded on index.html');
  for (const f of readdirSync(path.join(ROOT, 'paid')).filter((n) => n.endsWith('.html'))) {
    assert.doesNotMatch(readFileSync(path.join(ROOT, 'paid', f), 'utf8'), /cst-sale|Copperstate/i, f);
  }
});

test('banner shows while the sale is on and hides itself after 10 seconds', { skip: !JSDOM }, async () => {
  const { d, timers } = await page({ bs: bsData(57), run: [BANNER_JS] });
  const wrap = d.getElementById('cst-sale-wrap');
  assert.equal(wrap.hidden, false);
  const t = timers.find((x) => x.ms === 10000);
  assert.ok(t, 'a 10 s auto-hide timer');
  assert.equal(timers.filter((x) => x.ms <= 10000 && x.ms !== 10000).length, 0, 'nothing hides it earlier');
  t.fn();
  assert.ok(wrap.classList.contains('cst-out'), 'fading out');
  timers.at(-1).fn();
  assert.equal(wrap.hidden, true, 'hidden after the fade');
});

test('x dismisses it, and the dismissal is remembered for that sale only', { skip: !JSDOM }, async () => {
  const a = await page({ bs: bsData(57), run: [BANNER_JS] });
  a.d.getElementById('cst-sale-x').click();
  assert.equal(a.d.getElementById('cst-sale-wrap').hidden, true);
  const keys = Object.keys(a.w.localStorage).filter((k) => k.startsWith('cst_sale_bar_dismissed::'));
  assert.equal(keys.length, 1);
  assert.ok(keys[0].includes('2026-12-13T23:59:59-07:00'), 'keyed by the sale end date');
  // next visit: hidden at once, no timer
  const b = await page({ bs: bsData(57), storage: { [keys[0]]: '1' }, run: [BANNER_JS] });
  assert.equal(b.d.getElementById('cst-sale-wrap').hidden, true);
  assert.equal(b.timers.length, 0);
  // a different sale (other end date) shows again
  const other = { [keys[0].replace('2026-12-13', '2026-11-29')]: '1' };
  const c = await page({ bs: bsData(57), storage: other, run: [BANNER_JS] });
  assert.equal(c.d.getElementById('cst-sale-wrap').hidden, false);
});

test('hidden when the sale is not active (after data-ends)', { skip: !JSDOM }, async () => {
  const { d, timers } = await page({ bs: bsData(57), now: AFTER_END, run: [BANNER_JS] });
  assert.equal(d.getElementById('cst-sale-wrap').hidden, true);
  assert.equal(timers.length, 0);
});

test('app contract unchanged: the bar markup still drives copperstate-sale.json', () => {
  assert.deepEqual(Object.keys(SALE_JSON).sort(), ['active', 'end', 'headline', 'holiday', 'percent', 'updated', 'url']);
  const a = HTML.match(/<a\b([^>]*\bid="cst-sale-bar"[^>]*)>/)[1];
  assert.doesNotMatch(a, /(^|\s)hidden(\s|=|$)/, 'the bar is never hidden in the markup (the sync reads markup)');
  const out = execFileSync('python3', ['scripts/sync_copperstate_sale.py', '--check'], { cwd: ROOT }).toString();
  assert.match(out, /in sync/);
});
