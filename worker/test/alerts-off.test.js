// Turning alerts off: routes, links in messages, one-click POSTs. Off must always work and must stick.
import { describe, it, expect } from 'vitest';
import { runAlerts } from '../src/alerts/evaluate.js';
import { signUnsub } from '../src/alerts/tokens.js';
import { req } from './helpers.js';
import { az, world, person, sub, device, scores, outbox, noNetwork, post, call, J, PUSH_ENV } from './alerts-helpers.js';

noNetwork();
const run = (t, map, o) => runAlerts(t.env, t.now, { scores: scores(map), ...o });
const links = (mail) => ({ lake: /Stop alerts for [^:]+: (\S+)/.exec(mail.text)[1], all: /Stop all b4u\.fish alerts: (\S+)/.exec(mail.text)[1], header: /^<(.+)>$/.exec(mail.headers['List-Unsubscribe'])[1] });
const lakes = (t) => t.rows('SELECT lake FROM alert_subs ORDER BY lake').map((r) => r.lake);

describe('links in a real alert', () => {
  async function alerted() {
    const t = world(), o = outbox(), m = await person(t), other = await person(t);
    sub(t, m, 'saguaro', 70); sub(t, m, 'alamo', 70); sub(t, other, 'saguaro', 95);
    await run(t, { saguaro: 80 }, o);
    return { t, o, m, other, l: links(o.mail[0]) };
  }
  it('"stop this lake" stops only that lake, for that member; repeating it is harmless', async () => {
    const { t, l } = await alerted();
    expect(l.header).toBe(l.lake);
    for (let i = 0; i < 2; i++) expect((await call(t, new Request(l.lake, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' }))).status).toBe(200);
    expect(lakes(t)).toEqual(['alamo', 'saguaro']); // the other member's saguaro
  });
  it('"stop all" stops every lake of that member only', async () => {
    const { t, l, other } = await alerted();
    await call(t, new Request(l.all, { method: 'POST' }));
    expect(t.rows('SELECT account_id FROM alert_subs')).toEqual([{ account_id: other.id }]);
  });
  it('a mail scanner that opens both links changes nothing', async () => {
    const { t, l } = await alerted();
    for (const u of [l.lake, l.all]) {
      const r = await call(t, new Request(u));
      expect(r.status).toBe(200);
      expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    }
    expect(lakes(t).length).toBe(3);
  });
  it('old links keep working for a year, after the pass ended, and after a key rotation', async () => {
    const { t, m, l } = await alerted();
    await m.save({ paid_until: 1 });
    t.advance(365 * 864e5);
    t.env.HMAC_SECRET_PREVIOUS = t.env.HMAC_SECRET; t.env.HMAC_SECRET = 'next-secret-not-real';
    await call(t, new Request(l.all, { method: 'POST' }));
    expect(t.rows('SELECT * FROM alert_subs WHERE account_id = ?', m.id)).toEqual([]);
  });
  it('an old "stop this lake" link does not touch an alert set up again later', async () => {
    const { t, m, l } = await alerted();
    await call(t, new Request(l.lake, { method: 'POST' }));
    expect((await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' })).status).toBe(200);
    await call(t, new Request(l.lake, { method: 'POST' }));
    expect(lakes(t)).toEqual(['alamo', 'saguaro', 'saguaro']);
  });
});

describe('off sticks', () => {
  it('unsubscribed while an alert waits out quiet hours: it is never sent', async () => {
    for (const scope of ['one', 'all']) {
      const t = world({}, az(2026, 12, 13, 22)), o = outbox(), m = await person(t);
      const id = sub(t, m, 'saguaro', 70);
      await run(t, { saguaro: 80 }, o);
      expect(t.rows('SELECT status FROM alert_deliveries')).toEqual([{ status: 'queued' }]);
      const tok = await signUnsub(t.env, scope === 'one' ? id : 'all', m.id);
      await call(t, req('POST', '/alerts/unsubscribe?t=' + encodeURIComponent(tok)));
      expect(t.rows('SELECT * FROM alert_deliveries')).toEqual([]);
      t.to(az(2026, 12, 14, 9));
      await run(t, { saguaro: 90 }, o);
      expect(o.mail).toEqual([]);
    }
  });
  it('unsubscribed while a failed send waits to retry: not retried', async () => {
    const t = world(), o = outbox(), m = await person(t);
    sub(t, m, 'saguaro', 70);
    o.fail = true; await run(t, { saguaro: 80 }, o); o.fail = false;
    await post(t, m, '/alerts/unsubscribe-all');
    t.advance(36e5); await run(t, { saguaro: 80 }, o);
    expect(o.mail).toEqual([]);
  });
  it('email switched off on the alert while it waits: only push goes out', async () => {
    const t = world(PUSH_ENV, az(2026, 12, 13, 22)), o = outbox(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70, { channels: 'email,push' }); device(t, m, 'a');
    await run(t, { saguaro: 80 }, o);
    await post(t, m, `/alerts/subscriptions/${id}`, { channels: ['push'] });
    t.to(az(2026, 12, 14, 9)); await run(t, { saguaro: 80 }, o);
    expect([o.mail.length, o.pushes.length]).toEqual([0, 1]);
  });
});

describe('off is always allowed', () => {
  it('even when the hourly limit for changes is used up', async () => {
    const t = world(), m = await person(t);
    const a = sub(t, m, 'saguaro', 70), b = sub(t, m, 'alamo', 70);
    let r; for (let i = 0; i < 31; i++) r = await post(t, m, '/alerts/prefs', { quiet: null });
    expect(r.status).toBe(429);
    expect((await post(t, m, `/alerts/subscriptions/${a}`, { paused: true })).status).toBe(200);
    expect((await post(t, m, '/alerts/prefs', { paused: true })).status).toBe(200);
    expect((await post(t, m, '/alerts/push/unsubscribe', { endpoint: 'https://fcm.googleapis.com/x' })).status).toBe(200);
    expect((await post(t, m, `/alerts/subscriptions/${b}/delete`)).status).toBe(200);
    expect((await J(await post(t, m, '/alerts/unsubscribe-all'))).deleted).toBe(1);
    expect((await post(t, m, '/alerts/prefs', { paused: false })).status).toBe(429); // turning back on still waits
  });
  it('a lapsed member can pause one alert, but not change or resume it', async () => {
    const t = world(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70);
    await m.save({ paid_until: t.now - 1 });
    expect((await J(await post(t, m, `/alerts/subscriptions/${id}`, { paused: true }))).subscription.paused).toBe(true);
    expect((await post(t, m, `/alerts/subscriptions/${id}`, { paused: false })).status).toBe(402);
    expect((await post(t, m, `/alerts/subscriptions/${id}`, { paused: true, threshold: 50 })).status).toBe(402);
  });
});

describe('quiet hours through the routes', () => {
  it('refuses quiet hours that leave less than an hour a day, on the account and on one alert', async () => {
    const t = world(), m = await person(t);
    const id = sub(t, m, 'saguaro', 70);
    const all = { start: 0, end: 1410 };
    expect(await J(await post(t, m, '/alerts/prefs', { quiet: all }))).toMatchObject({ status: 400, error: 'bad_quiet' });
    expect(await J(await post(t, m, `/alerts/subscriptions/${id}`, { quiet: all }))).toMatchObject({ status: 400, error: 'bad_quiet' });
    expect((await post(t, m, '/alerts/prefs', { quiet: { start: 0, end: 1380 } })).status).toBe(200);
  });
  it('on one alert, start == end is "no quiet hours here"; null goes back to the account\'s', async () => {
    const t = world(), m = await person(t);
    const c = await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro', quiet: { start: 0, end: 0 } }));
    expect(c.subscription.quiet).toEqual({ start: 0, end: 0 });
    const u = await J(await post(t, m, `/alerts/subscriptions/${c.subscription.id}`, { quiet: null }));
    expect(u.subscription.quiet).toBe(null);
  });
});
