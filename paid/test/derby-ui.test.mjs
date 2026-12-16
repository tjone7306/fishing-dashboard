// Weekly Conditions Derby, web client: open-page behaviour (lock and new week under an open tab), slow and
// crossed answers, hiding, notes for unscored weeks, structure for screen readers. Companion of derby.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('derby-ui.test: jsdom missing. Run: cd paid/test && npm install'); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
globalThis.__B4U_DERBY_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/derby-core.js');
const { mountDerby } = await import('../js/derby.js');

const ON = { ...PAID_CONFIG, SOCIAL_DERBY: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error) => ({ ok: false, status, body: { error } });
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const LOCK = Date.parse('2026-12-18T00:00:00-07:00');
const NOW = Date.parse('2026-12-15T12:00:00-07:00');
const LAKES = [['pleasant', 'Lake Pleasant'], ['mead', 'Lake Mead'], ['roosevelt', 'Roosevelt']].map(([key, name]) => ({ key, name, group: 'phoenix' }));
const me = (o) => ({ joined: true, handle: 'Tim#4821', screen_name: 'Tim', hidden: false, age_confirmed: true, can_play: true, blocked_reason: null, friendly: true, streak: 1, picks: {}, tiebreak: null, ...o });
const week = (o = {}) => ({ week: '2026-12-14', starts_at: LOCK - 96 * 36e5, lock_at: LOCK, ends_at: LOCK + 72 * 36e5, locked: false, lakes: LAKES, ...o, me: me(o.me) });
const board = (k, names, o = {}) => ({ board: k, id: k === 'week' ? '2026-12-07' : k, total: names.length, me: null, rows: names.map((n, i) => ({ rank: i + 1, tied: false, handle: n + '#1000', points: 9 - i, exact: 1 })), ...o });

async function mount({ api = {}, url = 'https://b4u.fish/paid/pass.html', page = 'paid/pass.html', now = NOW } = {}) {
  const dom = new JSDOM(read(page), { url });
  const d = dom.window.document;
  const clock = { now };
  const s = { tick: null, log: [] };
  const A = {
    week: async () => ok(week()), save: async (w, picks, tiebreak) => ok({ picks, tiebreak }), settings: async (b) => ok(b),
    board: async (k) => ok(board(k, ['Ann'])), join: async () => ok({ handle: 'Tim#4821' }), report: async () => ok({}), ...api,
  };
  const c = await mountDerby(d, { config: ON, api: A, publicApi: A, signedIn: true, now: () => clock.now, timers: { setInterval: (f) => { s.tick = f; return 1; }, clearInterval() {} } });
  await settle();
  return { d, c, clock, s, $: (id) => d.getElementById(id) };
}
const T = (name, fn) => test(name, { skip: !JSDOM }, fn);
const handles = (d) => [...d.querySelectorAll('#derby-list .derby-handle')].map((e) => e.textContent);

test('words: week names, board line, notes for unscored weeks', () => {
  assert.equal(C.weekName('2026-12-07'), 'Week of Dec 7');
  assert.equal(C.weekName('2027-01-04'), 'Week of Jan 4');
  assert.equal(C.weekName(null), '');
  assert.equal(C.boardLine({ kind: 'week', id: '2026-12-07', total: 3 }), 'Week of Dec 7. 3 on this board.');
  assert.equal(C.boardLine({ kind: 'season', id: '2026-Q4', total: 3 }), 'Season 4 of 2026. 3 on this board.');
  assert.equal(C.boardLine({ kind: 'all', id: 'all', total: 3 }), '3 on this board.');
  assert.equal(C.boardLine({ kind: 'week', id: '2026-12-07', total: 0 }), 'Nobody on this board yet.');
  assert.match(C.boardLine({ kind: 'week', id: null, total: 0 }), /after the first weekend is scored/);
  assert.match(C.lastWeekNote({ status: 'open', mine: {} }), /waiting to be scored/);
  assert.match(C.lastWeekNote({ status: 'void', mine: {} }), /didn't count/);
  for (const x of [null, { status: 'open', mine: null }, { status: 'scored', mine: { points: 3 } }]) assert.equal(C.lastWeekNote(x), '');
  assert.equal(C.BOARD_TABS[0][1], 'Last week', 'the weekly board is never the running week');
});
test('lock time is told in Arizona time wherever the visitor is', () => {
  const old = process.env.TZ;
  try { for (const tz of ['Asia/Tokyo', 'America/New_York', 'UTC']) { process.env.TZ = tz; assert.equal(C.lockWhen(LOCK), 'Thu 11:59 PM', tz); } }
  finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
});

T('picks lock under an open page: the form turns read-only by itself', async () => {
  let locked = false, calls = 0;
  const { d, clock, s, $ } = await mount({ api: { week: async () => { calls++; return ok(week(locked ? { locked: true, forecast_at_lock: { mead: 51 } } : {})); } } });
  clock.now = LOCK - 60e3; await s.tick(); await settle();
  assert.equal(calls, 1, 'no extra request before the lock');
  assert.ok($('derby-save'));
  $('derby-tb').focus();
  locked = true; clock.now = LOCK; await s.tick(); await settle();
  assert.equal($('derby-save'), null);
  assert.match($('derby-lock').textContent, /^Picks are locked/);
  assert.equal(d.activeElement.id, 'derby-title', 'focus is not lost');
  assert.equal(d.querySelector('[data-lake=mead] .derby-num').textContent, '51');
  clock.now += 60e3; await s.tick();
  assert.equal(calls, 2, 'and then it stays quiet');
});
T('a new week under an open page brings the new lakes', async () => {
  const next = week({ week: '2026-12-21', lock_at: LOCK + 7 * 864e5, ends_at: LOCK + 10 * 864e5, lakes: [{ key: 'havasu', name: 'Lake Havasu' }] });
  let n = 0;
  const { clock, s, $ } = await mount({ now: LOCK + 36e5, api: { week: async () => ok(n++ ? next : week({ locked: true })) } });
  clock.now = LOCK + 72 * 36e5; await s.tick();
  assert.ok($('derby-havasu-hot'));
  assert.ok($('derby-save'));
});
T('Worker unreachable at the lock: the page keeps what it has', async () => {
  let n = 0;
  const { clock, s, $ } = await mount({ api: { week: async () => (n++ ? { ok: false, status: 0, body: {} } : ok(week())) } });
  clock.now = LOCK; await s.tick();
  assert.ok($('derby-picks'));
  assert.match($('derby-lock').textContent, /^Picks are locked/);
});

T('two tabs tapped quickly: only the last one is shown, whatever order the answers come in', async () => {
  const wait = {};
  const { d, $ } = await mount({ api: { board: (k) => (k === 'week' ? ok(board(k, ['Weekly'])) : new Promise((r) => { wait[k] = r; })) } });
  $('derby-tab-season').click();
  $('derby-tab-all').click();
  wait.all(ok(board('all', ['Alltime']))); await settle();
  wait.season(ok(board('season', ['Seasonal']))); await settle();
  assert.deepEqual(handles(d), ['Alltime#1000']);
  assert.equal($('derby-tab-all').getAttribute('aria-selected'), 'true');
  assert.equal($('derby-panel').getAttribute('aria-labelledby'), 'derby-tab-all');
});
T('"Show more" tapped twice does not repeat rows; focus moves to the first new row', async () => {
  const page = (o) => board('week', o.offset ? ['Cal', 'Dee'] : ['Ann', 'Bob'], { total: 4 });
  const { d, $ } = await mount({ api: { board: async (k, o) => { await settle(2); return ok(page(o)); } } });
  await settle();
  $('derby-more').focus();
  $('derby-more').click(); $('derby-more').click();
  await settle(12);
  assert.deepEqual(handles(d), ['Ann#1000', 'Bob#1000', 'Cal#1000', 'Dee#1000']);
  assert.equal($('derby-more').hidden, true);
  assert.equal(d.activeElement, d.querySelectorAll('#derby-list li')[2]);
});
T('a tab that fails to load never leaves the previous tab\'s names under it', async () => {
  const { d, $ } = await mount({ api: { board: async (k) => (k === 'week' ? ok(board(k, ['Ann'], { total: 9 })) : no(429, 'rate_limited')) } });
  assert.equal($('derby-more').hidden, false);
  $('derby-tab-season').click(); await settle();
  assert.deepEqual(handles(d), []);
  assert.equal($('derby-more').hidden, true);
  assert.match($('derby-board-msg').textContent, /Slow down/);
});

T('Enter twice sends one save; a bad tiebreak is marked and unmarked', async () => {
  let saves = 0;
  const { d, $ } = await mount({ api: { save: async (w, picks, tiebreak) => { saves++; await settle(2); return ok({ picks, tiebreak }); } } });
  const submit = () => $('derby-picks').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  $('derby-mead-hot').checked = true;
  $('derby-tb').value = '5.5'; submit(); await settle();
  assert.equal($('derby-tb').getAttribute('aria-invalid'), 'true');
  assert.equal(d.activeElement.id, 'derby-tb');
  $('derby-tb').value = '55'; submit(); submit(); await settle();
  assert.equal(saves, 1);
  assert.equal($('derby-tb').hasAttribute('aria-invalid'), false);
  assert.match($('derby-msg').textContent, /picks are in/);
});
T('joining moves focus to the first band; two taps join once', async () => {
  let joined = false, joins = 0;
  const { d, $ } = await mount({ api: { week: async () => ok(week({ me: { joined } })), join: async () => { joins++; await settle(2); joined = true; return ok({ handle: 'Tim#4821' }); } } });
  $('derby-join-btn').focus();
  const submit = () => $('derby-join').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  submit(); submit(); await settle(12);
  assert.equal(joins, 1);
  assert.equal(d.activeElement.id, 'derby-pleasant-hot');
});
T('a member whose pass ended keeps the hide switch, and no board is asked for', async () => {
  let boards = 0, sent = null;
  const { $ } = await mount({ api: { week: async () => ok(week({ me: { can_play: false, blocked_reason: 'paid_only' } })), board: async () => { boards++; return no(403, 'paid_only'); }, settings: async (b) => { sent = b; return ok(b); } } });
  assert.equal($('derby-picks'), null);
  assert.equal($('derby-board').querySelector('[role=tablist]').hidden, true);
  $('derby-hidden').click(); await settle();
  assert.deepEqual(sent, { hidden: true });
  assert.equal(boards, 0);
});
T('last week unscored or void is explained; a result shows the bite score in its own large element', async () => {
  for (const [status, re] of [['open', /waiting to be scored/], ['void', /didn't count/]]) {
    const { $ } = await mount({ api: { week: async () => ok(week({ last_week: { week: '2026-12-07', status, mine: { picks: {} } } })) } });
    assert.match($('derby-last-note').textContent, re);
    assert.equal($('derby-last'), null);
  }
  const lakes = [{ key: 'mead', name: 'Lake Mead', pick: 'fair', result: { score: 57, band: 'fair' } }, { key: 'x', name: 'Roosevelt', pick: 'hot', result: null }];
  const { d } = await mount({ api: { week: async () => ok(week({ last_week: { week: '2026-12-07', status: 'scored', mine: { points: 3, exact: 1, rank: 1, players: 2, lakes } } })) } });
  const li = d.querySelectorAll('.derby-results li');
  assert.equal(li[0].querySelector('.derby-num').textContent, '57');
  assert.match(li[0].textContent, /Lake Mead: You: Fair\. Came in Fair\. \+3/);
  assert.match(li[1].textContent, /No data for this lake/);
});
T('pass.html#derby-card: the card takes focus once it exists; without the hash nothing is moved', async () => {
  assert.equal((await mount({ url: 'https://b4u.fish/paid/pass.html#derby-card' })).d.activeElement.id, 'derby-title');
  assert.equal((await mount()).d.activeElement.id, '');
});
T('screen readers: the list is a list inside the tab panel, every reference resolves', async () => {
  const { d, $ } = await mount();
  assert.equal($('derby-panel').getAttribute('role'), 'tabpanel');
  assert.equal($('derby-list').closest('[role=tabpanel]'), $('derby-panel'));
  for (const li of d.querySelectorAll('#derby-list > *')) assert.equal(li.tagName, 'LI');
  for (const t of d.querySelectorAll('[role=tab]')) assert.ok($(t.getAttribute('aria-controls')));
  assert.equal(d.querySelector('.derby-report').getAttribute('aria-label'), 'Report the name Ann#1000');
});
T('bite page: the line goes away when the lock passes under an open page', async () => {
  const { d, c, clock, $ } = await mount({ page: 'paid/bite.html', now: LOCK - 1000 });
  d.getElementById('table').innerHTML = '<button class="row sel" data-key="mead">x</button>';
  c.update();
  assert.equal($('derby-hook').hidden, false);
  clock.now = LOCK; c.update();
  assert.equal($('derby-hook').hidden, true);
});
test('copy: no water temperature, no money words beyond "no prizes", no credits', () => {
  const all = ['paid/js/derby.js', 'paid/js/derby-core.js', 'worker/src/derby/rules.js', 'worker/src/derby/routes.js'].map(read).join('\n');
  assert.doesNotMatch(all, /water temp|temperature|by Claude|AntiGravity/i);
});
