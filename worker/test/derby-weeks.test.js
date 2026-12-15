// Weekly Conditions Derby: week boundaries, the lock and the calendar, in Arizona time.
import { describe, it, expect } from 'vitest';
import { weekOf, weekFromMonday, cfg, seasonOf, isMonday, prevWeekId, featuredLakes, cleanPicks, LAKE_INFO, POOL, bandOf } from '../src/derby/rules.js';
import { getWeek } from '../src/derby/engine.js';
import { derbyEnv, player, pick, weekNow, tick, doc, weekend, count, az, WEEK, H, D } from './derby-helpers.js';

const c = cfg({});
const wk = (iso) => weekOf(az(iso), c).week;

describe('derby weeks in Arizona time', () => {
  it('rolls over at Monday 00:00 Arizona, not UTC', () => {
    expect(wk('2026-12-13T23:59:59.999')).toBe('2026-12-07');
    expect(wk('2026-12-14T00:00:00')).toBe('2026-12-14');
    expect(weekOf(Date.parse('2026-12-14T00:00:00Z'), c).week).toBe('2026-12-07'); // still Sunday 5 PM in Arizona
    expect(weekOf(Date.parse('2026-12-14T06:59:59Z'), c).week).toBe('2026-12-07');
    expect(weekOf(Date.parse('2026-12-14T07:00:00Z'), c).week).toBe('2026-12-14');
  });
  it('is unmoved by daylight saving elsewhere (Mar 8 and Nov 1 2026)', () => {
    for (const [sun, mon] of [['2026-03-08', '2026-03-09'], ['2026-11-01', '2026-11-02']]) {
      expect(wk(sun + 'T23:59:59')).toBe(prevWeekId(mon));
      expect(wk(mon + 'T00:00:00')).toBe(mon);
      const w = weekFromMonday(prevWeekId(mon), c);
      expect(w.endsAt - w.startsAt).toBe(7 * D); // never a 167 or 169 hour week
      expect(w.endsAt).toBe(az(mon + 'T00:00:00'));
    }
  });
  it('crosses month, year and leap-day ends', () => {
    expect(wk('2027-01-01T12:00:00')).toBe('2026-12-28');
    expect(wk('2027-01-03T23:59:00')).toBe('2026-12-28');
    expect(weekFromMonday('2026-12-28', c).weekend).toEqual(['2027-01-02', '2027-01-03']);
    expect(wk('2028-02-29T10:00:00')).toBe('2028-02-28');
    expect(weekFromMonday('2028-02-28', c).weekend).toEqual(['2028-03-04', '2028-03-05']);
    expect(prevWeekId('2027-01-04')).toBe('2026-12-28');
  });
  it('every hour of three years falls inside its own week, and ids step by 7 days', () => {
    let last = null;
    for (let t = az('2026-01-01T00:30:00'); t < az('2029-01-01T00:00:00'); t += H) {
      const w = weekOf(t, c);
      if (!(w.startsAt <= t && t < w.endsAt) || !isMonday(w.week)) throw new Error(`${new Date(t).toISOString()} -> ${w.week}`);
      if (last && last !== w.week && prevWeekId(w.week) !== last) throw new Error(`${last} -> ${w.week}`);
      last = w.week;
    }
    expect(last).toBe('2028-12-25');
  });
  it('a week belongs to the season of its Monday', () => {
    expect(seasonOf('2026-12-28').id).toBe('2026-Q4'); // its weekend is in January
    expect(seasonOf('2027-01-04').id).toBe('2027-Q1');
    expect(seasonOf('2026-06-29')).toEqual({ id: '2026-Q2', from: '2026-04-01', to: '2026-07-01' });
  });
  it('isMonday refuses impossible dates and junk', () => {
    for (const bad of ['2026-12-15', '2026-13-01', '2026-02-30', '2026-00-00', '', 'x', null, undefined, '2026-12-14T00:00', "2026-12-14' OR 1=1"]) expect(isMonday(bad), String(bad)).toBe(false);
    expect(isMonday('2026-12-14')).toBe(true);
  });
  it('the lock can be moved, but never past the start of the scored weekend', () => {
    expect(cfg({ DERBY_LOCK_HOURS: '48' }).lockHours).toBe(48);
    expect(cfg({ DERBY_LOCK_HOURS: '160' }).lockHours).toBe(120); // Saturday 00:00
    expect(cfg({ DERBY_LOCK_HOURS: 'soon' }).lockHours).toBe(96);
    expect(cfg({ DERBY_LOCK_HOURS: '' }).lockHours).toBe(96);
  });
  it('gives the same answers whatever time zone the machine is in', () => {
    const old = process.env.TZ;
    try {
      for (const tz of ['Pacific/Kiritimati', 'America/New_York', 'Pacific/Pago_Pago']) {
        process.env.TZ = tz;
        expect(wk('2026-12-13T23:59:59'), tz).toBe('2026-12-07');
        expect(weekFromMonday(WEEK, c).lockAt, tz).toBe(az('2026-12-18T00:00:00'));
      }
    } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
  });
});

describe('derby lake draw and picks', () => {
  it('over five years: never a repeat within a week, always a Phoenix-area lake, every lake gets its turn', async () => {
    const seen = new Map();
    let w = '2026-12-14';
    for (let i = 0; i < 260; i++) {
      const l = await featuredLakes(w, 4);
      expect(new Set(l).size, w).toBe(4);
      expect(l.some((k) => LAKE_INFO[k].group === 'phoenix'), w).toBe(true);
      for (const k of l) seen.set(k, (seen.get(k) || 0) + 1);
      w = weekOf(az(w + 'T12:00:00') + 7 * D, c).week;
    }
    expect([...seen.keys()].sort()).toEqual([...POOL]);
    expect(Math.min(...seen.values())).toBeGreaterThan(35); // an even draw is about 69 each
  });
  it('the tiebreak must be a whole number 0 to 100, as a number or digits', () => {
    const ok = (tiebreak) => cleanPicks({ picks: { mead: 'hot' }, tiebreak }, ['mead']);
    expect([0, 100, '0', '57', null, undefined, ''].map((v) => ok(v).tiebreak)).toEqual([0, 100, 0, 57, null, null, null]);
    for (const bad of [-1, 101, 50.5, '5.5', '1e1', '0x10', ' ', ' 7', true, false, [5], {}, NaN]) expect(ok(bad).error, JSON.stringify(bad)).toBe('bad_pick');
  });
  it('picks: prototype names, arrays and unknown lakes are refused; blanks are dropped', () => {
    const p = (picks) => cleanPicks({ picks }, ['mead', 'havasu']);
    for (const bad of [null, [], 'hot', {}, { mead: null }, { constructor: 'hot' }, { mead: 'HOT' }, { mead: ['hot'] }, { powell: 'hot' }, JSON.parse('{"__proto__":"hot"}')]) expect(p(bad).error, JSON.stringify(bad)).toBe('bad_pick');
    expect(p({ havasu: 'slow', mead: '' }).picks).toEqual({ havasu: 'slow' });
    expect(Object.keys(p({ havasu: 'slow', mead: 'hot' }).picks)).toEqual(['mead', 'havasu']); // featured order
  });
  it('every whole score has exactly one band', () => {
    for (let s = 0; s <= 100; s++) expect(bandOf(s)).toBe(s < 35 ? 'slow' : s < 55 ? 'tough' : s < 70 ? 'fair' : 'hot');
  });
});

describe('derby lock and rollover through the routes', () => {
  it('picks are taken until Thursday 11:59:59.999 PM and refused from Friday 12:00 AM', async () => {
    const t = derbyEnv();
    const m = await player(t, 'Tim');
    t.goto(az('2026-12-17T23:59:59.999'));
    expect((await pick(t, m, 'fair')).status).toBe(200);
    expect((await weekNow(t)).locked).toBe(false);
    t.goto(az('2026-12-18T00:00:00'));
    expect((await weekNow(t)).locked).toBe(true);
    expect(await pick(t, m, 'hot')).toMatchObject({ status: 409, error: 'locked' });
    expect(count(t, "SELECT COUNT(*) AS n FROM derby_entries WHERE picks LIKE '%hot%'")).toBe(0);
  });
  it('Sunday 11:59 PM is still the old (locked) week; one minute later a new one is open', async () => {
    const t = derbyEnv();
    const m = await player(t, 'Tim');
    t.goto(az('2026-12-20T23:59:59'));
    expect(await weekNow(t)).toMatchObject({ week: WEEK, locked: true });
    t.advance(1000);
    expect(await weekNow(t)).toMatchObject({ week: '2026-12-21', locked: false });
    expect((await pick(t, m, 'hot')).status).toBe(200);
    expect(count(t, 'SELECT COUNT(*) AS n FROM derby_entries WHERE week = ?', '2026-12-21')).toBe(1);
  });
  it('changing DERBY_LOCK_HOURS mid-week never moves the running week\'s lock', async () => {
    const t = derbyEnv();
    const before = (await weekNow(t)).lock_at;
    t.env.DERBY_LOCK_HOURS = '24';
    t.goto(az('2026-12-16T12:00:00'));
    expect(await weekNow(t)).toMatchObject({ lock_at: before, locked: false });
  });
  it('scoring waits for Monday 6:00 AM Arizona', async () => {
    const t = derbyEnv();
    await player(t, 'Tim');
    await weekend(t, 60, { scoreNow: false });
    t.goto(az('2026-12-21T05:59:59'));
    expect((await tick(t)).scored).toEqual([]);
    t.goto(az('2026-12-21T06:00:00'));
    expect((await tick(t)).scored).toEqual([WEEK]);
  });
});

describe('derby forecast at lock', () => {
  const weekendDoc = (lakes, today, score, gen) => doc(today, Object.fromEntries(lakes.map((k) => [k, { '2026-12-19': score, '2026-12-20': score }])), gen);
  const lakesOf = async (t) => (await weekNow(t)).lakes.map((l) => l.key);
  it('is the last number from before the lock, not the Friday refresh', async () => {
    const t = derbyEnv();
    const lakes = await lakesOf(t);
    t.goto(az('2026-12-17T23:17:00'));
    t.cond = weekendDoc(lakes, '2026-12-17', 51, '2026-12-17T20:00:00-07:00');
    await tick(t);
    t.goto(az('2026-12-18T06:17:00')); // the midnight runs were missed; a Friday file is already up
    t.cond = weekendDoc(lakes, '2026-12-18', 70, '2026-12-18T06:00:00-07:00');
    expect((await tick(t)).frozen).toEqual([WEEK]);
    expect(Object.values((await getWeek(t.env, WEEK)).baseline)).toEqual([51, 51, 51, 51]);
  });
  it('a first capture after midnight still counts when the file itself is from Thursday', async () => {
    const t = derbyEnv();
    const lakes = await lakesOf(t);
    t.goto(az('2026-12-18T00:17:00'));
    t.cond = weekendDoc(lakes, '2026-12-17', 44, '2026-12-17T20:00:00-07:00');
    await tick(t);
    expect(Object.values((await getWeek(t.env, WEEK)).baseline)).toEqual([44, 44, 44, 44]);
  });
  it('is left empty, once, when nothing was known before the lock', async () => {
    const t = derbyEnv();
    const lakes = await lakesOf(t);
    t.goto(az('2026-12-18T09:17:00'));
    t.cond = weekendDoc(lakes, '2026-12-18', 70, '2026-12-18T06:00:00-07:00');
    expect((await tick(t)).frozen).toEqual([WEEK]);
    expect(Object.values((await getWeek(t.env, WEEK)).baseline)).toEqual([null, null, null, null]);
    t.advance(H);
    expect((await tick(t)).frozen).toEqual([]);
  });
});
