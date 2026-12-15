// "Who's going" plan counts (worker/src/plans.js, SOCIAL.md phase 1).
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import {
  band, phxDate, planDates, expiryFor, validDate, reconcilePlans, PLAN_LAKES, minShow, trialsCount, publicCounts,
} from '../src/plans.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';

const DEV = 'devPLANSAAAAAAAAAAAAAAAA';
const call = (env, r) => worker.fetch(r, env);
const ON = { SOCIAL_PLANS: 'on' };
const TODAY = '2026-12-13';        // helpers clock: 2026-12-13 16:00 UTC = 09:00 Arizona
const TOMORROW = '2026-12-14';

async function member(t, email, { paid = true, dev = DEV } = {}) {
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email.toLowerCase());
  if (paid) {
    const a = await getAccount(t.env, id);
    a.paid_until = t.now + 365 * 864e5;
    await putAccount(t.env, a, t.now);
  }
  const j = await c.json();
  const tok = paid ? (await (await call(t.env, req('POST', '/pass/refresh', { token: j.token, headers: { [DEVICE_HEADER]: dev } }))).json()).token : j.token;
  return { id, token: tok, dev };
}
const post = (t, m, path, body) => call(t.env, req('POST', path, { body, token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));
const get = (t, m, path) => call(t.env, req('GET', path, { token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));
const counts = async (t, m, date = TOMORROW) => (await (await get(t, m, `/plans/counts?date=${date}`)).json()).lakes;
const going = (t, m, lake, date = TOMORROW) => post(t, m, '/plans/set', { lake, date });

describe('plans (unit)', () => {
  it('Arizona dates, 7-day window, expiry one day after the planned day', () => {
    expect(phxDate(Date.UTC(2026, 11, 14, 6, 59))).toBe('2026-12-13'); // 23:59 Arizona
    expect(phxDate(Date.UTC(2026, 11, 14, 7, 0))).toBe('2026-12-14');
    const now = Date.UTC(2026, 11, 13, 16);
    expect(planDates(now)).toEqual(['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']);
    expect(validDate('2026-12-12', now)).toBe(false);
    expect(validDate('2026-12-20', now)).toBe(false);
    expect(validDate('2026-12-19', now)).toBe(true);
    expect(validDate('2026-12-13T00', now)).toBe(false);
    // midnight Arizona after Dec 14 = Dec 15 07:00 UTC, plus one day
    expect(expiryFor('2026-12-14')).toBe(Date.UTC(2026, 11, 16, 7) / 1000);
  });
  it('bands: nothing at 0, "a few" for 1-2, exact from 3; min-show threshold hides small lakes', () => {
    expect(band(0)).toBeNull();
    expect(band(1)).toEqual({ few: true });
    expect(band(2)).toEqual({ few: true });
    expect(band(3)).toEqual({ count: 3 });
    expect(band(30)).toEqual({ count: 30 });
    expect(band(2, 3)).toBeNull();
    expect(band(3, 3)).toEqual({ count: 3 });
    expect(minShow({})).toBe(1);
    expect(minShow({ SOCIAL_PLANS_MIN_SHOW: '5' })).toBe(5);
    expect(minShow({ SOCIAL_PLANS_MIN_SHOW: 'x' })).toBe(1);
    expect(PLAN_LAKES).toContain('saguaro');
    expect(PLAN_LAKES).toHaveLength(15);
  });
});

describe('flag off (the default)', () => {
  it('every /plans route is a plain 404 and nothing is written', async () => {
    const t = makeEnv();
    const m = await member(t, 'a@example.com');
    const before = [...t.env.ACCOUNTS.m.keys()].sort();
    for (const r of [await going(t, m, 'saguaro'), await post(t, m, '/plans/cancel', { date: TOMORROW }),
      await get(t, m, '/plans/mine'), await get(t, m, '/plans/counts'),
      await call(t.env, req('GET', '/plans/public'))]) {
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    expect([...t.env.ACCOUNTS.m.keys()].sort()).toEqual(before);
    for (const v of ['off', 'true', 'ON', '1']) {
      const t2 = makeEnv({ SOCIAL_PLANS: v });
      const m2 = await member(t2, 'b@example.com');
      expect((await going(t2, m2, 'saguaro')).status).toBe(404);
    }
  });
  it('wrangler.toml ships it on (Tim OK Dec 13 2026 8:55 PM)', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_PLANS = "on"/m);
    expect(toml).toMatch(/^SOCIAL_PLANS_TRIAL = "true"/m); // trials count (Tim, Dec 13)
  });
  it('the cron skips plan reconcile', async () => {
    const t = makeEnv();
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(waits).toHaveLength(1); // reminders only
  });
});

describe('flag on', () => {
  it('one tap marks a plan; counts are banded; moving and cancelling update the count', async () => {
    const t = makeEnv(ON);
    const ms = [];
    for (let i = 0; i < 4; i++) ms.push(await member(t, `m${i}@example.com`, { dev: `devPLANS${i}AAAAAAAAAAAAAAA` }));
    let r = await going(t, ms[0], 'saguaro');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ lake: 'saguaro', date: TOMORROW, moved_from: null });
    expect(await counts(t, ms[0])).toEqual({ saguaro: { few: true } });
    await going(t, ms[1], 'saguaro');
    expect(await counts(t, ms[1])).toEqual({ saguaro: { few: true } });
    await going(t, ms[2], 'saguaro');
    await going(t, ms[3], 'bartlett');
    expect(await counts(t, ms[0])).toEqual({ saguaro: { count: 3 }, bartlett: { few: true } });
    // one plan per account per day: re-marking moves it
    r = await going(t, ms[2], 'bartlett');
    expect((await r.json()).moved_from).toBe('saguaro');
    expect(await counts(t, ms[0])).toEqual({ saguaro: { few: true }, bartlett: { few: true } });
    // marking the same lake twice does not double count
    await going(t, ms[3], 'bartlett'); await going(t, ms[3], 'bartlett');
    await going(t, ms[0], 'bartlett');
    expect(await counts(t, ms[0])).toEqual({ saguaro: { few: true }, bartlett: { count: 3 } });
    r = await post(t, ms[0], '/plans/cancel', { date: TOMORROW });
    expect(await r.json()).toEqual({ cancelled: true, lake: 'bartlett' });
    expect(await counts(t, ms[0])).toEqual({ saguaro: { few: true }, bartlett: { few: true } });
    expect(await (await post(t, ms[0], '/plans/cancel', { date: TOMORROW })).json()).toEqual({ cancelled: false });
    // other days are separate
    expect(await counts(t, ms[0], TODAY)).toEqual({});
    // default date = today (Arizona)
    expect((await (await get(t, ms[0], '/plans/counts')).json()).date).toBe(TODAY);
  });

  it('/plans/mine lists only your own plans in the window', async () => {
    const t = makeEnv(ON);
    const a = await member(t, 'a@example.com');
    const b = await member(t, 'b@example.com', { dev: 'devPLANSBBBBBBBBBBBBBBBB' });
    await going(t, a, 'saguaro', TODAY);
    await going(t, a, 'pleasant', '2026-12-19');
    await going(t, b, 'canyon', TOMORROW);
    expect(await (await get(t, a, '/plans/mine')).json()).toEqual({ plans: [{ date: TODAY, lake: 'saguaro' }, { date: '2026-12-19', lake: 'pleasant' }] });
    t.advance(864e5); // tomorrow: today's plan has left the window
    expect((await (await get(t, a, '/plans/mine')).json()).plans).toEqual([{ date: '2026-12-19', lake: 'pleasant' }]);
  });

  it('cold-start threshold: SOCIAL_PLANS_MIN_SHOW hides lakes below it', async () => {
    const t = makeEnv({ ...ON, SOCIAL_PLANS_MIN_SHOW: '3' });
    const ms = [];
    for (let i = 0; i < 3; i++) ms.push(await member(t, `m${i}@example.com`, { dev: `devPLANS${i}AAAAAAAAAAAAAAA` }));
    await going(t, ms[0], 'saguaro'); await going(t, ms[1], 'saguaro');
    expect(await counts(t, ms[0])).toEqual({});
    await going(t, ms[2], 'saguaro');
    expect(await counts(t, ms[0])).toEqual({ saguaro: { count: 3 } });
  });

  it('validation: bad lake, out-of-window date', async () => {
    const t = makeEnv(ON);
    const m = await member(t, 'a@example.com');
    for (const [body, err] of [[{ lake: 'nowhere', date: TOMORROW }, 'bad_lake'], [{ lake: 'saguaro', date: '2026-12-12' }, 'bad_date'],
      [{ lake: 'saguaro', date: '2026-12-20' }, 'bad_date'], [{ lake: 'saguaro' }, 'bad_date'], [{ lake: ['saguaro'], date: TOMORROW }, 'bad_lake']]) {
      const r = await post(t, m, '/plans/set', body);
      expect(r.status).toBe(400);
      expect((await r.json()).error).toBe(err);
    }
    expect((await get(t, m, '/plans/counts?date=2027-01-30')).status).toBe(400);
    expect((await get(t, m, '/plans/set')).status).toBe(404); // wrong method
  });

  it('who counts: paid yes; trials yes by default (view-only with SOCIAL_PLANS_TRIAL=false); free/flagged no', async () => {
    expect(trialsCount({})).toBe(true);
    expect(trialsCount({ SOCIAL_PLANS_TRIAL: 'true' })).toBe(true);
    expect(trialsCount({ SOCIAL_PLANS_TRIAL: 'false' })).toBe(false);
    const t = makeEnv({ ...ON, SOCIAL_PLANS_TRIAL: 'false' });
    const trial = await member(t, 'trial@example.com', { paid: false });
    let r = await going(t, trial, 'saguaro');
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'paid_only' });
    expect((await get(t, trial, '/plans/counts')).status).toBe(200);
    delete t.env.SOCIAL_PLANS_TRIAL; // unset = the default = trials count
    expect((await going(t, trial, 'saguaro')).status).toBe(200);

    const f = await member(t, 'flag@example.com', { dev: 'devPLANSFFFFFFFFFFFFFFFF' });
    const a = await getAccount(t.env, f.id); a.flagged = true; await putAccount(t.env, a, t.now);
    r = await going(t, f, 'saguaro');
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('not_allowed');

    t.advance(8 * 864e5); // trial over, not paid
    const tok = trial.token;
    const exp = await member(t, 'trial@example.com', { paid: false }); // fresh token, state free
    expect(tok).not.toBe(exp.token);
    expect((await going(t, exp, 'saguaro', phxDate(t.now))).status).toBe(402);
    expect((await get(t, exp, '/plans/counts')).status).toBe(402);
  });

  it('token and device checks apply (no token 401, removed device 401)', async () => {
    const t = makeEnv(ON);
    const m = await member(t, 'a@example.com');
    expect((await call(t.env, req('POST', '/plans/set', { body: { lake: 'saguaro', date: TOMORROW } }))).status).toBe(401);
    const r = await post(t, { ...m, dev: 'devSOMEOTHERDEVICEXXXXXX' }, '/plans/set', { lake: 'saguaro', date: TOMORROW });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: 'device_removed' });
  });

  it('rate limit: 30 changes an hour per account', async () => {
    const t = makeEnv(ON);
    const m = await member(t, 'a@example.com');
    for (let i = 0; i < 30; i++) expect((await going(t, m, i % 2 ? 'saguaro' : 'canyon')).status).toBe(200);
    expect((await going(t, m, 'saguaro')).status).toBe(429);
  });

  it('storage: keys expire a day after the date; the count index carries no account id', async () => {
    const t = makeEnv(ON);
    const m = await member(t, 'a@example.com');
    const puts = [];
    const kv = t.env.ACCOUNTS, orig = kv.put.bind(kv);
    kv.put = async (k, v, o) => { puts.push([k, o]); return orig(k, v, o); };
    await going(t, m, 'saguaro');
    const planKeys = puts.filter(([k]) => /^(pa|pd|pagg):/.test(k));
    expect(planKeys.length).toBe(3);
    for (const [, o] of planKeys) expect(o).toEqual({ expiration: expiryFor(TOMORROW) });
    const idx = [...kv.m.keys()].filter((k) => k.startsWith('pd:'));
    expect(idx).toHaveLength(1);
    expect(idx[0]).toMatch(/^pd:2026-12-14:saguaro:[0-9a-f]{16}$/);
    expect(idx[0]).not.toContain(m.id);
    // a different day gives an unrelated index hash
    await going(t, m, 'saguaro', '2026-12-15');
    const h = [...kv.m.keys()].filter((k) => k.startsWith('pd:')).map((k) => k.split(':')[3]);
    expect(new Set(h).size).toBe(2);
    // nothing time- or ramp-shaped is stored
    expect(JSON.stringify([...kv.m.entries()].filter(([k]) => /^(pa|pd|pagg):/.test(k)))).not.toMatch(/ramp|T\d\d:|hour/);
  });

  it('account deletion removes the plans and the count drops', async () => {
    const t = makeEnv(ON);
    const a = await member(t, 'a@example.com');
    const b = await member(t, 'b@example.com', { dev: 'devPLANSBBBBBBBBBBBBBBBB' });
    await going(t, a, 'saguaro'); await going(t, a, 'canyon', TODAY);
    await going(t, b, 'saguaro');
    expect((await post(t, a, '/account/delete', {})).status).toBe(200);
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('pa:' + a.id))).toEqual([]);
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('pd:'))).toHaveLength(1);
    expect(await counts(t, b)).toEqual({ saguaro: { few: true } });
  });

  it('cron reconcile rebuilds a drifted aggregate and writes only on change', async () => {
    const t = makeEnv(ON);
    const a = await member(t, 'a@example.com');
    await going(t, a, 'saguaro');
    await t.env.ACCOUNTS.put('pagg:' + TOMORROW, JSON.stringify({ saguaro: 99, pleasant: 4 })); // inflated / lost race
    expect((await reconcilePlans(t.env, t.now)).fixed).toEqual([TOMORROW]);
    expect(await counts(t, a)).toEqual({ saguaro: { few: true } });
    expect((await reconcilePlans(t.env, t.now)).fixed).toEqual([]);
    const waits = [];
    await worker.scheduled({}, t.env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    expect(waits).toHaveLength(2); // reminders + reconcile
  });
});

describe('public counts: GET /plans/public (docs/SOCIAL-COUNTS.md)', () => {
  const pub = (t, headers = {}) => call(t.env, req('GET', '/plans/public', { headers }));
  async function crowd(t, n, lake, date = TOMORROW, tag = lake) {
    for (let i = 0; i < n; i++) {
      const m = await member(t, `${tag}${i}@example.com`, { dev: `devPUB${tag.slice(0, 4).padEnd(4, 'X')}${String(i).padStart(2, '0')}AAAAAAAAAAAA` });
      expect((await going(t, m, lake, date)).status).toBe(200);
    }
  }

  it('no account needed; exact counts only at 3+; every window date present; cache-friendly headers', async () => {
    const t = makeEnv(ON);
    await crowd(t, 2, 'bartlett');
    await crowd(t, 5, 'saguaro');
    await crowd(t, 3, 'canyon', '2026-12-19', 'cany');
    const r = await pub(t, { Origin: 'https://example.org' });
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(r.headers.get('Set-Cookie')).toBeNull();
    const j = await r.json();
    expect(j.v).toBe(1);
    expect(j.today).toBe(TODAY);
    expect(Object.keys(j.days)).toEqual(planDates(t.now));
    expect(j.days[TOMORROW]).toEqual({ saguaro: 5 }); // bartlett (2) is never shown, not even as "a few"
    expect(j.days['2026-12-19']).toEqual({ canyon: 3 });
    expect(j.days[TODAY]).toEqual({});
    expect(JSON.stringify(j)).not.toMatch(/few|@|acct|ramp/);
  });

  it('never below 3 even if MIN_SHOW is lower; a higher MIN_SHOW raises the bar; bogus aggregates are dropped', async () => {
    const t = makeEnv({ ...ON, SOCIAL_PLANS_MIN_SHOW: '1' });
    await t.env.ACCOUNTS.put('pagg:' + TOMORROW, JSON.stringify({ saguaro: 2, canyon: 3, nowhere: 50, pleasant: 'x' }));
    expect((await publicCounts(t.env, t.now)).days[TOMORROW]).toEqual({ canyon: 3 });
    t.env.SOCIAL_PLANS_MIN_SHOW = '4';
    expect((await publicCounts(t.env, t.now)).days[TOMORROW]).toEqual({});
  });

  it('trial members count toward the public line by default', async () => {
    const t = makeEnv(ON);
    for (let i = 0; i < 3; i++) {
      const m = await member(t, `tr${i}@example.com`, { paid: false, dev: `devTRIAL${i}AAAAAAAAAAAAAAA` });
      expect((await going(t, m, 'pleasant')).status).toBe(200);
    }
    expect((await (await pub(t)).json()).days[TOMORROW]).toEqual({ pleasant: 3 });
  });

  it('uses the edge cache when there is one (one KV pass per 5 minutes per colo)', async () => {
    const t = makeEnv(ON);
    const store = new Map();
    const fake = { match: async (k) => store.get(k.url)?.clone(), put: async (k, v) => { store.set(k.url, v); } };
    const had = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    globalThis.caches = { default: fake };
    try {
      let reads = 0;
      const get0 = t.env.ACCOUNTS.get.bind(t.env.ACCOUNTS);
      t.env.ACCOUNTS.get = async (...a) => { reads++; return get0(...a); };
      expect((await pub(t)).status).toBe(200);
      expect(reads).toBe(7);
      const again = await call(t.env, req('GET', '/plans/public?x=1'));
      expect(again.status).toBe(200);
      expect(again.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(reads).toBe(7); // served from the edge copy
    } finally {
      if (had) Object.defineProperty(globalThis, 'caches', had); else delete globalThis.caches;
    }
  });

  it('POST /plans/public is not a route', async () => {
    const t = makeEnv(ON);
    expect((await call(t.env, req('POST', '/plans/public', { body: {} }))).status).toBe(404);
  });
});
