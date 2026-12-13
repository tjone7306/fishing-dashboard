// POST /refund: self-serve full refund within 7 days of purchase (worker/src/refund.js).
// Stripe, Resend and the clock are fakes (helpers.js); the last block runs against the local
// Stripe mock (e2e/stripe-mock.mjs) on 127.0.0.1. No network, no real keys.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import worker from '../src/index.js';
import { signToken } from '../src/token.js';
import { signStripePayload } from '../src/stripe.js';
import { newAccount, putAccount, getAccount, entitlement } from '../src/store.js';
import { SUPPORT_EMAIL } from '../src/email.js';
import { refundMarkerKey, REFUND_MARKER_TTL_SEC } from '../src/refund.js';
import { makeEnv, req, FakeKV, FakeR2 } from './helpers.js';
import * as F from './fixtures.js';
import { startStripeMock } from '../e2e/stripe-mock.mjs';
import { E2E_TEST_ENV } from '../e2e/env.mjs';

const DAY = 864e5;
const call = (env, r) => worker.fetch(r, env);
const ACCT = 'acct_refund_test_0000000000000001';

async function tokenFor(t, id = ACCT, st = 'paid') {
  return signToken(t.env.HMAC_SECRET, { sub: id, st, exp: Math.floor(t.now / 1000) + 3 * 86400, iat: Math.floor(t.now / 1000) });
}
async function paidAccount(t, over = {}) {
  const a = Object.assign(newAccount(ACCT, 'angler@example.com', t.now - 3 * DAY), {
    customer_id: 'cus_test_123', subscription_id: 'sub_test_123', paid_until: t.now + 370 * DAY,
  }, over);
  await putAccount(t.env, a, t.now);
  return a;
}

/** Fake Stripe: subscription -> latest_invoice.payments -> payment_intent -> charge list; refunds; cancel. */
function fakeStripe(t, { createdAgoMs = 2 * DAY, amount = 199, amount_refunded = 0, disputed = false, failRefund = 0, failCancel = 0, failLookup = 0 } = {}) {
  const S = { charge: { id: 'ch_test_1', object: 'charge', amount, amount_refunded, refunded: amount_refunded >= amount, currency: 'usd',
    customer: 'cus_test_123', paid: true, status: 'succeeded', payment_intent: 'pi_test_1', disputed, created: Math.floor((t.now - createdAgoMs) / 1000) },
  sub: { id: 'sub_test_123', object: 'subscription', status: 'active' }, refunds: [], byKey: {} };
  t.respond((url, init) => {
    const u = new URL(url);
    if (!u.hostname.includes('api.stripe.com')) return null;
    const m = init.method;
    if (m === 'GET' && u.pathname === '/v1/subscriptions/sub_test_123') {
      if (failLookup-- > 0) return Response.json({ error: { type: 'api_error' } }, { status: 500 });
      return Response.json({ ...S.sub, latest_invoice: { id: 'in_test_1', object: 'invoice', amount_paid: amount, status: 'paid',
        payments: { object: 'list', data: [{ object: 'invoice_payment', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_test_1' } }] } } });
    }
    if (m === 'GET' && u.pathname === '/v1/charges') return Response.json({ object: 'list', data: u.searchParams.get('payment_intent') === 'pi_test_1' ? [S.charge] : [] });
    if (m === 'GET' && u.pathname === '/v1/charges/ch_test_1') return Response.json(S.charge);
    if (m === 'POST' && u.pathname === '/v1/refunds') {
      if (failRefund-- > 0) return Response.json({ error: { type: 'api_error' } }, { status: 503 });
      const key = init.headers['Idempotency-Key'];
      if (key && S.byKey[key]) return Response.json(S.byKey[key]);
      if (S.charge.amount_refunded >= S.charge.amount) return Response.json({ error: { type: 'invalid_request_error', code: 'charge_already_refunded' } }, { status: 400 });
      const rf = { id: 're_test_' + (S.refunds.length + 1), object: 'refund', charge: S.charge.id, amount: S.charge.amount, status: 'succeeded' };
      S.refunds.push(rf); S.byKey[key] = rf;
      Object.assign(S.charge, { amount_refunded: S.charge.amount, refunded: true });
      return Response.json(rf);
    }
    if (m === 'DELETE' && u.pathname === '/v1/subscriptions/sub_test_123') {
      if (failCancel-- > 0) return Response.json({ error: { type: 'api_error' } }, { status: 500 });
      S.sub.status = 'canceled';
      return Response.json(S.sub);
    }
    return null;
  });
  return S;
}
const stripeCalls = (t) => t.calls.filter((c) => c.url.includes('api.stripe.com'));
const emails = (t) => t.calls.filter((c) => c.url.includes('api.resend.com')).map((c) => JSON.parse(c.init.body));
const refundReq = async (t, token) => call(t.env, req('POST', '/refund', { token: token === undefined ? await tokenFor(t) : token }));

describe('POST /refund', () => {
  it('within 7 days: full refund (idempotency key, body), cancels now, revokes, returns a token', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t);
    const r = await refundReq(t);
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    const j = await r.json();
    expect(j).toMatchObject({ result: 'refunded', charge: 'ch_test_1', refund: 're_test_1', amount: 199, cancel_pending: false, state: 'free' });
    expect(j.message).toMatch(/refunded in full/);
    expect(typeof j.token).toBe('string');

    const calls = stripeCalls(t);
    expect(calls.map((c) => `${c.init.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /v1/subscriptions/sub_test_123', 'GET /v1/charges', 'POST /v1/refunds', 'DELETE /v1/subscriptions/sub_test_123']);
    expect(new URL(calls[0].url).searchParams.get('expand[]')).toBe('latest_invoice.payments');
    const rf = calls[2];
    expect(rf.init.headers['Idempotency-Key']).toBe('refund-ch_test_1');
    const body = new URLSearchParams(rf.init.body);
    expect(body.get('charge')).toBe('ch_test_1');
    expect(body.get('amount')).toBeNull(); // full refund
    expect(body.get('reason')).toBe('requested_by_customer');
    expect(body.get('metadata[account_id]')).toBe(ACCT);
    expect(calls[3].init.headers['Idempotency-Key']).toBe('cancel-sub_test_123');
    expect(S.refunds).toHaveLength(1);

    const a = await getAccount(t.env, ACCT);
    expect(a.revoked).toBe(true);
    expect(a.paid_until).toBeNull();
    expect(entitlement(a, t.now).state).toBe('free');
    expect(a.self_refund).toMatchObject({ charge: 'ch_test_1', refund: 're_test_1', amount: 199, subscription: 'sub_test_123', cancel_pending: false });
    expect(t.env.ACCOUNTS.m.has(refundMarkerKey(ACCT))).toBe(true);
    expect(emails(t)).toHaveLength(0);
    // gated content is closed at once
    const topo = await call(t.env, req('GET', '/topo/bartlett/meta.json', { token: await tokenFor(t) }));
    expect(topo.status).toBe(402);
  });

  it('double request is idempotent: second answers already_refunded with no Stripe call; webhooks afterwards are no-ops', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t);
    expect((await refundReq(t)).status).toBe(200);
    const n = stripeCalls(t).length;
    const r2 = await refundReq(t);
    expect(r2.status).toBe(200);
    expect((await r2.json()).result).toBe('already_refunded');
    expect(stripeCalls(t).length).toBe(n);
    expect(S.refunds).toHaveLength(1);

    // the webhooks Stripe sends afterwards don't change anything that matters, and don't re-grant
    const before = await getAccount(t.env, ACCT);
    for (const ev of [F.chargeRefunded(true), F.subDeleted(ACCT), F.invoicePaid(Math.floor(t.now / 1000) + 365 * 86400), F.checkoutCompleted(ACCT)]) {
      const raw = JSON.stringify(ev);
      const sig = await signStripePayload(raw, t.env.STRIPE_WEBHOOK_SECRET, Math.floor(t.now / 1000));
      expect((await call(t.env, req('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': sig } }))).status).toBe(200);
    }
    const after = await getAccount(t.env, ACCT);
    expect(after.revoked).toBe(true);
    expect(after.paid_until).toBeNull();
    expect(after.self_refund).toEqual(before.self_refund);
    expect(entitlement(after, t.now).state).toBe('free');
  });

  it('concurrent requests reuse the same Idempotency-Key, so Stripe makes one refund', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t);
    const tok = await tokenFor(t);
    const rs = await Promise.all([refundReq(t, tok), refundReq(t, tok)]);
    for (const r of rs) expect(r.status).toBe(200);
    const keys = stripeCalls(t).filter((c) => c.url.endsWith('/v1/refunds')).map((c) => c.init.headers['Idempotency-Key']);
    expect(new Set(keys)).toEqual(new Set(['refund-ch_test_1']));
    expect(S.refunds).toHaveLength(1);
  });

  it('outside 7 days: emails support (email, charge, date, amount), no refund, 403', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { createdAgoMs: 8 * DAY });
    const r = await refundReq(t);
    expect(r.status).toBe(403);
    const j = await r.json();
    expect(j).toMatchObject({ error: 'outside_window', support_notified: true });
    expect(j.message).toMatch(/within 7 days/);
    expect(j.message).toContain(SUPPORT_EMAIL);
    expect(stripeCalls(t).some((c) => c.url.includes('/v1/refunds') || c.init.method === 'DELETE')).toBe(false);
    expect(S.refunds).toHaveLength(0);
    const [mail] = emails(t);
    expect(mail.to).toEqual([SUPPORT_EMAIL]);
    expect(mail.text).toContain('angler@example.com');
    expect(mail.text).toContain('ch_test_1');
    expect(mail.text).toContain('1.99 USD');
    expect(mail.text).toContain(new Date(S.charge.created * 1000).toISOString().slice(0, 10));
    const a = await getAccount(t.env, ACCT);
    expect(a.revoked).toBe(false);
    expect(entitlement(a, t.now).state).toBe('paid');
  });

  it('exactly 7 days after the charge is still inside the window', async () => {
    const t = makeEnv();
    await paidAccount(t);
    fakeStripe(t, { createdAgoMs: 7 * DAY });
    expect((await (await refundReq(t)).json()).result).toBe('refunded');
  });

  it('already refunded in Stripe (dashboard): clear message, no second refund, no email, access off', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { amount_refunded: 199 });
    const r = await refundReq(t);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ result: 'already_refunded', charge: 'ch_test_1' });
    expect(stripeCalls(t).some((c) => c.url.includes('/v1/refunds'))).toBe(false);
    expect(S.refunds).toHaveLength(0);
    expect(emails(t)).toHaveLength(0);
    expect((await getAccount(t.env, ACCT)).revoked).toBe(true);
  });

  it('partially refunded charge goes to support instead of an automatic refund', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { amount_refunded: 50 });
    const r = await refundReq(t);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('needs_support');
    expect(S.refunds).toHaveLength(0);
    expect(emails(t)[0].text).toMatch(/partially refunded/);
  });

  it('disputed charge: no refund, points to support', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { disputed: true });
    const r = await refundReq(t);
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe('disputed');
    expect(S.refunds).toHaveLength(0);
  });

  it('trial-only account: "nothing to refund" and no Stripe call', async () => {
    const t = makeEnv();
    const a = newAccount(ACCT, 'angler@example.com', t.now);
    a.trial_start = t.now; a.trial_end = t.now + 7 * DAY;
    await putAccount(t.env, a, t.now);
    const r = await refundReq(t, await tokenFor(t, ACCT, 'trial'));
    expect(r.status).toBe(404);
    const j = await r.json();
    expect(j.error).toBe('nothing_to_refund');
    expect(j.message).toMatch(/nothing to refund/i);
    expect(stripeCalls(t)).toHaveLength(0);
    expect(emails(t)).toHaveLength(0);
  });

  it('signed out (missing or bad token): 401 and no Stripe call', async () => {
    const t = makeEnv();
    await paidAccount(t);
    fakeStripe(t);
    expect((await refundReq(t, null)).status).toBe(401);
    expect((await refundReq(t, 'v1.bad.token')).status).toBe(401);
    const forged = await signToken('not-the-secret', { sub: ACCT, st: 'paid', exp: Math.floor(t.now / 1000) + 3600 });
    expect((await refundReq(t, forged)).status).toBe(401);
    expect(stripeCalls(t)).toHaveLength(0);
  });

  it('one decided request per account per day (24 h marker); the second is 429 with no email or Stripe call', async () => {
    const t = makeEnv();
    await paidAccount(t);
    fakeStripe(t, { createdAgoMs: 30 * DAY });
    const puts = [];
    const put = t.env.ACCOUNTS.put.bind(t.env.ACCOUNTS);
    t.env.ACCOUNTS.put = (k, v, o) => { puts.push({ k, o }); return put(k, v, o); };
    expect((await refundReq(t)).status).toBe(403);
    expect(puts.find((p) => p.k === refundMarkerKey(ACCT)).o).toEqual({ expirationTtl: REFUND_MARKER_TTL_SEC });
    expect(REFUND_MARKER_TTL_SEC).toBe(86400);
    const n = stripeCalls(t).length;
    const r2 = await refundReq(t);
    expect(r2.status).toBe(429);
    expect((await r2.json()).error).toBe('rate_limited');
    expect(stripeCalls(t).length).toBe(n);
    expect(emails(t)).toHaveLength(1);
    t.env.ACCOUNTS.m.delete(refundMarkerKey(ACCT)); // the TTL ran out
    expect((await refundReq(t)).status).toBe(403);
    expect(emails(t)).toHaveLength(2);
  });

  it('a transient Stripe failure sets no marker, so the buyer can retry at once', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { failLookup: 1, failRefund: 1 });
    const r1 = await refundReq(t);
    expect(r1.status).toBe(502);
    expect((await r1.json()).error).toBe('stripe_unavailable');
    const r2 = await refundReq(t); // refund call fails
    expect(r2.status).toBe(502);
    expect(t.env.ACCOUNTS.m.has(refundMarkerKey(ACCT))).toBe(false);
    const acct = await getAccount(t.env, ACCT);
    expect(acct.revoked).toBe(false); // nothing changed
    const r3 = await refundReq(t);
    expect((await r3.json()).result).toBe('refunded');
    expect(S.refunds).toHaveLength(1);
  });

  it('refund ok but cancel fails: still revoked, cancel_pending, support emailed; next request retries the cancel', async () => {
    const t = makeEnv();
    await paidAccount(t);
    const S = fakeStripe(t, { failCancel: 2 }); // the first two DELETEs fail (the follow-up GET says still active)
    const r = await refundReq(t);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ result: 'refunded', cancel_pending: true });
    let a = await getAccount(t.env, ACCT);
    expect(a.revoked).toBe(true);
    expect(a.paid_until).toBeNull();
    expect(a.self_refund.cancel_pending).toBe(true);
    expect(emails(t)[0].to).toEqual([SUPPORT_EMAIL]);
    expect(emails(t)[0].subject).toMatch(/cancel subscription sub_test_123/);
    // retry (next day, after the marker expired; the self_refund check runs first anyway)
    const r2 = await refundReq(t);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ result: 'already_refunded', cancel_pending: true }); // 2nd DELETE also failed
    const r3 = await refundReq(t);
    expect(await r3.json()).toMatchObject({ result: 'already_refunded', cancel_pending: false });
    a = await getAccount(t.env, ACCT);
    expect(a.self_refund.cancel_pending).toBe(false);
    expect(S.sub.status).toBe('canceled');
    expect(S.refunds).toHaveLength(1);
  });

  it('a second purchase after a self-serve refund is not auto-refunded again (goes to support)', async () => {
    const t = makeEnv();
    await paidAccount(t, { subscription_id: 'sub_test_NEW', self_refund: { charge: 'ch_old', subscription: 'sub_test_OLD', at: t.now - 30 * DAY } });
    t.respond((url, init) => {
      const u = new URL(url);
      if (u.pathname === '/v1/subscriptions/sub_test_NEW') return Response.json({ id: 'sub_test_NEW', status: 'active', latest_invoice: { amount_paid: 199, charge: 'ch_test_2' } });
      if (u.pathname === '/v1/charges/ch_test_2') return Response.json({ id: 'ch_test_2', amount: 199, amount_refunded: 0, currency: 'usd', paid: true, status: 'succeeded', created: Math.floor(t.now / 1000) - 3600 });
      return null;
    });
    const r = await refundReq(t);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe('needs_support');
    expect(t.calls.some((c) => c.url.includes('/v1/refunds'))).toBe(false);
  });

  it('$0 invoice (100% promo): nothing to refund', async () => {
    const t = makeEnv();
    await paidAccount(t);
    t.respond((url) => (url.includes('/v1/subscriptions/') ? Response.json({ id: 'sub_test_123', latest_invoice: { amount_paid: 0, payments: { data: [] } } }) : null));
    const r = await refundReq(t);
    expect(r.status).toBe(404);
    expect((await r.json()).error).toBe('nothing_to_refund');
  });

  it('CORS preflight for /refund is OK from the site origin', async () => {
    const t = makeEnv();
    const r = await call(t.env, req('OPTIONS', '/refund', { headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } }));
    expect(r.status).toBe(204);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    expect(r.headers.get('Access-Control-Allow-Methods')).toMatch(/POST/);
    expect(r.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
    const bad = await call(t.env, req('OPTIONS', '/refund', { headers: { Origin: 'https://evil.example' } }));
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

// ---- against the local Stripe mock (API 2025-03-31.basil shapes), Worker called in-process ----
describe('POST /refund against the local Stripe mock', () => {
  let mock, env;
  beforeAll(async () => {
    mock = await startStripeMock({ priceId: E2E_TEST_ENV.STRIPE_PRICE_ID, webhookSecret: E2E_TEST_ENV.STRIPE_WEBHOOK_SECRET });
    env = { ...E2E_TEST_ENV, E2E_TEST_CLOCK: undefined, ACCOUNTS: new FakeKV(), TOPO: new FakeR2({}),
      STRIPE_API_BASE: mock.url, RESEND_API_BASE: mock.url, TURNSTILE_API_BASE: mock.url };
  });
  afterAll(() => mock.close());

  const post = async (path, token, b) => worker.fetch(new Request('http://w' + path, { method: 'POST',
    headers: { Origin: 'https://b4u.fish', 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(b || {}) }), env);
  async function deliver(ev) {
    const raw = JSON.stringify(ev);
    const sig = await signStripePayload(raw, env.STRIPE_WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
    return worker.fetch(new Request('http://w/stripe/webhook', { method: 'POST', headers: { 'Stripe-Signature': sig }, body: raw }), env);
  }

  it('buy -> refund -> charge.refunded + subscription.deleted webhooks: one refund, revoked, sub canceled', async () => {
    const id = 'acct_mock_refund_000000000000001';
    await putAccount(env, newAccount(id, 'mock-buyer@example.com', Date.now()), Date.now());
    const tok = await signToken(env.HMAC_SECRET, { sub: id, st: 'free', exp: Math.floor(Date.now() / 1000) + 3600 });
    const co = await (await post('/checkout', tok)).json();
    const cs = /\/pay\/([^/?]+)/.exec(co.url)[1];
    const paid = await (await fetch(`${mock.url}/__mock/checkout/${cs}/pay`, { method: 'POST', body: JSON.stringify({ deliver: false }) })).json();
    for (const ev of mock.state.events.slice()) await deliver(ev);
    expect(entitlement(await getAccount(env, id), Date.now()).state).toBe('paid');

    const r = await post('/refund', tok);
    const j = await r.json();
    expect(r.status).toBe(200);
    expect(j).toMatchObject({ result: 'refunded', charge: paid.charge, cancel_pending: false });
    const rq = mock.state.requests.find((x) => x.method === 'POST' && x.path === '/v1/refunds');
    expect(rq.idempotency_key).toBe('refund-' + paid.charge);
    expect(rq.form.charge).toBe(paid.charge);
    expect(mock.state.subscriptions[paid.subscription].status).toBe('canceled');
    expect(mock.state.charges[paid.charge].refunded).toBe(true);

    const evs = mock.state.events.filter((e) => ['charge.refunded', 'customer.subscription.deleted'].includes(e.type));
    expect(evs.map((e) => e.type).sort()).toEqual(['charge.refunded', 'customer.subscription.deleted']);
    for (const ev of evs) expect((await deliver(ev)).status).toBe(200);
    // replay of the original invoice.paid can't re-grant the refunded subscription
    await deliver({ ...mock.state.events.find((e) => e.type === 'invoice.paid'), id: 'evt_replay_invoice' });
    const a = await getAccount(env, id);
    expect(a.revoked).toBe(true);
    expect(entitlement(a, Date.now()).state).toBe('free');

    const again = await (await post('/refund', tok)).json();
    expect(again.result).toBe('already_refunded');
    expect(Object.keys(mock.state.refunds)).toHaveLength(1);
    // claim after the refund (success URL reloaded) doesn't re-grant either
    const cl = await (await post('/claim', tok, { session_id: cs })).json();
    expect(cl.state).toBe('free');
  });
});
