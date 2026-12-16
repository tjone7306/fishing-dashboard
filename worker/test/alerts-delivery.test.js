// Delivery: what is checked again at send time, retries, caps, lost sends, push browsers, test sends (phase 2).
import { describe, it, expect } from 'vitest';
import { runAlerts } from '../src/alerts/evaluate.js';
import { az, world, person, sub, quiet, device, scores, outbox, noNetwork, post, J, PUSH_ENV } from './alerts-helpers.js';

noNetwork();
const run = (t, map, o) => runAlerts(t.env, t.now, { scores: scores(map), ...o });
const log = (t) => t.rows('SELECT channel, status, detail FROM alert_deliveries ORDER BY id');
const armed = (t, id) => t.rows('SELECT armed FROM alert_subs WHERE id = ?', id)[0].armed;
/** One member whose alert about Dec 14 was found at 10 PM on Dec 13 and waits for 6 AM. */
async function waiting(over = {}, subOver = {}) {
  const t = world(over, az(2026, 12, 13, 22)), o = outbox(), m = await person(t);
  const id = sub(t, m, 'saguaro', 70, subOver);
  await run(t, { saguaro: 82 }, o);
  t.to(az(2026, 12, 14, 6, 17));
  return { t, o, m, id };
}

describe('the score is checked again before sending', () => {
  it('moved but still over the line: the message carries the score as it is now', async () => {
    const { t, o } = await waiting();
    await run(t, { saguaro: 74 }, o);
    expect(o.subjects).toEqual(['Saguaro turned on: 74']);
    expect(o.mail[0].text).toMatch(/74\/100 today, Mon, Dec 14 \(Solid bite\)/);
  });
  it('fell under the line overnight: never sent, and it can still alert if it comes back', async () => {
    const { t, o, id } = await waiting();
    expect(await run(t, { saguaro: 66 }, o)).toMatchObject({ sent: 0, dropped: 1 });
    expect(armed(t, id)).toBe(1);
    expect(log(t)).toEqual([]);
    t.advance(36e5);
    expect(await run(t, { saguaro: 73 }, o)).toMatchObject({ fired: 1, sent: 1 });
    expect(o.subjects).toEqual(['Saguaro turned on: 73']);
  });
  it('the member raised the line while it waited: the new line counts', async () => {
    const { t, o, m, id } = await waiting();
    expect((await post(t, m, `/alerts/subscriptions/${id}`, { threshold: 90 })).status).toBe(200);
    expect(await run(t, { saguaro: 82 }, o)).toMatchObject({ sent: 0, dropped: 1 });
    expect(o.mail).toEqual([]);
  });
  it('no fresh score (site down): the score that fired is used', async () => {
    const { t, o } = await waiting();
    await runAlerts(t.env, t.now, { scores: async () => ({ error: 'http_503' }), ...o });
    expect(o.subjects).toEqual(['Saguaro turned on: 82']);
  });
  it('email sent, push still retrying, then the lake falls: push is dropped and the day stays used', async () => {
    const t = world(PUSH_ENV), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70, { channels: 'email,push' });
    device(t, m, 'a');
    o.reply = () => ({ ok: false, status: 500 });
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ sent: 1, retried: 1 });
    o.reply = null; t.advance(36e5);
    expect(await run(t, { saguaro: 66 }, o)).toMatchObject({ dropped: 1, sent: 0 });
    expect(o.pushes).toEqual([]);
    expect(armed(t, id)).toBe(0); // the email did reach them
  });
});

describe('an alert that reached nobody is not used up', () => {
  it('mail outage all day: three tries, failed, and the next day alerts', async () => {
    const t = world(), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70);
    o.fail = true;
    for (let h = 9; h < 14; h++) { t.to(az(2026, 12, 14, h)); await run(t, { saguaro: 80 }, o); }
    expect(log(t)).toEqual([{ channel: 'email', status: 'failed', detail: 'email_error' }]);
    expect(armed(t, id)).toBe(1);
    o.fail = false;
    t.to(az(2026, 12, 15, 9));
    await run(t, { saguaro: 80 }, o);
    expect(o.mail.length).toBe(1);
  });
  it('the day passed while it waited for the daily email cap: expired, then told about the new day', async () => {
    const t = world({ ALERTS_EMAIL_DAILY_CAP: '1' }), o = outbox();
    sub(t, await person(t), 'saguaro', 70); sub(t, await person(t), 'saguaro', 70);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ sent: 1, deferred: 1 });
    t.to(az(2026, 12, 15, 9));
    expect(await run(t, {}, o)).toMatchObject({ expired: 1, sent: 0 });
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ fired: 1, sent: 1 });
    expect(new Set(o.mail.map((m) => m.to)).size).toBe(2);
    expect(o.mail[1].text).toContain('today, Tue, Dec 15');
  });
  it('everything paused while it waited: skipped, armed again', async () => {
    const { t, o, m, id } = await waiting();
    quiet(t, m, 1260, 360, 1);
    expect((await run(t, { saguaro: 82 }, o)).skipped).toBe(1);
    expect(log(t)).toEqual([{ channel: 'email', status: 'skipped', detail: 'paused' }]);
    expect(armed(t, id)).toBe(1);
  });
});

describe('failures', () => {
  it('a storage error at send time waits; it is never "not a member"', async () => {
    const { t, o } = await waiting();
    const get = t.env.ACCOUNTS.get;
    t.env.ACCOUNTS.get = async () => { throw new Error('KV down'); };
    expect(await run(t, { saguaro: 82 }, o)).toMatchObject({ deferred: 1, skipped: 0 });
    t.env.ACCOUNTS.get = get;
    t.advance(36e5);
    expect((await run(t, { saguaro: 82 }, o)).sent).toBe(1);
  });
  it('one bad row does not stop the ones behind it', async () => {
    const t = world(), o = outbox();
    const bad = await person(t, { id: 'not-a-real-account-id' });
    bad.id = 'not-a-real-account-id';
    sub(t, bad, 'saguaro', 70); t.advance(1);
    const good = await person(t); sub(t, good, 'saguaro', 70);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ sent: 1, retried: 1 });
    expect(o.mail.map((m) => m.to)).toEqual([good.email]);
  });
  it('a retry succeeds and is sent once', async () => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    o.fail = true; await run(t, { saguaro: 80 }, o);
    o.fail = false;
    expect((await run(t, { saguaro: 80 }, o)).sent).toBe(0); // not before 15 minutes
    for (let i = 0; i < 3; i++) { t.advance(36e5); await run(t, { saguaro: 80 }, o); }
    expect(o.mail.length).toBe(1);
  });
});

describe('push browsers', () => {
  it('one browser gone, one failing, one fine: delivered once each, the gone one is forgotten', async () => {
    const t = world(PUSH_ENV), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70, { channels: 'push' });
    for (const n of ['gone', 'flaky', 'fine']) device(t, m, n);
    o.reply = (s) => (s.endpoint.endsWith('gone') ? { ok: false, gone: true, status: 410 } : s.endpoint.endsWith('flaky') ? { ok: false, status: 500 } : { ok: true, status: 201 });
    expect((await run(t, { saguaro: 80 }, o)).sent).toBe(1);
    expect(o.pushes.map((p) => p.endpoint.split('/').at(-1))).toEqual(['fine']);
    expect(t.rows('SELECT endpoint, fails FROM alert_push ORDER BY endpoint').map((r) => [r.endpoint.split('/').at(-1), r.fails])).toEqual([['fine', 0], ['flaky', 1]]);
    t.advance(36e5); await run(t, { saguaro: 80 }, o);
    expect(o.pushes.length).toBe(1);
  });
  it('the last browser is gone (signed out there): skipped, armed for the next browser', async () => {
    const t = world(PUSH_ENV), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70, { channels: 'push' });
    device(t, m, 'gone');
    o.reply = () => ({ ok: false, gone: true, status: 410 });
    await run(t, { saguaro: 80 }, o);
    expect(log(t)).toEqual([{ channel: 'push', status: 'skipped', detail: 'no_device' }]);
    expect(armed(t, id)).toBe(1);
  });
  it('the push opens the lake on the day the score is about', async () => {
    const t = world(PUSH_ENV, az(2026, 12, 13, 16)), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70, { channels: 'push' }); device(t, m, 'a');
    await run(t, { saguaro: 80 }, o);
    expect(o.pushes[0].msg).toMatchObject({ title: 'Saguaro turned on: 80', url: 'https://b4u.fish/paid/bite.html#lake=saguaro&day=2026-12-14', day: '2026-12-14' });
    expect(o.pushes[0].msg.body).toContain('tomorrow, Mon, Dec 14');
  });
});

describe('test sends', () => {
  it('says it is a test, carries only the stop-all link, and is logged without using a daily alert', async () => {
    const t = world(), o = outbox(), m = await person(t);
    t.env.__alertsEmail = o.email;
    const id = sub(t, m, 'saguaro', 70);
    expect(await J(await post(t, m, '/alerts/test', { channel: 'email' }))).toMatchObject({ status: 200, sent: true });
    const mail = o.mail[0];
    expect(mail.text).toMatch(/only a test/);
    expect(mail.text).not.toMatch(/Stop alerts for/);
    expect(mail.html).not.toMatch(/Stop alerts for/);
    expect(mail.text).toMatch(/Stop all b4u\.fish alerts: .*t=au1\.all\./);
    expect(t.rows('SELECT id FROM alert_subs')).toEqual([{ id }]);
    expect(log(t)).toEqual([{ channel: 'test-email', status: 'sent', detail: null }]);
    t.env.ALERTS_MAX_PER_DAY = '1';
    expect((await run(t, { saguaro: 80 }, o)).sent).toBe(1);
  });
  it('tests and alerts share the daily email cap; a refused test is not sent', async () => {
    const t = world({ ALERTS_EMAIL_DAILY_CAP: '2' }), o = outbox(), m = await person(t);
    t.env.__alertsEmail = o.email;
    for (const want of [true, true, false]) expect((await J(await post(t, m, '/alerts/test', { channel: 'email' }))).sent).toBe(want);
    sub(t, m, 'saguaro', 70);
    expect(await run(t, { saguaro: 80 }, o)).toMatchObject({ sent: 0, deferred: 1 });
    expect(o.mail.length).toBe(2);
  });
  it('a test push with no browser on explains why; nothing is logged', async () => {
    const t = world(PUSH_ENV), m = await person(t);
    expect(await J(await post(t, m, '/alerts/test', { channel: 'push' }))).toMatchObject({ sent: false, reason: 'no_device' });
    expect(log(t)).toEqual([]);
  });
});

describe('sent means sent', () => {
  it('push delivered but the browser bookkeeping write fails: not sent again', async () => {
    const t = world(PUSH_ENV), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70, { channels: 'push' }); device(t, m, 'a');
    t.db.failBatch = (st) => { if (/UPDATE alert_push/.test(st[0].sql)) throw new Error('D1 hiccup'); };
    for (let i = 0; i < 3; i++) { await run(t, { saguaro: 80 }, o); t.advance(36e5); }
    expect(o.pushes.length).toBe(1);
    expect(log(t)).toEqual([{ channel: 'push', status: 'sent', detail: null }]);
  });
});

describe('housekeeping', () => {
  it('the log is kept 30 days, rate-limit rows one day', async () => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    await run(t, { saguaro: 80 }, o);
    t.db.raw.prepare('INSERT INTO alert_rl VALUES (?, ?, ?)').run(m.id, 'writes', t.now);
    t.advance(29 * 864e5); await run(t, {}, o);
    expect(log(t).length).toBe(1);
    expect(t.rows('SELECT * FROM alert_rl')).toEqual([]);
    t.advance(2 * 864e5); await run(t, {}, o);
    expect(log(t)).toEqual([]);
  });
});
