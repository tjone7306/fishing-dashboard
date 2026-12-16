// Weekly Conditions Derby, web client (paid/js/derby-core.js, derby.js, derby-boot.js; docs/SOCIAL-DERBY.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('derby.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

globalThis.__B4U_DERBY_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/derby-core.js');
const { shouldLoad } = await import('../js/derby-boot.js');
const { mountDerby } = await import('../js/derby.js');

const ON = { ...PAID_CONFIG, SOCIAL_DERBY: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

const NOW = Date.UTC(2026, 11, 15, 19); // Tue Dec 15 2026, noon Arizona
const LOCK = Date.UTC(2026, 11, 18, 7); // Fri Dec 18 00:00 Arizona
const LAKES = [
  { key: 'pleasant', name: 'Lake Pleasant', group: 'phoenix' },
  { key: 'mead', name: 'Lake Mead', group: 'statewide' },
  { key: 'roosevelt', name: 'Roosevelt', group: 'phoenix' },
  { key: 'havasu', name: 'Lake Havasu', group: 'statewide' },
];
const me = (o = {}) => ({
  joined: true, handle: 'Tim#4821', screen_name: 'Tim', hidden: false, age_confirmed: true, can_play: true,
  blocked_reason: null, friendly: true, streak: 1, picks: {}, tiebreak: null, ...o,
});
const week = (o = {}) => ({
  week: '2026-12-14', starts_at: LOCK - 96 * 3600e3, lock_at: LOCK, ends_at: LOCK + 72 * 3600e3, locked: false,
  lakes: LAKES, tiebreak_lake: 'pleasant', bands: [], me: me(o.me), ...o, ...(o.me ? { me: me(o.me) } : {}),
});
const boardBody = (o = {}) => ({
  board: 'week', id: '2026-12-07', total: 3, rows: [
    { rank: 1, tied: false, handle: 'Ann#0001', points: 12, exact: 4 },
    { rank: 2, tied: true, handle: 'Tim#4821', points: 9, exact: 3 },
    { rank: 2, tied: true, handle: 'Bob#0420', points: 9, exact: 3 },
  ], me: { rank: 2, points: 9, hidden: false }, ...o,
});

function fakeApi(over = {}) {
  const log = [];
  const A = {
    week: async () => { log.push(['week']); return ok(week()); },
    join: async (b) => { log.push(['join', b]); return ok({ ok: true, handle: 'Tim#4821' }); },
    settings: async (b) => { log.push(['settings', b]); return ok({ ok: true, hidden: b.hidden }); },
    save: async (w, picks, tiebreak) => { log.push(['save', w, picks, tiebreak]); return ok({ ok: true, week: w, picks, tiebreak }); },
    me: async () => ok({}),
    board: async (k, o) => { log.push(['board', k, o]); return ok(boardBody({ board: k })); },
    report: async (h) => { log.push(['report', h]); return ok({ ok: true }); },
    ...over,
  };
  return { A, log };
}
async function mounted(page, over = {}, opts = {}) {
  const dom = new JSDOM(read(page));
  const d = dom.window.document;
  const { A, log } = fakeApi(over);
  const timers = { setInterval: () => 1, clearInterval: () => {} };
  const c = await mountDerby(d, { config: ON, api: A, publicApi: A, signedIn: true, now: () => NOW, timers, ...opts });
  await settle();
  return { d, c, log, dom };
}

// ---------- flags ----------
test('ships OFF: config false, boot does nothing, pages carry only the boot script', () => {
  assert.equal(PAID_CONFIG.SOCIAL_DERBY, false);
  assert.equal(C.derbyOn(PAID_CONFIG), false);
  assert.equal(shouldLoad(PAID_CONFIG), false);
  assert.equal(shouldLoad({ SOCIAL_DERBY: true, WORKER_BASE: '' }), false, 'local demo mode: no Worker, no derby');
  assert.equal(shouldLoad(ON), true);
  assert.match(read('worker/wrangler.toml'), /^SOCIAL_DERBY = "off"/m);
  for (const f of ['paid/pass.html', 'paid/bite.html']) assert.match(read(f), /<script type="module" src="\.\/js\/derby-boot\.js"><\/script>/, f);
  assert.doesNotMatch(read('paid/3d.html'), /derby/);
});

test('flag off or signed out: mountDerby changes nothing and makes no request', { skip: !JSDOM }, async () => {
  for (const page of ['paid/pass.html', 'paid/bite.html']) {
    const dom = new JSDOM(read(page));
    const d = dom.window.document;
    const before = d.documentElement.outerHTML;
    let calls = 0;
    const api = new Proxy({}, { get: () => async () => { calls++; return ok({}); } });
    assert.equal(await mountDerby(d, { config: PAID_CONFIG, api, publicApi: api, signedIn: true }), null, page);
    assert.equal(calls, 0, page);
    assert.equal(d.documentElement.outerHTML, before, page);
  }
  const dom = new JSDOM(read('paid/pass.html'));
  let calls = 0;
  const api = new Proxy({}, { get: () => async () => { calls++; return ok({}); } });
  assert.equal(await mountDerby(dom.window.document, { config: ON, api, signedIn: false }), null, 'signed out on the pass page');
  assert.equal(calls, 0);
});

test('Worker off or unreachable: the pass page stays as it was', { skip: !JSDOM }, async () => {
  for (const res of [no(404, 'not_found'), { ok: false, status: 0, body: {} }, ok({ week: 'x', lakes: [] })]) {
    const dom = new JSDOM(read('paid/pass.html'));
    const d = dom.window.document;
    const before = d.body.innerHTML;
    assert.equal(await mountDerby(d, { config: ON, api: { week: async () => res }, signedIn: true }), null);
    assert.equal(d.body.innerHTML, before);
  }
});

// ---------- pure helpers ----------
test('words: errors, lock line, saved line, split, results, ranks', () => {
  assert.equal(C.errorText(no(409, 'locked')), 'Picks for this week are locked.');
  assert.equal(C.errorText({ status: 0, body: {} }), 'You seem to be offline. Try again.');
  assert.equal(C.errorText(no(400, 'mystery', { message: 'From the Worker.' })), 'From the Worker.');
  assert.equal(C.errorText(no(500, 'mystery')), 'Something went wrong. Try again.');
  assert.equal(C.lockWhen(LOCK), 'Thu 11:59 PM');
  assert.match(C.lockLine(week(), NOW), /^Picks lock Thu 11:59 PM Arizona time \(2 days left\)/);
  assert.match(C.lockLine(week(), LOCK), /^Picks are locked/);
  assert.match(C.lockLine(week({ locked: true }), NOW), /^Picks are locked/);
  assert.equal(C.lockLine(null), '');
  assert.equal(C.timeLeft(30e3), 'under a minute');
  assert.equal(C.timeLeft(61 * 60e3), '1 hour');
  assert.equal(C.timeLeft(5 * 60e3), '5 minutes');
  assert.equal(C.timeLeft(3 * 864e5 + 3600e3), '3 days');
  assert.equal(C.timeLeft(864e5 + 5 * 3600e3), '1 day 5 hours');
  assert.equal(C.savedLine({ friendly: true, screen_name: 'Tim' }, 3, 4), 'Tim, your picks are in (3 of 4 lakes).');
  assert.equal(C.savedLine({ friendly: false, screen_name: 'Tim' }, 4, 4), 'Your picks are in (4 of 4 lakes).', 'Friendly off: no name');
  assert.equal(C.splitLine({ hot: 1, fair: 2, tough: 5, slow: 0 }), '63% picked Tough');
  assert.equal(C.splitLine({ hot: 2, fair: 2 }), '50% picked Hot', 'tie: the higher band wins, stable');
  assert.equal(C.splitLine({}), '');
  assert.equal(C.splitLine(null), '');
  assert.equal(C.lakeResultLine({ pick: 'tough', result: { band: 'fair', score: 57 }, forecast_at_lock: 52 }), 'You: Tough. Came in Fair (57). Forecast at lock: 52. +1 point.');
  assert.equal(C.lakeResultLine({ pick: 'fair', result: { band: 'fair', score: 60 } }), 'You: Fair. Came in Fair (60). +3 points.');
  assert.equal(C.lakeResultLine({ pick: 'hot', result: { band: 'slow', score: 20 } }), 'You: Hot. Came in Slow (20). 0 points.');
  assert.equal(C.lakeResultLine({ pick: null, result: { band: 'slow', score: 20 } }), 'You: no pick. Came in Slow (20). 0 points.');
  assert.match(C.lakeResultLine({ pick: 'hot', result: null }), /No data for this lake/);
  assert.equal(C.resultSummary({ points: 11, exact: 3, rank: 4, players: 212, bonus: 2 }), '11 points, 3 exact. #4 of 212. Includes a +2 streak bonus.');
  assert.equal(C.resultSummary({ points: 1, exact: 0, rank: 9, players: 10, hidden: true }), '1 point, 0 exact. You\'d be #9 of 10 (you\'re hidden from the board).');
  assert.equal(C.resultSummary(null), '');
  assert.equal(C.rankText({ rank: 2, tied: true }), 'T-2');
  assert.equal(C.rankText({ rank: 1, tied: false }), '1');
});

test('api: paths, bodies, query strings; offline and 401 handling', async () => {
  const calls = [];
  const f = async (p, o) => { calls.push([p, o]); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };
  const A = C.derbyApi(f);
  await A.week();
  await A.save('2026-12-14', { mead: 'hot' }, 50);
  await A.board('season', { offset: 25, season: '2026-Q4' });
  await A.board('week', { week: '2026-12-07' });
  await A.me('2026-12-07');
  await A.report('Ann#0001');
  assert.equal(calls[0][0], '/derby/week');
  assert.equal(calls[0][1].method, 'GET');
  assert.deepEqual(JSON.parse(calls[1][1].body), { week: '2026-12-14', picks: { mead: 'hot' }, tiebreak: 50 });
  assert.equal(calls[1][1].headers['Content-Type'], 'application/json');
  assert.equal(calls[2][0], '/derby/leaderboard?board=season&limit=25&offset=25&season=2026-Q4');
  assert.equal(calls[3][0], '/derby/leaderboard?board=week&limit=25&offset=0&week=2026-12-07');
  assert.equal(calls[4][0], '/derby/me?week=2026-12-07');
  assert.deepEqual(JSON.parse(calls[5][1].body), { handle: 'Ann#0001' });
  const off = await C.api('/derby/week', { fetchFn: async () => { throw new Error('net'); } });
  assert.deepEqual(off, { ok: false, status: 0, body: {} });
  const bad = await C.api('/derby/week', { fetchFn: async () => ({ ok: false, status: 409, json: async () => { throw new Error('x'); } }) });
  assert.deepEqual(bad, { ok: false, status: 409, body: {} });
});

test('copyText: true on success, false when the clipboard refuses', async () => {
  let got = '';
  assert.equal(await C.copyText('hi', { clipboard: { writeText: async (t) => { got = t; } } }), true);
  assert.equal(got, 'hi');
  assert.equal(await C.copyText('hi', {}), false);
});

// ---------- pass page ----------
test('UI: card sits under the screen-name card; 4 lakes x 4 bands as radio groups; tiebreak; lock line', { skip: !JSDOM }, async () => {
  const { d } = await mounted('paid/pass.html');
  const card = d.getElementById('derby-card');
  assert.ok(card);
  assert.equal(d.getElementById('profile-card').nextElementSibling, card);
  assert.equal(card.nextElementSibling.id, 'derby-board');
  assert.equal(card.getAttribute('aria-labelledby'), 'derby-title');
  const sets = card.querySelectorAll('fieldset.derby-lake');
  assert.equal(sets.length, 4);
  for (const fs of sets) {
    assert.ok(fs.querySelector('legend'));
    const radios = fs.querySelectorAll('input[type=radio]');
    assert.equal(radios.length, 4);
    for (const r of radios) assert.equal(d.querySelector(`label[for="${r.id}"]`).contains(r), true);
  }
  assert.match(sets[0].querySelector('legend').textContent, /Lake Pleasant.*Tiebreak lake/);
  assert.match(d.getElementById('derby-lock').textContent, /Picks lock Thu 11:59 PM/);
  assert.match(card.textContent, /no money, no prizes/);
  assert.equal(d.getElementById('derby-msg').getAttribute('aria-live'), 'polite');
  assert.ok(d.getElementById('derby-css'));
  assert.equal(d.getElementById('derby-hidden').checked, false);
});

test('UI: save sends the checked bands + tiebreak; friendly greeting; validation', { skip: !JSDOM }, async () => {
  const { d, log } = await mounted('paid/pass.html');
  const save = d.getElementById('derby-save');
  assert.equal(save.textContent, 'Save my picks');
  save.click();
  await settle();
  assert.equal(d.getElementById('derby-msg').textContent, 'Pick a band for at least one lake.');
  assert.equal(log.filter((l) => l[0] === 'save').length, 0);
  d.getElementById('derby-pleasant-tough').click();
  d.getElementById('derby-mead-hot').click();
  d.getElementById('derby-tb').value = '101';
  save.click();
  await settle();
  assert.match(d.getElementById('derby-msg').textContent, /whole number from 0 to 100/);
  d.getElementById('derby-tb').value = '48';
  save.click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'save'), ['save', '2026-12-14', { pleasant: 'tough', mead: 'hot' }, 48]);
  assert.equal(d.getElementById('derby-msg').textContent, 'Tim, your picks are in (2 of 4 lakes).');
  assert.equal(d.getElementById('derby-msg').dataset.kind, 'ok');
  assert.equal(save.textContent, 'Update my picks');
});

test('UI: existing picks are pre-checked; Friendly off greets without the name', { skip: !JSDOM }, async () => {
  const { d } = await mounted('paid/pass.html', { week: async () => ok(week({ me: { friendly: false, picks: { havasu: 'slow' }, tiebreak: 40 } })) });
  assert.equal(d.getElementById('derby-havasu-slow').checked, true);
  assert.equal(d.getElementById('derby-tb').value, '40');
  d.getElementById('derby-save').click();
  await settle();
  assert.equal(d.getElementById('derby-msg').textContent, 'Your picks are in (1 of 4 lakes).');
});

test('UI: save after the lock shows the reason and re-renders locked', { skip: !JSDOM }, async () => {
  let n = 0;
  const { d } = await mounted('paid/pass.html', {
    week: async () => ok(n++ ? week({ locked: true, forecast_at_lock: { pleasant: 52 }, split: { pleasant: { tough: 3, fair: 1 } } }) : week()),
    save: async () => no(409, 'locked'),
  });
  d.getElementById('derby-mead-hot').click();
  d.getElementById('derby-save').click();
  await settle();
  assert.equal(d.getElementById('derby-msg').textContent, 'Picks for this week are locked.');
  assert.equal(d.getElementById('derby-save'), null);
  for (const r of d.querySelectorAll('#derby-picks input')) assert.equal(r.disabled, true);
  assert.match(d.querySelector('[data-lake=pleasant] .derby-after').textContent, /Forecast at lock: 52 · 75% picked Tough/);
  assert.match(d.getElementById('derby-picks').textContent, /didn't make picks this week/);
});

test('UI: join flow needs a screen name, then 13+; hide-me is sent', { skip: !JSDOM }, async () => {
  let r1 = await mounted('paid/pass.html', { week: async () => ok(week({ me: { joined: false, screen_name: null, handle: null, age_confirmed: false } })) });
  assert.match(r1.d.getElementById('derby-join').textContent, /pick a screen name/);
  assert.equal(r1.d.getElementById('derby-join-btn'), null);
  assert.equal(r1.log.filter((l) => l[0] === 'board').length, 0, 'no board before joining');
  assert.match(r1.d.getElementById('derby-board-msg').textContent, /Join the derby/);

  let joined = false;
  const sent = [];
  const { d, log } = await mounted('paid/pass.html', {
    week: async () => ok(week({ me: joined ? {} : { joined: false, handle: null, age_confirmed: false } })),
    join: async (b) => { joined = true; sent.push(b); return ok({ ok: true, handle: 'Tim#4821' }); },
  });
  assert.match(d.getElementById('derby-join').textContent, /Tim#····/);
  assert.equal(d.getElementById('derby-age').required, true, 'the browser asks too');
  d.getElementById('derby-join').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(d.getElementById('derby-msg').textContent, 'Please confirm you are 13 or older.');
  assert.equal(sent.length, 0);
  d.getElementById('derby-age').checked = true;
  d.getElementById('derby-join-hidden').checked = true;
  d.getElementById('derby-join-btn').click();
  await settle();
  assert.deepEqual(sent, [{ age_confirmed: true, hidden: true }]);
  assert.match(d.getElementById('derby-msg').textContent, /You're in as Tim#4821/);
  assert.ok(d.getElementById('derby-picks'));
  assert.ok(log.find((l) => l[0] === 'board'));
});

test('UI: blocked members see why and no form (paid only, banned)', { skip: !JSDOM }, async () => {
  for (const [reason, re] of [['paid_only', /web pass members/], ['banned', /can't play/]]) {
    const { d } = await mounted('paid/pass.html', { week: async () => ok(week({ me: { can_play: false, blocked_reason: reason } })) });
    assert.match(d.getElementById('derby-body').textContent, re);
    assert.equal(d.getElementById('derby-picks'), null);
  }
});

test('UI: hide-me switch calls settings and reverts on failure', { skip: !JSDOM }, async () => {
  let fail = false;
  const { d, log } = await mounted('paid/pass.html', { settings: async (b) => { log.push(['settings', b]); return fail ? no(429, 'rate_limited') : ok({ ok: true }); } });
  const box = d.getElementById('derby-hidden');
  box.click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'settings'), ['settings', { hidden: true }]);
  assert.match(d.getElementById('derby-msg').textContent, /hidden from the leaderboards/);
  fail = true;
  box.click();
  await settle();
  assert.equal(box.checked, true, 'reverted');
  assert.match(d.getElementById('derby-msg').textContent, /Slow down/);
});

test('UI: last week\'s results, share line is plain text and copyable', { skip: !JSDOM }, async () => {
  const share = 'I called 3 of 4 lakes in this week\'s b4u.fish Conditions Derby (11 pts, #4 of 212). https://b4u.fish/';
  let copied = '';
  const last = { week: '2026-12-07', status: 'scored', mine: {
    points: 11, exact: 3, bonus: 2, rank: 4, players: 212, share,
    lakes: [{ key: 'pleasant', name: '<img src=x onerror=alert(1)>', pick: 'tough', result: { band: 'tough', score: 50 }, forecast_at_lock: 48 }],
  } };
  const { d } = await mounted('paid/pass.html', { week: async () => ok(week({ last_week: last })) },
    { navigator: { clipboard: { writeText: async (t) => { copied = t; } } } });
  const box = d.getElementById('derby-last');
  assert.match(box.textContent, /11 points, 3 exact\. #4 of 212\. Includes a \+2 streak bonus\./);
  assert.equal(box.querySelector('img'), null, 'Worker text never becomes HTML');
  assert.equal(d.getElementById('derby-share').textContent, share);
  d.getElementById('derby-copy').click();
  await settle();
  assert.equal(copied, share);
  assert.match(d.getElementById('derby-msg').textContent, /Copied/);
});

test('UI: leaderboard tabs (keyboard), my row, ties, report a name, paging', { skip: !JSDOM }, async () => {
  const log = [];
  const { d } = await mounted('paid/pass.html', {
    board: async (k, o) => { log.push(['board', k, o]); return ok(boardBody({ board: k, total: o.offset ? 3 : 4 })); },
    report: async (h) => { log.push(['report', h]); return ok({ ok: true }); },
  });
  const rows = d.querySelectorAll('#derby-list li');
  assert.equal(rows.length, 3);
  assert.deepEqual([...rows].map((r) => r.querySelector('.derby-rank').textContent), ['1', 'T-2', 'T-2']);
  assert.ok(rows[1].classList.contains('me'));
  assert.equal(rows[1].querySelector('.derby-report'), null, 'no reporting yourself');
  assert.match(d.getElementById('derby-mine').textContent, /You: #2, 9 pts/);
  assert.equal(d.getElementById('derby-more').hidden, false);
  d.getElementById('derby-more').click();
  await settle();
  assert.deepEqual(log.filter((l) => l[0] === 'board').at(-1), ['board', 'week', { offset: 3 }]);
  assert.equal(d.querySelectorAll('#derby-list li').length, 6);
  assert.equal(d.getElementById('derby-more').hidden, true);

  const tab = d.getElementById('derby-tab-week');
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  tab.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await settle();
  assert.equal(d.getElementById('derby-tab-season').getAttribute('aria-selected'), 'true');
  assert.equal(d.getElementById('derby-tab-week').tabIndex, -1);
  assert.equal(d.activeElement.id, 'derby-tab-season');
  assert.deepEqual(log.filter((l) => l[0] === 'board').at(-1), ['board', 'season', { offset: 0 }]);
  d.getElementById('derby-tab-all').click();
  await settle();
  assert.equal(log.filter((l) => l[0] === 'board').at(-1)[1], 'all');

  const ann = [...d.querySelectorAll('#derby-list li')].find((li) => li.textContent.includes('Ann#0001'));
  ann.querySelector('.derby-report').click();
  assert.match(ann.querySelector('.derby-report-box').textContent, /Report the name Ann#0001\?/);
  ann.querySelector('.derby-report-box button.primary').click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'report'), ['report', 'Ann#0001']);
  assert.match(ann.textContent, /The report was sent/);
});

test('UI: hidden member sees their would-be rank; empty first week explains itself', { skip: !JSDOM }, async () => {
  const r1 = await mounted('paid/pass.html', { board: async () => ok(boardBody({ me: { rank: 12, points: 4, hidden: true } })) });
  assert.match(r1.d.getElementById('derby-mine').textContent, /You'd be #12 with 4 pts \(you're hidden/);
  const r2 = await mounted('paid/pass.html', { board: async () => ok({ board: 'week', id: null, total: 0, rows: [], me: null }) });
  assert.match(r2.d.getElementById('derby-board-msg').textContent, /first weekly board appears/);
  assert.equal(r2.d.getElementById('derby-more').hidden, true);
});

// ---------- bite page ----------
function biteRows(d, sel) {
  const t = d.getElementById('table');
  t.innerHTML = ['pleasant', 'saguaro', 'mead'].map((k) => `<button class="row${k === sel ? ' sel' : ''}" data-key="${k}" type="button">${k}</button>`).join('');
}

test('bite page: "Make your pick" only for a featured lake while picks are open', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(read('paid/bite.html'));
  const d = dom.window.document;
  biteRows(d, 'saguaro');
  const { A } = fakeApi();
  const h = await mountDerby(d, { config: ON, publicApi: A });
  assert.ok(h);
  const line = d.getElementById('derby-hook');
  assert.equal(d.getElementById('going').nextElementSibling, line);
  assert.equal(line.hidden, true, 'Saguaro is not featured');
  biteRows(d, 'mead');
  h.update();
  assert.equal(line.hidden, false);
  assert.match(line.textContent, /Lake Mead is in this week's Conditions Derby\. Make your pick/);
  assert.equal(line.querySelector('a').getAttribute('href'), 'pass.html#derby-card');

  const dom2 = new JSDOM(read('paid/bite.html'));
  biteRows(dom2.window.document, 'mead');
  const before = dom2.window.document.body.innerHTML;
  assert.equal(await mountDerby(dom2.window.document, { config: ON, publicApi: { week: async () => ok(week({ locked: true })) } }), null, 'after the lock: no hook');
  assert.equal(dom2.window.document.body.innerHTML, before);
});

test('derby CSS only targets derby-made elements', () => {
  const css = read('paid/css/derby.css').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const sel of css.match(/^[^{}@\n][^{}]*(?=\{)/gm) || []) {
    for (const part of sel.split(',')) assert.match(part.trim(), /derby/, part);
  }
});
