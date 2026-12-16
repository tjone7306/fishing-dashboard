// Outbound request budget: Workers Free stops an invocation after 50 subrequests (score file, every email, every
// push to every browser). A run must stop sending before that, and what it could not send must go out later,
// exactly once, without using up a retry.
import { describe, it, expect } from 'vitest';
import { runAlerts, sendOn } from '../src/alerts/evaluate.js';
import * as C from '../src/alerts/config.js';
import { world, person, sub, device, scores, outbox, noNetwork, PUSH_ENV } from './alerts-helpers.js';

noNetwork();
const run = (t, map, o) => runAlerts(t.env, t.now, { scores: scores(map), ...o });
const fetches = (o) => o.mail.length + o.pushes.length;

describe('outbound request budget', () => {
  it('push to many browsers: each run stays under the budget, every member gets exactly one alert', async () => {
    const t = world({ ...PUSH_ENV, ALERTS_D1_BUDGET: '900' }), o = outbox();
    const members = [];
    for (let i = 0; i < 20; i++) {
      const m = await person(t); members.push(m);
      for (let d = 0; d < 5; d++) device(t, m, `m${i}d${d}`);
      sub(t, m, 'saguaro', 70, { channels: 'push' });
    }
    const per = [];
    for (let h = 0; h < 4; h++) {
      const before = fetches(o);
      await run(t, { saguaro: 80 }, o);
      per.push(fetches(o) - before);
      t.advance(36e5);
    }
    for (const n of per) expect(n + 1).toBeLessThanOrEqual(C.LIMITS.fetchPerRun); // +1: the score file
    expect(per).toEqual([35, 35, 30, 0]);
    expect(o.pushes.length).toBe(100);
    expect(new Set(o.pushes.map((p) => p.endpoint)).size).toBe(100); // every browser once
    const rows = t.rows("SELECT status, attempts, COUNT(*) AS n FROM alert_deliveries GROUP BY status, attempts");
    expect(rows).toEqual([{ status: 'sent', attempts: 1, n: 20 }]); // waiting did not use an attempt
  });

  it('email: a run that runs out says so, and the rest go next run', async () => {
    const t = world({ ALERTS_EMAIL_DAILY_CAP: '1000', ALERTS_D1_BUDGET: '900', ALERTS_FETCH_BUDGET: '11' }), o = outbox();
    for (let i = 0; i < 15; i++) sub(t, await person(t), 'saguaro', 70);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 15, sent: 10, waiting: 5 });
    t.advance(36e5);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 0, sent: 5, waiting: 0 });
    expect(new Set(o.mail.map((m) => m.to)).size).toBe(15);
  });

  it('a waiting alert still respects the score re-check: lake fell, nothing sent', async () => {
    const t = world({ ALERTS_D1_BUDGET: '900', ALERTS_FETCH_BUDGET: '2' }), o = outbox();
    const a = await person(t), b = await person(t);
    sub(t, a, 'saguaro', 70); sub(t, b, 'saguaro', 70);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ sent: 1, waiting: 1 });
    t.advance(36e5);
    expect(await run(t, { saguaro: 50 }, o)).toMatchObject({ sent: 0, dropped: 1 });
    expect(o.mail.length).toBe(1);
  });

  it('a waiting alert expires when its day is over instead of going out late', async () => {
    const t = world({ ALERTS_D1_BUDGET: '900', ALERTS_FETCH_BUDGET: '2' }), o = outbox();
    sub(t, await person(t), 'saguaro', 70); sub(t, await person(t), 'saguaro', 70);
    await run(t, { saguaro: 80 }, o); // 9 AM: one sent, one waiting
    t.advance(16 * 36e5); // 1 AM next day
    const r = await run(t, {}, o);
    expect(r).toMatchObject({ sent: 0, expired: 1 });
    expect(o.mail.length).toBe(1);
  });

  it('test sends from the pass page are not limited by the cron budget', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const built = { msg: { title: 't', body: 'b', url: 'https://b4u.fish/' }, lakeName: 'Saguaro', unsubLake: null, unsubAll: 'https://x/u', manage: 'https://x/m' };
    const acct = { id: m.id, email: 'a@example.com' };
    expect(await sendOn(t.env, o, 'email', acct, built, t.now)).toEqual({ ok: true });
    expect(await sendOn(t.env, o, 'email', acct, built, t.now, { left: 0 })).toEqual({ wait: 'fetch_budget' });
    expect(o.mail.length).toBe(1);
  });
});
