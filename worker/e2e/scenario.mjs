// End-to-end scenario for the web pass Worker, over real HTTP, against the local Stripe mock.
// Target-agnostic: `worker` is the Worker's base URL (in-process server or `wrangler dev`),
// `mock` is startStripeMock()'s handle. The Worker must run with E2E_TEST_CLOCK=true and a TEST key
// so the fake clock (/__e2e/clock) and /__e2e/reminders exist.
//
// Covers: trial via magic link (Resend mocked), one trial per email, token issue + refresh, gated
// /topo allowed/denied, Worker-created Checkout Session, claim while the webhook lags (trial-to-paid
// conversion), signed webhook delivery, replay/idempotency, bad signature / tampered body / stale
// timestamp rejected, portal, renewal after a year (fake clock = test-clock equivalent), cancel at
// period end then subscription deleted -> revoke, full refund -> revoke, partial refund -> kept,
// dispute -> revoke + flag, 48-hour trial reminder (sent once, opt-out honoured, never to payers),
// trial expiry, restore on another device, delete my data.

import { createHmac } from 'node:crypto';
import { signPayload } from './stripe-mock.mjs';

const DAY = 864e5, HOUR = 3600e3;
const hmacHex = async (k, m) => createHmac('sha256', k).update(m).digest('hex');
const ORIGIN = 'https://b4u.fish';

export function makeClient(base) {
  return async function W(method, path, { body, token, headers = {}, raw } = {}) {
    const h = { Origin: ORIGIN, ...headers };
    if (token) h.Authorization = 'Bearer ' + token;
    let payload;
    if (raw !== undefined) payload = raw;
    else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
    const r = await fetch(base.replace(/\/$/, '') + path, { method, headers: h, body: payload });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, json, text, headers: r.headers };
  };
}

const payload = (tok) => JSON.parse(Buffer.from(String(tok).split('.')[1], 'base64url').toString('utf8'));

export async function runScenario({ worker, mock, hmacSecret, priceId = 'price_test_mock', log = () => {} }) {
  const W = makeClient(worker);
  const results = [];
  let offset = 0;
  const now = () => Date.now() + offset;
  async function advance(ms) {
    offset += ms;
    const r = await W('POST', '/__e2e/clock', { body: { offset_ms: offset } });
    if (r.status !== 200) throw new Error('E2E clock not available (needs E2E_TEST_CLOCK=true and a TEST key): ' + r.status);
    mock.setOffset(offset);
  }
  async function step(name, fn) {
    try { await fn(); results.push({ name, ok: true }); log(`ok   ${name}`); }
    catch (e) { results.push({ name, ok: false, error: e.message }); log(`FAIL ${name}: ${e.message}`); }
  }
  const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
  const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`); };
  const account = async (id) => (await W('POST', '/__e2e/account', { body: { id } })).json.account;
  const emailsTo = async (to) => (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === to);
  const ctl = async (path, body = {}) => {
    const r = await fetch(mock.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`mock ${path} ${r.status} ${JSON.stringify(j)}`);
    return j;
  };
  async function signIn(email, intent = 'trial', turnstile = 'ok-token') {
    const before = (await emailsTo(email)).length;
    const r = await W('POST', intent === 'restore' ? '/restore' : '/auth/start', { body: { email, turnstile, intent } });
    eq(r.status, 200, `auth/start ${email}`);
    const mails = await emailsTo(email);
    eq(mails.length, before + 1, 'one magic-link email');
    const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mails.at(-1).text)[1];
    const c = await W('POST', '/auth/confirm', { body: { nonce } });
    eq(c.status, 200, 'auth/confirm');
    return c.json;
  }
  async function buy(token, { deliver = true } = {}) {
    const co = await W('POST', '/checkout', { token });
    eq(co.status, 200, 'checkout');
    const cs = /\/pay\/(cs_test_[A-Za-z0-9]+)/.exec(co.json.url)[1];
    const paid = await ctl(`/__mock/checkout/${cs}/pay`, { deliver });
    return { cs, ...paid };
  }
  const topo = (token) => W('GET', '/topo/bartlett/meta.json', { token });

  // Fresh clock for this run (the KV offset survives between wrangler runs only if state is persisted).
  await advance(0);
  eq((await W('POST', '/__e2e/topo-seed')).status, 200, 'seed the R2 test object');
  const A = 'angler.one+e2e@example.com';
  let tokA, idA, payA;

  await step('health', async () => eq((await W('GET', '/health')).status, 200, 'health'));

  await step('Turnstile failure is rejected before any email is sent', async () => {
    const r = await W('POST', '/auth/start', { body: { email: 'x.e2e@example.com', turnstile: 'bad-turnstile', intent: 'trial' } });
    eq(r.status, 403, 'turnstile');
    eq((await emailsTo('x.e2e@example.com')).length, 0, 'no email');
  });

  await step('trial start via magic link (Resend mocked) issues a trial token', async () => {
    const j = await signIn(A, 'trial');
    eq(j.state, 'trial', 'state'); eq(j.trial_started, true, 'trial_started');
    tokA = j.token; idA = payload(tokA).sub;
    expect(payload(tokA).exp * 1000 <= now() + 7 * DAY + 60e3, 'token exp within the trial');
    const mail = (await emailsTo(A)).at(-1);
    expect(/free 7-day/.test(mail.text) && mail.subject.includes('trial'), 'trial email copy');
  });

  await step('one trial per email (dots / +tag variants count as the same email)', async () => {
    const j = await signIn('Angler.One+other@Example.com', 'trial');
    eq(j.trial_started, false, 'second trial'); eq(j.had_trial, true, 'had_trial'); eq(j.state, 'trial', 'still the first trial');
    eq(payload(j.token).sub, idA, 'same account');
  });

  await step('token refresh', async () => {
    const r = await W('POST', '/pass/refresh', { token: tokA });
    eq(r.status, 200, 'refresh'); eq(r.json.state, 'trial', 'state');
  });

  await step('gated /topo: denied without a token or with a forged one, allowed on trial', async () => {
    eq((await topo(null)).status, 401, 'no token');
    const [v, b, s] = tokA.split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload(tokA), st: 'paid', exp: payload(tokA).exp + 999999 })).toString('base64url');
    eq((await topo(`${v}.${forged}.${s}`)).status, 401, 'forged token');
    const ok = await topo(tokA);
    eq(ok.status, 200, 'trial allowed');
    expect(/private/.test(ok.headers.get('cache-control') || ''), 'Cache-Control private');
  });

  await step('Worker-created Checkout Session (subscription, email prefill, metadata)', async () => {
    const co = await W('POST', '/checkout', { token: tokA });
    eq(co.status, 200, 'checkout');
    expect(co.json.url.startsWith(mock.url + '/pay/cs_test_'), 'mock checkout url');
    const reqs = await (await fetch(mock.url + '/__mock/requests')).json();
    const c = reqs.filter((x) => x.path === '/v1/checkout/sessions' && x.method === 'POST').at(-1);
    eq(c.form.mode, 'subscription', 'mode'); eq(c.form.customer_email, A, 'customer_email prefill');
    eq(c.form.line_items[0].price, priceId, 'price'); eq(c.form.metadata.account_id, idA, 'metadata');
    eq(c.form.subscription_data.metadata.account_id, idA, 'subscription metadata'); eq(c.form.client_reference_id, idA, 'client_reference_id');
    expect(c.form.success_url.includes('{CHECKOUT_SESSION_ID}'), 'success_url template');
    expect(c.stripe_version, 'Stripe-Version header'); eq(c.key_prefix.slice(0, 8), 'sk_test_', 'test key only');
    eq(c.stripe_version, '2025-09-30.clover', 'checkout create uses the branding-capable API version');
    eq(c.form.branding_settings.display_name, 'Before You Fish', 'seller display name on Checkout');
    eq(c.form.subscription_data.billing_mode.type, 'classic', 'classic billing mode pinned');
  });

  await step('pay while the webhook lags: /claim asks Stripe and converts trial -> paid', async () => {
    payA = await buy(tokA, { deliver: false });
    const r = await W('POST', '/claim', { token: tokA, body: { session_id: payA.cs } });
    eq(r.status, 200, 'claim'); eq(r.json.state, 'paid', 'state after claim');
    tokA = r.json.token;
    const a = await account(idA);
    expect(a.trial_end <= now() + 5e3, 'trial used up on conversion');
    eq(a.subscription_id, payA.subscription, 'subscription saved'); eq(a.customer_id, payA.customer, 'customer saved');
  });

  await step('signed webhooks delivered (checkout.session.completed, invoice.paid)', async () => {
    const evs = (await (await fetch(mock.url + '/__mock/events')).json()).filter((e) => [payA.session, payA.invoice].includes(e.data.object.id));
    eq(evs.length, 2, 'two events');
    for (const e of evs) {
      const d = await ctl(`/__mock/events/${e.id}/resend`);
      eq(d.status, 200, `deliver ${e.type}`);
      expect(!/duplicate/.test(d.body), 'first delivery is processed');
    }
    const a = await account(idA);
    expect(a.paid_until > now() + 364 * DAY, 'paid for a year (+grace)');
  });

  await step('webhook replay is idempotent', async () => {
    const e = (await (await fetch(mock.url + '/__mock/events')).json()).find((x) => x.type === 'invoice.paid' && x.data.object.id === payA.invoice);
    const before = await account(idA);
    const d = await ctl(`/__mock/events/${e.id}/resend`);
    eq(d.status, 200, 'replay status'); expect(/duplicate/.test(d.body), 'replay detected');
    eq((await account(idA)).updated, before.updated, 'record untouched');
  });

  await step('bad signature, tampered body and stale timestamp are rejected', async () => {
    const e = { id: 'evt_test_forged', object: 'event', type: 'customer.subscription.deleted',
      data: { object: { id: payA.subscription, object: 'subscription', customer: payA.customer, metadata: { account_id: idA } } } };
    const raw = JSON.stringify(e);
    const t = Math.floor(Date.now() / 1000); // real time, as Stripe signs
    eq((await W('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': signPayload(raw, 'whsec_wrong', t) } })).status, 400, 'wrong secret');
    eq((await W('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': 'garbage' } })).status, 400, 'bad header');
    eq((await W('POST', '/stripe/webhook', { raw })).status, 400, 'missing header');
    const good = signPayload(raw, mock.webhookSecret, t);
    eq((await W('POST', '/stripe/webhook', { raw: raw.replace('deleted', 'updated'), headers: { 'Stripe-Signature': good } })).status, 400, 'tampered body');
    eq((await W('POST', '/stripe/webhook', { raw, headers: { 'Stripe-Signature': signPayload(raw, mock.webhookSecret, t - 600) } })).status, 400, 'stale timestamp');
    eq((await W('POST', '/pass/refresh', { token: tokA })).json.state, 'paid', 'still paid');
  });

  await step('paid: refresh, /topo allowed, second checkout refused, portal works', async () => {
    const r = await W('POST', '/pass/refresh', { token: tokA });
    eq(r.json.state, 'paid', 'state'); tokA = r.json.token;
    eq((await topo(tokA)).status, 200, 'topo');
    eq((await W('POST', '/checkout', { token: tokA })).status, 409, 'already paid');
    const p = await W('POST', '/portal', { token: tokA });
    eq(p.status, 200, 'portal'); expect(p.json.url.startsWith(mock.url + '/portal/'), 'portal url');
  });

  // ---- refund, partial refund and dispute on fresh accounts ----
  await step('full refund revokes at once (charge.refunded)', async () => {
    const j = await signIn('refund.e2e@example.com');
    const p = await buy(j.token);
    let t = (await W('POST', '/pass/refresh', { token: j.token })).json.token;
    eq((await topo(t)).status, 200, 'paid topo');
    const r = await ctl(`/__mock/charges/${p.charge}/refund`);
    eq(r.deliveries[0].status, 200, 'refund webhook');
    eq((await topo(t)).status, 402, 'revoked immediately (KV re-check)');
    eq((await W('POST', '/pass/refresh', { token: t })).json.state, 'free', 'free after refund');
    eq((await account(payload(t).sub)).revoked, true, 'revoked flag');
  });

  await step('partial refund keeps the pass', async () => {
    const j = await signIn('partial.e2e@example.com');
    const p = await buy(j.token);
    await ctl(`/__mock/charges/${p.charge}/refund`, { amount: 50 });
    eq((await W('POST', '/pass/refresh', { token: j.token })).json.state, 'paid', 'still paid');
  });

  await step('dispute revokes and flags (charge looked up in Stripe)', async () => {
    const j = await signIn('dispute.e2e@example.com');
    const p = await buy(j.token);
    const d = await ctl(`/__mock/charges/${p.charge}/dispute`);
    eq(d.deliveries[0].status, 200, 'dispute webhook');
    const a = await account(payload(j.token).sub);
    eq(a.revoked, true, 'revoked'); eq(a.flagged, true, 'flagged');
  });

  // ---- 48-hour reminder with the fake clock ----
  const R = 'reminder.e2e@example.com', O = 'optout.e2e@example.com';
  let tokR;
  await step('48-hour trial reminder: not early, sent once ~48 h before the end, opt-out honoured, never to payers', async () => {
    tokR = (await signIn(R)).token;
    const idO = payload((await signIn(O)).token).sub;
    // O opts out before anything is due (the same signed link the reminder email carries)
    const sigO = (await hmacHex(hmacSecret, 'unsub:' + idO)).slice(0, 32);
    eq((await W('GET', `/reminders/off?a=${idO}&s=${sigO}`)).status, 200, 'opt-out link');
    eq((await W('GET', `/reminders/off?a=${idO}&s=${'0'.repeat(32)}`)).status, 400, 'forged opt-out link refused');
    eq((await W('POST', '/__e2e/reminders')).status, 200, 'cron run');
    eq((await emailsTo(R)).length, 1, 'only the magic link so far');
    await advance(5 * DAY - 2 * HOUR); // 2 h before the 48-hour mark
    await W('POST', '/__e2e/reminders');
    eq((await emailsTo(R)).length, 1, 'not early');
    await advance(3 * HOUR); // 1 h past the mark: the hourly cron sends now
    const run = (await W('POST', '/__e2e/reminders')).json;
    const mails = await emailsTo(R);
    eq(mails.length, 2, 'reminder sent');
    const m = mails.at(-1);
    expect(/ends in 2 days/.test(m.subject), 'subject');
    expect(/Nothing is charged automatically/.test(m.text), 'no auto-charge wording');
    expect(/\/reminders\/off\?a=[^&\s]+&s=[0-9a-f]{32}/.test(m.text), 'opt-out link in the email');
    expect(run.sent.includes(payload(tokR).sub), 'cron reports it');
    eq((await emailsTo(O)).length, 1, 'opted-out O gets no reminder');
    await W('POST', '/__e2e/reminders');
    eq((await emailsTo(R)).length, 2, 'never twice');
    eq((await emailsTo(A)).filter((x) => /ends in 2 days/.test(x.subject)).length, 0, 'payer A never reminded');
  });

  await step('trial expiry: old token stops working, the account is free', async () => {
    await advance(2 * DAY + HOUR);
    eq((await topo(tokR)).status, 401, 'expired token');
    const j = await signIn(R, 'restore');
    eq(j.state, 'free', 'free after the trial'); eq(j.trial_started, false, 'no second trial');
    eq((await topo(j.token)).status, 402, 'pass required');
  });

  await step('delete my data (free account)', async () => {
    const j = await signIn(R, 'restore');
    eq((await W('POST', '/account/delete', { token: j.token })).json.deleted, true, 'deleted');
    eq((await W('POST', '/pass/refresh', { token: j.token })).status, 401, 'gone');
  });

  // ---- renewal, cancel at period end, subscription deleted ----
  await step('restore on a new device + renewal after a year (fake clock as test clock)', async () => {
    await advance(358 * DAY); // ~1 year after purchase; A's tokens have expired
    eq((await W('POST', '/pass/refresh', { token: tokA })).status, 401, 'old token expired');
    const j = await signIn(A, 'restore');
    eq(j.state, 'paid', 'restored as paid (inside the grace window)');
    tokA = j.token;
    const before = (await account(idA)).paid_until;
    const r = await ctl(`/__mock/subscriptions/${payA.subscription}/renew`);
    eq(r.deliveries[0].status, 200, 'renewal webhook');
    const after = (await account(idA)).paid_until;
    expect(after > before + 360 * DAY, 'paid_until extended by a year');
  });

  await step('a failed renewal payment changes nothing (Smart Retries)', async () => {
    const before = await account(idA);
    const r = await ctl(`/__mock/subscriptions/${payA.subscription}/fail`);
    eq(r.deliveries[0].status, 200, 'webhook');
    eq((await account(idA)).paid_until, before.paid_until, 'unchanged');
  });

  await step('cancel at period end keeps access (customer.subscription.updated)', async () => {
    await ctl(`/__mock/subscriptions/${payA.subscription}/cancel`, { at_period_end: true });
    eq((await account(idA)).cancel_at_period_end, true, 'flag');
    eq((await topo(tokA)).status, 200, 'access continues to the end of the paid year');
  });

  await step('customer.subscription.deleted revokes at once', async () => {
    const r = await ctl(`/__mock/subscriptions/${payA.subscription}/cancel`, { at_period_end: false });
    eq(r.deliveries[0].status, 200, 'webhook');
    eq((await topo(tokA)).status, 402, 'revoked');
    eq((await W('POST', '/pass/refresh', { token: tokA })).json.state, 'free', 'free');
  });

  await step('delete my data once cancelled; events for a deleted account are acknowledged', async () => {
    eq((await W('POST', '/account/delete', { token: tokA })).json.deleted, true, 'deleted');
    eq((await account(idA)), null, 'record gone');
    const e = (await (await fetch(mock.url + '/__mock/events')).json()).filter((x) => x.type === 'customer.subscription.deleted').at(-1);
    const fresh = mock.event('customer.subscription.deleted', e.data.object);
    const d = await mock.deliver(fresh);
    eq(d.status, 200, 'acknowledged'); expect(/no account/.test(d.body), 'ignored');
  });

  await step('delete my data refuses an active, uncancelled subscription', async () => {
    const j = await signIn('keep.e2e@example.com');
    await buy(j.token);
    const t = (await W('POST', '/pass/refresh', { token: j.token })).json.token;
    eq((await W('POST', '/account/delete', { token: t })).status, 409, 'cancel first');
  });

  return { results, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}
