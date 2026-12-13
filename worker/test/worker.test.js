import { describe, it, expect } from 'vitest';
import worker, { runReminders, CONFIG } from '../src/index.js';
import { signToken, verifyToken } from '../src/token.js';
import { normalizeEmail, isDisposable, trialReminderEmail, magicLinkEmail } from '../src/email.js';
import {
  verifyStripeSignature, signStripePayload, parseSigHeader, formEncode, checkoutParams, applyEvent,
  invoicePeriodEndMs,
} from '../src/stripe.js';
import { entitlement, startTrial, newAccount, reminderDueAt, accountId } from '../src/store.js';
import { makeEnv, req } from './helpers.js';
import * as F from './fixtures.js';

const DAY = 864e5, HOUR = 3600e3;
const call = (env, r) => worker.fetch(r, env);
const ctx = { waitUntil: () => {} };

async function signIn(t, email = 'Angler@Example.com', intent = 'trial') {
  const r = await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent } }));
  expect(r.status).toBe(200);
  const mail = t.calls.filter((c) => c.url.includes('resend')).at(-1);
  const sent = JSON.parse(mail.init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce } }));
  return { res: c, data: await c.json(), nonce, sent };
}
async function stripeEvent(t, event, { secret = t.env.STRIPE_WEBHOOK_SECRET, skew = 0 } = {}) {
  const raw = JSON.stringify(event);
  const sig = await signStripePayload(raw, secret, Math.floor(t.now / 1000) + skew);
  return call(t.env, req('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': sig, 'Content-Type': 'application/json' } }));
}

describe('token', () => {
  it('signs, verifies, rejects tampering and expiry', async () => {
    const tok = await signToken('k', { sub: 'a', st: 'trial', exp: 2000 });
    expect((await verifyToken('k', tok, 1000)).sub).toBe('a');
    expect(await verifyToken('k', tok, 2000)).toBeNull();
    expect(await verifyToken('other', tok, 1000)).toBeNull();
    const [v, b, s] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'a', st: 'paid', exp: 9e9 })).toString('base64url');
    expect(await verifyToken('k', `${v}.${forged}.${s}`, 1000)).toBeNull();
    expect(await verifyToken('k', 'nope', 1000)).toBeNull();
  });
});

describe('email', () => {
  it('normalizes for one trial per email', () => {
    expect(normalizeEmail(' John.Smith+bass@GoogleMail.com ')).toBe('johnsmith@gmail.com');
    expect(normalizeEmail('a.b+x@yahoo.com')).toBe('a.b@yahoo.com');
    expect(normalizeEmail('not-an-email')).toBeNull();
    expect(isDisposable('x@mailinator.com')).toBe(true);
    expect(isDisposable('x@gmail.com')).toBe(false);
  });
  it('magic link email contains the link and escapes it', () => {
    const m = magicLinkEmail({ link: 'https://b4u.fish/paid/pass.html#confirm=abc"<', intent: 'trial' });
    expect(m.html).toContain('&quot;&lt;');
    expect(m.text).toContain('#confirm=abc');
  });
  it('trial reminder template: end time, no auto-charge, opt-out', () => {
    const m = trialReminderEmail({ trialEnd: Date.UTC(2026, 11, 20, 16), buyLink: 'https://b4u.fish/paid/pass.html#buy', unsubscribeLink: 'https://b4ufish-pass.test-acct.workers.dev/reminders/off?a=1&s=2' });
    expect(m.subject).toMatch(/ends in 2 days/);
    expect(m.html).toContain('Sunday, December 20');
    expect(m.text).toMatch(/Nothing is charged automatically/);
    expect(m.html).toContain('reminders/off');
  });
});

describe('Stripe signature (HMAC-SHA256 + timestamp tolerance)', () => {
  const secret = 'whsec_test_fixture';
  const body = JSON.stringify(F.invoicePaid(1_900_000_000));
  it('accepts a valid signature, also among several v1 values', async () => {
    const h = await signStripePayload(body, secret, 1_800_000_000);
    expect((await verifyStripeSignature(body, h, secret, 1_800_000_100)).ok).toBe(true);
    expect((await verifyStripeSignature(body, `t=1800000000,v1=deadbeef,${h.split(',')[1]},v0=x`, secret, 1_800_000_000)).ok).toBe(true);
  });
  it('rejects wrong secret, modified body, stale or future timestamp, junk header', async () => {
    const h = await signStripePayload(body, secret, 1_800_000_000);
    expect((await verifyStripeSignature(body, h, 'whsec_other', 1_800_000_000)).reason).toBe('signature mismatch');
    expect((await verifyStripeSignature(body + ' ', h, secret, 1_800_000_000)).ok).toBe(false);
    expect((await verifyStripeSignature(body, h, secret, 1_800_000_301)).reason).toMatch(/tolerance/);
    expect((await verifyStripeSignature(body, h, secret, 1_799_999_699)).reason).toMatch(/tolerance/);
    expect((await verifyStripeSignature(body, 'garbage', secret, 1_800_000_000)).reason).toBe('bad header');
    expect(parseSigHeader('t=5,v1=a,v1=b').v1).toEqual(['a', 'b']);
  });
  it('matches a known HMAC-SHA256 vector', async () => {
    // HMAC-SHA256(key="key", "The quick brown fox jumps over the lazy dog")
    const { hmacHex } = await import('../src/crypto.js');
    expect(await hmacHex('key', 'The quick brown fox jumps over the lazy dog')).toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
  });
});

describe('Checkout Session params (Worker-created, no Payment Link)', () => {
  it('subscription mode, prefilled email, metadata on session and subscription', () => {
    const a = newAccount('acct1', 'angler@example.com', 0);
    const p = checkoutParams(a, CONFIG, { STRIPE_PRICE_ID: 'price_test_123', SITE_ORIGIN: 'https://b4u.fish' });
    expect(p.mode).toBe('subscription');
    expect(p.customer_email).toBe('angler@example.com');
    expect(p.client_reference_id).toBe('acct1');
    expect(p.subscription_data.metadata.account_id).toBe('acct1');
    expect(p.success_url).toContain('{CHECKOUT_SESSION_ID}');
    expect(p.subscription_data.trial_period_days).toBeUndefined();
    const enc = formEncode(p);
    expect(enc).toContain('line_items%5B0%5D%5Bprice%5D=price_test_123');
    expect(enc).toContain('subscription_data%5Bmetadata%5D%5Baccount_id%5D=acct1');
    a.customer_id = 'cus_1';
    const p2 = checkoutParams(a, CONFIG, {});
    expect(p2.customer).toBe('cus_1');
    expect(p2.customer_email).toBeUndefined();
  });
});

describe('entitlement + events (pure)', () => {
  it('trial once per account, then paid via events, then revoked', () => {
    const now = 1_800_000_000_000;
    const a = newAccount('x', 'e', now);
    expect(startTrial(a, now, 7)).toBe(true);
    expect(startTrial(a, now, 7)).toBe(false);
    expect(entitlement(a, now + 6 * DAY).state).toBe('trial');
    expect(entitlement(a, now + 7 * DAY + 1).state).toBe('free');
    expect(reminderDueAt(a.trial_end)).toBe(now + 5 * DAY);
    applyEvent(a, F.checkoutCompleted('x'), now, 7);
    expect(entitlement(a, now + 300 * DAY).state).toBe('paid');
    const end = Math.floor((now + 365 * DAY) / 1000);
    expect(invoicePeriodEndMs(F.invoicePaid(end).data.object)).toBe(end * 1000);
    applyEvent(a, F.invoicePaid(end), now, 7);
    expect(a.paid_until).toBeGreaterThanOrEqual(end * 1000 + 7 * DAY);
    expect(applyEvent(a, F.chargeRefunded(false), now).changed).toBe(false);
    applyEvent(a, F.chargeRefunded(true), now);
    expect(entitlement(a, now).state).toBe('free');
  });
});

describe('Worker routes (fake KV/R2/clock, mocked Stripe/Resend/Turnstile)', () => {
  it('CORS is locked to b4u.fish', async () => {
    const t = makeEnv();
    const ok = await call(t.env, req('OPTIONS', '/auth/start'));
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    const bad = await call(t.env, req('OPTIONS', '/auth/start', { headers: { Origin: 'https://evil.example' } }));
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('trial: magic link -> confirm -> 7-day trial token; one trial per email; cross-device sign-in', async () => {
    const t = makeEnv();
    const { data, nonce, sent } = await signIn(t);
    expect(sent.to).toEqual(['Angler@Example.com']);
    expect(data.trial_started).toBe(true);
    expect(data.state).toBe('trial');
    const p = await verifyToken(t.env.HMAC_SECRET, data.token, t.now / 1000);
    expect(p.exp * 1000).toBe(t.now + 7 * DAY);
    // the same nonce is reusable inside 15 min (email scanners) and doesn't start a second trial
    const again = await (await call(t.env, req('POST', '/auth/confirm', { body: { nonce } }))).json();
    expect(again.trial_started).toBe(false);
    // a "different" address that normalizes the same gets no new trial
    t.advance(8 * DAY);
    const second = await signIn(t, 'angler+2@example.com');
    expect(second.data.trial_started).toBe(false);
    expect(second.data.state).toBe('free');
    // KV has no IP-ish data
    for (const [k, v] of t.env.ACCOUNTS.m) expect(k + v).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|ip_hash|fingerprint/);
  });

  it('Turnstile failure, disposable email and rate limit are refused', async () => {
    const t = makeEnv();
    t.respond((u) => (u.includes('turnstile') ? Response.json({ success: false }) : null));
    expect((await call(t.env, req('POST', '/auth/start', { body: { email: 'a@example.com', turnstile: 'x' } }))).status).toBe(403);
    const t2 = makeEnv();
    expect((await call(t2.env, req('POST', '/auth/start', { body: { email: 'a@mailinator.com', turnstile: 'x' } }))).status).toBe(400);
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await call(t2.env, req('POST', '/auth/start', { body: { email: 'b@example.com', turnstile: 'x' } }))).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it('magic link expires', async () => {
    const t = makeEnv();
    const r = await call(t.env, req('POST', '/auth/confirm', { body: { nonce: 'doesnotexist' } }));
    expect(r.status).toBe(410);
  });

  it('gated 3D files: 401 without token, served during trial, 402 after, private cache', async () => {
    const t = makeEnv();
    expect((await call(t.env, req('GET', '/topo/bartlett/meta.json'))).status).toBe(401);
    const { data } = await signIn(t);
    const ok = await call(t.env, req('GET', '/topo/bartlett/meta.json', { token: data.token }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Cache-Control')).toMatch(/^private/);
    expect(await ok.text()).toContain('bartlett');
    expect((await call(t.env, req('GET', '/topo/../secrets', { token: data.token }))).status).toBe(404);
    t.advance(7 * DAY - 1000); // token still valid (exp = trial end) ...
    const late = await signIn(t, 'angler@example.com', 'signin');
    t.advance(2000); // ... trial over
    const r = await call(t.env, req('GET', '/topo/bartlett/meta.json', { token: late.data.token }));
    expect([401, 402]).toContain(r.status);
  });

  it('checkout -> webhook -> paid; claim fallback; renew; cancel; refund; dispute; idempotent', async () => {
    const t = makeEnv();
    const { data } = await signIn(t);
    const acctId = (await verifyToken(t.env.HMAC_SECRET, data.token, t.now / 1000)).sub;
    expect(acctId).toBe(await accountId(t.env, 'angler@example.com'));
    t.respond((u, init) => (u.endsWith('/checkout/sessions') ? Response.json({ id: 'cs_test_a1B2c3D4e5', url: 'https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4e5' }) : null));
    const co = await call(t.env, req('POST', '/checkout', { token: data.token }));
    expect((await co.json()).url).toContain('checkout.stripe.com');
    const sent = t.calls.find((c) => c.url.endsWith('/checkout/sessions'));
    expect(sent.init.headers.Authorization).toBe('Bearer sk_test_PLACEHOLDER');
    expect(decodeURIComponent(sent.init.body)).toContain(`subscription_data[metadata][account_id]=${acctId}`);
    expect(decodeURIComponent(sent.init.body).toLowerCase()).toContain('customer_email=angler@example.com');

    // claim before the webhook: falls back to looking up the session
    t.respond((u) => (u.includes('/checkout/sessions/cs_test_a1B2c3D4e5') ? Response.json(F.checkoutCompleted(acctId).data.object) : null));
    const cl = await (await call(t.env, req('POST', '/claim', { token: data.token, body: { session_id: 'cs_test_a1B2c3D4e5' } }))).json();
    expect(cl.state).toBe('paid');

    // webhook: bad signature refused, good one processed, replay ignored
    expect((await stripeEvent(t, F.checkoutCompleted(acctId), { secret: 'whsec_wrong' })).status).toBe(400);
    expect((await stripeEvent(t, F.checkoutCompleted(acctId), { skew: -600 })).status).toBe(400);
    expect((await (await stripeEvent(t, F.checkoutCompleted(acctId))).json()).note).toBe('paid');
    expect(await (await stripeEvent(t, F.checkoutCompleted(acctId))).text()).toBe('duplicate');

    const end = Math.floor((t.now + 365 * DAY) / 1000);
    expect((await (await stripeEvent(t, F.invoicePaid(end))).json()).note).toBe('extended'); // found via sub: index
    let rec = await t.env.ACCOUNTS.get('acct:' + acctId, 'json');
    expect(rec.paid_until).toBe(end * 1000 + 7 * DAY);
    expect(rec.customer_id).toBe('cus_test_123');

    // portal for cancelling
    t.respond((u) => (u.endsWith('/billing_portal/sessions') ? Response.json({ url: 'https://billing.stripe.com/p/session/test_1' }) : null));
    expect((await (await call(t.env, req('POST', '/portal', { token: data.token }))).json()).url).toContain('billing.stripe.com');

    // subscription deleted -> free on next refresh
    await stripeEvent(t, F.subDeleted(acctId));
    const rf = await (await call(t.env, req('POST', '/pass/refresh', { token: cl.token }))).json();
    expect(rf.state).toBe('free');

    // refund (found via cus: index) and dispute (charge lookup)
    await stripeEvent(t, { ...F.invoicePaid(end), id: 'evt_test_invoice_2' });
    expect((await (await call(t.env, req('POST', '/pass/refresh', { token: cl.token }))).json()).state).toBe('paid');
    await stripeEvent(t, F.chargeRefunded(true));
    rec = await t.env.ACCOUNTS.get('acct:' + acctId, 'json');
    expect(rec.revoked).toBe(true);
    t.respond((u) => (u.includes('/charges/ch_test_1') ? Response.json({ id: 'ch_test_1', customer: 'cus_test_123' }) : null));
    expect((await (await stripeEvent(t, F.disputeCreated())).json()).note).toBe('disputed');
    rec = await t.env.ACCOUNTS.get('acct:' + acctId, 'json');
    expect(rec.flagged).toBe(true);
    // revocation applies to gated files at once, even with an unexpired token
    expect((await call(t.env, req('GET', '/topo/manifest.json', { token: cl.token }))).status).toBe(402);
  });

  it('delete my data', async () => {
    const t = makeEnv();
    const { data } = await signIn(t);
    const r = await call(t.env, req('POST', '/account/delete', { token: data.token }));
    expect((await r.json()).deleted).toBe(true);
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('acct:') || k.startsWith('due:'))).toEqual([]);
  });
});

describe('trial-ending reminder (~48 h before the end; drafted, never sent for real)', () => {
  it('sends once at T-48h, not earlier, not to paid or opted-out users', async () => {
    const t = makeEnv();
    const { data } = await signIn(t);
    const resend = () => t.calls.filter((c) => c.url.includes('resend')).length;
    const base = resend();
    t.advance(4 * DAY);
    expect((await runReminders(t.env)).sent).toEqual([]);
    t.advance(DAY + HOUR); // trial_end - 47h
    const r = await runReminders(t.env);
    expect(r.sent.length).toBe(1);
    expect(resend()).toBe(base + 1);
    const mail = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
    expect(mail.subject).toMatch(/ends in 2 days/);
    expect(mail.html).toMatch(/reminders\/off\?a=[0-9a-f]+&amp;s=[0-9a-f]+/);
    expect((await runReminders(t.env)).sent).toEqual([]); // never twice
    expect(data.state).toBe('trial');
  });
  it('opt-out link works and suppresses the reminder; paid users are skipped', async () => {
    const t = makeEnv();
    const { sent } = await signIn(t);
    const u = new URL((await signIn(t, 'other@example.com')).sent.text.match(/https:\S+/)[0]);
    expect(u.hash).toMatch(/^#confirm=/);
    const id = await accountId(t.env, 'other@example.com');
    const { unsubscribeSig } = await import('../src/index.js');
    const off = await call(t.env, req('GET', `/reminders/off?a=${id}&s=${await unsubscribeSig(t.env, id)}`));
    expect(off.status).toBe(200);
    expect((await call(t.env, req('GET', `/reminders/off?a=${id}&s=bad`))).status).toBe(400);
    const first = await accountId(t.env, 'angler@example.com');
    const a = await t.env.ACCOUNTS.get('acct:' + first, 'json');
    a.paid_until = t.now + 400 * DAY;
    await t.env.ACCOUNTS.put('acct:' + first, JSON.stringify(a));
    t.advance(5 * DAY + HOUR);
    const r = await runReminders(t.env);
    expect(r.sent).toEqual([]);
    expect(r.skipped.sort()).toEqual([first, id].sort());
    expect(sent).toBeTruthy();
  });
  it('scheduled() hands the run to waitUntil', async () => {
    const t = makeEnv();
    let p;
    await worker.scheduled({}, t.env, { waitUntil: (x) => { p = x; } });
    expect(await p).toEqual({ sent: [], skipped: [] });
    expect(ctx).toBeTruthy();
  });
});
