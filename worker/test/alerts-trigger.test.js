// Alert trigger logic: the line, hysteresis, de-duplication, limits, who is eligible (src/alerts/evaluate.js phase 1).
import { describe, it, expect } from 'vitest';
import { runAlerts, findCrossings, usableChannels } from '../src/alerts/evaluate.js';
import { scoresForDay } from '../src/alerts/scores.js';
import * as C from '../src/alerts/config.js';
import { az, world, person, sub, quiet, device, scores, outbox, noNetwork, PUSH_ENV } from './alerts-helpers.js';

noNetwork();
const run = (t, map, o) => runAlerts(t.env, t.now, { scores: scores(map), ...o });
const armed = (t, id) => t.rows('SELECT armed FROM alert_subs WHERE id = ?', id)[0].armed;

describe('the line', () => {
  it.each([[40, 39, 0], [40, 40, 1], [70, 69, 0], [70, 70, 1], [70, 71, 1], [95, 94, 0], [95, 95, 1], [95, 100, 1]])('line %i, score %i: %i alert(s)', async (line, score, want) => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', line);
    expect((await run(t, { saguaro: score }, o)).fired).toBe(want);
    expect(o.mail.length).toBe(want);
  });
  it('scores from the site file are rounded before they meet the line', () => {
    const now = az(2026, 12, 14, 9);
    const doc = (score) => ({ schema_version: 1, generated_at: new Date(now).toISOString(), lakes: [{ key: 'saguaro', ok: true, days: [{ date: '2026-12-14', score }] }] });
    expect(scoresForDay(doc(69.5), '2026-12-14', now).lakes.saguaro.score).toBe(70);
    expect(scoresForDay(doc(69.4), '2026-12-14', now).lakes.saguaro.score).toBe(69);
    for (const bad of [null, '82', NaN, undefined]) expect(scoresForDay(doc(bad), '2026-12-14', now).lakes).toEqual({});
  });
  it('only the lake that crossed alerts, and each member at their own line', async () => {
    const t = world(), o = outbox();
    const a = await person(t), b = await person(t), c = await person(t);
    sub(t, a, 'saguaro', 60); sub(t, b, 'saguaro', 85); sub(t, c, 'alamo', 60);
    await run(t, { saguaro: 72, alamo: 41 }, o);
    expect(o.mail.map((m) => m.to)).toEqual([a.email]);
  });
  it('a lake missing from the file neither fires nor re-arms', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const s1 = sub(t, m, 'saguaro', 70), s2 = sub(t, m, 'alamo', 70, { armed: 0 });
    expect(await run(t, {}, o)).toMatchObject({ fired: 0, rearmed: 0, lakes_scored: 0 });
    expect([armed(t, s1), armed(t, s2)]).toEqual([1, 0]);
  });
});

describe('hysteresis', () => {
  it.each([[63, 0], [62, 1], [10, 1]])('line 70, used: a drop to %i re-arms = %i', async (score, want) => {
    const t = world(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70, { armed: 0 });
    expect((await run(t, { saguaro: score }, outbox())).rearmed).toBe(want);
    expect(armed(t, id)).toBe(want);
  });
  it('a good stretch of days is one alert; the next good spell after a drop is another', async () => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    for (const s of [80, 78, 75, 82]) { await run(t, { saguaro: s }, o); t.advance(864e5); }
    expect(o.mail.length).toBe(1);
    await run(t, { saguaro: 50 }, o); t.advance(864e5);
    await run(t, { saguaro: 74 }, o);
    expect(o.subjects).toEqual(['Saguaro turned on: 80', 'Saguaro turned on: 74']);
  });
  it('re-crossing on a day already alerted is not sent again and does not use up the alert for tomorrow', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70);
    await run(t, { saguaro: 80 }, o);
    t.advance(36e5); await run(t, { saguaro: 60 }, o);
    t.advance(36e5); expect((await run(t, { saguaro: 80 }, o)).fired).toBe(0);
    expect(armed(t, id)).toBe(1);
    t.to(az(2026, 12, 14, 16)); // now about tomorrow
    await run(t, { saguaro: 81 }, o);
    expect(o.subjects).toEqual(['Saguaro turned on: 80', 'Saguaro turned on: 81']);
  });
});

describe('limits', () => {
  const five = { saguaro: 71, alamo: 90, bartlett: 80, canyon: 95, apache: 75 };
  it('over the daily limit, the highest scores win; the rest stay armed', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const ids = Object.fromEntries(Object.keys(five).map((l) => [l, sub(t, m, l, 70)]));
    expect(await run(t, five, o)).toMatchObject({ fired: 3, held: 2 });
    expect(o.subjects.sort()).toEqual(['Alamo turned on: 90', 'Bartlett turned on: 80', 'Canyon turned on: 95']);
    expect([armed(t, ids.saguaro), armed(t, ids.apache)]).toEqual([1, 1]);
  });
  it('one lake alerting for today and again for tomorrow counts as two of the three', async () => {
    const t = world(), o = outbox(), m = await person(t);
    for (const l of ['saguaro', 'alamo', 'bartlett', 'canyon']) sub(t, m, l, 70);
    await run(t, { saguaro: 80, alamo: 80 }, o);                                   // 2, morning
    t.to(az(2026, 12, 14, 15)); await run(t, { saguaro: 40, alamo: 40 }, o);       // tomorrow looks poor: re-armed
    t.to(az(2026, 12, 14, 17)); await run(t, { saguaro: 85, alamo: 84, bartlett: 83, canyon: 82 }, o);
    expect(o.mail.length).toBe(3);
    expect(o.subjects[2]).toBe('Saguaro turned on: 85');
    t.to(az(2026, 12, 14, 18)); await run(t, { saguaro: 85, alamo: 84, bartlett: 83, canyon: 82 }, o); // the next run remembers
    expect(o.mail.length).toBe(3);
  });
  it('ALERTS_MAX_PER_DAY overrides; junk values fall back to the default', async () => {
    for (const [v, want] of [['1', 1], ['0', 3], ['-4', 3], ['lots', 3], ['', 3]]) {
      const t = world({ ALERTS_MAX_PER_DAY: v }), o = outbox(), m = await person(t);
      for (const l of Object.keys(five)) sub(t, m, l, 70);
      expect((await run(t, five, o)).fired).toBe(want);
    }
  });
  it('a crowded run stops at its budget and the next run takes the rest, each member once', async () => {
    const t = world({ ALERTS_PER_RUN: '4' }), o = outbox();
    for (let i = 0; i < 10; i++) sub(t, await person(t), 'saguaro', 70);
    const fired = [];
    for (let i = 0; i < 4; i++) { fired.push((await run(t, { saguaro: 80 }, o)).fired); t.advance(15 * 60e3); }
    expect(fired).toEqual([4, 4, 2, 0]);
    expect(o.mail.length).toBe(10);
    expect(new Set(o.mail.map((m) => m.to)).size).toBe(10);
  });
  it('a run keeps to its D1 budget (Workers Free allows 50 calls), and a busy morning drains over the next runs', async () => {
    const t = world({ ALERTS_EMAIL_DAILY_CAP: '1000' }), o = outbox();
    const allQuiet = Object.fromEntries(C.ALERT_LAKES.map((l) => [l, 10]));
    for (let i = 0; i < 80; i++) sub(t, await person(t), 'saguaro', 70);
    const used = [], sent = [];
    for (let i = 0; i < 5; i++) {
      t.db.calls = 0;
      sent.push((await run(t, { ...allQuiet, saguaro: 80 }, o)).sent);
      used.push(t.db.calls); t.advance(36e5);
    }
    expect(Math.max(...used)).toBeLessThanOrEqual(C.LIMITS.d1PerRun);
    expect(sent).toEqual([35, 35, 10, 0, 0]);
    expect(new Set(o.mail.map((m) => m.to)).size).toBe(80);
  });
  it('the budget holds with push browsers too, and ALERTS_D1_BUDGET (with ALERTS_FETCH_BUDGET) raises it', async () => {
    for (const [budget, want] of [[undefined, 11], ['900', 30]]) {
      const t = world({ ...PUSH_ENV, ALERTS_D1_BUDGET: budget, ALERTS_FETCH_BUDGET: budget }), o = outbox();
      for (let i = 0; i < 30; i++) { const m = await person(t); device(t, m, 'a' + i); device(t, m, 'b' + i); sub(t, m, 'saguaro', 70, { channels: 'push' }); }
      t.db.calls = 0;
      expect((await run(t, { saguaro: 80 }, o)).sent).toBe(want);
      expect(t.db.calls).toBeLessThanOrEqual(Number(budget || C.LIMITS.d1PerRun));
    }
  });
});

describe('who is held', () => {
  it('paused, lapsed, flagged, revoked and trial accounts stay armed and are told once they are back', async () => {
    const t = world(), o = outbox();
    const all = [await person(t), await person(t), await person(t, { flagged: true }), await person(t, { revoked: true }), await person(t, { paid_until: 0, trial_end: t.now + 864e5 })];
    const ids = all.map((m) => sub(t, m, 'saguaro', 70));
    quiet(t, all[0], 0, 0, 1);
    await all[1].save({ paid_until: t.now - 1 });
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 0, held: 5 });
    expect(ids.map((i) => armed(t, i))).toEqual([1, 1, 1, 1, 1]);
    quiet(t, all[0], 0, 0, 0);
    await all[1].save({ paid_until: t.now + 864e5 });
    await run(t, { saguaro: 80 }, o);
    expect(o.mail.map((m) => m.to).sort()).toEqual([all[0].email, all[1].email].sort());
  });
  it('a storage error reading the account is not "lapsed": held now, sent next run', async () => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    const get = t.env.ACCOUNTS.get;
    t.env.ACCOUNTS.get = async () => { throw new Error('KV down'); };
    expect((await run(t, { saguaro: 80 }, o)).held).toBe(1);
    t.env.ACCOUNTS.get = get;
    expect((await run(t, { saguaro: 80 }, o)).sent).toBe(1);
  });
  it('an alert with nowhere to go is not used up: push-only, no browser, fires when one is added', async () => {
    const t = world(PUSH_ENV), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70, { channels: 'push' });
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 0, held: 1 });
    device(t, m, 'one');
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 1, sent: 1 });
    expect(o.mail).toEqual([]);
  });
  it('usableChannels follows the flags and what the account has', () => {
    const all = { channels: 'email,push,apns' }, who = { email: 'a@example.com' };
    expect(usableChannels({}, all, who, 1)).toEqual(['email']);
    expect(usableChannels({ SOCIAL_ALERTS_EMAIL: 'off' }, all, who, 1)).toEqual([]);
    expect(usableChannels(PUSH_ENV, all, who, 0)).toEqual(['email']);
    expect(usableChannels({ ...PUSH_ENV, VAPID_PRIVATE_KEY: '' }, all, who, 2)).toEqual(['email']);
    expect(usableChannels({ ...PUSH_ENV, SOCIAL_ALERTS_APNS: 'on' }, all, {}, 2)).toEqual(['push', 'apns']);
  });
});

describe('one alert per crossing, whatever happens', () => {
  it('ten overlapping runs on a slow database send once per member', async () => {
    const t = world(), o = outbox();
    for (let i = 0; i < 5; i++) sub(t, await person(t), 'saguaro', 70);
    t.db.jitter = true;
    await Promise.all(Array.from({ length: 10 }, () => run(t, { saguaro: 80 }, o)));
    expect(o.mail.map((m) => m.to).sort()).toEqual([...new Set(o.mail.map((m) => m.to))].sort());
    expect(o.mail.length).toBe(5);
  });
  it('a failed write leaves the alert armed (queue and disarm are one transaction)', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70);
    let calls = 0;
    t.db.failBatch = () => { if (++calls === 2) throw new Error('D1 reset'); }; // 1 = read, 2 = queue + disarm
    await expect(run(t, { saguaro: 80 }, o)).rejects.toThrow('D1 reset');
    expect(armed(t, id)).toBe(1);
    expect(t.rows('SELECT * FROM alert_deliveries')).toEqual([]);
    t.db.failBatch = null;
    expect((await run(t, { saguaro: 80 }, o)).sent).toBe(1);
  });
  it('paused or removed between the read and the write: nothing is queued', async () => {
    for (const sql of ['UPDATE alert_subs SET paused = 1', 'DELETE FROM alert_subs']) {
      const t = world(), m = await person(t);
      sub(t, m, 'saguaro', 70);
      let calls = 0;
      t.db.failBatch = () => { if (++calls === 2) t.db.raw.exec(sql); };
      const r = await findCrossings(t.env, t.now, (await scores({ saguaro: 80 })()).lakes, '2026-12-14');
      expect(r.fired).toBe(0);
      expect(t.rows('SELECT * FROM alert_deliveries')).toEqual([]);
    }
  });
});
