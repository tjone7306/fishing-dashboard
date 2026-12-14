// Shared helpers for the cross-platform pass tests (cross-decisions.test.js). Apple, Stripe and email are faked.
import { expect } from 'vitest';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { FakeApple, fakeChain, txPayload, signTransaction } from './app-fakes.js';
import { resetAppleKeyCache } from '../src/app/siwa.js';

export const DAY = 864e5;
export const call = (env, r) => worker.fetch(r, env);
export const J = async (r) => ({ status: r.status, ...(await r.json()) });
let devN = 0;
export const newDev = (p = 'devD') => p + String(++devN).padStart(20, 'D');

export async function crossEnv(opts = {}) {
  const cross = 'cross' in opts ? opts.cross : 'on';
  const t = makeEnv();
  t.apple = await FakeApple.create();
  t.respond(t.apple.responder());
  t.respond((u) => (u.endsWith('/checkout/sessions') ? Response.json({ id: 'cs_test_x1X1x1X1x1', url: 'https://checkout.stripe.com/c/pay/cs_test_x1X1x1X1x1' }) : null));
  resetAppleKeyCache();
  withChat(t.env);
  t.env.SOCIAL_APP_ACCOUNTS = 'on';
  if (cross === undefined) delete t.env.CROSS_PLATFORM_PASS; else t.env.CROSS_PLATFORM_PASS = cross;
  t.chain = await fakeChain(t.now);
  t.env.__appleRootsDer = [t.chain.root];
  return t;
}

const headersFor = (dev, extra = {}) => ({ 'CF-Connecting-IP': '203.0.113.9', ...(dev ? { [DEVICE_HEADER]: dev } : {}), ...extra });
export const appCall = async (t, method, path, { token, dev, body } = {}) =>
  J(await call(t.env, req(method, path, { body: method === 'POST' ? (body === undefined ? {} : body) : undefined, token, headers: headersFor(dev) })));
export const webCall = async (t, method, path, { token, dev, body } = {}) =>
  J(await call(t.env, req(method, path, { token, body: method === 'POST' ? (body === undefined ? {} : body) : undefined, headers: dev ? { [DEVICE_HEADER]: dev } : {} })));

function lastEmail(t) {
  const c = t.calls.filter((x) => x.url.includes('resend')).at(-1);
  return c ? JSON.parse(c.init.body) : null;
}
export async function appIn(t, email, dev = newDev('devAPP')) {
  await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email } });
  const code = /code: (\d{6})/.exec(lastEmail(t).text)[1];
  const v = await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email, code } });
  expect(v.status).toBe(200);
  return { token: v.token, dev };
}
export async function webIn(t, email, dev = newDev('devWEB')) {
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(lastEmail(t).text)[1];
  const r = await J(await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } })));
  expect(r.status).toBe(200);
  return { token: r.token, dev, confirm: r };
}
export const acctOf = async (t, email) => getAccount(t.env, await accountId(t.env, email));
export async function setAcctFields(t, email, fields) {
  const a = await acctOf(t, email);
  Object.assign(a, fields);
  await putAccount(t.env, a, t.now);
  return a;
}
export async function linkTx(t, s, over = {}) {
  const jws = await signTransaction(t.chain, txPayload(t.now, over));
  return { jws, r: await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } }) };
}
export const entitlementOf = (t, s) => appCall(t, 'GET', '/app/entitlement', { token: s.token, dev: s.dev });
/** The web pass state the browser gets now (token refresh). */
export async function webState(t, w, email) {
  const r = await webCall(t, 'POST', '/pass/refresh', { token: w.token, dev: w.dev });
  if (r.status === 200) return r.state;
  const again = await webIn(t, email, w.dev); // the short-lived web token ran out while the test clock moved
  w.token = again.token;
  return again.confirm.state;
}

// ---------- App Store Server Notifications v2 fixtures ----------
let uuidN = 0;
export const uuid = () => `6a1f0e2c-4b7d-4e3a-9c11-${String(++uuidN).padStart(12, '0')}`;

/** Apple-shaped renewal info payload (JWSRenewalInfoDecodedPayload). */
export function renewalPayload(nowMs, over = {}) {
  return {
    originalTransactionId: '2000000111111111', autoRenewProductId: 'com.tim.lakeglance.yearly', productId: 'com.tim.lakeglance.yearly',
    autoRenewStatus: 1, signedDate: nowMs - 1000, environment: 'Production', recentSubscriptionStartDate: nowMs - DAY,
    renewalDate: nowMs + 364 * DAY, ...over,
  };
}

/**
 * Build and POST a signed notification. opts: {subtype, tx (overrides), renewal (overrides, or false for none),
 * id, chain (outer signer), txChain, renewalChain, data (overrides of data), raw (replace signedPayload)}.
 */
export async function notify(t, type, opts = {}) {
  const { subtype, tx = {}, renewal = {}, id = uuid(), chain = t.chain, txChain = t.chain, renewalChain = t.chain, data = {} } = opts;
  const signedTransactionInfo = await signTransaction(txChain, txPayload(t.now, tx));
  const d = {
    appAppleId: 6700000000, bundleId: 'com.tim.lakeglance', bundleVersion: '43', environment: 'Production', signedTransactionInfo,
    status: 1, ...data,
  };
  if (renewal !== false) d.signedRenewalInfo = await signTransaction(renewalChain, renewalPayload(t.now, renewal));
  const payload = { notificationType: type, notificationUUID: id, data: d, version: '2.0', signedDate: t.now - 500 };
  if (subtype) payload.subtype = subtype;
  const signedPayload = opts.raw !== undefined ? opts.raw : await signTransaction(chain, payload);
  return { id, r: await J(await call(t.env, req('POST', '/app-store/notifications', { body: { signedPayload } }))) };
}
