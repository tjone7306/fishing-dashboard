// Gated lake data: crafted requests never open it, and the web sign-in of an App Store member lasts.
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { DEVICE_HEADER, registerDevice } from '../src/devices.js';
import { newAccount, putAccount } from '../src/store.js';
import { signToken, verifyToken } from '../src/token.js';
import { issueAppSession } from '../src/app/session.js';
import { INGEST_HEADER } from '../src/lakedata.js';
import { makeEnv, req } from './helpers.js';

const DAY = 864e5;
const SECRET = 'fake-ingest-secret-for-tests-only-000000';
const DEV = 'devAAAAAAAAAAAAAAAAAAAAAA';
const ID = 'a'.repeat(32);
const LEVEL = 1678.36;
const doc = (over = {}) => ({
  schema_version: 1, generated_at: '2026-12-13T08:00:00-07:00', page: { watershed: { storage_af: 1843092 } },
  lakes: [{ slug: 'bartlett', name: 'Bartlett', elevation_ft: LEVEL, bite: { score: 47, verdict: 'Tough day' }, hourly: [{ temp_f: 51 }] }], ...over,
});
const call = (t, r) => worker.fetch(r, t.env);
const ingest = (t, body, headers = { [INGEST_HEADER]: SECRET }) => call(t, req('POST', '/data/ingest', { body, headers }));
async function setup(over = {}, fields = {}) {
  const t = makeEnv({ GATED_LAKE_DATA: '1', LAKE_DATA_INGEST_SECRET: SECRET, ...over });
  expect((await ingest(t, doc())).status).toBe(200);
  const a = Object.assign(newAccount(ID, 'angler@example.com', t.now), fields);
  registerDevice(a, DEV, t.now);
  await putAccount(t.env, a, t.now);
  return { t, a };
}
const sign = (t, over = {}, secret = t.env.HMAC_SECRET) => signToken(secret, { sub: ID, st: 'paid', iat: Math.floor(t.now / 1000), exp: Math.floor(t.now / 1000) + 600, ...over });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** Refused, with no number from the stored copy anywhere in the answer. */
async function closed(r, why) {
  expect([401, 402, 404], why).toContain(r.status);
  const s = await r.text();
  for (const n of [String(LEVEL), '1843092', '47', '"temp_f"', 'score']) expect(s.includes(n), `${why}: ${n}`).toBe(false);
  expect(r.headers.get('Cache-Control'), why).toMatch(/no-store/);
}

describe('crafted requests', () => {
  it('claims in the token never count: the record does', async () => {
    const { t } = await setup(); // signed in, never had a trial or pass
    for (const over of [{ st: 'paid' }, { st: 'trial' }, { paid_until: t.now * 2 }, { exp: 9e12 }]) {
      await closed(await call(t, req('GET', '/data/lakes', { token: await sign(t, over), headers: { [DEVICE_HEADER]: DEV } })), JSON.stringify(over));
    }
  });
  it('edited, unsigned, empty-secret and cross-type tokens are refused for a paid member too', async () => {
    const { t, a } = await setup({ SOCIAL_APP_ACCOUNTS: 'on' }, { paid_until: Date.UTC(2027, 0, 1) });
    const good = await sign(t);
    const [, body, sig] = good.split('.');
    const app = (await issueAppSession(t.env, a, DEV, t.now)).token;
    const claims = { sub: ID, st: 'paid', exp: Math.floor(t.now / 1000) + 600 };
    const bad = {
      'edited body': `v1.${b64({ ...claims, st: 'trial' })}.${sig}`, 'no signature': `v1.${body}.`, 'two parts': `v1.${body}`,
      'other version': `v2.${body}.${sig}`, 'web body as app token': `as1.${body}.${sig}`, 'app body as web token': app.replace('as1.', 'v1.'),
      'extra part': `${good}.x`, 'jwt none': `${b64({ alg: 'none' })}.${b64(claims)}.`, 'other secret': await sign(t, {}, 'undefined'),
      'unknown account': await sign(t, { sub: 'b'.repeat(32) }), 'no account': await sign(t, { sub: undefined }), 'no expiry': await sign(t, { exp: undefined }),
    };
    for (const [why, token] of Object.entries(bad)) await closed(await call(t, req('GET', '/data/lakes', { token, headers: { [DEVICE_HEADER]: DEV } })), why);
    expect((await call(t, req('GET', '/data/lakes', { token: good, headers: { [DEVICE_HEADER]: DEV } }))).status).toBe(200);
  });
  it('a token in the address, a cookie or another header is not read; a bad device id is no device', async () => {
    const { t } = await setup({}, { paid_until: Date.UTC(2027, 0, 1) });
    const token = await sign(t), dev = { [DEVICE_HEADER]: DEV };
    await closed(await call(t, req('GET', `/data/lakes?token=${token}&access_token=${token}`, { headers: dev })), 'query');
    await closed(await call(t, req('GET', '/data/lakes', { headers: { ...dev, Cookie: `b4u_pass_v1=${token}` } })), 'cookie');
    await closed(await call(t, req('GET', '/data/lakes', { headers: { ...dev, 'X-Authorization': `Bearer ${token}` } })), 'header');
    await closed(await call(t, req('GET', '/data/lakes', { headers: { ...dev, [INGEST_HEADER]: SECRET } })), 'the ingest secret does not read');
    for (const d of ['', 'short', `${DEV},x`, `${DEV} ${DEV}`, '*', 'x'.repeat(65)]) await closed(await call(t, req('GET', '/data/lakes', { token, headers: { [DEVICE_HEADER]: d } })), `device "${d}"`);
  });
  it('other paths and methods are a 404, and no path reaches another stored file', async () => {
    const { t } = await setup({}, { paid_until: Date.UTC(2027, 0, 1) });
    const o = { token: await sign(t), headers: { [DEVICE_HEADER]: DEV } };
    for (const p of ['/data', '/data/', '/data/lakes/', '/data/lakes.json', '/data/preview', '/data/preview.json', '/data//lakes', '/DATA/lakes', '/data/lake/bartlett/', '/data/lake/bartlett.json',
      '/data/lake/%2e%2e%2flakes', '/data/lake/bartlett%00', '/data/lake/-', `/data/lake/${'a'.repeat(41)}`, '/topo/lakedata/preview.json', '/topo/bartlett/../lakedata/lakes.json', '/lakedata/lakes.json']) {
      await closed(await call(t, req('GET', p, o)), p);
    }
    for (const m of ['POST', 'PUT', 'DELETE', 'HEAD', 'PATCH']) expect((await call(t, req(m, '/data/lakes', o))).status, m).toBe(404);
  });
  it('an old sign-in can\'t be renewed, and a renewed one doesn\'t outlive the pass', async () => {
    const { t } = await setup({}, { paid_until: Date.UTC(2026, 11, 13, 16) + 9 * DAY });
    const headers = { [DEVICE_HEADER]: DEV };
    const old = await sign(t);
    expect((await call(t, req('POST', '/pass/refresh', { token: old }))).status).toBe(401); // no device header
    const fresh = (await (await call(t, req('POST', '/pass/refresh', { token: old, headers }))).json()).token;
    t.advance(700e3);
    expect((await call(t, req('POST', '/pass/refresh', { token: old, headers }))).status).toBe(401);
    t.advance(6 * DAY);
    const last = (await (await call(t, req('POST', '/pass/refresh', { token: fresh, headers }))).json()).token;
    t.advance(3 * DAY);
    await closed(await call(t, req('GET', '/data/lakes', { token: last, headers })), 'pass over');
  });
});

describe('cross-site and caching headers', () => {
  it('only the site may read answers from a browser; nothing is cacheable; the secret header is not offered', async () => {
    const { t } = await setup({}, { paid_until: Date.UTC(2027, 0, 1) });
    const token = await sign(t);
    for (const origin of ['https://evil.example', 'https://b4u.fish.evil.example', 'http://b4u.fish', 'null']) {
      const r = await call(t, req('GET', '/data/lakes', { token, headers: { [DEVICE_HEADER]: DEV, Origin: origin } }));
      expect(r.headers.get('Access-Control-Allow-Origin'), origin).toBe(null);
      expect(r.headers.get('Vary')).toBe('Origin');
    }
    for (const [o, status] of [[{ token, headers: { [DEVICE_HEADER]: DEV } }, 200], [{}, 401]]) {
      const r = await call(t, req('GET', '/data/lakes', o));
      expect(r.status).toBe(status);
      expect(r.headers.get('Cache-Control')).toBe('private, no-store');
      expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
      expect(r.headers.get('Access-Control-Allow-Credentials')).toBe(null);
    }
    const pre = await call(t, req('OPTIONS', '/data/ingest'));
    expect(pre.headers.get('Access-Control-Allow-Headers')).toContain(DEVICE_HEADER);
    expect(pre.headers.get('Access-Control-Allow-Headers').toLowerCase()).not.toContain('ingest');
  });
});

describe('web sign-in of an App Store member', () => {
  const life = async (flag, fields) => {
    const { t } = await setup({ GATED_LAKE_DATA: flag }, fields);
    const r = await call(t, req('POST', '/pass/refresh', { token: await sign(t), headers: { [DEVICE_HEADER]: DEV } }));
    const j = await r.json();
    const p = await verifyToken([t.env.HMAC_SECRET], j.token, 0);
    return { days: (p.exp - p.iat) / 86400, state: j.state };
  };
  const start = Date.UTC(2026, 11, 13, 16);
  it('lasts 7 days with the flag on, never past the membership, and is unchanged with the flag off', async () => {
    expect(await life('1', { app_paid_until: start + 90 * DAY })).toEqual({ days: 7, state: 'free' });
    expect((await life('1', { app_paid_until: start + 3 * DAY })).days).toBe(3);
    expect((await life('1', { app_paid_until: start - 1 })).days).toBe(1);
    expect((await life('1', { app_paid_until: start + 90 * DAY, trial_start: start - 6 * DAY, trial_end: start + DAY })).days).toBe(7);
    expect((await life('0', { app_paid_until: start + 90 * DAY })).days).toBe(1);
    expect((await life('1', {})).days).toBe(1);
  });
});

describe('ingest dates', () => {
  it('a copy dated in the future is refused, so it can\'t block the correct ones after it', async () => {
    const { t } = await setup();
    const r = await ingest(t, doc({ generated_at: '2027-12-13T08:00:00-07:00' }));
    expect([r.status, (await r.json()).reason]).toEqual([400, 'generated_at']);
    expect((await ingest(t, doc({ generated_at: '2026-12-13T09:00:00-07:00' }))).status).toBe(200);
  });
});
