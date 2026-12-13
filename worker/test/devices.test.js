// Two-device soft limit + "Not you? Sign out other devices" (worker/src/devices.js).
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { registerDevice, deviceAllowed, signoutLink, DEVICE_HEADER } from '../src/devices.js';
import { newAccount, accountId, getAccount, putAccount } from '../src/store.js';
import { signStripePayload } from '../src/stripe.js';
import { makeEnv, req } from './helpers.js';
import * as F from './fixtures.js';

const HOUR = 3600e3;
const EMAIL = 'Angler@Example.com';
const call = (env, r) => worker.fetch(r, env);
const D = { A: 'devAAAAAAAAAAAAAAAAAAAAAA', B: 'devBBBBBBBBBBBBBBBBBBBBBB', C: 'devCCCCCCCCCCCCCCCCCCCCCC' };
const dh = (dev) => (dev ? { [DEVICE_HEADER]: dev } : {});

async function startEmail(t, email = EMAIL, intent = 'trial') {
  const r = await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent } }));
  expect(r.status).toBe(200);
  return JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
}
async function signIn(t, dev, { email = EMAIL, intent = 'trial' } = {}) {
  const sent = await startEmail(t, email, intent);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: dh(dev) }));
  expect(c.status).toBe(200);
  return { ...(await c.json()), sent };
}
const signoutFrom = (sent) => /#signout=([A-Za-z0-9._-]+)/.exec(sent.text)[1];
const refresh = (t, token, dev) => call(t.env, req('POST', '/pass/refresh', { token, headers: dh(dev) }));
const topo = (t, token, dev) => call(t.env, req('GET', '/topo/bartlett/meta.json', { token, headers: dh(dev) }));
const signout = (t, link, { token, dev } = {}) => call(t.env, req('POST', '/devices/signout', { body: { link }, token, headers: dh(dev) }));
const record = async (t) => getAccount(t.env, await accountId(t.env, 'angler@example.com'));

describe('device list (unit)', () => {
  it('keeps the newest 2, re-sign-in moves to the front, third bumps the oldest', () => {
    const a = newAccount('x', 'e', 0);
    registerDevice(a, 'A', 1); registerDevice(a, 'B', 2);
    expect(a.devices.map((d) => d.id)).toEqual(['B', 'A']);
    expect(registerDevice(a, 'A', 3)).toEqual([]);
    expect(a.devices.map((d) => d.id)).toEqual(['A', 'B']);
    expect(registerDevice(a, 'C', 4)).toEqual(['B']);
    expect(a.devices.map((d) => d.id)).toEqual(['C', 'A']);
    expect(deviceAllowed(a, 'B')).toBe(false);
    expect(deviceAllowed(a, null)).toBe(false);
    expect(deviceAllowed(newAccount('y', 'e', 0), null)).toBe(true); // legacy: no list
  });
});

describe('two-device limit (routes)', () => {
  it('a third device bumps the oldest: 401 device_removed on refresh and on the gated topo route', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A); t.advance(HOUR);
    const b = await signIn(t, D.B); t.advance(HOUR);
    expect((await refresh(t, a.token, D.A)).status).toBe(200);
    const c = await signIn(t, D.C);
    expect((await record(t)).devices.map((d) => d.id)).toEqual([D.C, D.B]);
    for (const r of [await refresh(t, a.token, D.A), await topo(t, a.token, D.A)]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'device_removed' });
    }
    expect((await topo(t, b.token, D.B)).status).toBe(200);
    expect((await topo(t, c.token, D.C)).status).toBe(200);
    // other authenticated routes refuse the removed device too
    const co = await call(t.env, req('POST', '/checkout', { token: a.token, headers: dh(D.A) }));
    expect(co.status).toBe(401);
    // a token copied to an unlisted device id, or sent without the header, is refused the same way
    expect((await (await topo(t, c.token, D.A)).json()).error).toBe('device_removed');
    expect((await (await refresh(t, c.token, null)).json()).error).toBe('device_removed');
    // a bad token is still the plain sign-in error
    expect((await (await refresh(t, 'v1.x.y', D.C)).json()).error).toBe('signin');
  });

  it('signing in again on a listed device does not take a slot', async () => {
    const t = makeEnv();
    await signIn(t, D.A); t.advance(HOUR);
    const b = await signIn(t, D.B); t.advance(HOUR);
    const a2 = await signIn(t, D.A, { intent: 'signin' }); t.advance(HOUR);
    await signIn(t, D.A, { intent: 'signin' });
    const rec = await record(t);
    expect(rec.devices.map((d) => d.id)).toEqual([D.A, D.B]);
    expect((await refresh(t, b.token, D.B)).status).toBe(200);
    expect((await refresh(t, a2.token, D.A)).status).toBe(200);
  });

  it('legacy records (no device list) work on refresh, gated routes and account routes, with or without the header', async () => {
    const t = makeEnv();
    const a = await signIn(t, null); // a pre-limit page: no header, no list created
    const rec = await record(t);
    expect(rec.devices).toBeUndefined();
    for (const dev of [null, D.A, D.B]) {
      expect((await refresh(t, a.token, dev)).status).toBe(200);
      expect((await topo(t, a.token, dev)).status).toBe(200);
    }
    // a record written before the field existed at all
    delete rec.devices; await putAccount(t.env, rec, t.now);
    expect((await topo(t, a.token, null)).status).toBe(200);
    // the next confirm with a header creates the list
    await signIn(t, D.C, { intent: 'signin' });
    expect((await record(t)).devices.map((d) => d.id)).toEqual([D.C]);
    expect((await (await refresh(t, a.token, null)).json()).error).toBe('device_removed');
  });

  it('trial and paid status carry to a new device with no second purchase', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A);
    expect(a.state).toBe('trial');
    const b = await signIn(t, D.B, { intent: 'trial' }); // new phone, even asking for a "trial" again
    expect(b.state).toBe('trial');
    expect(b.trial_started).toBe(false);
    expect(b.until).toBe(a.until);
    // pay (webhook), then sign in on a third device: paid there too, bumping A
    const id = await accountId(t.env, 'angler@example.com');
    const ev = F.checkoutCompleted(id);
    const raw = JSON.stringify(ev);
    const sig = await signStripePayload(raw, t.env.STRIPE_WEBHOOK_SECRET, Math.floor(t.now / 1000));
    expect((await call(t.env, req('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': sig } }))).status).toBe(200);
    const c = await signIn(t, D.C, { intent: 'signin' });
    expect(c.state).toBe('paid');
    expect((await (await refresh(t, b.token, D.B)).json()).state).toBe('paid');
    expect((await topo(t, c.token, D.C)).status).toBe(200);
  });

  it('CORS allows the device header', async () => {
    const t = makeEnv();
    const r = await call(t.env, req('OPTIONS', '/pass/refresh'));
    expect(r.headers.get('Access-Control-Allow-Headers')).toMatch(/X-B4U-Device/);
    expect(r.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
  });
});

describe('"Not you? Sign out other devices" link', () => {
  it('is in the magic-link email (html and text), in the URL fragment of the pass page', async () => {
    const t = makeEnv();
    const sent = await startEmail(t);
    expect(sent.text).toMatch(/Not you\? Sign out other devices/);
    expect(sent.html).toMatch(/Sign out other devices<\/a>/);
    expect(sent.text).toMatch(/https:\/\/b4u\.fish\/paid\/pass\.html#signout=[0-9a-f]{32}\.\d+\./);
  });

  it('works once from a listed device with a valid token (keeps that device), then a second use fails', async () => {
    const t = makeEnv();
    await signIn(t, D.A); t.advance(HOUR);
    const b = await signIn(t, D.B);
    const link = signoutFrom(b.sent);
    const r = await signout(t, link, { token: b.token, dev: D.B });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, kept_this_device: true });
    expect((await record(t)).devices.map((d) => d.id)).toEqual([D.B]);
    const again = await signout(t, link, { token: b.token, dev: D.B });
    expect(again.status).toBe(410);
    expect((await again.json()).error).toBe('link_used');
    expect((await refresh(t, b.token, D.B)).status).toBe(200);
  });

  it('from an unknown browser (no token / unlisted device) it signs out ALL devices', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A);
    const r = await signout(t, signoutFrom(a.sent), { dev: D.C });
    expect(await r.json()).toEqual({ ok: true, kept_this_device: false });
    expect((await record(t)).devices).toEqual([]);
    expect((await (await refresh(t, a.token, D.A)).json()).error).toBe('device_removed');
    // a listed device id without a token for the account is not trusted either
    const a2 = await signIn(t, D.A, { intent: 'signin' });
    await signout(t, signoutFrom(a2.sent), { dev: D.A });
    expect((await record(t)).devices).toEqual([]);
    // and signing in again works normally
    const a3 = await signIn(t, D.A, { intent: 'signin' });
    expect((await refresh(t, a3.token, D.A)).status).toBe(200);
  });

  it('opening the link (GET) does nothing; only the POST acts', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A);
    const link = signoutFrom(a.sent);
    expect((await call(t.env, req('GET', '/devices/signout?link=' + link))).status).toBe(404);
    expect((await refresh(t, a.token, D.A)).status).toBe(200);
  });

  it('expired link fails (24 hours)', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A);
    t.advance(24 * HOUR + 1000);
    const r = await signout(t, signoutFrom(a.sent), { token: a.token, dev: D.A });
    expect(r.status).toBe(410);
    expect((await r.json()).error).toBe('link_expired');
    expect((await record(t)).devices.map((d) => d.id)).toEqual([D.A]);
  });

  it('tampered signature, account id or expiry fails', async () => {
    const t = makeEnv();
    const a = await signIn(t, D.A);
    const link = signoutFrom(a.sent);
    const [id, exp, nonce, sig] = link.split('.');
    const flip = (s) => (s[0] === 'a' ? 'b' : 'a') + s.slice(1);
    for (const bad of [`${id}.${exp}.${nonce}.${flip(sig)}`, `${flip(id)}.${exp}.${nonce}.${sig}`,
      `${id}.${Number(exp) + 3600}.${nonce}.${sig}`, `${id}.${exp}.${flip(nonce)}.${sig}`, 'junk', '']) {
      const r = await signout(t, bad, { dev: D.C });
      expect(r.status).toBe(400);
      expect((await r.json()).error).toBe('bad_link');
    }
    expect((await record(t)).devices.map((d) => d.id)).toEqual([D.A]);
    expect((await signout(t, link, { token: a.token, dev: D.A })).status).toBe(200); // the real one still works
  });

  it('does not reveal whether the email has an account; rate limited', async () => {
    const t = makeEnv();
    const sent = await startEmail(t, 'nobody@example.com', 'signin'); // no account is created by /auth/start
    const r = await signout(t, signoutFrom(sent), { dev: D.A });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, kept_this_device: false });
    expect(await getAccount(t.env, await accountId(t.env, 'nobody@example.com'))).toBeNull();
    // 5 per hour per account
    const id = await accountId(t.env, 'nobody@example.com');
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await signout(t, await signoutLink(t.env, 'https://b4u.fish', id, t.now).then((l) => l.split('#signout=')[1]), {})).status);
    expect(codes.slice(0, 4)).toEqual([200, 200, 200, 200]);
    expect(codes.at(-1)).toBe(429);
  });
});
