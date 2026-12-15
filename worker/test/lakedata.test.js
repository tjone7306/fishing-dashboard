// Gated core lake data (src/lakedata.js, docs/GATED-DATA.md): flag, access rules, preview, ingest.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';
import { DEVICE_HEADER, registerDevice } from '../src/devices.js';
import { newAccount, putAccount, getAccount } from '../src/store.js';
import { signToken } from '../src/token.js';
import { issueAppSession } from '../src/app/session.js';
import { INGEST_HEADER, previewOf, ingestProblem } from '../src/lakedata.js';
import { makeEnv, req, FakeR2 } from './helpers.js';

const DAY = 864e5;
const SECRET = 'fake-ingest-secret-for-tests-only-000000';
const D = { A: 'devAAAAAAAAAAAAAAAAAAAAAA', B: 'devBBBBBBBBBBBBBBBBBBBBBB', C: 'devCCCCCCCCCCCCCCCCCCCCCC' };
const call = (t, r) => worker.fetch(r, t.env);
const get = (t, path, { token, dev } = {}) => call(t, req('GET', path, { token, headers: dev ? { [DEVICE_HEADER]: dev } : {} }));
const ingest = (t, body, secret = SECRET, raw) => call(t, req('POST', '/data/ingest', { body, raw, headers: secret ? { [INGEST_HEADER]: secret } : {} }));

const doc = (over = {}) => ({
  schema_version: 1, generated_at: '2026-12-13T08:00:00-07:00', page: { by_day: [{ score: 48 }] },
  lakes: [
    { slug: 'lake-pleasant', name: 'Lake Pleasant', elevation_ft: 1678.36, bite: { score: 47, verdict: 'Tough day' }, flows: { inflow_cfs: 1712 }, hourly: [{ time: '2026-12-13T09:00:00-07:00', temp_f: 51 }] },
    { slug: 'bartlett', name: 'Bartlett', elevation_ft: 1794.2, bite: null, hourly: [] },
  ], ...over,
});
/** Flag on, with the private copy already stored. */
async function on(over = {}) {
  const t = makeEnv({ GATED_LAKE_DATA: '1', LAKE_DATA_INGEST_SECRET: SECRET, ...over });
  expect((await ingest(t, doc())).status).toBe(200);
  return t;
}
async function member(t, { dev = D.A, ...fields } = {}) {
  const a = Object.assign(newAccount('a'.repeat(32), 'angler@example.com', t.now), fields);
  if (dev) registerDevice(a, dev, t.now);
  await putAccount(t.env, a, t.now);
  return a;
}
const webToken = (t, a, ms = 7 * DAY) => signToken(t.env.HMAC_SECRET, { sub: a.id, st: 'trial', iat: Math.floor(t.now / 1000), exp: Math.floor((t.now + ms) / 1000) });
async function expectRefused(r, status, reason) {
  expect(r.status).toBe(status);
  expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  const text = await r.text();
  expect(text).not.toMatch(/1678|1712|"score"|elevation|temp_f/); // no gated value in any refusal
  const j = JSON.parse(text);
  expect(j.reason).toBe(reason);
  expect(j.preview.lakes).toEqual([
    { slug: 'lake-pleasant', name: 'Lake Pleasant', bite: 'Tough day' }, { slug: 'bartlett', name: 'Bartlett', bite: null }]);
  return j;
}

describe('flag off (default)', () => {
  it('wrangler.toml ships the flag off and names no secret value', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^GATED_LAKE_DATA = "0"$/m);
    expect(toml).not.toMatch(/^\s*LAKE_DATA_INGEST_SECRET\s*=/m);
  });
  it('GET routes answer exactly like an unknown path, even for a paid member, and read nothing', async () => {
    for (const flag of [undefined, '0', 'true', 'on']) {
      const t = makeEnv({ GATED_LAKE_DATA: flag, TOPO: { get() { throw new Error('read'); } } });
      const a = await member(t, { paid_until: t.now + DAY });
      const unknown = await get(t, '/nope');
      for (const path of ['/data/lakes', '/data/lake/bartlett']) {
        const r = await get(t, path, { token: await webToken(t, a), dev: D.A });
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({ error: 'not_found' });
        expect(r.headers.get('Cache-Control')).toBe(unknown.headers.get('Cache-Control'));
      }
    }
  });
  it('ingest works with the flag off once the secret is set, and the GET routes stay 404', async () => {
    const t = makeEnv({ LAKE_DATA_INGEST_SECRET: SECRET });
    expect((await ingest(t, doc())).status).toBe(200);
    expect((await get(t, '/data/lakes')).status).toBe(404);
  });
});

describe('who may read', () => {
  it('no token: 401 no_token with the free preview only', async () => {
    const t = await on();
    const j = await expectRefused(await get(t, '/data/lakes'), 401, 'no_token');
    expect(j).toMatchObject({ error: 'signin', trial_days: 7 });
    await expectRefused(await get(t, '/data/lake/lake-pleasant'), 401, 'no_token');
  });
  it('forged token: 401 bad_token', async () => {
    const t = await on();
    const tok = await signToken('some-other-secret', { sub: 'a'.repeat(32), st: 'paid', exp: t.now / 1000 + 999 });
    await expectRefused(await get(t, '/data/lakes', { token: tok, dev: D.A }), 401, 'bad_token');
  });
  it('live trial: 200, private, list without hourly and one lake with hourly', async () => {
    const t = await on();
    const a = await member(t, { trial_start: t.now, trial_end: t.now + 7 * DAY });
    const o = { token: await webToken(t, a), dev: D.A };
    const r = await get(t, '/data/lakes', o);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    const j = await r.json();
    expect(j.lakes[0]).toMatchObject({ elevation_ft: 1678.36, flows: { inflow_cfs: 1712 }, bite: { score: 47 } });
    expect(j.lakes[0]).not.toHaveProperty('hourly');
    expect(j.page.by_day[0].score).toBe(48);
    const one = await (await get(t, '/data/lake/lake-pleasant', o)).json();
    expect(one.lake.hourly[0].temp_f).toBe(51);
    for (const bad of ['/data/lake/nowhere', '/data/lake/..%2Fpreview', '/data/lake/UPPER', '/data/lake/', '/data/other']) expect((await get(t, bad, o)).status).toBe(404);
  });
  it('ended trial: 402 trial_ended, with the old token and with a fresh one', async () => {
    const t = await on();
    const a = await member(t, { trial_start: t.now, trial_end: t.now + 7 * DAY });
    const old = await webToken(t, a);
    t.advance(7 * DAY + 1000);
    await expectRefused(await get(t, '/data/lakes', { token: old, dev: D.A }), 402, 'trial_ended');
    await expectRefused(await get(t, '/data/lakes', { token: await webToken(t, a), dev: D.A }), 402, 'trial_ended');
  });
  it('signed in without a trial: 402 no_pass', async () => {
    const t = await on();
    await expectRefused(await get(t, '/data/lakes', { token: await webToken(t, await member(t)), dev: D.A }), 402, 'no_pass');
  });
  it('paid pass: 200; ended or refunded: 402 expired; old sign-in on a live pass: 401 expired', async () => {
    const t = await on();
    const a = await member(t, { paid_until: t.now + 30 * DAY });
    const tok = await webToken(t, a);
    expect((await get(t, '/data/lakes', { token: tok, dev: D.A })).status).toBe(200);
    t.advance(8 * DAY);
    const j = await expectRefused(await get(t, '/data/lakes', { token: tok, dev: D.A }), 401, 'expired');
    expect(j.error).toBe('signin');
    await putAccount(t.env, { ...a, revoked: true }, t.now);
    await expectRefused(await get(t, '/data/lakes', { token: await webToken(t, a), dev: D.A }), 402, 'expired');
    await putAccount(t.env, a, t.now);
    t.advance(30 * DAY);
    await expectRefused(await get(t, '/data/lakes', { token: await webToken(t, a), dev: D.A }), 402, 'expired');
  });
  it('two-device limit: a missing or bumped device is refused', async () => {
    const t = await on();
    const a = await member(t, { paid_until: t.now + 30 * DAY });
    const token = await webToken(t, a);
    registerDevice(a, D.B, t.now + 1); registerDevice(a, D.C, t.now + 2);
    await putAccount(t.env, a, t.now);
    for (const dev of [D.A, undefined]) {
      const j = await expectRefused(await get(t, '/data/lakes', { token, dev }), 401, 'device_removed');
      expect(j.error).toBe('device_removed');
    }
    for (const dev of [D.B, D.C]) expect((await get(t, '/data/lakes', { token, dev })).status).toBe(200);
  });
  it('app session: App Store membership or web trial reads; none or ended does not; wrong device refused', async () => {
    const t = await on({ SOCIAL_APP_ACCOUNTS: 'on' });
    const a = await member(t, { app_paid_until: t.now + 30 * DAY });
    const { token } = await issueAppSession(t.env, a, D.A, t.now);
    await putAccount(t.env, a, t.now);
    expect((await get(t, '/data/lake/bartlett', { token, dev: D.A })).status).toBe(200);
    expect((await get(t, '/data/lakes', { token: await webToken(t, a), dev: D.A })).status).toBe(200); // same account on the web
    await expectRefused(await get(t, '/data/lakes', { token, dev: D.B }), 401, 'device_removed');
    const set = async (f) => putAccount(t.env, { ...(await getAccount(t.env, a.id)), app_paid_until: null, ...f }, t.now);
    await set({});
    await expectRefused(await get(t, '/data/lakes', { token, dev: D.A }), 402, 'no_pass');
    await set({ app_paid_until: t.now - 1 });
    await expectRefused(await get(t, '/data/lakes', { token, dev: D.A }), 402, 'expired');
    await set({ trial_start: t.now, trial_end: t.now + DAY });
    expect((await get(t, '/data/lakes', { token, dev: D.A })).status).toBe(200);
    t.env.SOCIAL_APP_ACCOUNTS = 'off'; // no app token verifies while app accounts are off
    await expectRefused(await get(t, '/data/lakes', { token, dev: D.A }), 401, 'bad_token');
  });
  it('member before the first ingest: 503 no_data, and a refusal still carries an empty preview', async () => {
    const t = makeEnv({ GATED_LAKE_DATA: '1' });
    const a = await member(t, { paid_until: t.now + DAY });
    const r = await get(t, '/data/lakes', { token: await webToken(t, a), dev: D.A });
    expect([r.status, (await r.json()).error]).toEqual([503, 'no_data']);
    expect((await (await get(t, '/data/lakes')).json()).preview.lakes).toEqual([]);
  });
});

describe('fields the app shows', () => {
  const extra = {
    target_pool_ft: 1125, percent_of_target_raw: 126, conservation_pool_ft: 1160.4, pct_of_conservation: 54, source_ok: true,
    wind: { speed_mph: 3, sustained_hours: 4, windward_segments: [[[34.2, -113.6], [34.3, -113.5]]], history_12h: [{ t: '2026-12-13T00:35:00-07:00', mph: 9, dir_deg: 50 }] },
    satellite: { latest_url: 'https://b4u.fish/sat/alamo/2026-12-09.jpg', latest_date: '2026-12-09', bbox: [-113.6, 34.2, -113.5, 34.3], history: [] },
  };
  const withAlamo = () => doc({ lakes: [...doc().lakes, { slug: 'alamo', name: 'Alamo Lake', bite: { score: 40, verdict: 'Slow' }, hourly: [], ...extra }] });
  it('Alamo pools, wind history and bank, satellite: in the list and the single lake, never in the preview', async () => {
    const t = await on();
    expect((await ingest(t, withAlamo())).status).toBe(200);
    const a = await member(t, { paid_until: t.now + DAY });
    const o = { token: await webToken(t, a), dev: D.A };
    expect((await (await get(t, '/data/lakes', o)).json()).lakes[2]).toMatchObject(extra);
    expect((await (await get(t, '/data/lake/alamo', o)).json()).lake).toMatchObject(extra);
    for (const path of ['/data/lakes', '/data/lake/alamo']) {
      const r = await get(t, path);
      expect(r.status).toBe(401);
      expect((await r.json()).preview.lakes[2]).toEqual({ slug: 'alamo', name: 'Alamo Lake', bite: 'Slow' });
    }
  });
});

describe('ingest', () => {
  it('404 while the secret is unset or too short, 401 without the right one; nothing is written', async () => {
    for (const s of [undefined, '', 'short']) {
      const t = makeEnv({ GATED_LAKE_DATA: '1', LAKE_DATA_INGEST_SECRET: s });
      const n = Object.keys(t.env.TOPO.files).length;
      expect((await ingest(t, doc(), s || 'x')).status).toBe(404);
      expect(Object.keys(t.env.TOPO.files).length).toBe(n);
    }
    const t = makeEnv({ LAKE_DATA_INGEST_SECRET: SECRET });
    const n = Object.keys(t.env.TOPO.files).length;
    for (const s of [null, SECRET + 'x', SECRET.slice(1)]) expect((await ingest(t, doc(), s)).status).toBe(401);
    expect(Object.keys(t.env.TOPO.files).length).toBe(n);
    expect((await get(t, '/data/ingest')).status).toBe(404);
  });
  it('refuses bad, oversized and older documents', async () => {
    const t = await on();
    expect((await ingest(t, undefined, SECRET, 'not json')).status).toBe(400);
    expect((await ingest(t, undefined, SECRET, 'x'.repeat(3 * 1024 * 1024 + 1))).status).toBe(413);
    const L = doc().lakes[0];
    for (const [over, why] of [[{ schema_version: 2 }, 'schema_version'], [{ generated_at: 'x' }, 'generated_at'], [{ lakes: [] }, 'lakes'],
      [{ lakes: [{ ...L, slug: '../x' }] }, 'slug'], [{ lakes: [L, L] }, 'slug'], [{ lakes: [{ ...L, name: '' }] }, 'name']]) expect(ingestProblem(doc(over))).toBe(why);
    expect((await ingest(t, doc({ generated_at: '2026-12-13T07:59:00-07:00' }))).status).toBe(409);
    expect((await ingest(t, doc())).status).toBe(200); // the same document again is fine
  });
  it('preview keeps only slug, name and the bite word', () => {
    expect(Object.keys(previewOf(doc()).lakes[0])).toEqual(['slug', 'name', 'bite']);
  });
  it('the stored copy is not reachable through /topo, and a LAKE_DATA bucket is used when bound', async () => {
    const t = await on({ LAKE_DATA: new FakeR2({}) });
    expect(Object.keys(t.env.LAKE_DATA.files).sort()).toEqual(['lakedata/lake/bartlett.json', 'lakedata/lake/lake-pleasant.json', 'lakedata/lakes.json', 'lakedata/preview.json']);
    expect(Object.keys(t.env.TOPO.files).some((k) => k.startsWith('lakedata'))).toBe(false);
    const a = await member(t, { paid_until: t.now + DAY });
    expect((await get(t, '/topo/lakedata/lakes.json', { token: await webToken(t, a), dev: D.A })).status).toBe(404);
  });
});
