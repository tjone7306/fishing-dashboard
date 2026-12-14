// Cross-platform pass (src/cross/pass.js, docs/CROSS-PLATFORM-PASS.md): one subscription for web + app, the app
// as one of the 2 devices (list / remove from both sides), App Store refunds and expiry. Apple is faked.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker, { runReminders } from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { passEntitlement, entitlementView, appEntitlement, deviceHandle } from '../src/cross/pass.js';
import { verifyToken } from '../src/token.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { FakeApple, fakeChain, txPayload, signTransaction } from './app-fakes.js';
import { resetAppleKeyCache } from '../src/app/siwa.js';

const call = (env, r) => worker.fetch(r, env);
const J = async (r) => ({ status: r.status, ...(await r.json()) });
let devN = 0;
const newDev = (p = 'devX') => p + String(++devN).padStart(20, 'C');
const DAY = 864e5;

async function crossEnv({ cross = 'on', app = 'on' } = {}) {
  const t = makeEnv();
  t.apple = await FakeApple.create();
  t.respond(t.apple.responder());
  resetAppleKeyCache();
  withChat(t.env);
  t.env.SOCIAL_APP_ACCOUNTS = app;
  if (cross !== undefined) t.env.CROSS_PLATFORM_PASS = cross;
  t.chain = await fakeChain(t.now);
  t.env.__appleRootsDer = [t.chain.root];
  return t;
}
const appReq = (method, path, { token, dev, body } = {}) => {
  const headers = { 'CF-Connecting-IP': '203.0.113.9' };
  if (dev) headers[DEVICE_HEADER] = dev;
  return req(method, path, { body: method === 'POST' ? (body === undefined ? {} : body) : undefined, token, headers });
};
const appCall = async (t, method, path, o) => J(await call(t.env, appReq(method, path, o)));
const webCall = async (t, method, path, { token, dev, body } = {}) =>
  J(await call(t.env, req(method, path, { token, body: method === 'POST' ? (body === undefined ? {} : body) : undefined, headers: dev ? { [DEVICE_HEADER]: dev } : {} })));

function lastEmail(t) {
  const c = t.calls.filter((x) => x.url.includes('resend')).at(-1);
  return c ? JSON.parse(c.init.body) : null;
}
/** App install signs in with the email code. */
async function appIn(t, email, dev = newDev('devAPP')) {
  await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email } });
  const code = /code: (\d{6})/.exec(lastEmail(t).text)[1];
  const v = await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email, code } });
  expect(v.status).toBe(200);
  return { token: v.token, dev };
}
/** Browser signs in with a magic link (trial intent). */
async function webIn(t, email, dev = newDev('devWEB')) {
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(lastEmail(t).text)[1];
  const r = await J(await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } })));
  expect(r.status).toBe(200);
  return { token: r.token, dev, confirm: r };
}
const acctOf = async (t, email) => getAccount(t.env, await accountId(t.env, email));
async function setAcct(t, email, fields) {
  const a = await acctOf(t, email);
  Object.assign(a, fields);
  await putAccount(t.env, a, t.now);
  return a;
}
async function linkTx(t, s, over = {}) {
  const jws = await signTransaction(t.chain, txPayload(t.now, over));
  return { jws, r: await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } }) };
}
const relink = (t, s, jws) => appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } });

// ---------------------------------------------------------------------------------------------
describe('flag off (default): byte-for-byte today', () => {
  it('wrangler.toml ships CROSS_PLATFORM_PASS = "off"', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(/^CROSS_PLATFORM_PASS = "off"$/m.test(toml)).toBe(true);
  });

  for (const flag of [undefined, 'off', 'true', 'ON']) {
    it(`CROSS_PLATFORM_PASS=${flag}: new routes answer like unknown routes, web pass ignores the App Store`, async () => {
      const t = await crossEnv({ cross: flag });
      if (flag === undefined) delete t.env.CROSS_PLATFORM_PASS;
      const s = await appIn(t, 'off@example.com');
      const w = await webIn(t, 'off@example.com');
      // signed-in app requests to the new paths: the same 404 an unknown /app/ path gives today
      for (const [m, p] of [['GET', '/app/entitlement'], ['GET', '/app/devices'], ['POST', '/app/devices/remove'], ['GET', '/app/nope']]) {
        expect(await appCall(t, m, p, { token: s.token, dev: s.dev }), p).toEqual({ status: 404, error: 'not_found' });
      }
      // signed-out: 401 signin, as for every signed-in /app/ path today
      expect(await appCall(t, 'GET', '/app/entitlement', { dev: s.dev })).toEqual({ status: 401, error: 'signin' });
      for (const [m, p] of [['GET', '/devices'], ['POST', '/devices/remove'], ['GET', '/devices/remove'], ['GET', '/nope']]) {
        expect(await webCall(t, m, p, { token: w.token, dev: w.dev }), p).toEqual({ status: 404, error: 'not_found' });
      }
      // an App Store link gives today's grace and answer shape, and does NOT unlock the web pass
      const { r } = await linkTx(t, s);
      expect(r.status).toBe(200);
      expect(r.entitlement).toBeUndefined();
      const a = await acctOf(t, 'off@example.com');
      expect(a.app_paid_until).toBe(t.now + 364 * DAY + 7 * DAY);
      t.advance(8 * DAY); // past the web trial
      const ref = await webCall(t, 'POST', '/pass/refresh', { token: (await webIn(t, 'off@example.com', w.dev)).token, dev: w.dev });
      expect(ref.state).toBe('free');
      expect(ref.source).toBeUndefined();
      expect(Object.keys(ref).sort()).toEqual(['profile', 'state', 'status', 'token', 'until']);
      expect((await call(t.env, req('GET', '/topo/manifest.json', { token: ref.token, headers: { [DEVICE_HEADER]: w.dev } }))).status).toBe(402);
      // revoked / expired transactions: today's errors, record untouched
      const before = JSON.stringify(await acctOf(t, 'off@example.com'));
      const rv = (await linkTx(t, s, { revocationDate: t.now - 1000, revocationReason: 0 })).r;
      expect(rv).toEqual({ status: 402, error: 'subscription_revoked' });
      const ex = (await linkTx(t, s, { expiresDate: t.now - 1000 })).r;
      expect(ex).toEqual({ status: 402, error: 'subscription_expired' });
      const after = await acctOf(t, 'off@example.com');
      expect(JSON.stringify(after)).toBe(before);
    });
  }

  it('passEntitlement is store.entitlement when off (same object shape, no source)', async () => {
    const acct = { id: 'x', paid_until: null, trial_end: 5000, app_paid_until: 99999, app_store: { original_transaction_id: '1', expires: 99999 } };
    expect(passEntitlement({}, acct, 1000)).toEqual({ state: 'trial', until: 5000 });
    expect(passEntitlement({ CROSS_PLATFORM_PASS: 'off' }, acct, 1000)).toEqual({ state: 'trial', until: 5000 });
    expect(passEntitlement({ CROSS_PLATFORM_PASS: 'on' }, acct, 1000)).toEqual({ state: 'paid', until: 99999, source: 'app' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('entitlement (flag on)', () => {
  it('App Store subscriber can use the website: token st=paid, 3D opens, source app', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'apponly@example.com');
    const { r } = await linkTx(t, s);
    expect(r.status).toBe(200);
    expect(r.expires_at).toBe(t.now + 364 * DAY);
    expect(r.entitlement).toMatchObject({ active: true, source: 'app', paid_until: t.now + 364 * DAY, app: { active: true, linked: true, revoked: false } });
    expect((await acctOf(t, 'apponly@example.com')).app_paid_until).toBe(t.now + 364 * DAY); // no grace
    const w = await webIn(t, 'apponly@example.com');
    expect(w.confirm).toMatchObject({ state: 'paid', source: 'app', until: t.now + 364 * DAY });
    const p = await verifyToken('test-hmac-secret-not-real', w.token, Math.floor(t.now / 1000));
    expect(p.st).toBe('paid');
    expect((await call(t.env, req('GET', '/topo/manifest.json', { token: w.token, headers: { [DEVICE_HEADER]: w.dev } }))).status).toBe(200);
    // the web buy button refuses to bill twice
    expect(await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev })).toEqual({ status: 409, error: 'already_paid', source: 'app' });
    // the app sees the same
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({
      status: 200, active: true, source: 'app', web: { active: false, state: 'trial' }, trial: { active: true }, devices: { max: 2, used: 2 },
    });
  });

  it('web subscriber unlocks the app: /app/entitlement active, source web; both when both', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'webonly@example.com');
    await setAcct(t, 'webonly@example.com', { paid_until: t.now + 300 * DAY, subscription_id: 'sub_1', customer_id: 'cus_1' });
    const s = await appIn(t, 'webonly@example.com');
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({
      status: 200, active: true, source: 'web', paid_until: t.now + 300 * DAY, web: { active: true, state: 'paid', until: t.now + 300 * DAY }, app: { active: false, linked: false },
    });
    await linkTx(t, s);
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({ active: true, source: 'both', paid_until: t.now + 364 * DAY });
    // web checkout: already paid (Stripe), unchanged answer
    expect(await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev })).toEqual({ status: 409, error: 'already_paid' });
  });

  it('nothing paid: inactive, source none; a web trial does not unlock the app', async () => {
    const t = await crossEnv();
    await webIn(t, 'trial@example.com');
    const s = await appIn(t, 'trial@example.com');
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({
      status: 200, active: false, paid_until: null, source: 'none', trial: { active: true }, web: { state: 'trial' },
    });
  });

  it('the app side ends on the verified expiresDate (no grace); older grace records are clamped', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'exp@example.com');
    await linkTx(t, s, { expiresDate: t.now + 2 * DAY });
    t.advance(2 * DAY + 1);
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({ active: false, source: 'none', app: { active: false, linked: true } });
    // a record written while the flag was off (7-day grace) still ends on Apple's expiry
    const a = await setAcct(t, 'exp@example.com', { app_paid_until: t.now + 5 * DAY, app_store: { ...(await acctOf(t, 'exp@example.com')).app_store, expires: t.now - 1 } });
    expect(appEntitlement(a, t.now).active).toBe(false);
    expect(passEntitlement({ CROSS_PLATFORM_PASS: 'on' }, a, t.now).state).not.toBe('paid');
  });

  it('a Stripe refund (revoked) does not cancel a separate App Store subscription', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'rv@example.com');
    await linkTx(t, s);
    await setAcct(t, 'rv@example.com', { revoked: true, paid_until: null });
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).toMatchObject({ active: true, source: 'app', web: { state: 'free' } });
  });

  it('trial reminders skip an account whose App Store subscription is active', async () => {
    const t = await crossEnv();
    await webIn(t, 'rem@example.com');
    const s = await appIn(t, 'rem@example.com');
    await linkTx(t, s);
    const sentBefore = t.calls.filter((c) => c.url.includes('resend')).length;
    t.advance(6 * DAY);
    const out = await runReminders(t.env);
    expect(out.sent).toEqual([]);
    expect(t.calls.filter((c) => c.url.includes('resend')).length).toBe(sentBefore);
    // control: without the flag the same account gets the reminder (today's behaviour)
    const t2 = await crossEnv({ cross: 'off' });
    await webIn(t2, 'rem@example.com');
    const s2 = await appIn(t2, 'rem@example.com');
    await linkTx(t2, s2);
    t2.advance(6 * DAY);
    expect((await runReminders(t2.env)).sent).toHaveLength(1);
  });

  it('entitlementView shape is stable (contract for X2)', () => {
    const v = entitlementView({ CROSS_PLATFORM_PASS: 'on' }, { id: 'x', devices: [{ id: 'a', at: 1 }] }, 1000);
    expect(Object.keys(v).sort()).toEqual(['active', 'app', 'checked_at', 'devices', 'paid_until', 'source', 'trial', 'web']);
    expect(Object.keys(v.app).sort()).toEqual(['active', 'environment', 'linked', 'revoked', 'until']);
    expect(Object.keys(v.web).sort()).toEqual(['active', 'cancel_at_period_end', 'state', 'until']);
    expect(v).toMatchObject({ active: false, source: 'none', devices: { max: 2, used: 1 }, checked_at: 1000 });
  });
});

// ---------------------------------------------------------------------------------------------
describe('device limit: the app is one of the 2 devices (flag on)', () => {
  it('web + app = 2: both listed (newest first), app labelled "iPhone app", handles opaque', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'dl@example.com');
    t.advance(1000);
    const s = await appIn(t, 'dl@example.com');
    const fromWeb = await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev });
    expect(fromWeb.status).toBe(200);
    expect(fromWeb.max).toBe(2);
    expect(fromWeb.source).toBe('none'); // web only: the pass page's status line
    expect((await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev })).source).toBeUndefined();
    expect(fromWeb.devices.map((d) => [d.kind, d.label, d.this_device])).toEqual([['app', 'iPhone app', false], ['web', 'Web browser', true]]);
    expect(fromWeb.devices[0].handle).toBe(await deviceHandle(t.env, s.dev));
    expect(JSON.stringify(fromWeb)).not.toContain(s.dev);
    expect(JSON.stringify(fromWeb)).not.toContain(w.dev);
    expect(fromWeb.devices[0].handle).toMatch(/^[0-9a-f]{22}$/);
    // aliases the iOS client decodes: id = handle, last_seen = last_sign_in, current = this_device
    for (const d of fromWeb.devices) expect([d.id, d.last_seen, d.current]).toEqual([d.handle, d.last_sign_in, d.this_device]);
    const fromApp = await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev });
    expect(fromApp.devices.map((d) => [d.kind, d.this_device])).toEqual([['app', true], ['web', false]]);
    expect(Object.keys(fromApp.devices[0]).sort()).toEqual(['current', 'handle', 'id', 'kind', 'label', 'last_seen', 'last_sign_in', 'this_device']);
  });

  it('third sign-in bumps the oldest: browser #1, app, then browser #2 bumps browser #1', async () => {
    const t = await crossEnv();
    const w1 = await webIn(t, 'mix@example.com');
    t.advance(1000);
    const s = await appIn(t, 'mix@example.com');
    t.advance(1000);
    const w2 = await webIn(t, 'mix@example.com');
    expect((await webCall(t, 'GET', '/devices', { token: w1.token, dev: w1.dev })).error).toBe('device_removed');
    expect((await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev })).status).toBe(200);
    expect((await webCall(t, 'GET', '/devices', { token: w2.token, dev: w2.dev })).devices.map((d) => d.kind)).toEqual(['web', 'app']);
  });

  it('third sign-in bumps the oldest: app, web, then app #2 bumps app #1 (401 device_removed)', async () => {
    const t = await crossEnv();
    const s1 = await appIn(t, 'mix2@example.com');
    t.advance(1000);
    const w = await webIn(t, 'mix2@example.com');
    t.advance(1000);
    const s2 = await appIn(t, 'mix2@example.com');
    expect(await appCall(t, 'GET', '/app/entitlement', { token: s1.token, dev: s1.dev })).toEqual({ status: 401, error: 'device_removed' });
    expect((await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev })).devices.map((d) => d.kind)).toEqual(['app', 'web']);
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s2.token, dev: s2.dev })).status).toBe(200);
  });

  it('third sign-in bumps the oldest: two browsers, then the app bumps browser #1', async () => {
    const t = await crossEnv();
    const w1 = await webIn(t, 'mix3@example.com');
    t.advance(1000);
    const w2 = await webIn(t, 'mix3@example.com');
    t.advance(1000);
    const s = await appIn(t, 'mix3@example.com');
    expect((await webCall(t, 'POST', '/pass/refresh', { token: w1.token, dev: w1.dev })).error).toBe('device_removed');
    expect((await webCall(t, 'POST', '/pass/refresh', { token: w2.token, dev: w2.dev })).status).toBe(200);
    expect((await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev })).devices.length).toBe(2);
  });

  it('pass page removes the app install: the app gets 401 device_removed everywhere', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'rmapp@example.com');
    const s = await appIn(t, 'rmapp@example.com');
    const list = await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev });
    const appHandle = list.devices.find((d) => d.kind === 'app').handle;
    const r = await webCall(t, 'POST', '/devices/remove', { token: w.token, dev: w.dev, body: { handle: appHandle } });
    expect(r).toMatchObject({ status: 200, ok: true, max: 2 });
    expect(r.devices.map((d) => d.kind)).toEqual(['web']);
    for (const [m, p] of [['GET', '/app/entitlement'], ['GET', '/app/me'], ['POST', '/app/session/refresh'], ['GET', '/app/devices']]) {
      expect(await appCall(t, m, p, { token: s.token, dev: s.dev }), p).toEqual({ status: 401, error: 'device_removed' });
    }
    // web still fine; the account now has one free slot (a new sign-in bumps no one)
    expect((await webCall(t, 'POST', '/pass/refresh', { token: w.token, dev: w.dev })).status).toBe(200);
    const s2 = await appIn(t, 'rmapp@example.com');
    expect((await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev })).devices.length).toBe(2);
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s2.token, dev: s2.dev })).status).toBe(200);
  });

  it('the app removes a web browser: the browser gets 401 device_removed', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'rmweb@example.com');
    const s = await appIn(t, 'rmweb@example.com');
    const list = await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev });
    const webHandle = list.devices.find((d) => d.kind === 'web').handle;
    const r = await appCall(t, 'POST', '/app/devices/remove', { token: s.token, dev: s.dev, body: { handle: webHandle } });
    expect(r.status).toBe(200);
    expect(r.devices.map((d) => [d.kind, d.this_device])).toEqual([['app', true]]);
    for (const p of ['/pass/refresh', '/checkout', '/claim']) expect((await webCall(t, 'POST', p, { token: w.token, dev: w.dev })).error, p).toBe('device_removed');
    expect((await call(t.env, req('GET', '/topo/manifest.json', { token: w.token, headers: { [DEVICE_HEADER]: w.dev } }))).status).toBe(401);
    // the app itself is untouched
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).status).toBe(200);
  });

  it('remove accepts {device_id} as an alias of {handle} (iOS client)', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'alias@example.com');
    const s = await appIn(t, 'alias@example.com');
    const list = await appCall(t, 'GET', '/app/devices', { token: s.token, dev: s.dev });
    const web = list.devices.find((d) => !d.current);
    expect((await appCall(t, 'POST', '/app/devices/remove', { token: s.token, dev: s.dev, body: { device_id: web.id } })).status).toBe(200);
    expect((await webCall(t, 'POST', '/pass/refresh', { token: w.token, dev: w.dev })).error).toBe('device_removed');
    expect(await appCall(t, 'POST', '/app/devices/remove', { token: s.token, dev: s.dev, body: { device_id: 'nope' } })).toEqual({ status: 400, error: 'bad_handle' });
  });

  it('a second app install removes the first; a browser removes another browser', async () => {
    const t = await crossEnv();
    const s1 = await appIn(t, 'rm2@example.com');
    const s2 = await appIn(t, 'rm2@example.com');
    const h1 = await deviceHandle(t.env, s1.dev);
    expect((await appCall(t, 'POST', '/app/devices/remove', { token: s2.token, dev: s2.dev, body: { handle: h1 } })).status).toBe(200);
    expect((await appCall(t, 'GET', '/app/me', { token: s1.token, dev: s1.dev })).error).toBe('device_removed');
    const t2 = await crossEnv();
    const a = await webIn(t2, 'rm3@example.com');
    const b = await webIn(t2, 'rm3@example.com');
    expect((await webCall(t2, 'POST', '/devices/remove', { token: b.token, dev: b.dev, body: { handle: await deviceHandle(t2.env, a.dev) } })).status).toBe(200);
    expect((await webCall(t2, 'POST', '/pass/refresh', { token: a.token, dev: a.dev })).error).toBe('device_removed');
  });

  it('bad input: own device, unknown handle, malformed handle, wrong method, signed out', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'bad@example.com');
    const s = await appIn(t, 'bad@example.com');
    expect(await webCall(t, 'POST', '/devices/remove', { token: w.token, dev: w.dev, body: { handle: await deviceHandle(t.env, w.dev) } })).toEqual({ status: 400, error: 'this_device' });
    expect(await appCall(t, 'POST', '/app/devices/remove', { token: s.token, dev: s.dev, body: { handle: await deviceHandle(t.env, s.dev) } })).toEqual({ status: 400, error: 'this_device' });
    expect(await webCall(t, 'POST', '/devices/remove', { token: w.token, dev: w.dev, body: { handle: 'a'.repeat(22) } })).toEqual({ status: 404, error: 'unknown_device' });
    for (const handle of [undefined, '', 'xyz', s.dev, 42, 'G'.repeat(22)]) {
      expect(await webCall(t, 'POST', '/devices/remove', { token: w.token, dev: w.dev, body: { handle } }), String(handle)).toEqual({ status: 400, error: 'bad_handle' });
    }
    expect(await webCall(t, 'POST', '/devices', { token: w.token, dev: w.dev })).toEqual({ status: 404, error: 'not_found' });
    expect(await webCall(t, 'GET', '/devices/remove', { token: w.token, dev: w.dev })).toEqual({ status: 404, error: 'not_found' });
    expect(await webCall(t, 'GET', '/devices', { dev: w.dev })).toEqual({ status: 401, error: 'signin' });
    expect(await appCall(t, 'GET', '/app/devices', { dev: s.dev })).toEqual({ status: 401, error: 'signin' });
    // an app token is not a web token on /devices, and a web token is not an app session
    expect((await webCall(t, 'GET', '/devices', { token: s.token, dev: s.dev })).status).toBe(401);
    expect(await appCall(t, 'GET', '/app/devices', { token: w.token, dev: w.dev })).toEqual({ status: 401, error: 'signin' });
    // nothing changed
    expect((await acctOf(t, 'bad@example.com')).devices.length).toBe(2);
  });

  it('web works with CROSS on but SOCIAL_APP_ACCOUNTS off; /app/* stays 404', async () => {
    const t = await crossEnv({ app: 'off' });
    const w = await webIn(t, 'webcross@example.com');
    expect((await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev })).devices).toHaveLength(1);
    expect(await appCall(t, 'GET', '/app/entitlement', { dev: newDev() })).toEqual({ status: 404, error: 'not_found' });
  });

  it('legacy record without a device list: empty list, nothing to remove', async () => {
    const t = await crossEnv();
    const w = await webIn(t, 'legacy@example.com');
    await setAcct(t, 'legacy@example.com', { devices: undefined });
    expect(await webCall(t, 'GET', '/devices', { token: w.token, dev: w.dev })).toEqual({ status: 200, max: 2, devices: [], source: 'none' });
    expect((await webCall(t, 'POST', '/devices/remove', { token: w.token, dev: w.dev, body: { handle: 'b'.repeat(22) } })).error).toBe('unknown_device');
  });
});

// ---------------------------------------------------------------------------------------------
describe('App Store refunds, revocations and expiry (flag on)', () => {
  it('a refunded (revoked) transaction clears the membership at once, also on the web', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'refund@example.com');
    const { jws } = await linkTx(t, s);
    const w = await webIn(t, 'refund@example.com');
    expect(w.confirm.source).toBe('app');
    const { r } = await linkTx(t, s, { revocationDate: t.now - 5000, revocationReason: 1 });
    expect(r).toMatchObject({ status: 402, error: 'subscription_revoked', entitlement: { active: false, app: { revoked: true, linked: true, active: false } } });
    const a = await acctOf(t, 'refund@example.com');
    expect(a.app_paid_until).toBeNull();
    expect(a.app_store.revoked).toEqual({ at: t.now - 5000, reason: 1, transaction_id: '2000000123456789' });
    expect(a.app_store.revoked_tx).toEqual(['2000000123456789']);
    // the web pass follows at once (KV re-check on every gated request)
    expect((await call(t.env, req('GET', '/topo/manifest.json', { token: w.token, headers: { [DEVICE_HEADER]: w.dev } }))).status).toBe(200); // still in web trial
    t.advance(8 * DAY);
    const ref = await webCall(t, 'POST', '/pass/refresh', { token: (await webIn(t, 'refund@example.com', w.dev)).token, dev: w.dev });
    expect(ref).toMatchObject({ state: 'free', source: 'none' });
    // the copy of the same transaction signed BEFORE the refund can't restore it
    expect(await relink(t, s, jws)).toMatchObject({ status: 402, error: 'subscription_revoked' });
    expect((await acctOf(t, 'refund@example.com')).app_paid_until).toBeNull();
    // the app's chat membership (app_paid_until) ends too
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).active).toBe(false);
  });

  it('after a refund, a NEW purchase (new transaction, same subscription) relinks', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'resub@example.com');
    await linkTx(t, s);
    await linkTx(t, s, { revocationDate: t.now - 1 });
    t.advance(DAY);
    const { r } = await linkTx(t, s, { transactionId: '2000000123456999', expiresDate: t.now + 365 * DAY, signedDate: t.now - 1000 });
    expect(r).toMatchObject({ status: 200, expires_at: t.now + 365 * DAY, entitlement: { active: true, source: 'app', app: { revoked: false } } });
    const a = await acctOf(t, 'resub@example.com');
    expect(a.app_paid_until).toBe(t.now + 365 * DAY);
    expect(a.app_store.revoked).toBeUndefined();
    expect(a.app_store.revoked_tx).toEqual(['2000000123456789']);
  });

  it('a refund of an older, already-ended period does not cancel the current paid renewal', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'oldref@example.com');
    await linkTx(t, s, { transactionId: '3000', expiresDate: t.now + 300 * DAY });
    const { r } = await linkTx(t, s, { transactionId: '2000', expiresDate: t.now - 65 * DAY, revocationDate: t.now - 1 });
    expect(r).toMatchObject({ status: 402, error: 'subscription_revoked', entitlement: { active: true } });
    const a = await acctOf(t, 'oldref@example.com');
    expect(a.app_paid_until).toBe(t.now + 300 * DAY);
    expect(a.app_store.revoked).toBeUndefined();
  });

  it('expired: 402 subscription_expired, nothing extended, link kept for a later renewal', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'lapse@example.com');
    await linkTx(t, s, { expiresDate: t.now + 10 * DAY });
    const before = await acctOf(t, 'lapse@example.com');
    const { r } = await linkTx(t, s, { expiresDate: t.now - 1 });
    expect(r).toMatchObject({ status: 402, error: 'subscription_expired', entitlement: { active: true } });
    expect(JSON.stringify(await acctOf(t, 'lapse@example.com'))).toBe(JSON.stringify(before));
    t.advance(11 * DAY);
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).active).toBe(false);
    const { r: renew } = await linkTx(t, s, { transactionId: '2000000123457000', expiresDate: t.now + 365 * DAY });
    expect(renew.entitlement.active).toBe(true);
  });

  it('app_paid_until never extends beyond the verified expiresDate; idempotent per originalTransactionId', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'idem@example.com');
    const { jws, r } = await linkTx(t, s, { expiresDate: t.now + 30 * DAY });
    const a1 = await acctOf(t, 'idem@example.com');
    expect(a1.app_paid_until).toBe(t.now + 30 * DAY);
    const r2 = await relink(t, s, jws);
    expect(r2.expires_at).toBe(r.expires_at);
    expect(r2.entitlement.paid_until).toBe(t.now + 30 * DAY);
    const a2 = await acctOf(t, 'idem@example.com');
    expect(a2.app_store.original_transaction_id).toBe(a1.app_store.original_transaction_id);
    expect(a2.app_paid_until).toBe(a1.app_paid_until);
    // an older transaction never shortens it
    await linkTx(t, s, { transactionId: '11', expiresDate: t.now + 5 * DAY });
    expect((await acctOf(t, 'idem@example.com')).app_paid_until).toBe(t.now + 30 * DAY);
  });

  it('one originalTransactionId cannot be linked to two accounts (409); a revoked copy cannot clear the owner', async () => {
    const t = await crossEnv();
    const a = await appIn(t, 'owner@example.com');
    await linkTx(t, a);
    const b = await appIn(t, 'other@example.com');
    expect((await linkTx(t, b)).r).toEqual({ status: 409, error: 'linked_to_other_account' });
    const { r } = await linkTx(t, b, { revocationDate: t.now - 1 });
    expect(r).toMatchObject({ status: 402, error: 'subscription_revoked' });
    expect((await acctOf(t, 'owner@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    expect((await acctOf(t, 'other@example.com')).app_store).toBeUndefined();
  });

  it('a revoked transaction for an unlinked account changes nothing', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'nolink@example.com');
    const before = JSON.stringify(await acctOf(t, 'nolink@example.com'));
    expect((await linkTx(t, s, { revocationDate: t.now - 1 })).r.error).toBe('subscription_revoked');
    expect(JSON.stringify(await acctOf(t, 'nolink@example.com'))).toBe(before);
  });

  it('signature checks still apply in lenient mode (forged revoked/expired JWS refused)', async () => {
    const t = await crossEnv();
    const s = await appIn(t, 'forge@example.com');
    await linkTx(t, s);
    const other = await fakeChain(t.now); // not the trusted root
    const jws = await signTransaction(other, txPayload(t.now, { revocationDate: t.now - 1 }));
    expect(await relink(t, s, jws)).toEqual({ status: 400, error: 'bad_signature' });
    expect((await acctOf(t, 'forge@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    const badExp = await signTransaction(t.chain, txPayload(t.now, { expiresDate: 'soon' }));
    expect(await relink(t, s, badExp)).toEqual({ status: 400, error: 'bad_transaction' });
  });
});

// ---------------------------------------------------------------------------------------------
describe('App Store Server Notifications v2 stub (APP_STORE_NOTIFICATIONS, off)', () => {
  let n = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  async function notify(t, type, txOver = {}, { id = uuid(), chain = t.chain, bundleId = 'com.tim.lakeglance' } = {}) {
    const signedTransactionInfo = await signTransaction(t.chain, txPayload(t.now, txOver));
    const signedPayload = await signTransaction(chain, { notificationType: type, notificationUUID: id, signedDate: t.now - 1000, data: { bundleId, environment: 'Production', signedTransactionInfo } });
    return { id, r: await J(await call(t.env, req('POST', '/app-store/notifications', { body: { signedPayload } }))) };
  }
  async function linked(t, email) {
    const s = await appIn(t, email);
    await linkTx(t, s);
    return s;
  }

  it('off by default (and with only one of the two flags): 404 like any unknown route', async () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(/^APP_STORE_NOTIFICATIONS = "off"/m.test(toml)).toBe(true);
    for (const [cross, asn] of [['off', 'off'], ['on', 'off'], ['off', 'on'], ['on', undefined]]) {
      const t = await crossEnv({ cross });
      if (asn) t.env.APP_STORE_NOTIFICATIONS = asn;
      expect((await notify(t, 'REFUND')).r).toEqual({ status: 404, error: 'not_found' });
    }
  });

  it('REFUND ends the linked membership; replay of the same notification is a no-op', async () => {
    const t = await crossEnv();
    t.env.APP_STORE_NOTIFICATIONS = 'on';
    const s = await linked(t, 'asn@example.com');
    const { id, r } = await notify(t, 'REFUND', { revocationDate: t.now - 10, revocationReason: 0 });
    expect(r).toEqual({ status: 200, ok: true, result: 'applied' });
    const a = await acctOf(t, 'asn@example.com');
    expect(a.app_paid_until).toBeNull();
    expect(a.app_store.revoked).toMatchObject({ reason: 0, transaction_id: '2000000123456789' });
    expect((await appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev })).active).toBe(false);
    expect((await notify(t, 'REFUND', { revocationDate: t.now - 10 }, { id })).r).toEqual({ status: 200, ok: true, duplicate: true });
  });

  it('REFUND_REVERSED restores; DID_RENEW extends to the new verified expiry', async () => {
    const t = await crossEnv();
    t.env.APP_STORE_NOTIFICATIONS = 'on';
    await linked(t, 'asn2@example.com');
    await notify(t, 'REVOKE', { revocationDate: t.now - 10 });
    expect((await acctOf(t, 'asn2@example.com')).app_paid_until).toBeNull();
    expect((await notify(t, 'REFUND_REVERSED')).r.result).toBe('applied');
    expect((await acctOf(t, 'asn2@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    expect((await acctOf(t, 'asn2@example.com')).app_store.revoked_tx).toEqual([]);
    const { r } = await notify(t, 'DID_RENEW', { transactionId: '2000000123459999', expiresDate: t.now + 729 * DAY });
    expect(r.result).toBe('applied');
    expect((await acctOf(t, 'asn2@example.com')).app_paid_until).toBe(t.now + 729 * DAY);
    // an older renewal never shortens it
    expect((await notify(t, 'DID_RENEW', { transactionId: '5', expiresDate: t.now + 30 * DAY })).r.result).toBe('no_change');
  });

  it('ignored: other types, other apps, unlinked subscriptions; bad signatures and bodies are 400', async () => {
    const t = await crossEnv();
    t.env.APP_STORE_NOTIFICATIONS = 'on';
    expect((await notify(t, 'REFUND', { revocationDate: t.now })).r.result).toBe('not_linked');
    await linked(t, 'asn3@example.com');
    expect((await notify(t, 'EXPIRED')).r.result).toBe('ignored_type');
    expect((await notify(t, 'TEST')).r.result).toBe('ignored_type');
    expect((await notify(t, 'REFUND', {}, { bundleId: 'com.other.app' })).r.result).toBe('ignored_other_app');
    expect((await notify(t, 'REFUND', {}, { chain: await fakeChain(t.now) })).r).toEqual({ status: 400, error: 'bad_signature' });
    expect((await notify(t, 'REFUND', {}, { id: 'not-a-uuid' })).r).toEqual({ status: 400, error: 'bad_notification' });
    expect(await J(await call(t.env, req('POST', '/app-store/notifications', { body: {} })))).toEqual({ status: 400, error: 'bad_notification' });
    expect((await acctOf(t, 'asn3@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
  });
});
