// Arizona time, quiet hours, today/tomorrow, and which best window a message may name.
import { describe, it, expect } from 'vitest';
import { runAlerts } from '../src/alerts/evaluate.js';
import { bestText, scoresForDay } from '../src/alerts/scores.js';
import { dayWords, dateWords } from '../src/alerts/email.js';
import { pushTtl } from '../src/alerts/webpush.js';
import * as C from '../src/alerts/config.js';
import { az, world, person, sub, quiet, scores, outbox, noNetwork } from './alerts-helpers.js';

noNetwork();
/** What a real time zone database says, to check the fixed UTC-7 arithmetic against. */
const PHX = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Phoenix', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const wall = (ms) => {
  const p = Object.fromEntries(PHX.formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
};

describe('Arizona time', () => {
  it('matches America/Phoenix every 47 minutes for two years (no daylight saving, month and year ends, leap day)', () => {
    for (let ms = Date.UTC(2027, 0, 1); ms < Date.UTC(2029, 0, 1); ms += 47 * 60e3) {
      const w = wall(ms);
      if (C.phxDate(ms) !== w.date || C.phxMinutes(ms) !== w.min) throw new Error(`off at ${new Date(ms).toISOString()}`);
    }
  });
  it('does not depend on the time zone of the machine', () => {
    const before = process.env.TZ;
    try {
      for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo', 'America/Denver']) {
        process.env.TZ = tz;
        expect(C.phxDate(az(2026, 12, 14, 23, 59))).toBe('2026-12-14');
        expect(C.phxAt(az(2026, 12, 14, 23, 59), 360, 1)).toBe(az(2026, 12, 15, 6));
        expect(dateWords('2026-12-14')).toBe('Mon, Dec 14');
        expect(dayWords('2027-01-01', '2026-12-31')).toBe('tomorrow');
      }
    } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  });
  it.each([
    [az(2026, 12, 14, 0), '2026-12-14'], [az(2026, 12, 14, 14, 59, 59), '2026-12-14'], [az(2026, 12, 14, 15), '2026-12-15'],
    [az(2026, 12, 31, 23, 59), '2027-01-01'], [az(2028, 2, 28, 16), '2028-02-29'], [az(2027, 3, 14, 1), '2027-03-14'], [az(2027, 11, 7, 20), '2027-11-08'],
  ])('target day at %i is %s', (ms, day) => expect(C.targetDay(ms)).toBe(day));
});

describe('quiet hours', () => {
  it('quietEndsAt agrees with walking the clock minute by minute', () => {
    const windows = [[1260, 360], [0, 360], [360, 1320], [1320, 1260], [720, 721], [0, 0], [600, 600], [1439, 0], [1, 0]];
    for (const [s, e] of windows) for (let m = 0; m < 1440; m += 7) {
      const now = az(2027, 3, 14) + m * 60e3 + 31e3; // a US clock-change day, mid-minute
      let walk = now;
      while (C.inQuiet(walk, s, e)) walk = Math.floor(walk / 60e3) * 60e3 + 60e3;
      if (C.quietEndsAt(now, s, e) !== walk) throw new Error(`${s}-${e} at minute ${m}`);
    }
  });
  it('the hourly cron (minute 17) always gets a turn outside any quiet period the routes accept', () => {
    for (let s = 0; s < 1440; s += 13) for (let e = 0; e < 1440; e += 11) {
      const q = { start: s, end: e };
      const hit = Array.from({ length: 24 }, (_, h) => !C.inQuiet(az(2026, 12, 14, h, 17), s, e)).some(Boolean);
      if (C.awakeMinutes(q) >= C.MIN_AWAKE && !hit) throw new Error(`${s}-${e} never awake`);
    }
    expect(C.awakeMinutes({ start: 0, end: 1410 })).toBe(30);
    expect(C.awakeMinutes({ start: 1260, end: 360 })).toBe(900);
    expect(C.awakeMinutes({ start: 5, end: 5 })).toBe(1440);
    expect(C.awakeMinutes(null)).toBe(1440);
  });
  it('found at 10 PM about tomorrow: sent at the first run after 6 AM, worded as today', async () => {
    const t = world({}, az(2026, 12, 13, 22, 17)), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    expect(await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o })).toMatchObject({ fired: 1, sent: 0 });
    for (let h = 23; h <= 29; h++) { t.to(az(2026, 12, 13, h, 17)); await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o }); }
    expect(o.mail).toEqual([]); // 5:17 AM: still quiet
    t.to(az(2026, 12, 14, 6, 17));
    await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o });
    expect(o.mail.length).toBe(1);
    expect(o.mail[0].text).toContain('Bite score 80/100 today, Mon, Dec 14');
  });
  it('an alert\'s own quiet hours win, including "none for this alert"', async () => {
    const t = world({}, az(2026, 12, 13, 22)), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70, { quiet_start: 0, quiet_end: 0 }); // any hour is fine for this lake
    sub(t, m, 'alamo', 70);                                     // account default 9 PM - 6 AM
    await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80, alamo: 80 }), ...o });
    expect(o.subjects).toEqual(['Saguaro turned on: 80']);
  });
  it('quiet hours changed while an alert waits: the new ones apply at send time', async () => {
    const t = world({}, az(2026, 12, 13, 22)), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o });
    quiet(t, m, 1260, 600); // now until 10 AM
    t.to(az(2026, 12, 14, 6, 17));
    expect(await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o })).toMatchObject({ sent: 0, deferred: 1 });
    t.to(az(2026, 12, 14, 10, 17));
    expect((await runAlerts(t.env, t.now, { scores: scores({ saguaro: 80 }), ...o })).sent).toBe(1);
  });
});

describe('words about time', () => {
  const win = (h, e) => ({ text: `${h}-${e}`, start: new Date(az(2026, 12, 14, h)).toISOString(), end: new Date(az(2026, 12, 14, e)).toISOString() });
  it('names the first best window that is not over, never a past one', () => {
    const d = { date: '2026-12-14', best_window: '5:30 AM – 7:30 AM', best_hours: [win(6, 8), win(17, 19)] };
    expect(bestText(d, az(2026, 12, 14, 5))).toBe('6-8');
    expect(bestText(d, az(2026, 12, 14, 7, 59))).toBe('6-8');
    expect(bestText(d, az(2026, 12, 14, 8))).toBe('17-19');
    expect(bestText(d, az(2026, 12, 14, 19))).toBe('');
    expect(bestText({ ...d, best_hours: [] }, az(2026, 12, 14, 12))).toBe(''); // today's whole-day window is probably over
    expect(bestText({ ...d, best_hours: [] }, az(2026, 12, 13, 16))).toBe('5:30 AM – 7:30 AM'); // a day that has not started
    expect(bestText({ date: '2026-12-14', best_hours: [null, {}, { text: 7 }] }, az(2026, 12, 14, 9))).toBe('');
  });
  it('the score file is stale after 30 hours, to the second', () => {
    const now = az(2026, 12, 14, 9);
    const doc = { schema_version: 1, generated_at: new Date(now - 30 * 36e5).toISOString(), lakes: [] };
    expect(scoresForDay(doc, '2026-12-14', now)).toMatchObject({ lakes: {} });
    expect(scoresForDay(doc, '2026-12-14', now + 1000)).toEqual({ error: 'stale' });
    expect(scoresForDay({ ...doc, generated_at: 'yesterday' }, '2026-12-14', now)).toEqual({ error: 'bad_doc' });
  });
  it('a push is never held past the fishing day it is about', () => {
    const msg = { day: '2026-12-14' };
    expect(pushTtl(msg, az(2026, 12, 14, 6))).toBe(43200);
    expect(pushTtl(msg, az(2026, 12, 14, 22))).toBe(7200);
    expect(pushTtl(msg, az(2026, 12, 13, 16))).toBe(43200);
    expect(pushTtl(msg, az(2026, 12, 15, 1))).toBe(0);
    expect(pushTtl({}, 0)).toBe(43200);
  });
});
