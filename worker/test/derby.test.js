// Weekly Conditions Derby (worker/src/derby/*, docs/SOCIAL-DERBY.md). D1 runs on node:sqlite with the real
// chat + derby migrations; conditions come from an injected provider (no network).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { signToken } from '../src/token.js';
import { makeEnv, req } from './helpers.js';
import { withChat, FakeD1 } from './chat-fakes.js';
import {
  bandOf, pickPoints, lakeResult, scoreEntry, streakBonus, weekOf, weekFromMonday, cfg, featuredLakes, seasonOf,
  seasonRange, competitionRanks, compareRows, cleanPicks, isMonday, prevWeekId, roundHalfUp, shareLine, LAKE_INFO, POOL,
} from '../src/derby/rules.js';
import { readConditions, derbyTick, getWeek } from '../src/derby/engine.js';

const DERBY_SQL = readFileSync(new URL('../migrations/0200_derby.sql', import.meta.url), 'utf8');
const call = (env, r) => worker.fetch(r, env);
const H = 3600e3, D = 864e5;
// Monday 2026-12-14 00:00 Arizona = 07:00 UTC.
const MON = Date.UTC(2026, 11, 14, 7, 0, 0);
const WEEK = '2026-12-14';

function derbyEnv(over = {}) {
  const t = makeEnv();
  const { db } = withChat(t.env, { SOCIAL_CHAT: 'off', SOCIAL_DERBY: 'on', CHAT_ADMIN_TOKEN: 'admin-token-for-tests-0123456789', ...over });
  db.raw.exec(DERBY_SQL);
  t.db = db;
  t.cond = null; // the conditions document the provider returns
  t.env.__derbyConditions = async () => t.cond;
  t.advance(MON + 2 * H - t.now); // Monday 02:00 Arizona
  return t;
}

let devN = 0;
async function member(t, email, { paid = true, name = null, free = false } = {}) {
  const dev = 'devDERBY' + String(++devN).padStart(16, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email.toLowerCase());
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * D;
  if (free) a.trial_end = t.now - 1;
  if (name) a.screen_name = name;
  await putAccount(t.env, a, t.now);
  const j = await c.json();
  return { id, token: j.token, dev, email };
}
// A fresh web token at the test clock for every request (the tests jump weeks ahead; real clients refresh).
const tok = (t, m) => signToken(t.env.HMAC_SECRET, { sub: m.id, st: 'paid', exp: Math.floor(t.now / 1000) + 3600, iat: Math.floor(t.now / 1000) });
const post = async (t, m, path, b) => call(t.env, req('POST', path, { body: b === undefined ? {} : b, token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } }));
const get = async (t, m, path) => call(t.env, req('GET', path, m ? { token: await tok(t, m), headers: { [DEVICE_HEADER]: m.dev } } : {}));
const J = async (r) => ({ status: r.status, ...(await r.json()) });

async function player(t, email, name, opts = {}) {
  const m = await member(t, email, { name, ...opts });
  const r = await J(await post(t, m, '/derby/join', { age_confirmed: true, hidden: !!opts.hidden }));
  expect(r.status).toBe(200);
  m.handle = r.handle;
  return m;
}
async function lakesOf(t, m) { return (await J(await get(t, m, '/derby/week'))).lakes.map((l) => l.key); }
const pick = (t, m, picks, tiebreak, week = WEEK) => post(t, m, '/derby/picks', { week, picks, tiebreak });

/** A bite-statewide.json document: `scores` = {lake: {date: score}}; `today` = the file's today. */
function doc(today, scores, genIso) {
  return {
    schema_version: 1, generated_at: genIso || today + 'T06:00:00-07:00', today,
    lakes: Object.entries(scores).map(([key, days]) => ({
      key, name: key, ok: true, weather_stale: false,
      days: Object.entries(days).map(([date, score]) => ({ date, score, tier: 'x', verdict: 'x' })),
    })),
  };
}
const tick = (t) => derbyTick(t.env, t.now);
/** Weekend data for `lakes`: Sat + Sun same-day scores, then Monday 06:00+ scoring. */
async function playWeekend(t, satScores, sunScores, { scoreNow = true } = {}) {
  const wk = await getWeek(t.env, weekOf(t.now, cfg(t.env)).week);
  const [sat, sun] = weekFromMonday(wk.week, cfg(t.env)).weekend;
  t.advance(wk.starts_at + 5 * D + 8 * H - t.now); // Saturday 08:00
  t.cond = doc(sat, Object.fromEntries(wk.lakes.map((k) => [k, { [sat]: satScores[k], [sun]: 40 }])));
  await tick(t);
  t.advance(D); // Sunday 08:00
  t.cond = doc(sun, Object.fromEntries(wk.lakes.map((k) => [k, { [sun]: sunScores[k] }])));
  await tick(t);
  if (scoreNow) { t.advance(wk.ends_at + 6 * H + 17 * 60e3 - t.now); return tick(t); }
  return null;
}

// ===================================================================== rules (pure)
describe('derby rules', () => {
  it('bands follow the site tiers (peak folded into Hot)', () => {
    expect([0, 34, 35, 54, 55, 69, 70, 85, 100].map(bandOf)).toEqual(['slow', 'slow', 'tough', 'tough', 'fair', 'fair', 'hot', 'hot', 'hot']);
    expect(bandOf(NaN)).toBe(null);
  });
  it('points: 3 exact, 1 neighbouring band, 0 otherwise', () => {
    expect(pickPoints('tough', 'tough')).toBe(3);
    expect(pickPoints('tough', 'fair')).toBe(1);
    expect(pickPoints('tough', 'slow')).toBe(1);
    expect(pickPoints('slow', 'fair')).toBe(0);
    expect(pickPoints('slow', 'hot')).toBe(0);
    expect(pickPoints('bogus', 'hot')).toBe(0);
    expect(pickPoints('hot', null)).toBe(0);
  });
  it('streak bonus is +1 then +2, capped', () => {
    expect([0, 1, 2, 3, 10].map(streakBonus)).toEqual([0, 0, 1, 2, 2]);
  });
  it('lake result: same-day beats forecast, newer beats older, mean rounds half up, one day alone, none = void', () => {
    const w = ['2026-12-19', '2026-12-20'];
    const obs = [
      { date: w[0], score: 80, same_day: 0, gen_at: 900 }, // newer forecast loses to the same-day value
      { date: w[0], score: 50, same_day: 1, gen_at: 100 },
      { date: w[1], score: 40, same_day: 0, gen_at: 100 },
      { date: w[1], score: 55, same_day: 0, gen_at: 200 },
    ];
    expect(lakeResult(obs, w)).toEqual({ score: 53, band: 'tough' }); // (50 + 55) / 2 = 52.5 -> 53
    expect(lakeResult([{ date: w[1], score: 71, same_day: 1, gen_at: 1 }], w)).toEqual({ score: 71, band: 'hot' });
    expect(lakeResult([], w)).toBe(null);
    expect(lakeResult([{ date: '2026-12-18', score: 71, same_day: 1, gen_at: 1 }], w)).toBe(null);
    expect(roundHalfUp(54.5)).toBe(55);
  });
  it('scores an entry: void lakes and missing picks score 0, bonus only with points, tiebreak distance', () => {
    const lakes = ['a', 'b', 'c', 'd'];
    const results = { a: { score: 60, band: 'fair' }, b: { score: 40, band: 'tough' }, c: null, d: { score: 20, band: 'slow' } };
    expect(scoreEntry({ picks: { a: 'fair', b: 'fair', c: 'hot' }, tiebreak: 66 }, results, lakes, 3))
      .toEqual({ points: 3 + 1 + 2, exact: 1, near: 1, bonus: 2, tb_diff: 6 });
    expect(scoreEntry({ picks: { a: 'slow', d: 'hot' }, tiebreak: null }, results, lakes, 5))
      .toEqual({ points: 0, exact: 0, near: 0, bonus: 0, tb_diff: 101 });
    expect(scoreEntry({ picks: { b: 'tough' }, tiebreak: 50 }, { ...results, a: null }, lakes, 1).tb_diff).toBe(101); // tiebreak lake void
  });
  it('weeks run Monday 00:00 to Sunday 23:59 Arizona; lock Friday 00:00', () => {
    const c = cfg({});
    expect(weekOf(MON, c).week).toBe(WEEK);
    expect(weekOf(MON - 1, c).week).toBe('2026-12-07'); // Sunday 23:59:59.999
    expect(weekOf(MON + 7 * D - 1, c).week).toBe(WEEK);
    expect(weekOf(MON + 7 * D, c).week).toBe('2026-12-21');
    const w = weekOf(MON + 3 * D, c);
    expect(w.lockAt).toBe(Date.UTC(2026, 11, 18, 7)); // Friday 00:00 Arizona
    expect(w.weekend).toEqual(['2026-12-19', '2026-12-20']);
    expect(w.endsAt - w.startsAt).toBe(7 * D);
    // year boundary
    expect(weekOf(Date.UTC(2027, 0, 1, 12), c).week).toBe('2026-12-28');
    expect(cfg({ DERBY_LOCK_HOURS: '72', DERBY_LAKES_PER_WEEK: '9', DERBY_TZ_OFFSET_HOURS: 'x' })).toMatchObject({ lockHours: 72, lakes: 5, tz: -7 });
    expect(isMonday('2026-12-14')).toBe(true);
    expect(isMonday('2026-12-15')).toBe(false);
    expect(isMonday('2026-02-30')).toBe(false);
    expect(prevWeekId('2027-01-04')).toBe('2026-12-28');
  });
  it('featured lakes are deterministic, distinct, the right count, and always include a Phoenix-area lake', async () => {
    const a = await featuredLakes(WEEK, 4);
    expect(await featuredLakes(WEEK, 4)).toEqual(a);
    expect(new Set(a).size).toBe(4);
    expect(a.every((k) => POOL.includes(k))).toBe(true);
    const seen = new Set();
    for (let i = 0; i < 60; i++) {
      const wk = new Date(Date.UTC(2026, 0, 5) + i * 7 * D).toISOString().slice(0, 10);
      for (const n of [3, 5]) {
        const l = await featuredLakes(wk, n);
        expect(l.length).toBe(n);
        expect(new Set(l).size).toBe(n);
        expect(l.some((k) => LAKE_INFO[k].group === 'phoenix')).toBe(true);
      }
      seen.add((await featuredLakes(wk, 4)).join());
    }
    expect(seen.size).toBeGreaterThan(50); // weeks differ
    // A statewide-only pool still works (the Phoenix rule just can't apply).
    expect(await featuredLakes(WEEK, 3, ['mead', 'powell', 'havasu', 'lyman'])).toHaveLength(3);
  });
  it('seasons are calendar quarters', () => {
    expect(seasonOf('2026-12-28')).toEqual({ id: '2026-Q4', from: '2026-10-01', to: '2027-01-01' });
    expect(seasonOf('2027-01-04').id).toBe('2027-Q1');
    expect(seasonOf('2026-06-29').id).toBe('2026-Q2');
    expect(seasonRange('2026-Q3')).toEqual({ id: '2026-Q3', from: '2026-07-01', to: '2026-10-01' });
    expect(seasonRange('2026-Q5')).toBe(null);
  });
  it('ties: competition ranks on points, exact, tiebreak; order by time then id', () => {
    const rows = [
      { account_id: 'b', points: 9, exact: 3, tie: 2, at: 5 },
      { account_id: 'a', points: 9, exact: 3, tie: 2, at: 5 },
      { account_id: 'c', points: 9, exact: 3, tie: 2, at: 1 },
      { account_id: 'd', points: 9, exact: 2, tie: 0, at: 0 },
      { account_id: 'e', points: 12, exact: 1, tie: 50, at: 9 },
    ].sort(compareRows);
    expect(rows.map((r) => r.account_id)).toEqual(['e', 'c', 'a', 'b', 'd']);
    expect(competitionRanks(rows)).toEqual([1, 2, 2, 2, 5]);
  });
  it('cleans picks: featured lakes and known bands only, at least one, tiebreak 0..100', () => {
    const l = ['x', 'y'];
    expect(cleanPicks({ picks: { y: 'hot', x: 'slow' }, tiebreak: 40 }, l)).toEqual({ picks: { x: 'slow', y: 'hot' }, tiebreak: 40 });
    expect(cleanPicks({ picks: { x: 'tough', y: null } }, l)).toEqual({ picks: { x: 'tough' }, tiebreak: null });
    for (const b of [{}, { picks: [] }, { picks: {} }, { picks: { z: 'hot' } }, { picks: { x: 'HOT' } }, { picks: { x: 'hot' }, tiebreak: 101 },
      { picks: { x: 'hot' }, tiebreak: 4.5 }, { picks: { x: 'hot' }, tiebreak: -1 }, { picks: { __proto__: 'hot' } }]) {
      expect(cleanPicks(b, l).error, JSON.stringify(b)).toBe('bad_pick');
    }
  });
  it('reads the site conditions file and skips stale, failed or malformed lakes and days', () => {
    const d = doc('2026-12-19', { pleasant: { '2026-12-18': 50, '2026-12-19': 60, '2026-12-20': 61 } });
    d.lakes.push({ key: 'mead', ok: false, days: [{ date: '2026-12-19', score: 50 }] });
    d.lakes.push({ key: 'powell', ok: true, weather_stale: true, days: [{ date: '2026-12-19', score: 50 }] });
    d.lakes.push({ key: 'havasu', ok: true, days: [{ date: '2026-12-19', score: 150 }, { date: 'x', score: 5 }, { date: '2026-12-20', score: '5' }] });
    const rows = readConditions(d, Date.UTC(2026, 11, 19, 20));
    expect(rows.map((r) => [r.lake, r.date, r.score, r.same_day])).toEqual([['pleasant', '2026-12-19', 60, 1], ['pleasant', '2026-12-20', 61, 0]]);
    expect(readConditions(null, 1)).toEqual([]);
    expect(readConditions({ lakes: 'x' }, 1)).toEqual([]);
  });
  it('share line is plain text with no tracking', () => {
    expect(shareLine({ exact: 3, lakes: 4, points: 11, rank: 4, total: 212 }))
      .toBe("I called 3 of 4 lakes in this week's b4u.fish Conditions Derby (11 pts, #4 of 212). https://b4u.fish/");
    expect(shareLine({ exact: 0, lakes: 4, points: 0, rank: null, total: 3 })).not.toContain('#');
  });
});

// ===================================================================== flag off
describe('derby flag off (default)', () => {
  it('every /derby/* route is a plain 404 and the database is never touched', async () => {
    const t = makeEnv();
    const touched = [];
    t.env.CHAT_DB = new Proxy({}, { get(_, k) { touched.push(k); return () => { throw new Error('touched'); }; } });
    const m = await member(t, 'off@example.com', { name: 'Off' });
    for (const [meth, path] of [['GET', '/derby/week'], ['GET', '/derby/me'], ['GET', '/derby/leaderboard'], ['POST', '/derby/join'],
      ['POST', '/derby/picks'], ['POST', '/derby/settings'], ['POST', '/derby/report'], ['POST', '/derby/admin/tick'], ['GET', '/derby/nope']]) {
      for (const auth of [true, false]) {
        const r = await call(t.env, req(meth, path, { token: auth ? m.token : undefined, headers: { [DEVICE_HEADER]: m.dev }, body: meth === 'POST' ? {} : undefined }));
        expect(r.status, path).toBe(404);
        expect(await r.json()).toEqual({ error: 'not_found' });
      }
    }
    expect(touched).toEqual([]);
  });
  it('the cron does nothing (no fetch of the conditions file, no D1)', async () => {
    const t = makeEnv();
    let asked = 0;
    t.env.__derbyConditions = async () => { asked++; return null; };
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(asked).toBe(0);
    expect(t.calls.filter((c) => c.url.includes('bite-statewide'))).toEqual([]);
  });
  it('wrangler.toml and the shipped flag default to off', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_DERBY = "off"/m);
    expect(toml).toMatch(/^SOCIAL_DERBY_WHO = "members"/m);
    expect(toml).not.toMatch(/^crons = \[.*5 13 \* \* 1/m); // the optional Monday trigger stays commented out
  });
  it('flag on but no database: 503 derby_unavailable', async () => {
    const t = makeEnv({ SOCIAL_DERBY: 'on' });
    const r = await J(await call(t.env, req('GET', '/derby/week')));
    expect(r.status).toBe(503);
    expect(r.error).toBe('derby_unavailable');
  });
  it('account deletion still purges derby rows while the flag is off, and never fails without the tables', async () => {
    const t = derbyEnv();
    const m = await player(t, 'gone@example.com', 'Gone');
    const lakes = await lakesOf(t, m);
    expect((await pick(t, m, { [lakes[0]]: 'tough' }, 50)).status).toBe(200);
    t.env.SOCIAL_DERBY = 'off';
    expect((await post(t, m, '/account/delete')).status).toBe(200);
    for (const tb of ['derby_entries', 'derby_players', 'derby_board', 'derby_rl']) {
      expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb} WHERE account_id = ?`).get(m.id).n, tb).toBe(0);
    }
    // A database without the derby migration (chat only): deletion still works.
    const t2 = makeEnv();
    withChat(t2.env, { SOCIAL_CHAT: 'off' });
    const m2 = await member(t2, 'old@example.com', { name: 'Old' });
    expect((await post(t2, m2, '/account/delete')).status).toBe(200);
    // No database at all.
    const t3 = makeEnv();
    const m3 = await member(t3, 'none@example.com', { name: 'None' });
    expect((await post(t3, m3, '/account/delete')).status).toBe(200);
  });
});

// ===================================================================== routes
describe('derby routes', () => {
  it('signed-out visitors see the week (lakes, lock, bands) and nothing else', async () => {
    const t = derbyEnv();
    const w = await J(await get(t, null, '/derby/week'));
    expect(w.status).toBe(200);
    expect(w.week).toBe(WEEK);
    expect(w.lakes).toHaveLength(4);
    expect(w.tiebreak_lake).toBe(w.lakes[0].key);
    expect(w.locked).toBe(false);
    expect(w.lock_at).toBe(Date.UTC(2026, 11, 18, 7));
    expect(w.bands.map((b) => b.label)).toEqual(['Hot', 'Fair', 'Tough', 'Slow']);
    expect(w.me).toBeUndefined();
    expect(w.lakes.map((l) => l.key)).toEqual(await featuredLakes(WEEK, 4));
    for (const [meth, path] of [['GET', '/derby/me'], ['GET', '/derby/leaderboard'], ['POST', '/derby/join'], ['POST', '/derby/picks']]) {
      const r = await call(t.env, req(meth, path, { body: meth === 'POST' ? {} : undefined }));
      expect(r.status, path).toBe(401);
    }
  });
  it('the lakes are frozen for the week even if the count changes mid-week', async () => {
    const t = derbyEnv();
    const a = (await J(await get(t, null, '/derby/week'))).lakes;
    t.env.DERBY_LAKES_PER_WEEK = '5';
    t.env.DERBY_LOCK_HOURS = '24';
    const b = await J(await get(t, null, '/derby/week'));
    expect(b.lakes).toEqual(a);
    expect(b.lock_at).toBe(Date.UTC(2026, 11, 18, 7));
  });
  it('join: 13+ confirmation, screen name, handle (shared with chat), hidden option', async () => {
    const t = derbyEnv();
    const noName = await member(t, 'noname@example.com');
    expect((await J(await post(t, noName, '/derby/join', {}))).error).toBe('age_required');
    const r = await J(await post(t, noName, '/derby/join', { age_confirmed: true }));
    expect(r.status).toBe(409);
    expect(r.error).toBe('screen_name_required');
    const m = await member(t, 'tim@example.com', { name: 'Tim' });
    const j = await J(await post(t, m, '/derby/join', { age_confirmed: true }));
    expect(j.handle).toMatch(/^Tim#\d{4}$/);
    expect(t.db.raw.prepare('SELECT age_confirmed_at FROM chat_settings WHERE account_id = ?').get(m.id).age_confirmed_at).toBe(t.now);
    const w = await J(await get(t, m, '/derby/week'));
    expect(w.me).toMatchObject({ joined: true, handle: j.handle, hidden: false, can_play: true, age_confirmed: true, friendly: true, picks: {} });
    // joining again is harmless
    expect((await post(t, m, '/derby/join', {})).status).toBe(200);
  });
  it('free members can play by default; SOCIAL_DERBY_WHO=paid limits it to paid members', async () => {
    const t = derbyEnv();
    const free = await member(t, 'free@example.com', { name: 'Freebie', paid: false, free: true });
    expect((await post(t, free, '/derby/join', { age_confirmed: true })).status).toBe(200);
    t.env.SOCIAL_DERBY_WHO = 'paid';
    const r = await J(await pick(t, free, { [(await lakesOf(t, free))[0]]: 'hot' }));
    expect(r.status).toBe(403);
    expect(r.error).toBe('paid_only');
    expect((await J(await get(t, free, '/derby/week'))).me).toMatchObject({ can_play: false, blocked_reason: 'paid_only' });
    const app = await member(t, 'app@example.com', { name: 'Appy', paid: false });
    const a = await getAccount(t.env, app.id);
    a.app_paid_until = t.now + D;
    await putAccount(t.env, a, t.now);
    expect((await post(t, app, '/derby/join', { age_confirmed: true })).status).toBe(200);
  });
  it('flagged, revoked or banned accounts cannot play', async () => {
    const t = derbyEnv();
    const m = await player(t, 'flag@example.com', 'Flaggy');
    const a = await getAccount(t.env, m.id);
    a.flagged = true;
    await putAccount(t.env, a, t.now);
    expect((await J(await pick(t, m, { [(await lakesOf(t, m))[0]]: 'hot' }))).error).toBe('not_allowed');
    const b = await player(t, 'ban@example.com', 'Banned');
    t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(b.id, 'x', t.now);
    expect((await J(await pick(t, b, { [(await lakesOf(t, b))[0]]: 'hot' }))).error).toBe('banned');
    expect((await J(await post(t, b, '/derby/join', {}))).error).toBe('banned');
  });
  it('picks: need a join, the current week, featured lakes; can be changed until the lock, then immutable', async () => {
    const t = derbyEnv();
    const m = await member(t, 'p@example.com', { name: 'Picker' });
    const lakes = await lakesOf(t, m);
    expect((await J(await pick(t, m, { [lakes[0]]: 'hot' }))).error).toBe('join_required');
    await post(t, m, '/derby/join', { age_confirmed: true });
    expect((await J(await pick(t, m, { [lakes[0]]: 'hot' }, null, '2026-12-07'))).error).toBe('bad_week');
    expect((await J(await pick(t, m, { notalake: 'hot' }))).error).toBe('bad_pick');
    const s1 = await J(await pick(t, m, { [lakes[0]]: 'hot', [lakes[1]]: 'slow' }, 61));
    expect(s1).toMatchObject({ status: 200, picks: { [lakes[0]]: 'hot', [lakes[1]]: 'slow' }, tiebreak: 61 });
    t.advance(2 * H);
    const s2 = await J(await pick(t, m, { [lakes[0]]: 'tough', [lakes[2]]: 'fair' }, 48));
    expect(s2.status).toBe(200);
    const me = await J(await get(t, m, '/derby/me'));
    expect(me.entry.picks).toEqual({ [lakes[0]]: 'tough', [lakes[2]]: 'fair' }); // whole entry replaced
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM derby_entries WHERE account_id = ?').get(m.id).n).toBe(1); // one entry
    // Thursday 23:59 still open; Friday 00:00 locked.
    t.advance(Date.UTC(2026, 11, 18, 7) - 60e3 - t.now);
    expect((await pick(t, m, { [lakes[0]]: 'fair' }, 50)).status).toBe(200);
    t.advance(60e3);
    const l = await J(await pick(t, m, { [lakes[0]]: 'hot' }, 99));
    expect(l.status).toBe(409);
    expect(l.error).toBe('locked');
    expect((await J(await get(t, m, '/derby/me'))).entry.picks).toEqual({ [lakes[0]]: 'fair' });
    expect((await J(await get(t, m, '/derby/week'))).locked).toBe(true);
  });
  it('a save racing the lock is refused by the conditional write', async () => {
    const t = derbyEnv();
    const m = await player(t, 'race@example.com', 'Racer');
    const lakes = await lakesOf(t, m);
    // Simulate the lock moving under a request that already passed the route check.
    const real = t.env.CHAT_DB.prepare.bind(t.env.CHAT_DB);
    t.env.CHAT_DB.prepare = (sql) => {
      if (/INSERT INTO derby_entries/.test(sql)) t.db.raw.prepare('UPDATE derby_weeks SET lock_at = ?').run(t.now);
      return real(sql);
    };
    const r = await J(await pick(t, m, { [lakes[0]]: 'hot' }));
    expect(r.error).toBe('locked');
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM derby_entries').get().n).toBe(0);
  });
  it('pick saves are rate limited per account (30 an hour)', async () => {
    const t = derbyEnv();
    const m = await player(t, 'rl@example.com', 'Limit');
    const k = (await lakesOf(t, m))[0];
    for (let i = 0; i < 30; i++) expect((await pick(t, m, { [k]: i % 2 ? 'hot' : 'fair' })).status).toBe(200);
    const r = await pick(t, m, { [k]: 'slow' });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('Retry-After'))).toBeGreaterThan(0);
    t.advance(H + 1000);
    expect((await pick(t, m, { [k]: 'slow' })).status).toBe(200);
  });
  it('removed device and bad token are refused', async () => {
    const t = derbyEnv();
    const m = await player(t, 'dev@example.com', 'Devy');
    const r = await call(t.env, req('GET', '/derby/me', { token: m.token, headers: { [DEVICE_HEADER]: 'devOTHERAAAAAAAAAAAAAAAA' } }));
    expect(r.status).toBe(401);
    expect((await J(await call(t.env, req('GET', '/derby/me', { token: 'v1.bad.bad' })))).error).toBe('signin');
  });
  it('admin tick needs the admin token', async () => {
    const t = derbyEnv();
    expect((await call(t.env, req('POST', '/derby/admin/tick', { body: {} }))).status).toBe(404);
    expect((await call(t.env, req('POST', '/derby/admin/tick', { body: {}, token: 'wrong-token-wrong-token-wrong' }))).status).toBe(404);
    const r = await J(await call(t.env, req('POST', '/derby/admin/tick', { body: {}, token: 'admin-token-for-tests-0123456789' })));
    expect(r).toMatchObject({ status: 200, opened: WEEK });
  });
});

// ===================================================================== scoring, rollover, boards
describe('derby scoring and boards', () => {
  async function threePlayers(t) {
    const tim = await player(t, 'tim@example.com', 'Tim');
    const ann = await player(t, 'ann@example.com', 'Ann');
    const bob = await player(t, 'bob@example.com', 'Bob');
    return { tim, ann, bob, lakes: await lakesOf(t, tim) };
  }
  it('captures the weekend, freezes the forecast at lock, scores Monday morning, ranks with ties', async () => {
    const t = derbyEnv();
    const { tim, ann, bob, lakes } = await threePlayers(t);
    const [L0, L1, L2, L3] = lakes;
    // Results will be: L0 Fair 60, L1 Tough 45, L2 Hot 75, L3 Slow 20.
    await pick(t, tim, { [L0]: 'fair', [L1]: 'tough', [L2]: 'hot', [L3]: 'tough' }, 58); // 3+3+3+1 = 10, tb 2
    t.advance(60e3);
    await pick(t, ann, { [L0]: 'fair', [L1]: 'tough', [L2]: 'hot', [L3]: 'tough' }, 62); // 10, tb 2 (tied with Tim)
    t.advance(60e3);
    await pick(t, bob, { [L0]: 'slow', [L1]: 'hot' }, 10); // 0 + 0
    // Wednesday: forecast captured; not visible before the lock.
    t.advance(MON + 2 * D + 12 * H - t.now);
    t.cond = doc('2026-12-16', Object.fromEntries(lakes.map((k) => [k, { '2026-12-19': 52, '2026-12-20': 50 }])));
    await tick(t);
    let w = await J(await get(t, tim, '/derby/week'));
    expect(w.split).toBeUndefined();
    expect(w.forecast_at_lock).toBeUndefined();
    // Friday: lock -> baseline + split frozen.
    t.advance(Date.UTC(2026, 11, 18, 7, 17) - t.now);
    const tk = await tick(t);
    expect(tk.frozen).toEqual([WEEK]);
    w = await J(await get(t, tim, '/derby/week'));
    expect(w.forecast_at_lock).toEqual(Object.fromEntries(lakes.map((k) => [k, 51])));
    expect(w.split[L0]).toEqual({ slow: 1, tough: 0, fair: 2, hot: 0 });
    // Weekend: Saturday same-day + Sunday same-day. L0: (58 + 62)/2 = 60.
    const sat = { [L0]: 58, [L1]: 44, [L2]: 76, [L3]: 21 };
    const sun = { [L0]: 62, [L1]: 46, [L2]: 74, [L3]: 19 };
    // Not scored before Monday 06:00.
    await playWeekend(t, sat, sun, { scoreNow: false });
    t.advance(MON + 7 * D + 5 * H - t.now);
    expect((await tick(t)).scored).toEqual([]);
    t.advance(H + 17 * 60e3);
    const out = await tick(t);
    expect(out.scored).toEqual([WEEK]);
    expect(out.opened).toBe('2026-12-21'); // rollover: next week opened
    const wk = await getWeek(t.env, WEEK);
    expect(wk.status).toBe('scored');
    expect(wk.results).toEqual({ [L0]: { score: 60, band: 'fair' }, [L1]: { score: 45, band: 'tough' }, [L2]: { score: 75, band: 'hot' }, [L3]: { score: 20, band: 'slow' } });
    const b = await J(await get(t, bob, `/derby/leaderboard?board=week&week=${WEEK}`));
    expect(b.total).toBe(3);
    expect(b.rows.map((r) => [r.rank, r.tied, r.handle.split('#')[0], r.points, r.exact])).toEqual([
      [1, true, 'Tim', 10, 3], [1, true, 'Ann', 10, 3], [3, false, 'Bob', 0, 0],
    ]);
    expect(b.me).toMatchObject({ rank: 3, points: 0, hidden: false });
    // Default weekly board = the latest scored week.
    expect((await J(await get(t, tim, '/derby/leaderboard'))).id).toBe(WEEK);
    // My result with per-lake detail and the share line.
    const me = await J(await get(t, tim, `/derby/me?week=${WEEK}`));
    expect(me.entry).toMatchObject({ points: 10, exact: 3, near: 1, bonus: 0, tb_diff: 2, rank: 1, players: 3 });
    expect(me.entry.lakes[0]).toMatchObject({ key: L0, pick: 'fair', result: { score: 60, band: 'fair' }, forecast_at_lock: 51 });
    expect(me.entry.share).toContain('I called 3 of 4 lakes');
    expect(me.entry.share).toContain('#1 of 3');
    // The new week's card shows last week's result.
    const nw = await J(await get(t, tim, '/derby/week'));
    expect(nw.week).toBe('2026-12-21');
    expect(nw.last_week.mine.points).toBe(10);
    // Season + all-time.
    const s = await J(await get(t, tim, '/derby/leaderboard?board=season'));
    expect(s.id).toBe('2026-Q4');
    expect(s.rows.map((r) => r.points)).toEqual([10, 10, 0]);
    expect((await J(await get(t, tim, '/derby/leaderboard?board=all'))).total).toBe(3);
    // Scoring is idempotent.
    const before = t.db.raw.prepare('SELECT * FROM derby_entries ORDER BY account_id').all();
    await tick(t);
    await derbyTick(t.env, t.now);
    expect(t.db.raw.prepare('SELECT * FROM derby_entries ORDER BY account_id').all()).toEqual(before);
    // Picks after scoring are refused.
    expect((await J(await pick(t, tim, { [L0]: 'hot' }))).error).toBe('bad_week');
  });
  it('board paging and parameters', async () => {
    const t = derbyEnv();
    const ps = [];
    for (let i = 0; i < 5; i++) ps.push(await player(t, `p${i}@example.com`, `Player${i}`));
    const lakes = await lakesOf(t, ps[0]);
    for (let i = 0; i < 5; i++) await pick(t, ps[i], { [lakes[0]]: ['slow', 'tough', 'fair', 'hot', 'fair'][i] }, i);
    const at60 = Object.fromEntries(lakes.map((k) => [k, 60]));
    await playWeekend(t, at60, at60);
    const p1 = await J(await get(t, ps[0], '/derby/leaderboard?limit=2&offset=0'));
    expect(p1.rows).toHaveLength(2);
    expect(p1.total).toBe(5);
    const p2 = await J(await get(t, ps[0], '/derby/leaderboard?limit=2&offset=2'));
    expect(p2.rows.map((r) => r.rank)).toEqual([3, 4]);
    expect((await J(await get(t, ps[0], '/derby/leaderboard?limit=200'))).limit).toBe(50);
    expect((await J(await get(t, ps[0], '/derby/leaderboard?limit=x'))).error).toBe('bad_request');
    expect((await J(await get(t, ps[0], '/derby/leaderboard?board=nope'))).error).toBe('bad_board');
    expect((await J(await get(t, ps[0], '/derby/leaderboard?board=season&season=2026-Q9'))).error).toBe('bad_board');
    expect((await J(await get(t, ps[0], '/derby/leaderboard?board=week&week=2026-12-15'))).error).toBe('bad_week');
    // Fair picks (exact): Player2 and Player4 tie on points + exact; tiebreak distance |2-60| vs |4-60| breaks it.
    expect(p1.rows.map((r) => r.handle.split('#')[0])).toEqual(['Player4', 'Player2']);
    // No board rows leak ids or emails.
    expect(JSON.stringify(p1)).not.toMatch(/example\.com|[0-9a-f]{32}/);
  });
  it('streak bonus: +1 the second week, +2 the third, reset after a missed week, void weeks do not break it', async () => {
    const t = derbyEnv();
    const m = await player(t, 'streak@example.com', 'Streaky');
    const weekPts = [];
    async function playOne(play, data = true) {
      const lakes = await lakesOf(t, m);
      const wk = (await J(await get(t, m, '/derby/week'))).week;
      if (play) expect((await pick(t, m, { [lakes[0]]: 'tough' }, 45, wk)).status).toBe(200);
      if (data) await playWeekend(t, Object.fromEntries(lakes.map((k) => [k, 45])), Object.fromEntries(lakes.map((k) => [k, 45])));
      else { t.advance((await getWeek(t.env, wk)).ends_at + 49 * H - t.now); await tick(t); }
      const e = t.db.raw.prepare('SELECT points, bonus FROM derby_entries WHERE week = ? AND account_id = ?').get(wk, m.id);
      weekPts.push(e ? e.bonus : null);
    }
    await playOne(true);           // week 1: streak 1 -> bonus 0
    await playOne(true);           // week 2: +1
    await playOne(true, false);    // week 3: void (no data at all) -> no bonus, streak untouched
    expect((await getWeek(t.env, '2026-12-28')).status).toBe('void');
    await playOne(true);           // week 4: streak 3 -> +2
    await playOne(true);           // week 5: +2 (capped)
    await playOne(false);          // week 6: missed
    await playOne(true);           // week 7: back to streak 1
    expect(weekPts).toEqual([0, 1, 0, 2, 2, null, 0]);
  });
  it('a week with partial data scores the lakes it has; one with none waits 48 h, then is void', async () => {
    const t = derbyEnv();
    const m = await player(t, 'void@example.com', 'Voidy');
    const lakes = await lakesOf(t, m);
    await pick(t, m, { [lakes[0]]: 'tough', [lakes[1]]: 'tough' }, 45);
    // Only Sunday data, only for lake 1.
    t.advance(MON + 6 * D + 8 * H - t.now);
    t.cond = doc('2026-12-20', { [lakes[1]]: { '2026-12-20': 40 } });
    await tick(t);
    t.advance(MON + 7 * D + 7 * H - t.now);
    expect((await tick(t)).scored).toEqual([WEEK]);
    const w = await getWeek(t.env, WEEK);
    expect(w.results[lakes[0]]).toBe(null);
    expect(w.results[lakes[1]]).toEqual({ score: 40, band: 'tough' });
    expect(t.db.raw.prepare('SELECT points FROM derby_entries').get().points).toBe(3);
    // Next week: no data at all.
    t.cond = null;
    await pick(t, m, { [lakes[0]]: 'tough' }, 45, '2026-12-21');
    t.advance(MON + 14 * D + 7 * H - t.now);
    expect((await tick(t)).waiting).toEqual(['2026-12-21']);
    t.advance(42 * H);
    expect((await tick(t)).void).toEqual(['2026-12-21']);
    expect((await getWeek(t.env, '2026-12-21')).status).toBe('void');
  });
  it('a provider failure never breaks the tick', async () => {
    const t = derbyEnv();
    t.env.__derbyConditions = async () => { throw new Error('down'); };
    const r = await tick(t);
    expect(r.captured).toBe(0);
    // The default provider fetches the public site file (here through the test fetch).
    delete t.env.__derbyConditions;
    t.respond((url) => (url === 'https://b4u.fish/lake/az/bite-statewide.json' ? Response.json(doc('2026-12-14', {})) : null));
    await tick(t);
    expect(t.calls.some((c) => c.url === 'https://b4u.fish/lake/az/bite-statewide.json')).toBe(true);
  });
  it('the hourly cron runs the tick only while the flag is on', async () => {
    const t = derbyEnv();
    let asked = 0;
    t.env.__derbyConditions = async () => { asked++; return null; };
    const run = async () => { const w = []; await worker.scheduled({}, t.env, { waitUntil: (p) => w.push(p) }); await Promise.all(w); };
    await run();
    expect(asked).toBe(1);
    expect(await getWeek(t.env, WEEK)).not.toBe(null);
    t.env.SOCIAL_DERBY = 'off';
    await run();
    expect(asked).toBe(1);
  });
});

// ===================================================================== privacy and safety
describe('derby privacy and safety', () => {
  async function scoredWeek(t, n = 3) {
    const ps = [];
    for (let i = 0; i < n; i++) ps.push(await player(t, `m${i}@example.com`, `Member${i}`));
    const lakes = await lakesOf(t, ps[0]);
    for (let i = 0; i < n; i++) await pick(t, ps[i], { [lakes[0]]: i === 0 ? 'fair' : i === 1 ? 'tough' : 'slow' }, 50);
    await playWeekend(t, Object.fromEntries(lakes.map((k) => [k, 60])), Object.fromEntries(lakes.map((k) => [k, 60])));
    return ps; // Member0 3 pts, Member1 1 pt, Member2 0
  }
  const names = (b) => b.rows.map((r) => r.handle.split('#')[0]);
  it('hide me: never on a board, still sees the rank they would have; unhide restores', async () => {
    const t = derbyEnv();
    const [a, b, c] = await scoredWeek(t);
    const r = await J(await post(t, a, '/derby/settings', { hidden: true }));
    expect(r).toMatchObject({ status: 200, hidden: true });
    const board = await J(await get(t, b, '/derby/leaderboard'));
    expect(names(board)).toEqual(['Member1', 'Member2']);
    expect(board.rows.map((x) => x.rank)).toEqual([1, 2]);
    expect(board.total).toBe(2);
    const mine = await J(await get(t, a, '/derby/leaderboard'));
    expect(mine.me).toEqual({ rank: 1, points: 3, exact: 1, hidden: true });
    expect(names(await J(await get(t, a, '/derby/leaderboard?board=all')))).toEqual(['Member1', 'Member2']);
    // A hidden name can't be reported (it isn't shown).
    expect((await J(await post(t, c, '/derby/report', { handle: a.handle }))).error).toBe('no_such_member');
    await post(t, a, '/derby/settings', { hidden: false });
    expect(names(await J(await get(t, b, '/derby/leaderboard')))).toEqual(['Member0', 'Member1', 'Member2']);
    expect((await J(await post(t, a, '/derby/settings', { hidden: 'yes' }))).error).toBe('bad_setting');
  });
  it('joining hidden works from the start', async () => {
    const t = derbyEnv();
    const h = await player(t, 'h@example.com', 'Hider', { hidden: true });
    expect((await J(await get(t, h, '/derby/week'))).me.hidden).toBe(true);
  });
  it('banned members disappear from every board at once', async () => {
    const t = derbyEnv();
    const [a, b] = await scoredWeek(t);
    t.db.raw.prepare('INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, NULL, ?)').run(a.id, 'x', t.now);
    for (const q of ['', '?board=season', '?board=all']) expect(names(await J(await get(t, b, '/derby/leaderboard' + q)))).toEqual(['Member1', 'Member2']);
  });
  it('report a name: goes to the chat report queue (thread "derby"), not for self or unknown, rate limited', async () => {
    const t = derbyEnv();
    const [a, b] = await scoredWeek(t);
    const r = await J(await post(t, b, '/derby/report', { handle: a.handle, note: 'rude name <b>' }));
    expect(r.status).toBe(200);
    const row = t.db.raw.prepare('SELECT * FROM chat_reports WHERE id = ?').get(r.report_id);
    expect(row).toMatchObject({ reporter_id: b.id, reported_id: a.id, thread_id: 'derby', reason: 'name', note: 'rude name b' });
    expect(JSON.parse(row.snapshot)[0].body).toBe(a.handle);
    expect((await J(await post(t, b, '/derby/report', { handle: b.handle }))).error).toBe('no_such_member');
    expect((await J(await post(t, b, '/derby/report', { handle: 'Nobody#1234' }))).error).toBe('no_such_member');
    for (let i = 0; i < 7; i++) await post(t, b, '/derby/report', { handle: a.handle });
    expect((await post(t, b, '/derby/report', { handle: a.handle })).status).toBe(429);
    // Visible in Tim's existing admin list.
    const adm = await J(await call(t.env, req('GET', '/chat/admin/reports', { token: 'admin-token-for-tests-0123456789' })));
    expect(adm.status).toBe(404); // chat is off: the admin list is a chat route; with chat on it lists these rows
  });
  it('account deletion purges entries and board rows; the others move up', async () => {
    const t = derbyEnv();
    const [a, b, c] = await scoredWeek(t);
    expect((await post(t, a, '/account/delete')).status).toBe(200);
    for (const tb of ['derby_entries', 'derby_players', 'derby_board', 'derby_rl']) {
      expect(t.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb} WHERE account_id = ?`).get(a.id).n, tb).toBe(0);
    }
    const board = await J(await get(t, c, '/derby/leaderboard'));
    expect(names(board)).toEqual(['Member1', 'Member2']);
    expect(board.rows.map((x) => x.rank)).toEqual([1, 2]);
    expect((await J(await get(t, b, '/derby/leaderboard?board=all'))).rows[0].rank).toBe(1);
  });
  it('a renamed member shows the new name on the board (handles are read live)', async () => {
    const t = derbyEnv({ SOCIAL_CHAT: 'on' });
    const [a, b] = await scoredWeek(t);
    expect((await post(t, a, '/account/profile', { screen_name: 'Renamed' })).status).toBe(200);
    expect(names(await J(await get(t, b, '/derby/leaderboard')))[0]).toBe('Renamed');
  });
  it('Friendly toggle is reported to the card (copy only)', async () => {
    const t = derbyEnv();
    const m = await player(t, 'fr@example.com', 'Friendly');
    await post(t, m, '/account/profile', { friendly: false });
    expect((await J(await get(t, m, '/derby/week'))).me.friendly).toBe(false);
  });
});
