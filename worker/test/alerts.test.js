// C1 "Your lake turned on" alerts (worker/src/alerts/*, docs/SOCIAL-ALERTS.md). D1 runs on node:sqlite with
// the real migrations (chat-fakes.js FakeD1 + 0100_alerts.sql); Resend and push services are fakes.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { b64url, b64urlToBytes } from '../src/crypto.js';
import { makeEnv, req } from './helpers.js';
import { FakeD1 } from './chat-fakes.js';
import * as C from '../src/alerts/config.js';
import { scoresForDay, scoresUrl, fetchScores } from '../src/alerts/scores.js';
import { signUnsub, verifyUnsub } from '../src/alerts/tokens.js';
import { runAlerts } from '../src/alerts/evaluate.js';
import { encryptPayload, vapidAuth, cleanPushSub, sendWebPush } from '../src/alerts/webpush.js';
import { alertMessage, alertEmail, dayWords } from '../src/alerts/email.js';
import { sendApns } from '../src/alerts/apns.js';

const MIG = readFileSync(new URL('../migrations/0100_alerts.sql', import.meta.url), 'utf8');
const call = (env, r) => worker.fetch(r, env);
const J = async (r) => ({ status: r.status, ...(await r.json()) });
let devN = 0;

function alertsEnv(over = {}, { migrate = true } = {}) {
  const t = makeEnv();
  const db = new FakeD1();
  if (migrate) db.raw.exec(MIG);
  Object.assign(t.env, { SOCIAL_ALERTS: 'on', CHAT_DB: db }, over);
  t.db = db;
  return t;
}
async function member(t, email, { paid = true, trial = false, app = false } = {}) {
  const dev = 'devALRT' + String(++devN).padStart(17, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await J(await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } })));
  const id = await accountId(t.env, email.toLowerCase());
  const a = await getAccount(t.env, id);
  if (!trial) a.trial_end = t.now - 1;
  if (paid) a.paid_until = t.now + 365 * 864e5;
  if (app) a.app_paid_until = t.now + 365 * 864e5;
  await putAccount(t.env, a, t.now);
  return { id, token: c.token, dev, email };
}
const post = (t, m, path, b = {}) => call(t.env, req('POST', path, { body: b, token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));
const get = (t, m, path) => call(t.env, req('GET', path, { token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));

/** bite-statewide.json shaped document. scores = {lake: score}; day = the date they are for. */
function doc(now, scores, day, extra = {}) {
  return {
    schema_version: 1, generated_at: new Date(now - 3600e3).toISOString(), today: C.phxDate(now),
    lakes: Object.entries(scores).map(([key, score]) => ({
      key, name: C.LAKE_NAMES[key], ok: true, weather_stale: false, ...(extra[key] || {}),
      days: [{ date: day, score, verdict: C.verdictFor(score), tier: 'good', best_hours: [{ text: '5:00 AM – 7:00 AM' }] }],
    })),
  };
}
const provider = (map) => async (day) => ({ lakes: Object.fromEntries(Object.entries(map).map(([k, s]) => [k, { score: s, verdict: C.verdictFor(s), name: C.LAKE_NAMES[k], best: '5:00 AM – 7:00 AM' }])) });
function fakeSenders() {
  const sent = { email: [], push: [] };
  return {
    sent,
    email: async (env, mail) => { sent.email.push(mail); },
    push: async (env, sub, msg) => { sent.push.push({ endpoint: sub.endpoint, msg }); return { ok: true, status: 201 }; },
  };
}
// 16:00 UTC = 9 AM Arizona: makeEnv's clock. Outside default quiet hours (9 PM - 6 AM), before 3 PM.
const rows = (t, sql, ...a) => t.db.raw.prepare(sql).all(...a);

describe('alerts: flag off', () => {
  it('every /alerts/* route is a 404 before auth or storage, and the cron does nothing', async () => {
    const t = makeEnv();
    const trap = new Proxy({}, { get() { throw new Error('D1 touched'); } });
    Object.assign(t.env, { CHAT_DB: trap });
    const paths = [['GET', '/alerts/me'], ['POST', '/alerts/subscriptions'], ['GET', '/alerts/unsubscribe?t=x'], ['POST', '/alerts/unsubscribe?t=x'],
      ['POST', '/alerts/run'], ['POST', '/alerts/test'], ['POST', '/alerts/push/subscribe'], ['POST', '/alerts/subscriptions/al_AAAAAAAAAAAAAAAA/delete']];
    for (const [m, p] of paths) {
      const r = await call(t.env, req(m, p, { body: m === 'POST' ? {} : undefined, token: 'v1.x.y' }));
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    for (const v of ['off', '', 'true', 'ON']) {
      t.env.SOCIAL_ALERTS = v;
      expect((await call(t.env, req('GET', '/alerts/me'))).status).toBe(404);
    }
    expect(await runAlerts({ ...t.env, SOCIAL_ALERTS: 'off' }, t.now)).toEqual({ skipped: 'off' });
    const waits = [];
    await worker.scheduled({}, { ...t.env, SOCIAL_ALERTS: 'off', WORKER_ORIGIN: 'PLACEHOLDER' }, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(waits.length).toBe(1); // only the existing trial-reminder job
  });
  it('wrangler.toml and paid-config ship it off', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_ALERTS = "off"/m);
    expect(toml).toMatch(/^SOCIAL_ALERTS_PUSH = "off"/m);
    expect(toml).toMatch(/^SOCIAL_ALERTS_APNS = "off"/m);
    expect(toml).toMatch(/^SOCIAL_ALERTS_TRIAL = "false"/m);
    expect(toml).not.toMatch(/VAPID_PRIVATE_KEY\s*=/);
    expect(toml).not.toMatch(/ALERTS_CRON_SECRET\s*=/);
    expect(toml).toMatch(/crons = \["17 \* \* \* \*"\]/); // no new cron trigger, the proposal is a comment
    const cfg = readFileSync(new URL('../../paid/js/paid-config.js', import.meta.url), 'utf8');
    expect(cfg).toMatch(/SOCIAL_ALERTS: false,/);
  });
  it('account deletion purges alert rows even with alerts off, and never fails without the tables', async () => {
    const t = alertsEnv();
    const m = await member(t, 'del@example.com');
    expect((await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' })).status).toBe(200);
    await post(t, m, '/alerts/prefs', { paused: false });
    t.env.SOCIAL_ALERTS = 'off';
    const a = await getAccount(t.env, m.id); delete a.subscription_id; await putAccount(t.env, a, t.now);
    const r = await post(t, m, '/account/delete');
    expect(r.status).toBe(200);
    for (const tb of ['alert_subs', 'alert_prefs', 'alert_push', 'alert_deliveries', 'alert_rl']) expect(rows(t, `SELECT * FROM ${tb} WHERE account_id = ?`, m.id)).toEqual([]);
    const t2 = alertsEnv({ SOCIAL_ALERTS: 'off' }, { migrate: false });
    const m2 = await member(t2, 'del2@example.com');
    expect((await post(t2, m2, '/account/delete')).status).toBe(200);
  });
});

describe('alerts: routes', () => {
  it('needs a signed-in member on a listed device', async () => {
    const t = alertsEnv();
    expect((await J(await call(t.env, req('GET', '/alerts/me')))).error).toBe('signin');
    const m = await member(t, 'a@example.com');
    const r = await call(t.env, req('GET', '/alerts/me', { token: m.token, headers: { [DEVICE_HEADER]: 'devOTHER000000000000000' } }));
    expect((await J(r)).error).toBe('device_removed');
    expect((await call(t.env, req('GET', '/alerts/nope', { token: m.token }))).status).toBe(404);
  });
  it('membership: paid and App Store members may subscribe; trials only with SOCIAL_ALERTS_TRIAL; free never', async () => {
    const t = alertsEnv();
    const paid = await member(t, 'p@example.com');
    const app = await member(t, 'app@example.com', { paid: false, app: true });
    const trial = await member(t, 'tr@example.com', { paid: false, trial: true });
    const free = await member(t, 'fr@example.com', { paid: false });
    expect((await post(t, paid, '/alerts/subscriptions', { lake: 'saguaro' })).status).toBe(200);
    expect((await post(t, app, '/alerts/subscriptions', { lake: 'saguaro' })).status).toBe(200);
    expect(await J(await post(t, trial, '/alerts/subscriptions', { lake: 'saguaro' }))).toMatchObject({ status: 403, error: 'paid_only' });
    expect(await J(await post(t, free, '/alerts/subscriptions', { lake: 'saguaro' }))).toMatchObject({ status: 402, error: 'pass_required' });
    const me = await J(await get(t, free, '/alerts/me'));
    expect(me).toMatchObject({ status: 200, can_subscribe: false, blocked_reason: 'pass_required' });
    t.env.SOCIAL_ALERTS_TRIAL = 'true';
    expect((await post(t, trial, '/alerts/subscriptions', { lake: 'saguaro' })).status).toBe(200);
  });
  it('create, list, update, delete with validation', async () => {
    const t = alertsEnv();
    const m = await member(t, 'crud@example.com');
    const bad = [[{ lake: 'atlantis' }, 'bad_lake'], [{ lake: 'saguaro', threshold: 39 }, 'bad_threshold'], [{ lake: 'saguaro', threshold: 70.5 }, 'bad_threshold'],
      [{ lake: 'saguaro', threshold: '70' }, 'bad_threshold'], [{ lake: 'saguaro', channels: [] }, 'bad_channels'], [{ lake: 'saguaro', channels: ['sms'] }, 'bad_channels'],
      [{ lake: 'saguaro', channels: ['push'] }, 'push_unavailable'], [{ lake: 'saguaro', channels: ['apns'] }, 'bad_channels'],
      [{ lake: 'saguaro', quiet: { start: 1440, end: 0 } }, 'bad_quiet'], [{ lake: 'saguaro', quiet: 'night' }, 'bad_quiet']];
    for (const [b, e] of bad) expect((await J(await post(t, m, '/alerts/subscriptions', b))).error).toBe(e);
    const c = await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro', threshold: 75, quiet: { start: 22 * 60, end: 5 * 60 } }));
    expect(c.subscription).toMatchObject({ lake: 'saguaro', threshold: 75, channels: ['email'], quiet: { start: 1320, end: 300 }, paused: false, waiting_for_drop: false });
    expect(c.subscription.id).toMatch(/^al_[A-Za-z0-9_-]{16}$/);
    expect((await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' }))).error).toBe('exists');
    const me = await J(await get(t, m, '/alerts/me'));
    expect(me.subscriptions.map((s) => s.lake)).toEqual(['saguaro']);
    expect(me.prefs).toEqual({ quiet: { start: 1260, end: 360 }, paused: false });
    expect(me.channels).toEqual({ email: true, push: false, apns: false });
    expect(me.lakes.length).toBe(15);
    const u = await J(await post(t, m, `/alerts/subscriptions/${c.subscription.id}`, { threshold: 85, paused: true, quiet: null }));
    expect(u.subscription).toMatchObject({ threshold: 85, paused: true, quiet: null });
    expect((await J(await post(t, m, `/alerts/subscriptions/${c.subscription.id}`, { paused: 'yes' }))).error).toBe('bad_request');
    // someone else's id is a 404, never a change
    const other = await member(t, 'other@example.com');
    expect((await post(t, other, `/alerts/subscriptions/${c.subscription.id}`, { threshold: 55 })).status).toBe(404);
    expect((await post(t, other, `/alerts/subscriptions/${c.subscription.id}/delete`)).status).toBe(404);
    expect((await J(await post(t, m, `/alerts/subscriptions/${c.subscription.id}/delete`))).deleted).toBe(true);
    expect((await post(t, m, `/alerts/subscriptions/${c.subscription.id}/delete`)).status).toBe(404);
  });
  it('caps subscriptions per account, also under a parallel burst', async () => {
    const t = alertsEnv();
    t.db.jitter = true;
    const m = await member(t, 'cap@example.com');
    const rs = await Promise.all(C.ALERT_LAKES.map((lake) => post(t, m, '/alerts/subscriptions', { lake })));
    const okN = rs.filter((r) => r.status === 200).length;
    expect(okN).toBeLessThanOrEqual(C.LIMITS.subsPerAccount);
    expect(rows(t, 'SELECT * FROM alert_subs WHERE account_id = ?', m.id).length).toBe(okN);
    const left = C.ALERT_LAKES.filter((l) => !rows(t, 'SELECT * FROM alert_subs WHERE lake = ?', l).length);
    for (const lake of left) await post(t, m, '/alerts/subscriptions', { lake });
    expect(rows(t, 'SELECT * FROM alert_subs WHERE account_id = ?', m.id).length).toBe(C.LIMITS.subsPerAccount);
    expect((await J(await post(t, m, '/alerts/subscriptions', { lake: left.at(-1) || 'cragin' }))).error).toMatch(/too_many|exists/);
  });
  it('rate limits writes per account', async () => {
    const t = alertsEnv();
    const m = await member(t, 'rl@example.com');
    let last;
    for (let i = 0; i < 31; i++) last = await post(t, m, '/alerts/prefs', { quiet: null });
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('Retry-After'))).toBeGreaterThan(0);
    t.advance(3601e3);
    expect((await post(t, m, '/alerts/prefs', { paused: false })).status).toBe(200);
  });
  it('a lapsed member can still turn things off (delete, stop all, pause), not on', async () => {
    const t = alertsEnv();
    const m = await member(t, 'lapse@example.com');
    const c = await J(await post(t, m, '/alerts/subscriptions', { lake: 'alamo' }));
    await post(t, m, '/alerts/subscriptions', { lake: 'bartlett' });
    const a = await getAccount(t.env, m.id); a.paid_until = t.now - 1; await putAccount(t.env, a, t.now);
    expect((await post(t, m, '/alerts/subscriptions', { lake: 'canyon' })).status).toBe(402);
    expect((await post(t, m, `/alerts/subscriptions/${c.subscription.id}`, { threshold: 55 })).status).toBe(402);
    expect((await post(t, m, '/alerts/prefs', { paused: false })).status).toBe(402);
    expect((await J(await post(t, m, '/alerts/prefs', { paused: true }))).prefs.paused).toBe(true);
    expect((await post(t, m, `/alerts/subscriptions/${c.subscription.id}/delete`)).status).toBe(200);
    expect((await J(await post(t, m, '/alerts/unsubscribe-all'))).deleted).toBe(1);
  });
  it('prefs: quiet hours null = none, start == end = none', async () => {
    const t = alertsEnv();
    const m = await member(t, 'prefs@example.com');
    expect((await J(await post(t, m, '/alerts/prefs', { quiet: null }))).prefs.quiet).toBe(null);
    expect((await J(await post(t, m, '/alerts/prefs', { quiet: { start: 60, end: 60 } }))).prefs.quiet).toBe(null);
    expect((await J(await post(t, m, '/alerts/prefs', { quiet: { start: 1200, end: 420 } }))).prefs).toEqual({ quiet: { start: 1200, end: 420 }, paused: false });
    expect((await J(await post(t, m, '/alerts/prefs', { quiet: { start: -1, end: 4 } }))).error).toBe('bad_quiet');
  });
});

describe('alerts: evaluator', () => {
  async function setup(over = {}) {
    const t = alertsEnv(over);
    const m = await member(t, 'eval@example.com');
    const s = await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro', threshold: 70 }));
    return { t, m, sub: s.subscription, f: fakeSenders() };
  }
  it('fires once per crossing, dedupes the day, re-arms only after the score drops by the hysteresis', async () => {
    const { t, m, f } = await setup();
    let r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 65 }), ...f });
    expect(r).toMatchObject({ fired: 0, sent: 0 });
    r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 72 }), ...f });
    expect(r).toMatchObject({ fired: 1, sent: 1 });
    expect(f.sent.email[0].to).toBe(m.email);
    expect(f.sent.email[0].subject).toBe('Saguaro turned on: 72');
    // stays on, flaps a little: nothing more
    for (const s of [75, 69, 71, 63, 70]) {
      t.advance(3600e3);
      await runAlerts(t.env, t.now, { scores: provider({ saguaro: s }), ...f });
    }
    expect(f.sent.email.length).toBe(1);
    // falls to threshold - 8 = 62: re-armed, next crossing fires (a new day: dedupe is per day)
    t.advance(3600e3);
    r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 62 }), ...f });
    expect(r.rearmed).toBe(1);
    t.advance(864e5);
    r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 80 }), ...f });
    expect(r.fired).toBe(1);
    expect(f.sent.email.length).toBe(2);
  });
  it('the same day never alerts twice on one channel, even when re-armed by a threshold change', async () => {
    const { t, m, sub, f } = await setup();
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    await post(t, m, `/alerts/subscriptions/${sub.id}`, { threshold: 85 }); // new threshold re-arms
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(f.sent.email.length).toBe(1);
    expect(rows(t, 'SELECT * FROM alert_deliveries').length).toBe(1);
  });
  it('overlapping runs send once', async () => {
    const { t, f } = await setup();
    t.db.jitter = true;
    await Promise.all([1, 2, 3].map(() => runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f })));
    expect(f.sent.email.length).toBe(1);
  });
  it('from 3 PM Arizona it looks at tomorrow and says so', async () => {
    const { t, f } = await setup();
    t.advance(7 * 3600e3); // 16:00 Arizona
    const seen = [];
    await runAlerts(t.env, t.now, { scores: async (day) => { seen.push(day); return provider({ saguaro: 80 })(day); }, ...f });
    expect(seen).toEqual([C.phxDate(t.now, 1)]);
    expect(f.sent.email[0].text).toMatch(/tomorrow/);
  });
  it('stale or broken score data fires nothing but still delivers what is queued', async () => {
    const { t, f } = await setup();
    t.advance(15 * 3600e3); // 22:00 Arizona: quiet hours, the crossing is queued for 6 AM
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 80 }), ...f });
    expect(f.sent.email.length).toBe(0);
    t.advance(9 * 3600e3); // 7 AM next day
    const r = await runAlerts(t.env, t.now, { scores: async () => ({ error: 'stale' }), ...f });
    expect(r).toMatchObject({ score_error: 'stale', fired: 0 });
    // queued for yesterday evening's "tomorrow" = today: still valid, sent now
    expect(f.sent.email.length).toBe(1);
    const r2 = await runAlerts(t.env, t.now, { scores: async () => { throw new Error('net'); }, ...f });
    expect(r2.score_error).toBe('fetch_failed');
  });
  it('quiet hours defer delivery to the end of the quiet period; a day that passed expires', async () => {
    const { t, m, f } = await setup();
    await post(t, m, '/alerts/prefs', { quiet: { start: 8 * 60, end: 10 * 60 } }); // 8-10 AM; now is 9 AM
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 80 }), ...f });
    expect(f.sent.email.length).toBe(0);
    const q = rows(t, 'SELECT * FROM alert_deliveries')[0];
    expect(q.status).toBe('queued');
    expect(q.not_before).toBe(C.phxAt(t.now, 600));
    t.advance(3600e3);
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 80 }), ...f });
    expect(f.sent.email.length).toBe(1);
    // expiry: queue another, then jump two days
    const t2 = await setup();
    await post(t2.t, t2.m, '/alerts/prefs', { quiet: { start: 0, end: 1380 } });
    await runAlerts(t2.t.env, t2.t.now, { scores: provider({ saguaro: 80 }), ...t2.f });
    await post(t2.t, t2.m, '/alerts/prefs', { quiet: null });
    t2.t.advance(2 * 864e5);
    const r = await runAlerts(t2.t.env, t2.t.now, { scores: provider({}), ...t2.f });
    expect(r.expired).toBe(1);
    expect(t2.f.sent.email.length).toBe(0);
  });
  it('per-subscription quiet hours override the account default', async () => {
    const { t, m, sub, f } = await setup();
    await post(t, m, `/alerts/subscriptions/${sub.id}`, { quiet: { start: 8 * 60, end: 12 * 60 } });
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 80 }), ...f });
    expect(f.sent.email.length).toBe(0);
    expect(rows(t, 'SELECT not_before FROM alert_deliveries')[0].not_before).toBe(C.phxAt(t.now, 720));
  });
  it('per-account daily limit (3 alerts a day across lakes)', async () => {
    const t = alertsEnv();
    const m = await member(t, 'many@example.com');
    const lakes = ['saguaro', 'alamo', 'bartlett', 'canyon', 'apache'];
    for (const lake of lakes) await post(t, m, '/alerts/subscriptions', { lake, threshold: 60 });
    const f = fakeSenders();
    const r = await runAlerts(t.env, t.now, { scores: provider(Object.fromEntries(lakes.map((l) => [l, 90]))), ...f });
    expect(r.fired).toBe(3);
    expect(r.held).toBe(2);
    expect(f.sent.email.length).toBe(3);
    t.advance(864e5); // next day the two held (still armed, still on) go out
    await runAlerts(t.env, t.now, { scores: provider(Object.fromEntries(lakes.map((l) => [l, 90]))), ...f });
    expect(f.sent.email.length).toBe(5);
  });
  it('lapsed members, paused accounts and paused subscriptions get nothing', async () => {
    const { t, m, sub, f } = await setup();
    await post(t, m, '/alerts/prefs', { paused: true });
    let r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(r.held).toBe(1);
    await post(t, m, '/alerts/prefs', { paused: false });
    await post(t, m, `/alerts/subscriptions/${sub.id}`, { paused: true });
    r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(r.fired).toBe(0);
    await post(t, m, `/alerts/subscriptions/${sub.id}`, { paused: false });
    const a = await getAccount(t.env, m.id); a.paid_until = t.now - 1; await putAccount(t.env, a, t.now);
    r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(r.held).toBe(1);
    expect(f.sent.email.length).toBe(0);
    // queued, then the pass lapses before delivery: skipped at send time
    a.paid_until = t.now + 864e5; await putAccount(t.env, a, t.now);
    await post(t, m, '/alerts/prefs', { quiet: { start: 0, end: 1380 } });
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(rows(t, 'SELECT status FROM alert_deliveries')).toEqual([{ status: 'queued' }]);
    a.paid_until = t.now - 1; await putAccount(t.env, a, t.now);
    t.db.raw.exec('UPDATE alert_prefs SET quiet_start = 0, quiet_end = 0'); // quiet over
    t.db.raw.exec('UPDATE alert_deliveries SET not_before = 0');
    r = await runAlerts(t.env, t.now, { scores: provider({}), ...f });
    expect(r.skipped).toBe(1);
    expect(rows(t, 'SELECT status, detail FROM alert_deliveries')).toEqual([{ status: 'skipped', detail: 'not_member' }]);
    expect(f.sent.email.length).toBe(0);
  });
  it('a run that died mid-send releases its rows after the lease', async () => {
    const { t, f } = await setup();
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), email: async () => { throw new Error('x'); } });
    t.db.raw.exec("UPDATE alert_deliveries SET status = 'sending', not_before = " + (t.now + 600e3));
    await runAlerts(t.env, t.now + 60e3, { scores: provider({}), ...f });
    expect(f.sent.email.length).toBe(0); // still leased
    await runAlerts(t.env, t.now + 601e3 + 15 * 60e3, { scores: provider({}), ...f });
    expect(f.sent.email.length).toBe(1);
  });
  it('global email cap per day defers the rest to tomorrow', async () => {
    const t = alertsEnv({ ALERTS_EMAIL_DAILY_CAP: '2' });
    const ms = [];
    for (let i = 0; i < 4; i++) { const m = await member(t, `cap${i}@example.com`); await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' }); ms.push(m); }
    const f = fakeSenders();
    const r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(r).toMatchObject({ fired: 4, sent: 2, deferred: 2 });
    expect(rows(t, "SELECT * FROM alert_deliveries WHERE detail = 'daily_cap'").length).toBe(2);
  });
  it('email failures retry, then fail after 3 attempts', async () => {
    const { t } = await setup();
    let n = 0;
    const email = async () => { n++; throw new Error('resend 500'); };
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), email });
    for (let i = 0; i < 4; i++) { t.advance(3600e3); await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), email }); }
    expect(n).toBe(3);
    expect(rows(t, 'SELECT status, attempts FROM alert_deliveries')[0]).toEqual({ status: 'failed', attempts: 3 });
  });
  it('unsubscribed between queue and delivery = skipped', async () => {
    const { t, m, sub, f } = await setup();
    await post(t, m, '/alerts/prefs', { quiet: { start: 0, end: 1380 } });
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    await post(t, m, `/alerts/subscriptions/${sub.id}/delete`);
    expect(rows(t, 'SELECT * FROM alert_deliveries').length).toBe(0); // queued rows go with the subscription
  });
  it('real email path: Resend gets List-Unsubscribe one-click headers, clear sender, both unsubscribe links', async () => {
    const { t, m } = await setup();
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 88 }) });
    const call1 = t.calls.filter((c) => c.url === 'https://api.resend.com/emails').at(-1);
    const b = JSON.parse(call1.init.body);
    expect(b.to).toEqual([m.email]);
    expect(b.from).toBe('Before You Fish <pass@b4u.fish>');
    expect(b.subject).toBe('Saguaro turned on: 88');
    expect(b.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const unsub = /^<(.+)>$/.exec(b.headers['List-Unsubscribe'])[1];
    expect(unsub).toMatch(/^https:\/\/b4ufish-pass\.test-acct\.workers\.dev\/alerts\/unsubscribe\?t=au1\.al_/);
    expect(b.text).toContain(unsub);
    expect(b.text).toMatch(/Stop all b4u\.fish alerts: https:\/\/.+t=au1\.all\./);
    expect(b.html).toContain('Stop alerts for Saguaro');
    expect(b.text).toMatch(/never sell or share/);
    // one-click: the mail app POSTs the List-Unsubscribe URL with the RFC 8058 form body
    const u = new URL(unsub);
    const r = await call(t.env, new Request(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' }));
    expect(r.status).toBe(200);
    expect(rows(t, 'SELECT * FROM alert_subs WHERE account_id = ?', m.id)).toEqual([]);
  });
  it('web push: sends to each browser, drops browsers the push service says are gone', async () => {
    const t = alertsEnv({ SOCIAL_ALERTS_PUSH: 'on', VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'y' });
    const m = await member(t, 'push@example.com');
    const keys = await uaKeys();
    for (const host of ['fcm.googleapis.com/fcm/send/abc', 'updates.push.services.mozilla.com/wpush/v2/def']) {
      expect((await post(t, m, '/alerts/push/subscribe', { subscription: { endpoint: 'https://' + host, keys: keys.json } })).status).toBe(200);
    }
    await post(t, m, '/alerts/subscriptions', { lake: 'saguaro', channels: ['push'] });
    const got = [];
    const push = async (env, sub, msg) => { got.push(sub.endpoint); return sub.endpoint.includes('mozilla') ? { ok: false, gone: true, status: 410 } : { ok: true, status: 201 }; };
    const r = await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), push });
    expect(r.sent).toBe(1);
    expect(got.length).toBe(2);
    expect(rows(t, 'SELECT endpoint FROM alert_push').map((x) => x.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/abc']);
    const me = await J(await get(t, m, '/alerts/me'));
    expect(me.push).toEqual({ vapid_public_key: 'x', devices: 1 });
    expect((await post(t, m, '/alerts/push/unsubscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' })).status).toBe(200);
    expect(rows(t, 'SELECT * FROM alert_push')).toEqual([]);
  });
  it('push registration: allow-listed push services only, at most 5 browsers', async () => {
    const t = alertsEnv({ SOCIAL_ALERTS_PUSH: 'on', VAPID_PUBLIC_KEY: 'x', VAPID_PRIVATE_KEY: 'y' });
    const m = await member(t, 'pushcap@example.com');
    const keys = await uaKeys();
    expect((await J(await post(t, m, '/alerts/push/subscribe', { subscription: { endpoint: 'https://evil.example.com/x', keys: keys.json } }))).error).toBe('bad_subscription');
    for (let i = 0; i < 7; i++) { t.advance(1000); await post(t, m, '/alerts/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/' + i, keys: keys.json } }); }
    expect(rows(t, 'SELECT endpoint FROM alert_push ORDER BY created_at').map((x) => x.endpoint.slice(-1))).toEqual(['2', '3', '4', '5', '6']);
    const t2 = alertsEnv();
    const m2 = await member(t2, 'nopush@example.com');
    expect((await J(await post(t2, m2, '/alerts/push/subscribe', { subscription: { endpoint: 'https://fcm.googleapis.com/x', keys: keys.json } }))).error).toBe('push_unavailable');
  });
  it('APNs is a stub: never sends, records the delivery as skipped', async () => {
    const t = alertsEnv({ SOCIAL_ALERTS_APNS: 'on' });
    const m = await member(t, 'apns@example.com');
    expect((await post(t, m, '/alerts/subscriptions', { lake: 'saguaro', channels: ['apns', 'email'] })).status).toBe(200);
    const f = fakeSenders();
    await runAlerts(t.env, t.now, { scores: provider({ saguaro: 90 }), ...f });
    expect(rows(t, 'SELECT channel, status, detail FROM alert_deliveries ORDER BY channel')).toEqual([
      { channel: 'apns', status: 'skipped', detail: 'apns_unavailable' }, { channel: 'email', status: 'sent', detail: null }]);
    expect(await sendApns()).toMatchObject({ ok: false, unavailable: true });
  });
  it('the HTTP-triggered run needs ALERTS_CRON_SECRET; the hourly cron runs it while the flag is on', async () => {
    const { t, f } = await setup();
    const run = (tok) => call(t.env, req('POST', '/alerts/run', { body: {}, headers: tok ? { Authorization: 'Bearer ' + tok } : {} }));
    expect((await run('anything')).status).toBe(404);
    t.env.ALERTS_CRON_SECRET = 'cron-secret-not-real';
    expect((await run()).status).toBe(404);
    expect((await run('wrong')).status).toBe(404);
    t.env.ALERTS_SCORES_URL = 'https://b4u.fish/lake/az/bite-statewide.json';
    t.respond((url) => (url === t.env.ALERTS_SCORES_URL ? Response.json(doc(t.now, { saguaro: 91 }, C.phxDate(t.now))) : null));
    t.env.__alertsEmail = f.email;
    const r = await J(await run('cron-secret-not-real'));
    expect(r).toMatchObject({ status: 200, fired: 1, sent: 1, lakes_scored: 1 });
    // scheduled(): flag on -> runs (nothing new to send now)
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(waits.length).toBe(2);
  });
  it('"send me a test" goes to the member only, 3 an hour', async () => {
    const { t, m, f } = await setup();
    t.env.__alertsEmail = f.email;
    for (let i = 0; i < 3; i++) expect((await J(await post(t, m, '/alerts/test', { channel: 'email' }))).sent).toBe(true);
    expect((await post(t, m, '/alerts/test', { channel: 'email' })).status).toBe(429);
    expect(f.sent.email.length).toBe(3);
    expect(f.sent.email[0].subject).toBe('Test alert from b4u.fish');
    expect(f.sent.email[0].headers['List-Unsubscribe']).toMatch(/t=au1\.all\./);
    expect(rows(t, "SELECT * FROM alert_deliveries WHERE channel != 'test-email'")).toEqual([]); // logged apart: never toward the daily limit
  });
});

describe('alerts: unsubscribe links', () => {
  it('GET shows a Confirm page and changes nothing; POST stops it; "all" stops every lake', async () => {
    const t = alertsEnv();
    const m = await member(t, 'un@example.com');
    const a = await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' }));
    await post(t, m, '/alerts/subscriptions', { lake: 'alamo' });
    const tok = await signUnsub(t.env, a.subscription.id, m.id);
    const g = await call(t.env, req('GET', '/alerts/unsubscribe?t=' + encodeURIComponent(tok)));
    expect(g.status).toBe(200);
    expect(g.headers.get('Content-Security-Policy')).toMatch(/default-src 'none'/);
    const html = await g.text();
    expect(html).toContain('Stop alerts for Saguaro?');
    expect(html).toContain('<form method="post"');
    expect(rows(t, 'SELECT * FROM alert_subs').length).toBe(2);
    const p = await call(t.env, req('POST', '/alerts/unsubscribe?t=' + encodeURIComponent(tok)));
    expect(await p.text()).toContain('Alerts stopped');
    expect(rows(t, 'SELECT lake FROM alert_subs')).toEqual([{ lake: 'alamo' }]);
    expect(await (await call(t.env, req('GET', '/alerts/unsubscribe?t=' + encodeURIComponent(tok)))).text()).toContain('Already stopped');
    const all = await signUnsub(t.env, 'all', m.id);
    await call(t.env, req('POST', '/alerts/unsubscribe?t=' + encodeURIComponent(all)));
    expect(rows(t, 'SELECT * FROM alert_subs')).toEqual([]);
  });
  it('tampered, foreign or malformed tokens do nothing', async () => {
    const t = alertsEnv();
    const m = await member(t, 'un2@example.com');
    const x = await member(t, 'x@example.com');
    const a = await J(await post(t, m, '/alerts/subscriptions', { lake: 'saguaro' }));
    const tok = await signUnsub(t.env, a.subscription.id, m.id);
    const forged = tok.replace(m.id, x.id);
    const otherOwner = await signUnsub(t.env, a.subscription.id, x.id); // valid signature, wrong owner
    for (const bad of [forged, tok.slice(0, -2) + 'AA', 'au1.all.zz.sig', '', 'x'.repeat(300)]) {
      const r = await call(t.env, req('POST', '/alerts/unsubscribe?t=' + encodeURIComponent(bad)));
      expect(r.status).toBe(400);
    }
    await call(t.env, req('POST', '/alerts/unsubscribe?t=' + encodeURIComponent(otherOwner)));
    expect(rows(t, 'SELECT * FROM alert_subs').length).toBe(1);
    expect(await verifyUnsub(t.env, tok)).toEqual({ scope: a.subscription.id, account: m.id });
    expect(await verifyUnsub({ HMAC_SECRET: 'new', HMAC_SECRET_PREVIOUS: t.env.HMAC_SECRET }, tok)).toBeTruthy(); // rotation
    await expect(signUnsub(t.env, 'bogus', m.id)).rejects.toThrow();
  });
});

describe('alerts: pure parts', () => {
  it('quiet hours, Arizona minutes and target day', () => {
    const at = (h, m = 0) => Date.UTC(2026, 11, 13, h + 7, m); // Arizona h:m on Dec 13
    expect(C.phxMinutes(at(9, 30))).toBe(570);
    expect(C.inQuiet(at(23), 21 * 60, 6 * 60)).toBe(true);
    expect(C.inQuiet(at(5, 59), 21 * 60, 6 * 60)).toBe(true);
    expect(C.inQuiet(at(6), 21 * 60, 6 * 60)).toBe(false);
    expect(C.inQuiet(at(12), 0, 0)).toBe(false);
    expect(C.inQuiet(at(12), 11 * 60, 13 * 60)).toBe(true);
    expect(C.quietEndsAt(at(23), 21 * 60, 6 * 60)).toBe(Date.UTC(2026, 11, 14, 13));
    expect(C.quietEndsAt(at(2), 21 * 60, 6 * 60)).toBe(at(6));
    expect(C.quietEndsAt(at(12), 21 * 60, 6 * 60)).toBe(at(12));
    expect(C.targetDay(at(14, 59))).toBe('2026-12-13');
    expect(C.targetDay(at(15))).toBe('2026-12-14');
    expect(C.verdictFor(85)).toBe('Drop everything');
    expect(C.verdictFor(70)).toBe('Solid bite');
    expect(C.verdictFor(54)).toBe('Tough day');
  });
  it('memberBlock', () => {
    const now = 1e12;
    expect(C.memberBlock({}, null, now)).toBe('pass_required');
    expect(C.memberBlock({}, { paid_until: now + 1 }, now)).toBe(null);
    expect(C.memberBlock({}, { app_paid_until: now + 1 }, now)).toBe(null);
    expect(C.memberBlock({}, { paid_until: now + 1, revoked: true }, now)).toBe('pass_required');
    expect(C.memberBlock({}, { paid_until: now + 1, flagged: true }, now)).toBe('not_allowed');
    expect(C.memberBlock({}, { trial_end: now + 1 }, now)).toBe('paid_only');
    expect(C.memberBlock({ SOCIAL_ALERTS_TRIAL: 'true' }, { trial_end: now + 1 }, now)).toBe(null);
  });
  it('score provider reads the site file and refuses stale or partial data', async () => {
    const now = Date.UTC(2026, 11, 13, 16);
    const day = '2026-12-13';
    const d = doc(now, { saguaro: 77, alamo: 50, roosevelt: 90 }, day, { alamo: { weather_stale: true }, roosevelt: { ok: false } });
    expect(scoresForDay(d, day, now).lakes).toEqual({ saguaro: { score: 77, verdict: 'Solid bite', tier: 'good', name: 'Saguaro', best: '5:00 AM – 7:00 AM' } });
    expect(scoresForDay(d, '2026-12-20', now).lakes).toEqual({});
    expect(scoresForDay({ ...d, generated_at: new Date(now - 31 * 3600e3).toISOString() }, day, now)).toEqual({ error: 'stale' });
    expect(scoresForDay({ ...d, schema_version: 2 }, day, now)).toEqual({ error: 'bad_doc' });
    expect(scoresForDay(null, day, now)).toEqual({ error: 'bad_doc' });
    expect(scoresForDay({ ...d, lakes: [{ key: 'atlantis', ok: true, days: [{ date: day, score: 99 }] }] }, day, now).lakes).toEqual({});
    expect(scoresUrl({ SITE_ORIGIN: 'https://b4u.fish' })).toBe('https://b4u.fish/lake/az/bite-statewide.json');
    expect(scoresUrl({ ALERTS_SCORES_URL: 'http://127.0.0.1:8788/lake/az/bite-statewide.json' })).toMatch(/^http:\/\/127/);
    expect(() => scoresUrl({ ALERTS_SCORES_URL: 'http://evil.example.com/x.json' })).toThrow();
    const seen = [];
    const r = await fetchScores({ SITE_ORIGIN: 'https://b4u.fish' }, day, now, async (u) => { seen.push(u); return Response.json(d); });
    expect(seen).toEqual(['https://b4u.fish/lake/az/bite-statewide.json']);
    expect(Object.keys(r.lakes)).toEqual(['saguaro']);
    expect(await fetchScores({}, day, now, async () => new Response('x', { status: 503 }))).toEqual({ error: 'http_503' });
  });
  it('the real bite-statewide.json in the repo parses', () => {
    const real = JSON.parse(readFileSync(new URL('../../lake/az/bite-statewide.json', import.meta.url), 'utf8'));
    const r = scoresForDay(real, real.today, Date.parse(real.generated_at) + 3600e3);
    expect(Object.keys(r.lakes).length).toBe(15);
    for (const v of Object.values(r.lakes)) expect(v.score).toBeGreaterThanOrEqual(0);
  });
  it('messages: plain words, the lake and score in the subject, no personal data', () => {
    const msg = alertMessage({ lakeName: 'Saguaro', score: 78, verdict: 'Solid bite', best: '5:00 AM – 7:00 AM', day: '2026-12-14', today: '2026-12-13', threshold: 70, site: 'https://b4u.fish', lake: 'saguaro' });
    expect(msg).toMatchObject({ title: 'Saguaro turned on: 78', url: 'https://b4u.fish/paid/bite.html#lake=saguaro&day=2026-12-14', tag: 'b4u-alert-saguaro-2026-12-14' });
    expect(msg.body).toBe('Bite score 78/100 tomorrow, Mon, Dec 14 (Solid bite). Best: 5:00 AM – 7:00 AM. You asked for 70+.');
    expect(dayWords('2026-12-13', '2026-12-13')).toBe('today');
    expect(dayWords('2026-12-16', '2026-12-13')).toBe('Wednesday');
    const e = alertEmail({ msg, unsubLake: 'https://w/u?t=1', unsubAll: 'https://w/u?t=2', manage: 'https://b4u.fish/paid/pass.html#alerts', lakeName: '<b>Saguaro</b>' });
    expect(e.html).not.toContain('<b>Saguaro</b>');
    expect(e.headers).toEqual({ 'List-Unsubscribe': '<https://w/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });
});

// ---------- web push crypto (RFC 8291 / RFC 8292) ----------
async function uaKeys() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { kp, pub, auth, json: { p256dh: b64url(pub), auth: b64url(auth) } };
}
async function hmacRaw(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
/** Independent decryption as a browser would do it (RFC 8291 section 3.4 from the receiver's side). */
async function decrypt(body, ua) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0);
  const idlen = body[20];
  const asPub = body.slice(21, 21 + idlen);
  const ct = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.kp.privateKey, 256));
  const te = new TextEncoder();
  const prkKey = await hmacRaw(ua.auth, ecdh);
  const ikm = await hmacRaw(prkKey, cat(te.encode('WebPush: info\0'), ua.pub, asPub, new Uint8Array([1])));
  const prk = await hmacRaw(salt, ikm);
  const cek = (await hmacRaw(prk, cat(te.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacRaw(prk, cat(te.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, k, ct));
  expect(pt.at(-1)).toBe(2); // last-record delimiter
  return { rs, idlen, text: new TextDecoder().decode(pt.slice(0, -1)) };
}
async function vapidPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { VAPID_PUBLIC_KEY: b64url(pub), VAPID_PRIVATE_KEY: jwk.d, verifyKey: kp.publicKey };
}

describe('alerts: web push protocol', () => {
  it('aes128gcm payload decrypts on the receiving side', async () => {
    const ua = await uaKeys();
    const body = await encryptPayload(new TextEncoder().encode('{"title":"Saguaro turned on: 78"}'), ua.json.p256dh, ua.json.auth);
    const d = await decrypt(body, ua);
    expect(d).toEqual({ rs: 4096, idlen: 65, text: '{"title":"Saguaro turned on: 78"}' });
    const body2 = await encryptPayload(new TextEncoder().encode('x'), ua.json.p256dh, ua.json.auth);
    expect(b64url(body2.slice(0, 16))).not.toBe(b64url(body.slice(0, 16))); // fresh salt and key every time
  });
  it('VAPID JWT is ES256 over the push service origin and verifies with the public key', async () => {
    const v = await vapidPair();
    const now = Date.UTC(2026, 11, 13, 16);
    const h = await vapidAuth(v, 'https://fcm.googleapis.com/fcm/send/abc', now);
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
    expect(k).toBe(v.VAPID_PUBLIC_KEY);
    const [hd, pl, sig] = jwt.split('.');
    expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(hd)))).toEqual({ typ: 'JWT', alg: 'ES256' });
    const p = JSON.parse(new TextDecoder().decode(b64urlToBytes(pl)));
    expect(p.aud).toBe('https://fcm.googleapis.com');
    expect(p.exp).toBe(now / 1000 + 12 * 3600);
    expect(p.sub).toMatch(/^mailto:/);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, v.verifyKey, b64urlToBytes(sig), new TextEncoder().encode(hd + '.' + pl));
    expect(ok).toBe(true);
  });
  it('sendWebPush posts an encrypted body with the right headers to the endpoint only', async () => {
    const v = await vapidPair();
    const ua = await uaKeys();
    const seen = [];
    const fx = async (url, init) => { seen.push({ url, init }); return new Response(null, { status: 201 }); };
    const r = await sendWebPush(v, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...ua.json }, { title: 'T', body: 'B' }, Date.UTC(2026, 11, 13), fx);
    expect(r).toEqual({ ok: true, status: 201, gone: false });
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe('https://fcm.googleapis.com/fcm/send/abc');
    expect(seen[0].init.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', TTL: '43200' });
    expect((await decrypt(seen[0].init.body, ua)).text).toBe('{"title":"T","body":"B"}');
    const gone = await sendWebPush(v, { endpoint: 'https://fcm.googleapis.com/x', ...ua.json }, {}, 0, async () => new Response(null, { status: 410 }));
    expect(gone).toEqual({ ok: false, status: 410, gone: true });
  });
  it('cleanPushSub accepts only real push services and well-formed keys', async () => {
    const ua = await uaKeys();
    const ok = (endpoint, keys = ua.json) => cleanPushSub({ endpoint, keys });
    for (const e of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/abc', 'https://wns2-par02p.notify.windows.com/w/?token=x']) expect(ok(e)).toBeTruthy();
    for (const e of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evil.com/fcm.googleapis.com', 'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'javascript:alert(1)']) expect(ok(e)).toBe(null);
    expect(ok('https://fcm.googleapis.com/x', { p256dh: ua.json.p256dh, auth: 'AAAA' })).toBe(null);
    expect(ok('https://fcm.googleapis.com/x', { p256dh: 'AAAA', auth: ua.json.auth })).toBe(null);
    expect(cleanPushSub(null)).toBe(null);
  });
});
