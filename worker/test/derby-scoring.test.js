// Weekly Conditions Derby: scoring, ranking, ties, duplicate entries, empty and void weeks, crashes and races.
import { describe, it, expect } from 'vitest';
import { scoreEntry, compareRows, competitionRanks, weekFromMonday, cfg } from '../src/derby/rules.js';
import { getWeek, rerank, derbyTick } from '../src/derby/engine.js';
import { derbyEnv, player, pick, weekNow, get, tick, doc, weekend, names, count, az, WEEK, H, D, MIN } from './derby-helpers.js';

const NEXT = '2026-12-21';
const board = (t, m, q = '') => get(t, m, '/derby/leaderboard' + q);
const ranks = (b) => b.rows.map((r) => [r.handle.split('#')[0], r.rank, r.tied]);

describe('derby scoring rules', () => {
  const lakes = ['a', 'b', 'c', 'd'];
  const all = (band, score) => Object.fromEntries(lakes.map((k) => [k, { band, score }]));
  it('best and worst possible weeks: 14 and 0', () => {
    const picks = Object.fromEntries(lakes.map((k) => [k, 'fair']));
    expect(scoreEntry({ picks, tiebreak: 60 }, all('fair', 60), lakes, 9)).toEqual({ points: 14, exact: 4, near: 0, bonus: 2, tb_diff: 0 });
    expect(scoreEntry({ picks, tiebreak: 0 }, all('slow', 100), lakes, 9)).toEqual({ points: 0, exact: 0, near: 0, bonus: 0, tb_diff: 100 });
  });
  it('a tiebreak guess of 0 is a guess, not "no guess"', () => {
    expect(scoreEntry({ picks: {}, tiebreak: 0 }, all('slow', 12), lakes, 1).tb_diff).toBe(12);
    expect(scoreEntry({ picks: {}, tiebreak: null }, all('slow', 12), lakes, 1).tb_diff).toBe(101);
  });
  it('junk stored for a lake scores nothing', () => {
    expect(scoreEntry({ picks: { a: 'HOT', b: 7 } }, all('hot', 80), lakes, 3).points).toBe(0);
    expect(scoreEntry({}, all('hot', 80), lakes, 3).points).toBe(0);
  });
});

describe('derby ranking and ties', () => {
  it('orders by points, then exact bands, then tiebreak distance, then who settled first', async () => {
    const t = derbyEnv();
    const m = {};
    for (const n of ['Nearby', 'Exact', 'Closer', 'Early', 'Later', 'Zero']) m[n] = await player(t, n);
    // Result: every lake Fair 60.
    const save = async (n, bands, tb) => { t.advance(MIN); expect((await pick(t, m[n], bands, tb)).status).toBe(200); };
    await save('Zero', { 0: 'slow' }, 60);
    await save('Nearby', { 0: 'hot', 1: 'tough', 2: 'hot' }, 60); // 3 points, 0 exact, perfect tiebreak
    await save('Exact', { 0: 'fair' }, 10); // 3 points, 1 exact, 50 away
    await save('Early', { 0: 'fair' }, 65); // 5 away
    await save('Later', { 0: 'fair' }, 55); // 5 away too
    await save('Closer', { 0: 'fair' }, 61);
    await weekend(t, 60);
    expect(ranks(await board(t, m.Zero))).toEqual([['Closer', 1, false], ['Early', 2, true], ['Later', 2, true], ['Exact', 4, false], ['Nearby', 5, false], ['Zero', 6, false]]);
  });
  it('saving the same picks again does not lose your place in a tie; changing them does', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob');
    await pick(t, a, 'fair', 60);
    t.advance(MIN);
    await pick(t, b, 'fair', 60);
    t.advance(MIN);
    await pick(t, a, 'fair', 60); // same again
    const stamp = () => t.db.raw.prepare('SELECT updated_at FROM derby_entries WHERE account_id = ?').get(a.id).updated_at;
    const first = stamp();
    expect(first).toBeLessThan(t.now);
    await weekend(t, 60);
    expect(names(await board(t, a))).toEqual(['Ann', 'Bob']);

    const u = derbyEnv();
    const c = await player(u, 'Cal'), d = await player(u, 'Dee');
    await pick(u, c, 'fair', 61);
    u.advance(MIN);
    await pick(u, d, 'fair', 60);
    u.advance(MIN);
    await pick(u, c, 'fair', 60); // changed
    await weekend(u, 60);
    expect(names(await board(u, c))).toEqual(['Dee', 'Cal']);
  });
  it('a guess removed later counts as changed, and as no guess', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair', 60);
    t.advance(MIN);
    await pick(t, a, 'fair');
    expect(t.db.raw.prepare('SELECT tiebreak, updated_at FROM derby_entries').get()).toMatchObject({ tiebreak: null, updated_at: t.now });
  });
  it('the stored ranks match the rules for 60 random entries', async () => {
    const t = derbyEnv();
    const w = await weekNow(t);
    const ins = t.db.raw.prepare('INSERT INTO derby_board (board, account_id, points, exact, tie, at) VALUES (?, ?, ?, ?, ?, ?)');
    const hd = t.db.raw.prepare('INSERT INTO chat_handles (account_id, name, name_key, disc, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)');
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const rows = [];
    for (let i = 0; i < 60; i++) {
      const r = { account_id: 'acct' + String(i).padStart(3, '0'), points: rnd(5), exact: rnd(3), tie: rnd(3), at: rnd(4) };
      rows.push(r);
      ins.run('w:' + w.week, r.account_id, r.points, r.exact, r.tie, r.at);
      hd.run(r.account_id, 'N' + i, 'n' + i, String(1000 + i));
    }
    await rerank(t.env, 'w:' + w.week, t.now);
    rows.sort(compareRows);
    const want = competitionRanks(rows);
    const got = t.db.raw.prepare('SELECT account_id, rank, tied FROM derby_board ORDER BY rank, at, account_id').all();
    expect(got.map((r) => [r.account_id, r.rank])).toEqual(rows.map((r, i) => [r.account_id, want[i]]));
    expect(got.map((r) => !!r.tied)).toEqual(want.map((k) => want.filter((x) => x === k).length > 1));
    // Ranking an unchanged board writes nothing.
    const changes = () => t.db.raw.prepare('SELECT total_changes() AS n').get().n;
    const before = changes();
    await rerank(t.env, 'w:' + w.week, t.now);
    expect(changes()).toBe(before);
  });
  it('season: totals add up, and level totals go to the member who needed fewer weeks', async () => {
    const t = derbyEnv();
    const two = await player(t, 'Twice'), one = await player(t, 'Once');
    await pick(t, two, { 0: 'fair' });
    await weekend(t, 60);
    await pick(t, two, { 0: 'hot', 1: 'hot' }); // 2 near + 1 streak = 3, total 6 with 1 exact
    await pick(t, one, { 0: 'fair', 1: 'hot', 2: 'hot', 3: 'hot' }); // 3 + 3 near = 6 with 1 exact
    await weekend(t, 60);
    const s = await board(t, one, '?board=season');
    expect(s.rows.map((r) => [r.handle.split('#')[0], r.rank, r.points, r.exact, r.tie])).toEqual([['Once', 1, 6, 1, 1], ['Twice', 2, 6, 1, 2]]);
    expect(names(await board(t, one, '?board=week'))).toEqual(['Once', 'Twice']);
  });
  it('a new quarter starts an empty season; the old one and all-time stay', async () => {
    const t = derbyEnv({}, az('2026-12-28T09:00:00'));
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair', 60);
    await weekend(t, 60); // weekend of Jan 2 and 3, scored Jan 4
    expect(await board(t, a, '?board=season')).toMatchObject({ id: '2027-Q1', total: 0, rows: [], me: null });
    expect((await board(t, a, '?board=season&season=2026-Q4')).rows[0]).toMatchObject({ points: 12 });
    expect((await board(t, a, '?board=all')).total).toBe(1);
  });
});

describe('derby duplicate entries', () => {
  it('many saves at once leave one entry per member', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob');
    await weekNow(t);
    t.db.jitter = true;
    const r = await Promise.all(['hot', 'fair', 'tough', 'slow'].flatMap((band) => [pick(t, a, band, 50), pick(t, b, band, 50)]));
    t.db.jitter = false;
    expect(r.every((x) => x.status === 200)).toBe(true);
    expect(count(t, 'SELECT COUNT(*) AS n FROM derby_entries')).toBe(2);
    await weekend(t, 60);
    expect((await board(t, a)).total).toBe(2);
  });
  it('joining twice (two taps, two phones) makes one player and one handle', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    const { post } = await import('./derby-helpers.js');
    const again = await post(t, a, '/derby/join', { age_confirmed: true });
    expect(again).toMatchObject({ status: 200, handle: a.handle });
    expect(count(t, 'SELECT COUNT(*) AS n FROM derby_players')).toBe(1);
    expect(count(t, 'SELECT COUNT(*) AS n FROM chat_handles')).toBe(1);
  });
  it('opening the week from many requests at once makes one week with one set of lakes', async () => {
    const t = derbyEnv();
    t.db.jitter = true;
    const ws = await Promise.all(Array.from({ length: 8 }, () => weekNow(t)));
    expect(new Set(ws.map((w) => JSON.stringify(w.lakes))).size).toBe(1);
    expect(count(t, 'SELECT COUNT(*) AS n FROM derby_weeks')).toBe(1);
  });
});

describe('derby empty, void and late weeks', () => {
  it('a week nobody played is scored quietly and shows an empty board', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    expect((await weekend(t, 60)).scored).toEqual([WEEK]);
    expect(await getWeek(t.env, WEEK)).toMatchObject({ status: 'scored', entries: 0 });
    expect(await board(t, a)).toMatchObject({ id: WEEK, total: 0, rows: [], me: null });
    expect(await board(t, a, '?board=all')).toMatchObject({ total: 0, rows: [] });
    expect((await get(t, a, '/derby/week')).last_week).toEqual({ week: WEEK, status: 'scored', mine: null });
  });
  it('no players and no weeks at all: boards answer empty, the tick runs clean', async () => {
    const t = derbyEnv();
    expect(await tick(t)).toMatchObject({ opened: WEEK, scored: [], void: [], waiting: [] });
    const a = await player(t, 'Ann');
    expect(await board(t, a)).toMatchObject({ id: null, total: 0, rows: [], me: null });
  });
  it('a played week with no bite data: waiting on Monday, void on Wednesday, streak kept, no points', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair');
    await weekend(t, 60);
    await pick(t, a, 'fair'); // week 2, will be void
    expect((await weekend(t, null)).waiting).toEqual([NEXT]);
    expect((await get(t, a, '/derby/week')).last_week).toMatchObject({ week: NEXT, status: 'open', mine: { picks: expect.any(Object) } });
    expect((await get(t, a, '/derby/week')).last_week.mine.points).toBeUndefined();
    await pick(t, a, 'fair'); // week 3
    t.goto(az('2026-12-30T00:17:00'));
    expect((await tick(t)).void).toEqual([NEXT]);
    const w = await get(t, a, '/derby/week');
    expect(w.last_week).toMatchObject({ status: 'void' });
    expect(w.me.streak).toBe(1);
    await weekend(t, 60);
    expect((await board(t, a)).rows[0]).toMatchObject({ points: 13 }); // 12 + the second week in a row
    expect((await board(t, a, '?board=all')).rows[0]).toMatchObject({ points: 25, tie: 2 });
  });
  it('the streak shown drops to 0 once a scored week was missed', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann'), b = await player(t, 'Bob');
    await pick(t, a, 'fair'); await pick(t, b, 'fair');
    await weekend(t, 60);
    expect((await get(t, a, '/derby/week')).me.streak).toBe(1);
    await pick(t, b, 'fair');
    await weekend(t, 60);
    expect((await get(t, a, '/derby/week')).me.streak).toBe(0);
    expect((await get(t, b, '/derby/week')).me.streak).toBe(2);
  });
  it('one void lake: nobody scores it, and the share line only counts lakes that came in', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair', 60);
    const keys = (await weekNow(t)).lakes.map((l) => l.key);
    const [, sun] = weekFromMonday(WEEK, cfg({})).weekend;
    t.goto(az(sun + 'T08:00:00'));
    t.cond = doc(sun, Object.fromEntries(keys.slice(1).map((k) => [k, { [sun]: 60 }]))); // the tiebreak lake is missing
    await tick(t);
    t.goto(az('2026-12-21T06:17:00'));
    await tick(t);
    const e = (await get(t, a, '/derby/me?week=' + WEEK)).entry;
    expect(e).toMatchObject({ points: 9, exact: 3, tb_diff: null });
    expect(e.lakes[0]).toMatchObject({ result: null, pick: 'fair' });
    expect(e.share).toContain('I called 3 of 3 lakes');
  });
  it('a cron that slept for three weeks catches up oldest first, streaks intact', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    const obs = t.db.raw.prepare('INSERT INTO derby_obs (week, lake, date, score, same_day, gen_at) VALUES (?, ?, ?, 60, 1, ?)');
    for (let i = 0; i < 2; i++) {
      await pick(t, a, 'fair');
      const wk = await weekNow(t);
      for (const l of wk.lakes) for (const date of weekFromMonday(wk.week, cfg({})).weekend) obs.run(wk.week, l.key, date, wk.ends_at - H);
      t.goto(wk.ends_at + H); // no tick: the cron is down
    }
    t.goto(az('2027-01-05T10:00:00'));
    expect((await tick(t)).scored).toEqual([WEEK, NEXT]);
    expect((await get(t, a, '/derby/me?week=' + NEXT)).entry).toMatchObject({ points: 13, bonus: 1 });
  });
});

describe('derby scoring survives crashes and races', () => {
  it('a database failure while building the boards leaves the week open; the next tick finishes it', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair', 60);
    await weekend(t, 60, { scoreNow: false });
    t.goto(az('2026-12-21T06:17:00'));
    const real = t.db.batch.bind(t.db);
    t.db.batch = async (st) => { if (st.some((s) => /INSERT INTO derby_board/.test(s.sql))) throw new Error('D1_ERROR: overloaded'); return real(st); };
    await expect(tick(t)).rejects.toThrow(/overloaded/);
    expect((await getWeek(t.env, WEEK)).status).toBe('open');
    expect((await board(t, a)).total).toBe(0);
    t.db.batch = real;
    t.advance(H);
    expect((await tick(t)).scored).toEqual([WEEK]);
    expect((await board(t, a)).rows[0]).toMatchObject({ rank: 1, points: 12 });
    expect(t.db.raw.prepare('SELECT streak FROM derby_players').get().streak).toBe(1); // not counted twice
  });
  it('a retry uses the results fixed by the first run, even if the site file changed in between', async () => {
    const t = derbyEnv();
    const a = await player(t, 'Ann');
    await pick(t, a, 'fair', 60);
    const keys = (await weekNow(t)).lakes.map((l) => l.key);
    await weekend(t, 60, { scoreNow: false });
    t.goto(az('2026-12-21T06:17:00'));
    const real = t.db.batch.bind(t.db);
    t.db.batch = async (st) => { if (st.some((s) => /INSERT INTO derby_board/.test(s.sql))) throw new Error('down'); return real(st); };
    await expect(tick(t)).rejects.toThrow();
    t.db.batch = real;
    t.cond = doc('2026-12-20', Object.fromEntries(keys.map((k) => [k, { '2026-12-20': 5 }])), '2026-12-20T23:50:00-07:00');
    t.advance(H);
    await tick(t);
    const e = (await get(t, a, '/derby/me?week=' + WEEK)).entry;
    expect(e.lakes.map((l) => l.result.score)).toEqual([60, 60, 60, 60]);
    expect(e.points).toBe(12);
  });
  it('two ticks at the same moment score a week once', async () => {
    for (let round = 0; round < 5; round++) {
      const t = derbyEnv();
      const ps = [await player(t, 'Ann'), await player(t, 'Bob'), await player(t, 'Cal')];
      for (const p of ps) await pick(t, p, 'fair', 60);
      await weekend(t, 60);
      for (const p of ps) await pick(t, p, 'fair', 60);
      await weekend(t, 60, { scoreNow: false });
      t.goto(az('2026-12-28T06:17:00'));
      t.db.jitter = true;
      await Promise.all([derbyTick(t.env, t.now), derbyTick(t.env, t.now), derbyTick(t.env, t.now)]);
      t.db.jitter = false;
      const b = await board(t, ps[0], '?board=all');
      expect(b.rows.map((r) => [r.rank, r.points])).toEqual([[1, 25], [1, 25], [1, 25]]);
      expect(t.db.raw.prepare('SELECT DISTINCT streak AS s FROM derby_players').all().map((r) => r.s)).toEqual([2]);
    }
  });
});
