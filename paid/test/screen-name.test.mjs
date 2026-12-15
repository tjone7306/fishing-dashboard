// Screen name + signed-in name + friendly lines (worker/src/profile.js, paid/js/friendly.js).
//  - pass.js: the cached profile (shown with a cached token; gone on sign out / delete / device_removed)
//  - friendly.js: kind of day from tier + cold + wind (both named together), one line per lake per day, the wording rules
//  - bite.html + bite-page.js in jsdom: every tier, switch off, no screen name, signed out, bumped device
//  - pass.html + pass-page.js in jsdom: "Signed in as", save / refuse / clear, the Friendly messages switch
//  - index.html + gate.js in jsdom: name in the pass bar, friendly line under the bite headline
// Needs jsdom (dev only):  cd paid/test && npm install
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('screen-name.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const ACCT = '0123456789abcdef0123456789abcdef';
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const live = (st = 'paid', sub = ACCT) => tok({ sub, st, exp: Math.floor(Date.now() / 1000) + 86400 });
const TOKEN = 'b4u_pass_v1', PROFILE = 'b4u_profile_v1';
const NAME = 'AZ Fisherman';
const EVIL = '<img src=x onerror=alert(1)><b>Tim</b>';
const MASKED = 'an…@example.com';
const prof = (o = {}) => ({ screen_name: NAME, display_name: NAME, name_source: 'screen', friendly: true, ...o });
const cached = (o = {}, sub = ACCT) => JSON.stringify({ sub, ...prof(o) });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

class Mem {
  constructor(o = {}) { this.m = new Map(Object.entries(o)); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}
function globals(o) {
  for (const [k, v] of Object.entries(o)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
}

globalThis.__B4U_GATE_NO_AUTORUN = true;
const P = await import('../js/pass.js');
const F = await import('../js/friendly.js');
const G = await import('../js/gate.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');

// ---------- pass.js: the cached profile ----------
test('profile cache: kept beside the token, never holds an email, tied to the token account', () => {
  const s = new Mem({ [TOKEN]: live() });
  assert.equal(P.getProfile(s), null);
  P.setProfile({ ...prof(), email: 'angler@example.com', extra: 1 }, s);
  assert.deepEqual(P.getProfile(s), { display_name: NAME, screen_name: NAME, friendly: true });
  assert.equal(P.signedInName(s), NAME);
  assert.deepEqual(Object.keys(JSON.parse(s.getItem(PROFILE))).sort(), ['display_name', 'friendly', 'screen_name', 'sub']);
  assert.ok(!s.getItem(PROFILE).includes('angler@'));
  // masked-email fallback: a display name but no screen name
  P.setProfile(prof({ screen_name: null, display_name: MASKED, name_source: 'email' }), s);
  assert.deepEqual(P.getProfile(s), { display_name: MASKED, screen_name: null, friendly: true });
  // another account's token: the cached name is ignored
  s.setItem(TOKEN, live('paid', 'f'.repeat(32)));
  assert.equal(P.getProfile(s), null);
  // junk in storage is ignored
  const j = new Mem({ [TOKEN]: live(), [PROFILE]: '{not json' });
  assert.equal(P.getProfile(j), null);
  assert.equal(P.signedInName(new Mem()), null);
});

test('profile cache is cleared on sign out, on any 401 and on device_removed; no token, no name', () => {
  for (const out of [(s) => P.setToken(null, s), (s) => P.noteAuthFailure(401, { error: 'device_removed' }, s), (s) => P.noteAuthFailure(401, { error: 'signin' }, s)]) {
    const s = new Mem({ [TOKEN]: live(), [PROFILE]: cached() });
    assert.equal(P.signedInName(s), NAME);
    out(s);
    assert.equal(s.getItem(PROFILE), null);
    assert.equal(P.signedInName(s), null);
  }
  const s = new Mem({ [PROFILE]: cached() }); // a stray cache without a token shows nothing
  assert.equal(P.signedInName(s), null);
  P.setProfile(prof(), s); // and can't be written without a token
  assert.equal(s.getItem(PROFILE), null);
});

test('refreshPass stores the profile from the Worker; offline keeps the cached name; device_removed drops it', async () => {
  const saved = { ls: globalThis.localStorage, f: globalThis.fetch };
  try {
    const s = new Mem({ [TOKEN]: live() });
    globalThis.localStorage = s;
    const t2 = live('paid');
    globalThis.fetch = async () => new Response(JSON.stringify({ token: t2, state: 'paid', profile: prof() }), { status: 200 });
    await P.refreshPass();
    assert.equal(P.signedInName(s), NAME);
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.equal((await P.refreshPass()).state, 'paid');
    assert.equal(P.signedInName(s), NAME, 'cached token + cached name');
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'device_removed' }), { status: 401 });
    const st = await P.refreshPass();
    assert.equal(st.signedOut, 'device_removed');
    assert.equal(P.signedInName(s), null);
    assert.equal(s.getItem(PROFILE), null);
  } finally { globalThis.localStorage = saved.ls; globalThis.fetch = saved.f; }
});

// ---------- friendly.js ----------
test('kind of day: every tier has a kind; cold or windy is named together with the bite', () => {
  const day = (tier, wind, high = 70, hours) => ({ tier, score: 50, inputs: { wind_mph: wind, high_f: high }, hours: hours || [] });
  for (const tier of ['peak', 'good', 'fair', 'tough', 'skip']) assert.equal(F.classifyDay(day(tier, 4)), tier);
  // wind: day average 15+ or any hour 20+
  assert.equal(F.classifyDay(day('fair', 15)), 'fair_windy');
  assert.equal(F.classifyDay(day('peak', 18)), 'peak_windy', 'a strong bite is not lost to the wind');
  assert.equal(F.classifyDay(day('fair', 14)), 'fair');
  assert.equal(F.classifyDay(day('fair', 8, 70, [{ h: 14, wind_mph: 21 }])), 'fair_windy', 'one gusty hour');
  assert.equal(F.classifyDay(day('fair', 8, 70, [{ h: 14, wind_mph: 19 }])), 'fair');
  // cold: forecast high at or below 55 F (refresh.py's own "cold" cut-off)
  assert.equal(F.COLD_HIGH_F, 55);
  assert.equal(F.classifyDay(day('peak', 4, 55)), 'peak_cold', 'a strong bite is not lost to the cold');
  assert.equal(F.classifyDay(day('skip', 4, 39)), 'skip_cold');
  assert.equal(F.classifyDay(day('peak', 4, 56)), 'peak');
  for (const t of ['peak', 'good', 'fair', 'tough', 'skip']) {
    assert.equal(F.classifyDay(day(t, 4, 50)), t + '_cold');
    assert.equal(F.classifyDay(day(t, 16)), t + '_windy');
  }
  // cold AND windy: a strong bite keeps its own bank; fair, tough and skip share cold_windy
  assert.equal(F.classifyDay(day('good', 16, 40)), 'strong_cold_windy');
  assert.equal(F.classifyDay(day('peak', 4, 40, [{ h: 12, wind_mph: 25 }])), 'strong_cold_windy');
  for (const t of ['fair', 'tough', 'skip']) assert.equal(F.classifyDay(day(t, 16, 40)), 'cold_windy');
  // weather but no tier and no score: the plain weather banks
  assert.equal(F.classifyDay({ high_f: 40 }), 'cold');
  assert.equal(F.classifyDay({ wind_mph: 22 }), 'windy');
  assert.equal(F.classifyDay({ high_f: 40, wind_mph: 22 }), 'cold_windy');
  assert.equal(F.classifyDay({ score: 90, high_f: 40 }), 'peak_cold', 'no tier: the score decides the bite half');
  // home page #bs-data shape: {tier, wind_mph, high_f}
  assert.equal(F.classifyDay({ tier: 'tough', wind_mph: 16, high_f: 70 }), 'tough_windy');
  assert.equal(F.classifyDay({ tier: 'good', wind_mph: 5, high_f: 50 }), 'good_cold');
  assert.equal(F.classifyDay({ tier: 'good', wind_mph: 5, high_f: 63 }), 'good');
  assert.equal(F.classifyDay({ tier: 'good', wind_mph: 5 }), 'good', 'no temperature: the tier');
  // no tier: the score with refresh.py's cut-offs (85 / 70 / 55 / 35)
  assert.deepEqual([90, 85, 84, 70, 69, 55, 54, 35, 34, 10].map((score) => F.classifyDay({ score })),
    ['peak', 'peak', 'good', 'good', 'fair', 'fair', 'tough', 'tough', 'skip', 'skip']);
  assert.equal(F.classifyDay({ tier: 'nonsense', score: 72 }), 'good');
  assert.equal(F.classifyDay(null), null);
  assert.equal(F.classifyDay({}), null);
});

test('one line per lake per day: stable within a day, rotates across days and lakes', () => {
  for (const kind of Object.keys(F.LINES)) {
    assert.equal(F.pickLine(kind, '2026-12-13', 'pleasant'), F.pickLine(kind, '2026-12-13', 'pleasant'));
    const days = new Set(), lakes = new Set();
    for (let d = 1; d <= 28; d++) days.add(F.pickLine(kind, `2026-12-${String(d).padStart(2, '0')}`, 'pleasant'));
    for (const l of ['pleasant', 'bartlett', 'roosevelt', 'saguaro', 'canyon', 'apache', 'alamo', 'havasu', 'powell', 'mead']) lakes.add(F.pickLine(kind, '2026-12-13', l));
    assert.ok(days.size >= 3, `${kind} rotates by day (${days.size})`);
    assert.ok(lakes.size >= 2, `${kind} differs by lake (${lakes.size})`);
    for (const l of days) assert.ok(F.LINES[kind].includes(l));
  }
  assert.equal(F.pickLine(null, '2026-12-13', 'pleasant'), null);
  assert.equal(F.pickLine('average', '2026-12-13', 'pleasant'), null);
});

test('the lines: every kind, name used once, gender-neutral, clean, short, no "today"; Tim\'s samples are there', () => {
  const W = ['cold', 'windy'], T = ['peak', 'good', 'fair', 'tough', 'skip'];
  assert.deepEqual(Object.keys(F.LINES).sort(), [...T, ...W, ...T.flatMap((t) => W.map((w) => `${t}_${w}`)), 'cold_windy', 'strong_cold_windy'].sort());
  assert.ok(F.LINES.cold.includes('Hey {name}, it’s going to be cold out there.'));
  assert.ok(F.LINES.peak_cold.includes('{name}, bite’s strong but it’s cold out there.'));
  assert.ok(F.LINES.peak_windy.includes('{name}, the bite’s strong, but it’s windy out there. Pick your cove.'));
  assert.ok(F.LINES.tough.includes('{name}, bite’s gonna be tough, but that decision’s yours.'));
  for (const [kind, list] of Object.entries(F.LINES)) {
    assert.ok(list.length >= 4, kind);
    for (const l of list) assert.doesNotMatch(l, /\b(today|tonight|tomorrow)\b/i, 'works for any date shown: ' + l);
    assert.equal(new Set(list).size, list.length, 'no duplicates');
    for (const l of list) {
      assert.equal(l.split('{name}').length, 2, l);
      assert.doesNotMatch(l, /\b(he|she|his|her|hers|him|himself|herself|guys?|man|men|sir|ma'?am|bro|dude|buddy|boys?|girls?|lady|ladies|gentlemen|fisherman|fishermen)\b/i, l);
      assert.doesNotMatch(l, /\b(damn|hell|crap|suck|shit|fuck|ass|piss)/i, l);
      assert.doesNotMatch(l, /guarantee|will catch|promise/i, l);
      assert.ok(l.length <= 80, l);
      assert.doesNotMatch(l, /[<>&]/, l);
    }
  }
});

test('combined lines: every one names both the bite and the weather; strong bites sound strong', () => {
  const BITE = /\b(bite|biting|fish)\b/i, COLD = /\b(cold|chilly)\b/i, WIND = /\b(wind|windy|gusty)\b|wind’s/i;
  const STRONG = /\b(strong|great|top|best|good|decent|solid|are on|are biting|should bite)\b/i;
  const combined = Object.keys(F.LINES).filter((k) => k.includes('_'));
  assert.equal(combined.length, 12);
  for (const kind of combined) {
    assert.ok(F.LINES[kind].length >= 4, kind);
    for (const l of F.LINES[kind]) {
      assert.match(l, BITE, `${kind} names the bite: ${l}`);
      if (kind.includes('cold')) assert.match(l, COLD, `${kind} names the cold: ${l}`);
      if (kind.includes('windy')) assert.match(l, WIND, `${kind} names the wind: ${l}`);
      if (/^(peak|good|strong)_/.test(kind)) assert.match(l, STRONG, `${kind} keeps the good news: ${l}`);
      assert.equal(l.split('{name}').length, 2, l);
      assert.ok(l.length <= 80, l);
      assert.doesNotMatch(l, /\btoday\b/i, l);
      assert.equal(l.replace('{name}', NAME).split(NAME).length, 2, l);
    }
  }
  // every weather kind (and only those) is in WEATHER_KINDS, which the CSS colours blue by suffix
  assert.deepEqual([...F.WEATHER_KINDS].sort(), Object.keys(F.LINES).filter((k) => /(cold|windy)$/.test(k)).sort());
  assert.equal(F.WEATHER_KINDS.length, 14);
  const css = read('paid/css/paid.css');
  assert.match(css, /\.friendly\[data-kind\$=cold\]/);
  assert.match(css, /\.friendly\[data-kind\$=windy\]/);
});

test('friendlyFor: only signed in WITH a screen name and the switch on', () => {
  const great = { tier: 'peak', inputs: { wind_mph: 3, high_f: 70 } };
  const f = F.friendlyFor(P.getProfile(new Mem({ [TOKEN]: live(), [PROFILE]: cached() })), great, '2026-12-13', 'pleasant');
  assert.equal(f.kind, 'peak'); assert.equal(f.name, NAME);
  // every kind of day returns a line with the name in it
  const sp = { display_name: NAME, screen_name: NAME, friendly: true };
  for (const [d, kind] of [[{ tier: 'peak' }, 'peak'], [{ tier: 'good' }, 'good'], [{ tier: 'fair' }, 'fair'], [{ tier: 'tough' }, 'tough'], [{ tier: 'skip' }, 'skip'],
    [{ tier: 'peak', high_f: 48 }, 'peak_cold'], [{ tier: 'good', wind_mph: 20 }, 'good_windy'], [{ tier: 'fair', wind_mph: 20 }, 'fair_windy'],
    [{ tier: 'tough', high_f: 50 }, 'tough_cold'], [{ tier: 'peak', high_f: 40, wind_mph: 22 }, 'strong_cold_windy'],
    [{ tier: 'skip', high_f: 40, wind_mph: 22 }, 'cold_windy'], [{ high_f: 40 }, 'cold'], [{ wind_mph: 22 }, 'windy']]) {
    const x = F.friendlyFor(sp, d, '2026-12-13', 'pleasant');
    assert.equal(x.kind, kind);
    assert.ok(x.template.replace('{name}', x.name).includes(NAME), kind);
  }
  assert.equal(F.friendlyFor(null, great, '2026-12-13', 'pleasant'), null, 'signed out');
  assert.equal(F.friendlyFor({ display_name: 'Tim Jones', screen_name: null, friendly: true }, great, '2026-12-13', 'pleasant'), null, 'Checkout name is not used');
  assert.equal(F.friendlyFor({ display_name: MASKED, screen_name: null, friendly: true }, great, '2026-12-13', 'pleasant'), null, 'masked email is not used');
  assert.equal(F.friendlyFor({ display_name: NAME, screen_name: NAME, friendly: false }, great, '2026-12-13', 'pleasant'), null, 'switch off');
  assert.equal(F.friendlyFor({ display_name: NAME, screen_name: NAME, friendly: false }, { tier: 'fair', high_f: 40 }, '2026-12-13', 'pleasant'), null, 'switch off, cold day');
  assert.equal(F.friendlyFor({ display_name: NAME, screen_name: NAME, friendly: false }, { tier: 'peak', high_f: 40, wind_mph: 22 }, '2026-12-13', 'pleasant'), null, 'switch off, strong bite, cold and windy');
  assert.equal(F.friendlyFor({ display_name: NAME, screen_name: null, friendly: true }, { tier: 'peak', high_f: 40 }, '2026-12-13', 'pleasant'), null, 'no screen name, peak + cold');
  assert.equal(F.friendlyFor(sp, {}, '2026-12-13', 'pleasant'), null, 'no data at all: nothing to say');
});

// ---------- bite.html + bite-page.js (jsdom) ----------
const TODAY = '2026-12-13', TOMORROW = '2026-12-14';
const D = (date, tier, score, wind, hours = [], high = 68) => ({ date, score, tier, verdict: tier, reason: 'r', astro: null, best_window: null, inputs: { wind_mph: wind, high_f: high }, hours, best_hours: [] });
const BITE = {
  today: TODAY, generated_at: '2026-12-13T12:00:00-07:00', ranking_today: [{ key: 'great' }],
  lakes: [
    { key: 'great', name: 'Great Lake', days: [D(TODAY, 'peak', 90, 4), D(TOMORROW, 'tough', 41, 4)] },
    { key: 'good', name: 'Good Lake', days: [D(TODAY, 'good', 75, 5)] },
    { key: 'average', name: 'Average Lake', days: [D(TODAY, 'fair', 60, 6)] },
    { key: 'rough', name: 'Rough Lake', days: [D(TODAY, 'tough', 40, 3)] },
    { key: 'skip', name: 'Skip Lake', days: [D(TODAY, 'skip', 20, 2)] },
    { key: 'cold', name: 'Cold Lake', days: [D(TODAY, 'peak', 88, 3, [], 45)] },
    { key: 'windy', name: 'Windy Lake', days: [D(TODAY, 'good', 72, 18)] },
    { key: 'gusty', name: 'Gusty Lake', days: [D(TODAY, 'fair', 58, 8, [{ h: 14, index: 30, wind_mph: 22 }])] },
    { key: 'coldwind', name: 'Cold Windy Lake', days: [D(TODAY, 'skip', 20, 19, [], 40)] },
    { key: 'coldwindgood', name: 'Cold Windy Good Lake', days: [D(TODAY, 'peak', 87, 19, [], 40)] },
  ],
};
let n = 0;
async function bitePage({ storage = {}, refresh }) {
  const dom = new JSDOM(read('paid/bite.html'), { url: 'https://b4u.fish/paid/bite.html' });
  const w = dom.window;
  for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  const calls = [];
  const fetchImpl = async (url) => {
    url = String(url); calls.push(url);
    if (url.endsWith('/pass/refresh')) { const [status, body] = refresh(); return new Response(JSON.stringify(body), { status }); }
    if (url.includes('bite-statewide.json')) return new Response(JSON.stringify(BITE), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  globals({ window: w, document: w.document, location: w.location, history: w.history, localStorage: w.localStorage, navigator: w.navigator, fetch: fetchImpl });
  const mod = await import('../js/bite-page.js?case=' + (++n));
  await mod.ready;
  const d = w.document;
  const pick = (key) => { d.querySelector(`button.row[data-key="${key}"]`).click(); return d.getElementById('friendly'); };
  return { w, d, calls, pick };
}
const expected = (kind, lake, name = NAME, date = TODAY) => F.pickLine(kind, date, lake).replace('{name}', name);

test('bite card: a named line on every kind of day (every tier, and cold or windy with the bite) and every date', { skip: !JSDOM }, async () => {
  const t = live();
  const { d, pick } = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'paid', profile: prof() }] });
  let el = d.getElementById('friendly'); // the top lake (great) is selected on load
  assert.equal(el.hidden, false);
  assert.equal(el.textContent, expected('peak', 'great'));
  assert.equal(el.dataset.kind, 'peak');
  assert.equal(el.querySelector('b.b4u-name').textContent, NAME);
  for (const [lake, kind] of [['good', 'good'], ['average', 'fair'], ['rough', 'tough'], ['skip', 'skip'], ['cold', 'peak_cold'],
    ['windy', 'good_windy'], ['gusty', 'fair_windy'], ['coldwind', 'cold_windy'], ['coldwindgood', 'strong_cold_windy']]) {
    el = pick(lake);
    assert.equal(el.hidden, false, lake);
    assert.equal(el.textContent, expected(kind, lake), lake);
    assert.ok(el.textContent.includes(NAME), lake);
    assert.equal(el.querySelector('b.b4u-name').textContent, NAME);
    assert.equal(el.dataset.kind, kind);
  }
  // stable within the day: going back to a lake shows the same line
  assert.equal(pick('good').textContent, expected('good', 'good'));
  // another day: still a named line, picked for that date and that day's conditions
  pick('great');
  [...d.querySelectorAll('#days button')].find((b) => b.dataset.d === TOMORROW).click();
  el = d.getElementById('friendly');
  assert.equal(el.hidden, false);
  assert.equal(el.textContent, expected('tough', 'great', NAME, TOMORROW));
  assert.equal(el.dataset.kind, 'tough');
  // the name is also in the status note that was already in the top bar
  assert.equal(d.getElementById('passnote').textContent, `${NAME} · Web pass active`);
});

test('bite card: a screen name with HTML in it shows as plain text', { skip: !JSDOM }, async () => {
  const t = live();
  const { d } = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'paid', profile: prof({ screen_name: EVIL.slice(0, 24), display_name: EVIL.slice(0, 24) }) }] });
  const el = d.getElementById('friendly');
  assert.equal(el.hidden, false);
  assert.ok(el.textContent.includes('<img src=x onerror=alert'));
  assert.equal(d.querySelectorAll('img[src="x"]').length, 0);
  assert.equal(el.querySelectorAll('*').length, 1, 'only the <b> that holds the name');
  assert.equal(d.getElementById('passnote').querySelectorAll('*').length, 1);
  assert.ok(d.getElementById('passnote').textContent.startsWith('<img'));
});

test('bite card: switch off, or no screen name (Checkout name / masked email): no line, name still shown', { skip: !JSDOM }, async () => {
  const t = live('trial');
  let r = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'trial', profile: prof({ friendly: false }) }] });
  for (const lake of ['great', 'good', 'average', 'rough', 'skip', 'cold', 'windy']) assert.equal(r.pick(lake).hidden, true, 'switch off: ' + lake);
  assert.match(r.d.getElementById('passnote').textContent, /^AZ Fisherman · Trial: 1 day\(s\) left$/);

  r = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'trial', profile: prof({ screen_name: null, display_name: 'Tim Jones', name_source: 'checkout' }) }] });
  for (const lake of ['great', 'good', 'average', 'rough', 'skip', 'cold', 'windy']) assert.equal(r.pick(lake).hidden, true, 'Checkout name: ' + lake);
  assert.ok(r.d.getElementById('passnote').textContent.startsWith('Tim Jones · '));
  assert.ok(!r.d.getElementById('content').textContent.includes('Tim Jones'));

  r = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'trial', profile: prof({ screen_name: null, display_name: MASKED, name_source: 'email' }) }] });
  for (const lake of ['great', 'average', 'cold']) assert.equal(r.pick(lake).hidden, true, 'masked email: ' + lake);
  assert.ok(r.d.getElementById('passnote').textContent.startsWith(MASKED + ' · '));

  // an older Worker that sends no profile: no name, no line, the page works as before
  r = await bitePage({ storage: { [TOKEN]: t }, refresh: () => [200, { token: t, state: 'trial' }] });
  assert.equal(r.pick('great').hidden, true);
  assert.equal(r.d.getElementById('passnote').textContent, 'Trial: 1 day(s) left');
});

test('bite card: cached token + cached name still greets when the Worker cannot be reached', { skip: !JSDOM }, async () => {
  const { d } = await bitePage({ storage: { [TOKEN]: live(), [PROFILE]: cached() }, refresh: () => { throw new Error('offline'); } });
  assert.equal(d.getElementById('friendly').textContent, expected('peak', 'great'));
  assert.ok(d.getElementById('passnote').textContent.startsWith(NAME));
});

test('bite page: signed out, and a bumped device, show no name and no line', { skip: !JSDOM }, async () => {
  // signed out, with a stray cached profile left in storage
  let r = await bitePage({ storage: { [PROFILE]: cached() }, refresh: () => [401, { error: 'signin' }] });
  assert.equal(r.d.getElementById('content').hidden, true);
  assert.equal(r.d.getElementById('friendly').hidden, true);
  assert.equal(r.d.getElementById('passnote').textContent, '');
  assert.ok(!r.d.body.textContent.includes(NAME));
  assert.ok(!r.calls.some((u) => u.includes('bite-statewide')), 'locked: no data fetched');
  // bumped device: 401 device_removed clears the token and the cached name
  r = await bitePage({ storage: { [TOKEN]: live(), [PROFILE]: cached() }, refresh: () => [401, { error: 'device_removed' }] });
  assert.equal(r.w.localStorage.getItem(PROFILE), null);
  assert.equal(r.w.localStorage.getItem(TOKEN), null);
  assert.ok(!r.d.body.textContent.includes(NAME));
  assert.match(r.d.getElementById('locked').textContent, /signed out because your pass was used on another device/);
});

// ---------- pass.html + pass-page.js (jsdom) ----------
async function passPage({ storage = {}, worker, url = 'https://b4u.fish/paid/pass.html' }) {
  const dom = new JSDOM(read('paid/pass.html'), { url, pretendToBeVisual: true });
  const w = dom.window;
  for (const [k, v] of Object.entries(storage)) w.localStorage.setItem(k, v);
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    if (url.includes('premium.json')) return new Response(JSON.stringify({ paid_features: ['3D'] }), { status: 200 });
    const p = url.replace(PAID_CONFIG.WORKER_BASE, '');
    calls.push({ path: p, init, body: init.body ? JSON.parse(init.body) : null });
    const [status, body] = worker(p, init.body ? JSON.parse(init.body) : null);
    return new Response(JSON.stringify(body), { status });
  };
  globals({ window: w, document: w.document, location: w.location, history: w.history, localStorage: w.localStorage, navigator: w.navigator, fetch: fetchImpl });
  w.confirm = () => true;
  const mod = await import('../js/pass-page.js?sn=' + (++n));
  await mod.ready;
  const d = w.document;
  return { w, d, calls, $: (id) => d.getElementById(id) };
}
const submit = (r) => r.$('profile-form').dispatchEvent(new r.w.Event('submit', { cancelable: true, bubbles: true }));

test('pass page, signed in: "Signed in as", the screen-name field (view, save, refused, clear) and the switch', { skip: !JSDOM }, async () => {
  const t = live();
  let profile = prof({ screen_name: null, display_name: MASKED, name_source: 'email' });
  let answer = null;
  const r = await passPage({
    storage: { [TOKEN]: t },
    worker: (p, body) => {
      if (p === '/pass/refresh') return [200, { token: t, state: 'paid', profile }];
      if (p === '/account/profile') return answer(body);
      return [404, {}];
    },
  });
  const { $ } = r;
  assert.equal($('status-card').hidden, false);
  assert.equal($('who').hidden, false);
  assert.equal($('who').textContent, 'Signed in as ' + MASKED, 'masked email until a name is set');
  assert.equal($('profile-card').hidden, false);
  assert.equal($('screen-name').value, '');
  assert.equal($('screen-name').maxLength, 24);
  assert.equal($('screen-clear').hidden, true);
  assert.equal($('friendly').checked, true, 'Friendly messages default on');

  // save
  answer = (body) => [200, { ok: true, profile: prof({ screen_name: body.screen_name, display_name: body.screen_name }) }];
  $('screen-name').value = '  AZ   Fisherman ';
  $('screen-name').dispatchEvent(new r.w.Event('input'));
  submit(r); await settle();
  const call = r.calls.filter((c) => c.path === '/account/profile').at(-1);
  assert.deepEqual(call.body, { screen_name: NAME });
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer ' + t);
  assert.match(call.init.headers['X-B4U-Device'], /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal($('who-name').textContent, NAME);
  assert.equal($('screen-name').value, NAME);
  assert.equal($('screen-clear').hidden, false);
  assert.equal($('profile-msg').textContent, `Saved. ${NAME} it is.`);
  assert.equal(JSON.parse(r.w.localStorage.getItem(PROFILE)).screen_name, NAME);

  // refused: the Worker's message is shown as text, the saved name stays, the typed text stays
  answer = () => [400, { error: 'bad_screen_name', reason: 'contact', message: 'Screen names cannot include links, email addresses or phone numbers. <b>x</b>' }];
  $('screen-name').value = 'www.spam.com';
  $('screen-name').dispatchEvent(new r.w.Event('input'));
  submit(r); await settle();
  assert.match($('profile-msg').textContent, /cannot include links/);
  assert.equal($('profile-msg').querySelector('b'), null);
  assert.equal($('who-name').textContent, NAME);
  assert.equal($('screen-name').value, 'www.spam.com');
  answer = () => [429, { error: 'rate_limited' }];
  submit(r); await settle();
  assert.match($('profile-msg').textContent, /Too many changes/);

  // a name with HTML in it (if one ever came back) is text, not markup
  answer = () => [200, { ok: true, profile: prof({ screen_name: EVIL.slice(0, 24), display_name: EVIL.slice(0, 24) }) }];
  submit(r); await settle();
  assert.equal($('who-name').textContent, EVIL.slice(0, 24));
  assert.equal($('who').querySelectorAll('img').length, 0);
  assert.equal(r.d.querySelectorAll('img[src="x"]').length, 0);

  // friendly switch off -> saved on the account and in the cache
  answer = (body) => [200, { ok: true, profile: prof({ friendly: body.friendly }) }];
  $('friendly').checked = false;
  $('friendly').dispatchEvent(new r.w.Event('change'));
  await settle();
  assert.deepEqual(r.calls.at(-1).body, { friendly: false });
  assert.equal($('friendly').checked, false);
  assert.equal(JSON.parse(r.w.localStorage.getItem(PROFILE)).friendly, false);
  assert.equal($('profile-msg').textContent, 'Friendly messages are off.');
  // a failed save puts the switch back
  answer = () => [500, { error: 'server' }];
  $('friendly').checked = true;
  $('friendly').dispatchEvent(new r.w.Event('change'));
  await settle();
  assert.equal($('friendly').checked, false);
  assert.match($('profile-msg').textContent, /Could not save/);

  // clear -> back to the masked email
  answer = (body) => [200, { ok: true, profile: prof({ screen_name: null, display_name: MASKED, name_source: 'email' }) }];
  $('screen-clear').click(); await settle();
  assert.deepEqual(r.calls.at(-1).body, { screen_name: null });
  assert.equal($('who-name').textContent, MASKED);
  assert.equal($('screen-name').value, '');
  assert.equal($('screen-clear').hidden, true);
  // an empty field saved = clear
  submit(r); await settle();
  assert.deepEqual(r.calls.at(-1).body, { screen_name: null });

  // sign out on this device: the name and its cache are gone
  $('signout').click();
  assert.equal(r.w.localStorage.getItem(PROFILE), null);
  assert.equal($('who').hidden, true);
  assert.equal($('who-name').textContent, '');
  assert.equal($('profile-card').hidden, true);
  assert.equal($('signin-card').hidden, false);
});

test('pass page, signed out: no name, no screen-name card, the sign-in form is the prompt', { skip: !JSDOM }, async () => {
  const r = await passPage({ storage: { [PROFILE]: cached() }, worker: () => [404, {}] });
  assert.equal(r.$('who').hidden, true);
  assert.equal(r.$('who-name').textContent, '');
  assert.equal(r.$('profile-card').hidden, true);
  assert.equal(r.$('status-card').hidden, true);
  assert.equal(r.$('signin-card').hidden, false);
  assert.ok(!r.d.body.textContent.includes(NAME));
});

test('pass page: a bumped device shows the notice and no name; delete clears the name; old Worker shows no card', { skip: !JSDOM }, async () => {
  let r = await passPage({ storage: { [TOKEN]: live(), [PROFILE]: cached() }, worker: () => [401, { error: 'device_removed' }] });
  assert.equal(r.$('signedout-card').hidden, false);
  assert.equal(r.$('who').hidden, true);
  assert.equal(r.$('profile-card').hidden, true);
  assert.equal(r.w.localStorage.getItem(PROFILE), null);
  assert.ok(!r.d.body.textContent.includes(NAME));

  // bumped while saving the name
  const t = live('trial');
  r = await passPage({ storage: { [TOKEN]: t }, worker: (p) => (p === '/pass/refresh' ? [200, { token: t, state: 'trial', profile: prof() }] : [401, { error: 'device_removed' }]) });
  assert.equal(r.$('who-name').textContent, NAME);
  r.$('screen-name').value = 'New Name';
  submit(r); await settle();
  assert.equal(r.$('signedout-card').hidden, false);
  assert.equal(r.$('who').hidden, true);
  assert.equal(r.w.localStorage.getItem(PROFILE), null);

  // delete my data
  r = await passPage({ storage: { [TOKEN]: t }, worker: (p) => (p === '/pass/refresh' ? [200, { token: t, state: 'trial', profile: prof() }] : p === '/account/delete' ? [200, { deleted: true }] : [404, {}]) });
  assert.equal(r.$('who-name').textContent, NAME);
  r.$('delete').click(); await settle();
  assert.equal(r.w.localStorage.getItem(PROFILE), null);
  assert.equal(r.$('who').hidden, true);

  // a Worker from before this change (no profile in its answers): nothing new is shown
  r = await passPage({ storage: { [TOKEN]: t }, worker: (p) => (p === '/pass/refresh' ? [200, { token: t, state: 'trial' }] : [404, {}]) });
  assert.equal(r.$('status-card').hidden, false);
  assert.equal(r.$('who').hidden, true);
  assert.equal(r.$('profile-card').hidden, true);
});

// ---------- the name in other pass-page copy (greetings: screen name only, switch on) ----------
test('pass page greetings: "Welcome back" on sign-in, "Thanks" after paying, "Saved. X it is."; clean fallbacks', { skip: !JSDOM }, async () => {
  const t = live('paid');
  const signInWith = async (profile, extra = {}) => {
    const r = await passPage({
      url: 'https://b4u.fish/paid/pass.html#confirm=abc123',
      worker: (p) => (p === '/auth/confirm' ? [200, { token: t, state: 'paid', profile, ...extra }] : p === '/pass/refresh' ? [401, { error: 'signin' }] : [404, {}]),
    });
    r.$('confirm').click(); await settle();
    return r;
  };
  // returning person with a screen name
  let r = await signInWith(prof());
  assert.equal(r.$('msg').textContent, `Welcome back, ${NAME}.`);
  // no screen name: Checkout name and masked email are NOT used in a greeting
  for (const p of [prof({ screen_name: null, display_name: 'Tim Jones', name_source: 'checkout' }), prof({ screen_name: null, display_name: MASKED, name_source: 'email' }), undefined]) {
    r = await signInWith(p);
    assert.equal(r.$('msg').textContent, 'Signed in.');
  }
  // Friendly messages off: no greeting
  r = await signInWith(prof({ friendly: false }));
  assert.equal(r.$('msg').textContent, 'Signed in.');
  // first sign-in (trial started): a pointer to the screen name, no name yet
  r = await signInWith(prof({ screen_name: null, display_name: MASKED, name_source: 'email' }), { trial_started: true, state: 'trial' });
  assert.match(r.$('msg').textContent, /^Your 7-day free trial has started\. Pick a screen name below/);
  // HTML in a name stays text
  r = await signInWith(prof({ screen_name: EVIL.slice(0, 24), display_name: EVIL.slice(0, 24) }));
  assert.equal(r.$('msg').textContent, `Welcome back, ${EVIL.slice(0, 24)}.`);
  assert.equal(r.$('msg').querySelectorAll('*').length, 0);
  assert.equal(r.d.querySelectorAll('img[src="x"]').length, 0);

  // back from Stripe Checkout
  const claimWith = async (profile) => passPage({
    url: 'https://b4u.fish/paid/pass.html?claim=cs_test_1',
    storage: { [TOKEN]: live('trial') },
    worker: (p) => (p === '/claim' ? [200, { token: t, state: 'paid', profile }] : [404, {}]),
  });
  r = await claimWith(prof());
  assert.equal(r.$('msg').textContent, `Thanks, ${NAME}. Your web pass is active.`);
  r = await claimWith(prof({ screen_name: null, display_name: 'Tim Jones', name_source: 'checkout' }));
  assert.equal(r.$('msg').textContent, 'Thanks! Your web pass is active.');
  r = await claimWith(prof({ friendly: false }));
  assert.equal(r.$('msg').textContent, 'Thanks! Your web pass is active.');

  // saving a name with Friendly messages off: plain "Saved."
  r = await passPage({ storage: { [TOKEN]: t }, worker: (p, body) => (p === '/pass/refresh' ? [200, { token: t, state: 'paid', profile: prof({ friendly: false }) }]
    : p === '/account/profile' ? [200, { ok: true, profile: prof({ screen_name: body.screen_name, friendly: false }) }] : [404, {}]) });
  r.$('screen-name').value = 'Lake Hopper';
  submit(r); await settle();
  assert.equal(r.$('profile-msg').textContent, 'Saved.');
});

test('pass page markup: text field limits, switch on by default, name slots are empty in the HTML', () => {
  const h = read('paid/pass.html');
  assert.match(h, /<input id="screen-name" type="text" maxlength="24"/);
  assert.match(h, /<input id="friendly" type="checkbox" checked> Friendly messages/);
  assert.match(h, /<p id="who" hidden>Signed in as <b class="b4u-name" id="who-name"><\/b><\/p>/);
  assert.match(h, /<div class="card" id="profile-card" hidden>/);
  for (const f of ['paid/js/pass-page.js', 'paid/js/bite-page.js', 'paid/js/gate.js', 'paid/js/friendly.js', 'paid/js/pass.js']) {
    const src = read(f);
    for (const m of src.matchAll(/innerHTML\s*=\s*([^;]+);/g)) assert.doesNotMatch(m[1], /profile|display_name|screen_name|signedInName|\bwho\b|f\.name/i, `${f}: a name goes through innerHTML`);
    assert.doesNotMatch(src, /insertAdjacentHTML|outerHTML\s*=|document\.write/, f);
  }
  assert.match(read('paid/js/viewer.js'), /prependName\(\$\('passnote'\)\)/, '3D page shows the name in its status note');
});

// ---------- index.html + gate.js (jsdom) ----------
const INDEX = read('index.html');
const UI = { ...PAID_CONFIG, PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: false };
const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' };
function home(tier, wind, high = 68) {
  const d = new JSDOM(INDEX, { url: 'https://b4u.fish/' }).window.document; // parse only: page scripts are not run
  if (tier) {
    const el = d.getElementById('bs-data');
    const bs = JSON.parse(el.textContent);
    const t = bs.by_day.find((x) => x.is_today) || bs.by_day[0];
    t.tier = tier; t.wind_mph = wind; t.high_f = high; // pinned: the live #bs-data changes every refresh
    el.textContent = JSON.stringify(bs);
  }
  return d;
}
const P_SCREEN = { display_name: NAME, screen_name: NAME, friendly: true };

test('home page: signed in shows "Signed in as <name>" in the pass bar; signed out or bumped shows none', { skip: !JSDOM }, () => {
  let d = home();
  G.applyGate(d, android, UI, live('paid'), P_SCREEN);
  let bar = d.querySelector('.b4u-pass-bar');
  assert.equal(bar.querySelector('.b4u-who').textContent, `Signed in as ${NAME}. `);
  assert.equal(bar.parentElement, d.getElementById('b4u-premium-previews'));
  // masked email / Checkout name are fine in the bar
  d = home();
  G.applyGate(d, android, UI, live('trial'), { display_name: MASKED, screen_name: null, friendly: true });
  assert.match(d.querySelector('.b4u-pass-bar').textContent, /Web pass trial: 1 day left\. Signed in as an…@example\.com\./);
  // HTML in a name stays text
  d = home();
  const imgs = d.querySelectorAll('img').length;
  G.applyGate(d, android, UI, live('paid'), { display_name: EVIL, screen_name: EVIL, friendly: true });
  assert.equal(d.querySelectorAll('img').length, imgs);
  assert.ok(d.querySelector('.b4u-pass-bar .b4u-who b').textContent.includes('<img'));
  // signed out: locked previews with their own call to action, no name even with a stray profile
  d = home();
  G.applyGate(d, android, UI, null, P_SCREEN);
  assert.equal(d.querySelector('.b4u-who'), null);
  assert.equal(d.querySelector('.b4u-friendly'), null);
  assert.ok(!d.getElementById('b4u-premium-previews').textContent.includes(NAME));
  assert.ok(d.querySelectorAll('.b4u-locked').length >= 1);
  // no cached profile: the bar is exactly what it was
  d = home();
  G.applyGate(d, android, UI, live('paid'), null);
  assert.equal(d.querySelector('.b4u-who'), null);
  assert.match(d.querySelector('.b4u-pass-bar').textContent, /^Web pass active\. /);
});

test('home page bite dial: a named line on every kind of day; off switch and no screen name show nothing', { skip: !JSDOM }, () => {
  const date = JSON.parse(home().getElementById('bs-data').textContent).by_day.find((x) => x.is_today).date;
  for (const [tier, wind, high, kind] of [['peak', 4, 68, 'peak'], ['good', 5, 68, 'good'], ['fair', 6, 68, 'fair'], ['tough', 3, 68, 'tough'], ['skip', 2, 68, 'skip'],
    ['peak', 4, 50, 'peak_cold'], ['good', 17, 68, 'good_windy'], ['skip', 18, 41, 'cold_windy'], ['good', 18, 41, 'strong_cold_windy'], ['tough', 16, 68, 'tough_windy']]) {
    const d = home(tier, wind, high);
    const before = d.querySelector('.hx-hl').outerHTML, gauge = d.querySelector('.hx-gauge').outerHTML;
    G.applyGate(d, android, UI, live('paid'), P_SCREEN);
    const el = d.querySelector('.b4u-friendly');
    assert.ok(el, kind);
    assert.ok(el.textContent.includes(NAME), kind);
    assert.equal(el.dataset.kind, kind);
    assert.equal(el.textContent, F.pickLine(kind, date, 'phoenix').replace('{name}', NAME), tier);
    assert.equal(el.previousElementSibling, d.querySelector('#hero .hx-copy .hx-hl'), 'right under the headline');
    assert.equal(d.querySelectorAll('.b4u-friendly').length, 1);
    assert.equal(d.querySelector('.hx-hl').outerHTML, before, 'headline untouched');
    assert.equal(d.querySelector('.hx-gauge').outerHTML, gauge, 'dial untouched');
  }
  const cases = [
    ['switch off', live('paid'), { ...P_SCREEN, friendly: false }],
    ['Checkout name only', live('paid'), { display_name: 'Tim Jones', screen_name: null, friendly: true }],
    ['masked email only', live('paid'), { display_name: MASKED, screen_name: null, friendly: true }],
    ['no profile', live('paid'), null],
    ['signed out', null, P_SCREEN],
    ['ended pass', tok({ sub: ACCT, st: 'trial', exp: Math.floor(Date.now() / 1000) - 60 }), P_SCREEN],
  ];
  for (const [label, token, profile] of cases) for (const tier of ['peak', 'fair']) {
    const d = home(tier, 4);
    const hero = d.getElementById('hero').outerHTML;
    G.applyGate(d, android, UI, token, profile);
    assert.equal(d.querySelector('.b4u-friendly'), null, label);
    // The only hero change allowed: the top offer line (gate.js 2b) for a visitor with no pass
    // (trial offer) or an ended trial ("Keep it" line).
    const offer = [...d.querySelectorAll('#hero .b4u-offer')];
    assert.equal(offer.length, label === 'signed out' || label === 'ended pass' ? 1 : 0, label + ': offer line');
    if (label === 'ended pass') assert.match(offer[0].textContent, /^Your trial ended\. Keep it for /);
    for (const o of offer) o.remove();
    assert.equal(d.getElementById('hero').outerHTML, hero, label + ': hero untouched');
  }
  // HTML in the screen name is text
  const d = home('peak', 4);
  G.applyGate(d, android, UI, live('paid'), { display_name: EVIL, screen_name: EVIL, friendly: true });
  assert.equal(d.querySelector('.b4u-friendly').querySelectorAll('*').length, 1);
  assert.ok(d.querySelector('.b4u-friendly b').textContent.includes('<img'));
  // master switch off: nothing at all
  const off = home('peak', 4);
  const html = off.documentElement.outerHTML;
  G.applyGate(off, android, { ...UI, PAID_UI_ON_FREE_PAGES: false }, live('paid'), P_SCREEN);
  assert.equal(off.documentElement.outerHTML, html);
});
