// The paid 3D map files (GET /topo/*, private R2 bucket): who gets them, what is never served, headers.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { signToken } from '../src/token.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { req } from './helpers.js';
import { strictEnv, signIn, call, J, patch, record, DAY, MIN } from './edge-helpers.js';

const TOPO_DIR = new URL('../../paid/topo/', import.meta.url);
const lakes = readdirSync(TOPO_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const realFiles = ['manifest.json', ...lakes.flatMap((l) => readdirSync(new URL(l + '/', TOPO_DIR)).filter((f) => !f.startsWith('.')).map((f) => `${l}/${f}`))];

/** R2 stand-in that records every key asked for. */
function bucket(files = Object.fromEntries(realFiles.map((f) => [f, 'bytes of ' + f]))) {
  const asked = [];
  return { asked, async get(k) { asked.push(k); return k in files ? { body: files[k] } : null; } };
}
function topoEnv(over = {}) { const TOPO = bucket(); return Object.assign(strictEnv({ TOPO, ...over }), { r2: TOPO }); }
const topo = (t, path, token, headers) => call(t.env, req('GET', '/topo/' + path, { token, headers }));

describe('what is served', () => {
  it('every file the site ships in paid/topo matches the gate and is served, with the right type', async () => {
    expect(lakes.length).toBeGreaterThanOrEqual(7);
    const t = topoEnv();
    const { token } = await signIn(t);
    const types = { json: 'application/json', webp: 'image/webp', png: 'image/png', gz: 'application/octet-stream' };
    for (const f of realFiles) {
      const r = await topo(t, f, token);
      expect(r.status, f).toBe(200);
      expect(r.headers.get('Content-Type'), f).toBe(types[f.split('.').pop()]);
      expect(await r.text()).toBe('bytes of ' + f);
    }
  });
  it('every lake in the manifest has its files under a name the gate accepts', () => {
    const m = JSON.parse(readFileSync(new URL('manifest.json', TOPO_DIR), 'utf8'));
    const list = Array.isArray(m.lakes) ? m.lakes.map((l) => (typeof l === 'string' ? l : l.key || l.id || l.slug || l.lake)) : Object.keys(m.lakes);
    expect(list.length).toBeGreaterThan(0);
    for (const k of list) { expect(k).toMatch(/^[a-z]{3,12}$/); expect(lakes).toContain(k); }
  });
  it('never lands in a shared cache, carries CORS for the site only, and no Content-Encoding on .gz', async () => {
    const t = topoEnv();
    const { token } = await signIn(t);
    const r = await topo(t, 'bartlett/height.u16.gz', token);
    expect(r.headers.get('Cache-Control')).toBe('private, max-age=3600');
    expect(r.headers.get('Content-Encoding')).toBeNull();
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    expect(r.headers.get('Vary')).toBe('Origin');
    const other = await topo(t, 'bartlett/meta.json', token, { Origin: 'https://evil.example' });
    expect(other.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
  it('a file missing from the bucket is a JSON 404 that is not cached', async () => {
    const t = topoEnv({ TOPO: bucket({}) });
    const { token } = await signIn(t);
    const r = await topo(t, 'bartlett/meta.json', token);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(await J(r)).toEqual({ status: 404, error: 'not_found' });
  });
  it('a bucket failure is a plain 500', async () => {
    const t = topoEnv({ TOPO: { async get() { throw new Error('R2 internal: b4ufish-topo key=…'); } } });
    const { token } = await signIn(t);
    expect(await J(await topo(t, 'bartlett/meta.json', token))).toEqual({ status: 500, error: 'server' });
  });
});

describe('paths that are never served, even to a paid member', () => {
  it('anything outside the exact file list is a 404 and the bucket is not asked', async () => {
    const t = topoEnv();
    const { id, token } = await signIn(t);
    await patch(t, id, { paid_until: t.now + 300 * DAY });
    for (const p of ['', 'bartlett', 'bartlett/', 'bartlett/other.json', 'bartlett/meta.json/', 'bartlett/meta.json%00', 'bartlett/META.json', 'Bartlett/meta.json',
      'ab/meta.json', 'abcdefghijklm/meta.json', 'bart1ett/meta.json', 'bartlett/x/meta.json', 'manifest.json.bak', 'manifest', '%2e%2e/secrets', 'bartlett/..%2f..%2fmanifest.json',
      'lakedata/lakes.json', '.env', 'bartlett/height.u16']) {
      expect((await topo(t, p, token)).status, p).toBe(404);
    }
    expect(t.r2.asked).toEqual([]);
  });
  it('a bad path answers 404 before any sign-in check', async () => {
    const t = topoEnv();
    expect((await topo(t, 'nope.txt')).status).toBe(404);
    expect(t.env.ACCOUNTS.reads).toEqual([]);
  });
  it('only GET works', async () => {
    const t = topoEnv();
    const { token } = await signIn(t);
    for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) expect((await call(t.env, req(m, '/topo/bartlett/meta.json', { token }))).status, m).toBe(404);
    expect(t.r2.asked).toEqual([]);
  });
});

describe('who gets them', () => {
  it('the bucket is never read without a live trial or pass', async () => {
    const t = topoEnv();
    const { id, token } = await signIn(t, 'angler@example.com', { intent: 'signin' }); // signed in, never had a trial
    expect(await J(await topo(t, 'bartlett/meta.json', token))).toEqual({ status: 402, error: 'pass_required' });
    expect(await J(await topo(t, 'bartlett/meta.json'))).toEqual({ status: 401, error: 'signin' });
    await patch(t, id, { paid_until: t.now - 1 });
    expect((await topo(t, 'bartlett/meta.json', token)).status).toBe(402);
    await patch(t, id, { paid_until: t.now + 300 * DAY, revoked: true });
    expect((await topo(t, 'bartlett/meta.json', token)).status).toBe(402);
    expect(t.r2.asked).toEqual([]);
    await patch(t, id, { revoked: false });
    expect((await topo(t, 'bartlett/meta.json', token)).status).toBe(200);
  });
  it('the record decides, not the state written in the token', async () => {
    const t = topoEnv();
    const { id } = await signIn(t, 'angler@example.com', { intent: 'signin' });
    const sec = Math.floor(t.now / 1000);
    const saysPaid = await signToken(t.env.HMAC_SECRET, { sub: id, st: 'paid', exp: sec + 3600, iat: sec });
    expect((await topo(t, 'bartlett/meta.json', saysPaid)).status).toBe(402);
    await patch(t, id, { paid_until: t.now + DAY });
    const saysFree = await signToken(t.env.HMAC_SECRET, { sub: id, st: 'free', exp: sec + 3600, iat: sec });
    expect((await topo(t, 'bartlett/meta.json', saysFree)).status).toBe(200);
  });
  it('the trial ends to the millisecond; the token of a trial dies with it', async () => {
    const t = topoEnv();
    const { id, token } = await signIn(t);
    const end = (await record(t, id)).trial_end;
    const fresh = await signToken(t.env.HMAC_SECRET, { sub: id, st: 'trial', exp: Math.floor(end / 1000) + 3600 });
    t.advance(end - t.now - 1);
    expect((await topo(t, 'bartlett/meta.json', fresh)).status).toBe(200);
    t.advance(1);
    expect((await topo(t, 'bartlett/meta.json', fresh)).status).toBe(402);
    expect((await topo(t, 'bartlett/meta.json', token)).status).toBe(401);
  });
  it('expired, forged, foreign and junk tokens are 401', async () => {
    const t = topoEnv();
    const { id, token } = await signIn(t);
    const sec = Math.floor(t.now / 1000);
    const [v, b, s] = token.split('.');
    const bads = {
      expired: await signToken(t.env.HMAC_SECRET, { sub: id, exp: sec }),
      'other secret': await signToken('another-secret', { sub: id, exp: sec + 60 }),
      'no exp': await signToken(t.env.HMAC_SECRET, { sub: id }),
      'text exp': await signToken(t.env.HMAC_SECRET, { sub: id, exp: '9999999999' }),
      'no sub': await signToken(t.env.HMAC_SECRET, { exp: sec + 60 }),
      'deleted account': await signToken(t.env.HMAC_SECRET, { sub: 'f'.repeat(32), exp: sec + 60 }),
      'cut signature': `${v}.${b}.${s.slice(0, -2)}`, 'no signature': `${v}.${b}.`, 'two parts': `${v}.${b}`, 'four parts': `${token}.x`,
      'app prefix': `as1.${b}.${s}`, v2: `v2.${b}.${s}`, junk: 'junk',
    };
    for (const [why, tok] of Object.entries(bads)) expect((await topo(t, 'bartlett/meta.json', tok)).status, why).toBe(401);
    for (const h of ['Basic ' + token, token, 'Bearer', 'Bearer  ', `Bearer ${token} x`]) {
      expect((await topo(t, 'bartlett/meta.json', null, { Authorization: h })).status, h.slice(0, 12)).toBe(401);
    }
    expect(t.r2.asked).toEqual([]);
    expect((await topo(t, 'bartlett/meta.json', null, { Authorization: 'bearer   ' + token })).status).toBe(200); // the scheme is case-insensitive
  });
  it('a token in the query string is not accepted', async () => {
    const t = topoEnv();
    const { token } = await signIn(t);
    expect((await topo(t, 'bartlett/meta.json?token=' + token)).status).toBe(401);
  });
  it('a removed device, or no device id on a limited account, is refused', async () => {
    const t = topoEnv();
    const dev = (n) => ({ [DEVICE_HEADER]: 'devTOPO' + String(n).padStart(15, '0') });
    const a = await signIn(t, 'angler@example.com', { headers: dev(1) });
    expect((await topo(t, 'bartlett/meta.json', a.token, dev(1))).status).toBe(200);
    expect(await J(await topo(t, 'bartlett/meta.json', a.token))).toEqual({ status: 401, error: 'device_removed' });
    expect(await J(await topo(t, 'bartlett/meta.json', a.token, { [DEVICE_HEADER]: 'short' }))).toEqual({ status: 401, error: 'device_removed' });
    t.advance(MIN); await signIn(t, 'angler@example.com', { headers: dev(2) });
    t.advance(MIN); await signIn(t, 'angler@example.com', { headers: dev(3) });
    expect(await J(await topo(t, 'bartlett/meta.json', a.token, dev(1)))).toEqual({ status: 401, error: 'device_removed' });
    expect((await topo(t, 'bartlett/meta.json', a.token, dev(3))).status).toBe(200);
  });
  it('an App Store membership alone does not open the web maps (the web pass is separate)', async () => {
    const t = topoEnv();
    const { id, token } = await signIn(t, 'angler@example.com', { intent: 'signin' });
    await patch(t, id, { app_paid_until: t.now + 300 * DAY });
    expect((await topo(t, 'bartlett/meta.json', token)).status).toBe(402);
  });
});
