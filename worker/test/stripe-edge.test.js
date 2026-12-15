// Stripe edges: signature parsing, every applyEvent branch, webhook account lookup, API errors, /claim
// (including that a refunded, disputed or cancelled pass can't be claimed back), checkout and portal.
// Fake secrets and faked fetch only: nothing here talks to Stripe.
import { describe, it, expect } from 'vitest';
import {
  verifyStripeSignature, signStripePayload, parseSigHeader, formEncode, checkoutParams, applyEvent, stripeApi,
  invoicePeriodEndMs, accountIdFromObject, subscriptionIdFromObject, HANDLED_EVENTS, SIG_TOLERANCE_SEC,
} from '../src/stripe.js';
import { newAccount, entitlement } from '../src/store.js';
import { hmacHex } from '../src/crypto.js';
import { req } from './helpers.js';
import * as F from './fixtures.js';
import { strictEnv, signIn, call, J, record, patch, hook, note, DAY } from './edge-helpers.js';

const NOW = Date.UTC(2026, 11, 15, 20, 0, 0);
const ev = (type, object, id = 'evt_x') => ({ id, type, data: { object } });
const CS = 'cs_test_a1B2c3D4e5';
/** An expanded Checkout Session as GET /checkout/sessions/:id?expand[]=subscription returns it. */
const session = (acctId, now, { sub = {}, ...over } = {}) => ({
  ...F.checkoutCompleted(acctId).data.object,
  subscription: { id: 'sub_test_123', object: 'subscription', status: 'active', items: { data: [{ current_period_end: Math.floor((now + 365 * DAY) / 1000) }] }, ...sub },
  ...over,
});
const serveSession = (t, s) => t.respond((u) => (u.includes('/v1/checkout/sessions/' + CS) ? Response.json(typeof s === 'function' ? s() : s) : null));
const claim = (t, token, session_id = CS) => call(t.env, req('POST', '/claim', { token, body: { session_id } }));
const stripeCalls = (t) => t.calls.filter((c) => c.url.startsWith('https://api.stripe.com'));

describe('signature header and verification edges', () => {
  it('parses messy headers: spaces, unknown schemes, parts without "=", empty', () => {
    expect(parseSigHeader(' t = 5 , v1 = aa , v0=zz, junk, v1=bb')).toEqual({ t: 5, v1: ['aa', 'bb'] });
    for (const h of [null, undefined, '', 'junk']) expect(parseSigHeader(h)).toEqual({ t: null, v1: [] });
  });
  it('says why: no secret, bad header, timestamp, mismatch', async () => {
    const good = await signStripePayload('{}', 'whsec_fake', 1000);
    const mac = good.split('v1=')[1];
    const v = async (h, secret = 'whsec_fake', now = 1000) => (await verifyStripeSignature('{}', h, secret, now)).reason;
    expect(await v(good, '')).toBe('no secret');
    expect(await v(good, undefined, 1000)).toBeUndefined();
    for (const h of [null, '', 't=1000', `v1=${mac}`, `t=abc,v1=${mac}`, `t=0,v1=${mac}`, `t=Infinity,v1=${mac}`]) expect(await v(h), String(h)).toBe('bad header');
    expect(await v(`t=1000,v1=${mac.slice(0, -1)}`)).toBe('signature mismatch');
    expect(await v(`t=1001,v1=${mac}`)).toBe('signature mismatch'); // the timestamp is signed too
  });
  it('tolerance is exactly 5 minutes either side', async () => {
    const h = await signStripePayload('{}', 's', 10_000);
    for (const [d, ok] of [[0, true], [SIG_TOLERANCE_SEC, true], [-SIG_TOLERANCE_SEC, true], [SIG_TOLERANCE_SEC + 1, false], [-SIG_TOLERANCE_SEC - 1, false]]) {
      expect((await verifyStripeSignature('{}', h, 's', 10_000 + d)).ok, String(d)).toBe(ok);
    }
  });
  it('v0 (test-scheme) signatures are never accepted', async () => {
    const mac = await hmacHex('s', '1000.{}');
    expect((await verifyStripeSignature('{}', `t=1000,v0=${mac}`, 's', 1000)).ok).toBe(false);
  });
});

describe('formEncode', () => {
  it('nested objects, arrays of scalars and objects, skips null and undefined, escapes', () => {
    expect(decodeURIComponent(formEncode({ a: 1, b: null, c: undefined, d: { e: 'x y&z' }, f: ['p', 'q'], g: [{ h: 1 }, { h: 2 }], i: false })))
      .toBe('a=1&d[e]=x y&z&f[0]=p&f[1]=q&g[0][h]=1&g[1][h]=2&i=false');
    expect(formEncode({ d: 'x y&z' })).toBe('d=x%20y%26z');
    expect(formEncode({})).toBe('');
  });
});

describe('stripeApi', () => {
  const env = { STRIPE_SECRET_KEY: 'sk_test_fake' };
  it('refuses to run without a key and never calls out', async () => {
    let n = 0;
    await expect(stripeApi({}, 'GET', '/x', null, async () => { n++; })).rejects.toThrow('STRIPE_SECRET_KEY not set');
    expect(n).toBe(0);
  });
  it('errors carry status and code, and never the key', async () => {
    const f = async () => Response.json({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such thing' } }, { status: 404 });
    const e = await stripeApi(env, 'GET', '/x', null, f).catch((x) => x);
    expect(e).toMatchObject({ status: 404, code: 'resource_missing', message: 'stripe 404 invalid_request_error' });
    expect(String(e.stack)).not.toContain('sk_test_fake');
  });
  it('a non-JSON error page is still a clean error; a non-JSON success is an empty object', async () => {
    expect(await stripeApi(env, 'GET', '/x', null, async () => new Response('<html>', { status: 502 })).catch((x) => x)).toMatchObject({ status: 502, code: null });
    expect(await stripeApi(env, 'GET', '/x', null, async () => new Response('ok'))).toEqual({});
  });
  it('GET params go in the query, POST params in the body, extra headers are added', async () => {
    const seen = [];
    const f = async (u, i) => { seen.push([u, i]); return Response.json({}); };
    await stripeApi(env, 'GET', '/a', { x: 1 }, f);
    await stripeApi(env, 'POST', '/b', { y: 2 }, f, undefined, { 'Idempotency-Key': 'k1' });
    expect(seen[0][0]).toBe('https://api.stripe.com/v1/a?x=1');
    expect(seen[0][1].body).toBeUndefined();
    expect(seen[1][1].body).toBe('y=2');
    expect(seen[1][1].headers).toMatchObject({ 'Idempotency-Key': 'k1', 'Stripe-Version': '2025-03-31.basil' });
  });
});

describe('checkoutParams promo', () => {
  const cfg = { site_origin: 'https://b4u.fish', stripe_price_id: 'price_cfg' };
  it('an active promo applies its code and drops the code box; inactive or code-less promos do not', () => {
    const a = newAccount('id1', 'a@example.com', NOW);
    const on = checkoutParams(a, { ...cfg, promo: { active: true, code: 'promo_1' } }, {});
    expect(on.discounts).toEqual([{ promotion_code: 'promo_1' }]);
    expect(on.allow_promotion_codes).toBeUndefined();
    for (const promo of [undefined, { active: false, code: 'promo_1' }, { active: true, code: '' }]) {
      const p = checkoutParams(a, { ...cfg, promo }, {});
      expect(p.discounts).toBeUndefined();
      expect(p.allow_promotion_codes).toBe('true');
    }
  });
  it('env price and site win over the config', () => {
    const p = checkoutParams(newAccount('id1', 'a@example.com', NOW), cfg, { STRIPE_PRICE_ID: 'price_env', SITE_ORIGIN: 'https://www.b4u.fish' });
    expect(p.line_items[0].price).toBe('price_env');
    expect(p.success_url).toBe('https://www.b4u.fish/paid/pass.html?claim={CHECKOUT_SESSION_ID}');
    expect(checkoutParams(newAccount('i', 'e', NOW), cfg, {}).line_items[0].price).toBe('price_cfg');
  });
});

describe('ids and dates read from event objects', () => {
  it('account id: metadata, then client_reference_id, then subscription details (old and new shapes)', () => {
    const m = { metadata: { account_id: 'A' } };
    expect(accountIdFromObject({ ...m, client_reference_id: 'B' })).toBe('A');
    expect(accountIdFromObject({ metadata: {}, client_reference_id: 'B' })).toBe('B');
    expect(accountIdFromObject({ subscription_details: m })).toBe('A');
    expect(accountIdFromObject({ parent: { subscription_details: m } })).toBe('A');
    for (const o of [null, undefined, {}, { parent: null }, { parent: { subscription_details: {} } }, { subscription_details: {} }]) expect(accountIdFromObject(o)).toBeNull();
  });
  it('subscription id: string, expanded object, new invoice shape, or null', () => {
    expect(subscriptionIdFromObject({ subscription: 'sub_1' })).toBe('sub_1');
    expect(subscriptionIdFromObject({ subscription: { id: 'sub_2' } })).toBe('sub_2');
    expect(subscriptionIdFromObject({ parent: { subscription_details: { subscription: 'sub_3' } } })).toBe('sub_3');
    for (const o of [null, {}, { subscription: {} }]) expect(subscriptionIdFromObject(o)).toBeNull();
  });
  it('period end: the latest line wins, else the invoice, else null', () => {
    expect(invoicePeriodEndMs({ period_end: 5, lines: { data: [{ period: { end: 10 } }, { period: { end: 30 } }, {}, { period: { end: 20 } }] } })).toBe(30_000);
    expect(invoicePeriodEndMs({ period_end: 5, lines: { data: [] } })).toBe(5000);
    expect(invoicePeriodEndMs({ period_end: 5 })).toBe(5000);
    expect(invoicePeriodEndMs({})).toBeNull();
  });
});

describe('applyEvent branches', () => {
  const acct = (over = {}) => Object.assign(newAccount('A', 'a@example.com', NOW), over);
  it('checkout: not a subscription or not complete changes nothing', () => {
    const a = acct();
    const before = JSON.stringify(a);
    expect(applyEvent(a, ev('checkout.session.completed', { mode: 'payment' }), NOW).note).toBe('not a subscription');
    expect(applyEvent(a, ev('checkout.session.completed', { mode: 'subscription', status: 'open' }), NOW).note).toBe('not complete');
    expect(JSON.stringify(a)).toBe(before);
  });
  it('checkout: period end from both subscription shapes; expanded customer; a year when unknown; a trial is used up', () => {
    const end = Math.floor(NOW / 1000) + 400 * 86400;
    const a = acct({ trial_start: NOW - DAY, trial_end: NOW + 6 * DAY });
    applyEvent(a, ev('checkout.session.completed', { customer: { id: 'cus_9' }, subscription: { id: 'sub_9', current_period_end: end } }), NOW, 7);
    expect(a).toMatchObject({ customer_id: 'cus_9', subscription_id: 'sub_9', paid_until: end * 1000 + 7 * DAY, trial_end: NOW });
    const b = acct();
    applyEvent(b, ev('checkout.session.completed', { subscription: { id: 'sub_8', items: { data: [{ current_period_end: end }] } } }), NOW, 7);
    expect(b.paid_until).toBe(end * 1000 + 7 * DAY);
    const c = acct({ customer_id: 'cus_old', subscription_id: 'sub_old' });
    applyEvent(c, ev('checkout.session.completed', {}), NOW, 7);
    expect(c).toMatchObject({ customer_id: 'cus_old', subscription_id: 'sub_old', paid_until: NOW + 372 * DAY });
  });
  it('checkout and invoices never shorten a longer pass', () => {
    const a = acct({ paid_until: NOW + 900 * DAY });
    applyEvent(a, ev('checkout.session.completed', { subscription: 'sub_1' }), NOW, 7);
    applyEvent(a, ev('invoice.paid', { subscription: 'sub_1', period_end: NOW / 1000 + 86400 }), NOW, 7);
    expect(a.paid_until).toBe(NOW + 900 * DAY);
  });
  it('invoice.paid without a period changes nothing; without ids keeps the ones on record', () => {
    const a = acct({ subscription_id: 'sub_1', customer_id: 'cus_1' });
    expect(applyEvent(a, ev('invoice.paid', {}), NOW)).toEqual({ changed: false, note: 'no period' });
    expect(applyEvent(a, ev('invoice.paid', { period_end: NOW / 1000 + 86400 }), NOW, 0).note).toBe('extended');
    expect(a).toMatchObject({ subscription_id: 'sub_1', customer_id: 'cus_1', paid_until: NOW + DAY });
  });
  it('cancel at period end is remembered and can be undone; access is untouched', () => {
    const a = acct({ paid_until: NOW + DAY });
    applyEvent(a, ev('customer.subscription.updated', { cancel_at_period_end: true }), NOW);
    expect(a.cancel_at_period_end).toBe(true);
    expect(entitlement(a, NOW).state).toBe('paid');
    applyEvent(a, ev('customer.subscription.updated', { cancel_at_period_end: false }), NOW);
    expect(a.cancel_at_period_end).toBe(false);
  });
  it('subscription deleted ends access now, never extends one that already ended, and handles a never-paid record', () => {
    const a = acct({ paid_until: NOW + DAY }), b = acct({ paid_until: NOW - DAY }), c = acct();
    for (const x of [a, b, c]) applyEvent(x, ev('customer.subscription.deleted', {}), NOW);
    expect([a.paid_until, b.paid_until, c.paid_until]).toEqual([NOW, NOW - DAY, null]);
    expect(entitlement(a, NOW).state).toBe('free');
  });
  it('late events for a self-refunded subscription never re-grant the pass; a new subscription does', () => {
    const a = acct({ self_refund: { subscription: 'sub_r' }, revoked: true });
    expect(applyEvent(a, ev('checkout.session.completed', { subscription: 'sub_r' }), NOW).note).toBe('refunded subscription');
    expect(applyEvent(a, ev('invoice.paid', { subscription: { id: 'sub_r' }, period_end: NOW / 1000 + 86400 }), NOW).note).toBe('refunded subscription');
    expect(a.revoked).toBe(true);
    expect(applyEvent(a, ev('checkout.session.completed', { subscription: 'sub_new' }), NOW).note).toBe('paid');
    expect(entitlement(a, NOW).state).toBe('paid');
  });
  it('unknown events are ignored, and every type the setup script subscribes to is handled', () => {
    const a = acct();
    expect(applyEvent(a, ev('customer.created', {}), NOW)).toEqual({ changed: false, note: 'ignored' });
    for (const type of HANDLED_EVENTS) expect(applyEvent(acct(), ev(type, { amount: 1, amount_refunded: 1 }), NOW).note, type).not.toBe('ignored');
  });
  it('refund math: full, over, partial', () => {
    for (const [amount_refunded, want] of [[199, true], [200, true], [198, false], [0, false]]) {
      const a = acct({ paid_until: NOW + DAY });
      applyEvent(a, ev('charge.refunded', { amount: 199, amount_refunded }), NOW);
      expect(a.revoked, String(amount_refunded)).toBe(want);
    }
  });
});

describe('events about ANOTHER subscription of the same customer', () => {
  // Two open tabs can buy twice; the spare subscription is then cancelled in Stripe. That must not end the live pass.
  it('a cancelled spare subscription does not end the pass on record', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    await patch(t, id, { subscription_id: 'sub_live', customer_id: 'cus_1', paid_until: t.now + 300 * DAY });
    expect(await note(await hook(t, ev('customer.subscription.deleted', { id: 'sub_spare', customer: 'cus_1', metadata: { account_id: id } }, 'evt_o1')))).toBe('other subscription');
    expect(await note(await hook(t, ev('customer.subscription.updated', { id: 'sub_spare', cancel_at_period_end: true, metadata: { account_id: id } }, 'evt_o2')))).toBe('other subscription');
    expect(await record(t, id)).toMatchObject({ subscription_id: 'sub_live', paid_until: t.now + 300 * DAY, cancel_at_period_end: false });
    expect((await J(await call(t.env, req('POST', '/pass/refresh', { token })))).state).toBe('paid');
  });
  it('a late "deleted" for last year\'s subscription does not end the new one; the live one still ends it', async () => {
    const t = strictEnv();
    const { id } = await signIn(t);
    await patch(t, id, { subscription_id: 'sub_old', customer_id: 'cus_1' });
    await hook(t, { type: 'checkout.session.completed', data: { object: { ...F.checkoutCompleted(id).data.object, subscription: 'sub_new' } } });
    await hook(t, { type: 'customer.subscription.deleted', data: { object: { id: 'sub_old', metadata: { account_id: id } } } });
    expect(entitlement(await record(t, id), t.now).state).toBe('paid');
    await hook(t, { type: 'customer.subscription.deleted', data: { object: { id: 'sub_new', metadata: { account_id: id } } } });
    expect(entitlement(await record(t, id), t.now).state).toBe('free');
  });
});

describe('/claim', () => {
  it('lands the pass before the webhook, with the exact period end', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    serveSession(t, session(id, t.now));
    const r = await J(await claim(t, token));
    expect(r).toMatchObject({ status: 200, state: 'paid' });
    expect((await record(t, id)).paid_until).toBe(Math.floor((t.now + 365 * DAY) / 1000) * 1000 + 7 * DAY);
  });
  it('asks Stripe only for a well-formed session id, and not at all once paid', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    for (const bad of [null, 5, {}, [], '', 'cs_x', 'sub_test_a1B2c3D4', 'cs_test_a1B2/../../charges', 'cs_' + 'a'.repeat(201), CS + '?x=1']) {
      expect((await J(await claim(t, token, bad))).state, String(bad)).toBe('trial');
    }
    await patch(t, id, { paid_until: t.now + DAY });
    expect((await J(await claim(t, token))).state).toBe('paid');
    expect(stripeCalls(t)).toEqual([]);
  });
  it('someone else\'s session, or one not finished, grants nothing', async () => {
    for (const over of [{ client_reference_id: 'other', metadata: { account_id: 'other' } }, { status: 'open' }, { status: 'expired' }, { mode: 'payment' }]) {
      const t = strictEnv();
      const { id, token } = await signIn(t);
      serveSession(t, session(id, t.now, over));
      expect((await J(await claim(t, token))).state, JSON.stringify(over)).toBe('trial');
      expect((await record(t, id)).paid_until).toBeNull();
    }
  });
  it('Stripe down: a plain 500 with no details, and the record is unchanged', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    const r = await J(await claim(t, token)); // the default fake answers 500
    expect(r).toEqual({ status: 500, error: 'server' });
    expect((await record(t, id)).paid_until).toBeNull();
  });
  it('a refunded pass can not be claimed back with the old session id (page reload, bookmark)', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    serveSession(t, () => session(id, t.now)); // Stripe: a refund alone leaves the session complete and the subscription active
    expect((await J(await claim(t, token))).state).toBe('paid');
    expect(await note(await hook(t, { type: 'charge.refunded', data: { object: F.chargeRefunded(true).data.object } }))).toBe('refunded');
    expect((await J(await claim(t, token))).state).toBe('free');
    expect((await record(t, id)).revoked).toBe(true);
    expect((await call(t.env, req('GET', '/topo/bartlett/meta.json', { token }))).status).toBe(402);
  });
  it('a disputed pass can not be claimed back either', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    serveSession(t, () => session(id, t.now));
    await claim(t, token);
    t.respond((u) => (u.includes('/v1/charges/ch_test_1') ? Response.json({ customer: 'cus_test_123' }) : null));
    expect(await note(await hook(t, { type: 'charge.dispute.created', data: { object: F.disputeCreated().data.object } }))).toBe('disputed');
    expect((await J(await claim(t, token))).state).toBe('free');
    expect(await record(t, id)).toMatchObject({ revoked: true, flagged: true });
  });
  it('a subscription cancelled immediately in Stripe can not be claimed back', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    let status = 'active';
    serveSession(t, () => session(id, t.now, { sub: { status } }));
    await claim(t, token);
    status = 'canceled';
    expect(await note(await hook(t, { type: 'customer.subscription.deleted', data: { object: F.subDeleted(id).data.object } }))).toBe('ended');
    expect((await J(await claim(t, token))).state).toBe('free');
  });
  it('buying again after a refund works: a new subscription is a new pass', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    await patch(t, id, { subscription_id: 'sub_test_123', customer_id: 'cus_test_123', revoked: true, paid_until: null });
    serveSession(t, session(id, t.now, { sub: { id: 'sub_second' } }));
    expect((await J(await claim(t, token))).state).toBe('paid');
    expect(await record(t, id)).toMatchObject({ subscription_id: 'sub_second', revoked: false });
  });
});

describe('webhook account lookup', () => {
  const paidAcct = async (t) => { const s = await signIn(t); await patch(t, s.id, { subscription_id: 'sub_1', customer_id: 'cus_1', paid_until: t.now + 30 * DAY }); return s; };
  it('by subscription id for subscription events without metadata, else by customer', async () => {
    const t = strictEnv();
    const { id } = await paidAcct(t);
    expect(await note(await hook(t, { type: 'customer.subscription.updated', data: { object: { id: 'sub_1', cancel_at_period_end: true } } }))).toBe('updated');
    expect((await record(t, id)).cancel_at_period_end).toBe(true);
    expect(await note(await hook(t, { type: 'charge.refunded', data: { object: { customer: 'cus_1', amount: 199, amount_refunded: 10 } } }))).toBe('partial refund');
    expect(await note(await hook(t, { type: 'invoice.payment_failed', data: { object: { customer: 'cus_1' } } }))).toBe('retrying');
    expect((await record(t, id)).paid_until).toBe(t.now + 30 * DAY);
  });
  it('nobody we know: acknowledged, nothing written but the idempotency key', async () => {
    const t = strictEnv();
    const before = t.env.ACCOUNTS.writes.length;
    expect(await note(await hook(t, { id: 'evt_unknown', type: 'invoice.paid', data: { object: { customer: 'cus_nobody', subscription: 'sub_nobody', period_end: 9e9 } } }))).toBe('no account');
    expect(t.env.ACCOUNTS.writes.slice(before)).toEqual(['evt:evt_unknown']);
  });
  it('a dispute whose charge has no customer, or no charge id at all, matches nobody', async () => {
    const t = strictEnv();
    await paidAcct(t);
    t.respond((u) => (u.includes('/v1/charges/') ? Response.json({ customer: null }) : null));
    expect(await note(await hook(t, { type: 'charge.dispute.created', data: { object: { charge: 'ch_1' } } }))).toBe('no account');
    const n = stripeCalls(t).length;
    expect(await note(await hook(t, { type: 'charge.dispute.created', data: { object: {} } }))).toBe('no account');
    expect(stripeCalls(t).length).toBe(n);
  });
  it('idempotency keys last 30 days, then a replay is processed again (and changes nothing)', async () => {
    const t = strictEnv();
    const { id } = await paidAcct(t);
    const e = { id: 'evt_same', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', cancel_at_period_end: true } } };
    expect(await note(await hook(t, e))).toBe('updated');
    expect(await (await hook(t, e)).text()).toBe('duplicate');
    t.advance(30 * DAY + 1000);
    expect(await note(await hook(t, e))).toBe('updated');
    expect((await record(t, id)).cancel_at_period_end).toBe(true);
  });
  it('no signature header, a wrong secret, or no configured secret: 400 and nothing is read or written', async () => {
    const t = strictEnv();
    const raw = JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: {} } });
    expect((await call(t.env, req('POST', '/stripe/webhook', { raw }))).status).toBe(400);
    expect((await hook(t, null, { raw, secret: 'whsec_wrong' })).status).toBe(400);
    delete t.env.STRIPE_WEBHOOK_SECRET;
    expect((await hook(t, null, { raw, secret: 'whsec_any' })).status).toBe(400);
    expect(t.env.ACCOUNTS.reads).toEqual([]);
    expect(t.env.ACCOUNTS.writes).toEqual([]);
  });
});

describe('/checkout and /portal', () => {
  const serve = (t) => t.respond((u) => (/\/v1\/(checkout|billing_portal)\/sessions$/.test(u) ? Response.json({ url: 'https://stripe.example/s' }) : null));
  it('a paid subscriber gets 409, a grace-period or manually granted pass may still buy', async () => {
    const t = strictEnv();
    serve(t);
    const { id, token } = await signIn(t);
    await patch(t, id, { paid_until: t.now + DAY });
    expect((await call(t.env, req('POST', '/checkout', { token }))).status).toBe(200);
    await patch(t, id, { subscription_id: 'sub_1' });
    const n = stripeCalls(t).length;
    expect(await J(await call(t.env, req('POST', '/checkout', { token })))).toEqual({ status: 409, error: 'already_paid' });
    expect(stripeCalls(t).length).toBe(n);
  });
  it('limit: 10 checkouts an hour per account, then 429; the next hour works again', async () => {
    const t = strictEnv();
    serve(t);
    const { token } = await signIn(t);
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await call(t.env, req('POST', '/checkout', { token }))).status);
    expect(codes).toEqual([...Array(10).fill(200), 429, 429]);
    t.advance(3600e3);
    expect((await call(t.env, req('POST', '/checkout', { token }))).status).toBe(200);
  });
  it('portal: no customer yet = 404 with the Stripe login page; with one it returns to the pass page', async () => {
    const t = strictEnv();
    serve(t);
    const { id, token } = await signIn(t);
    const r = await J(await call(t.env, req('POST', '/portal', { token })));
    expect(r).toMatchObject({ status: 404, error: 'no_subscription' });
    expect(r.login_url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    expect(stripeCalls(t)).toEqual([]);
    await patch(t, id, { customer_id: 'cus_1' });
    expect((await J(await call(t.env, req('POST', '/portal', { token })))).url).toBe('https://stripe.example/s');
    expect(decodeURIComponent(stripeCalls(t).at(-1).init.body)).toBe('customer=cus_1&return_url=https://b4u.fish/paid/pass.html');
  });
});
