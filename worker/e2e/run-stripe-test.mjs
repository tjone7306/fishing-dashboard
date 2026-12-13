// REAL Stripe TEST-mode end-to-end run. NOT run by Claude (needs Tim's Stripe test keys).
//
// One command, once Tim has a Stripe account in test mode (docs/STRIPE-SETUP.md "Real test-mode run"):
//
//   # terminal 1: forward Stripe's test webhooks to the local Worker; copy the whsec_... it prints
//   stripe listen --forward-to http://127.0.0.1:8787/stripe/webhook \
//     --events checkout.session.completed,invoice.paid,invoice.payment_failed,customer.subscription.updated,customer.subscription.deleted,charge.refunded,charge.dispute.created
//   # terminal 2:
//   cd worker && STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... STRIPE_PRICE_ID=price_... npm run e2e:stripe-test
//
// Options: --port 8787   --interactive (also pay the real hosted Checkout page with card 4242 4242 4242 4242)
//          --keep (don't delete the Stripe test clock and its customers at the end)
//
// It refuses live keys (sk_live_ / rk_live_) and anything that isn't a test key, and never prints keys.
// What it does: runs the Worker in local `wrangler dev` with the REAL Stripe test API (Resend and
// Turnstile stay mocked locally, so no email is sent), then:
//   preflight: the price exists, is test mode, yearly, active
//   1. trial via magic link -> token
//   2. /checkout -> a real Checkout Session (checked through the API: subscription mode, email prefill, metadata)
//      [--interactive: pay it in the browser, then /claim -> paid]
//   3. a Stripe TEST CLOCK with two customers (card pm_card_visa) and subscriptions carrying metadata.account_id
//      -> invoice.paid arrives through `stripe listen` -> both accounts paid
//   4. advance the test clock one year (+ the Worker's fake clock) -> renewal invoice.paid -> paid_until extended
//   5. full refund of customer B's latest charge -> charge.refunded -> B revoked
//   6. cancel customer C's subscription -> customer.subscription.deleted -> C free
//   7. a forged webhook to the local Worker -> 400
//   cleanup: delete the test clock (removes its customers and subscriptions) unless --keep
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { formEncode } from '../src/stripe.js';
import { isLiveKey, isTestKey } from '../src/guard.js';

const DAY = 864e5;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n) => argv.includes('--' + n);
const optVal = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

export function preflightEnv(env) {
  const errs = [];
  const key = env.STRIPE_SECRET_KEY || '';
  if (isLiveKey(key)) errs.push('STRIPE_SECRET_KEY is a LIVE key (sk_live_/rk_live_). Refusing: this run is test mode only.');
  else if (!isTestKey(key)) errs.push('STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_... or rk_test_...).');
  if (!/^whsec_/.test(env.STRIPE_WEBHOOK_SECRET || '')) errs.push('STRIPE_WEBHOOK_SECRET must be the whsec_... printed by `stripe listen`.');
  if (!/^price_/.test(env.STRIPE_PRICE_ID || '')) errs.push('STRIPE_PRICE_ID must be the test-mode price id (price_...).');
  if (env.STRIPE_API_BASE) errs.push('Unset STRIPE_API_BASE: this run talks to the real Stripe test API.');
  return errs;
}

async function main() {
  const errs = preflightEnv(process.env);
  if (errs.length) { console.error('e2e:stripe-test refused:\n  - ' + errs.join('\n  - ')); process.exitCode = 2; return; }
  const KEY = process.env.STRIPE_SECRET_KEY, WHSEC = process.env.STRIPE_WEBHOOK_SECRET, PRICE = process.env.STRIPE_PRICE_ID;
  const port = Number(optVal('port', 8787));

  async function stripe(method, p, params) {
    let url = 'https://api.stripe.com/v1' + p;
    const init = { method, headers: { Authorization: `Bearer ${KEY}`, 'Stripe-Version': '2025-03-31.basil' } };
    if (params && (method === 'GET' || method === 'DELETE')) url += '?' + formEncode(params);
    else if (params) { init.body = formEncode(params); init.headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
    const r = await fetch(url, init);
    const j = await r.json();
    if (!r.ok) throw new Error(`Stripe ${method} ${p}: ${r.status} ${(j.error && j.error.message) || ''}`);
    if (j.livemode === true) throw new Error('Stripe returned a LIVE object; stopping.');
    return j;
  }

  const results = [];
  const step = async (name, fn) => {
    try { await fn(); results.push([name, true]); console.log('ok   ' + name); }
    catch (e) { results.push([name, false]); console.log(`FAIL ${name}: ${e.message}`); }
  };
  const must = (c, m) => { if (!c) throw new Error(m); };
  const waitFor = async (what, fn, ms = 90000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 1500)); }
    throw new Error(`timed out waiting for ${what} (is \`stripe listen --forward-to http://127.0.0.1:${port}/stripe/webhook\` running with this whsec?)`);
  };

  // Preflight against Stripe (read only).
  const price = await stripe('GET', `/prices/${encodeURIComponent(PRICE)}`);
  must(price.livemode === false && price.active && price.recurring && price.recurring.interval === 'year',
    'price must be an active, yearly, test-mode recurring price');
  console.log(`price ok: ${price.id} ${price.unit_amount} ${price.currency}/year (test mode)`);

  const { startStripeMock } = await import('./stripe-mock.mjs'); // Resend + Turnstile stand-ins only
  const { makeClient } = await import('./scenario.mjs');
  const { unstable_dev } = await import('wrangler');
  const local = await startStripeMock({});
  const persist = mkdtempSync(path.join(tmpdir(), 'b4u-stripe-test-'));
  const HMAC = randomBytes(32).toString('hex');
  let dev, clock;
  try {
    dev = await unstable_dev(path.join(HERE, '../src/index.js'), {
      config: path.join(HERE, '../wrangler.toml'), local: true, persistTo: persist, ip: '127.0.0.1', port,
      vars: { HMAC_SECRET: HMAC, STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_PRICE_ID: PRICE,
        RESEND_API_KEY: 're_test_local_mock', RESEND_API_BASE: local.url, TURNSTILE_SECRET_KEY: 'turnstile_test_local',
        TURNSTILE_API_BASE: local.url, E2E_TEST_CLOCK: 'true', SITE_ORIGIN: 'https://b4u.fish', ALLOWED_ORIGINS: 'https://b4u.fish' },
      logLevel: 'warn', experimental: { disableExperimentalWarning: true, testMode: true },
    });
    const W = makeClient(`http://127.0.0.1:${port}`);
    const acct = async (id) => (await W('POST', '/__e2e/account', { body: { id } })).json.account;
    const sub = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).sub;
    async function signIn(email) {
      await W('POST', '/auth/start', { body: { email, turnstile: 'ok', intent: 'trial' } });
      const m = (await (await fetch(local.url + '/__mock/emails')).json()).filter((x) => x.to[0] === email).at(-1);
      const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(m.text)[1];
      return (await W('POST', '/auth/confirm', { body: { nonce } })).json;
    }
    const tag = randomBytes(4).toString('hex');
    let A, B, C;

    await step('trial via magic link (Resend mocked locally)', async () => {
      A = await signIn(`a.${tag}@example.com`);
      must(A.state === 'trial', 'trial token');
    });
    await step('Worker creates a real test-mode Checkout Session', async () => {
      const co = await W('POST', '/checkout', { token: A.token });
      must(co.status === 200 && /^https:\/\/checkout\.stripe\.com\//.test(co.json.url), 'checkout url ' + co.status);
      const id = /\/(cs_test_[A-Za-z0-9]+)/.exec(co.json.url)?.[1];
      const s = id ? await stripe('GET', `/checkout/sessions/${id}`) : null;
      if (s) {
        must(s.mode === 'subscription' && s.customer_email === `a.${tag}@example.com`, 'mode / email prefill');
        must(s.metadata.account_id === sub(A.token), 'metadata.account_id');
      }
      if (opt('interactive')) {
        console.log(`\nPay this test Checkout page with 4242 4242 4242 4242, any future date, any CVC:\n${co.json.url}\nThen press Enter.`);
        await new Promise((r) => process.stdin.once('data', r));
        const c = await W('POST', '/claim', { token: A.token, body: { session_id: id } });
        must(c.json.state === 'paid', 'claim -> paid');
        await waitFor('checkout.session.completed / invoice.paid webhooks', async () => !!(await acct(sub(A.token))).subscription_id);
      }
    });
    await step('test clock: two subscriptions -> invoice.paid via stripe listen -> paid', async () => {
      clock = await stripe('POST', '/test_helpers/test_clocks', { frozen_time: Math.floor(Date.now() / 1000), name: `b4u-e2e-${tag}` });
      B = await signIn(`b.${tag}@example.com`); C = await signIn(`c.${tag}@example.com`);
      for (const X of [B, C]) {
        const cus = await stripe('POST', '/customers', { email: `x.${tag}@example.com`, test_clock: clock.id, metadata: { e2e: tag } });
        const pm = await stripe('POST', '/payment_methods/pm_card_visa/attach', { customer: cus.id });
        await stripe('POST', `/customers/${cus.id}`, { invoice_settings: { default_payment_method: pm.id } });
        X.subscription = await stripe('POST', '/subscriptions', { customer: cus.id, items: [{ price: PRICE }],
          metadata: { account_id: sub(X.token) } });
        X.customer = cus.id;
      }
      for (const X of [B, C]) await waitFor('invoice.paid', async () => ((await acct(sub(X.token))).paid_until || 0) > Date.now() + 300 * DAY);
    });
    await step('advance the test clock a year -> renewal invoice.paid extends paid_until', async () => {
      const before = (await acct(sub(B.token))).paid_until;
      const target = clock.frozen_time + 366 * 86400;
      await stripe('POST', `/test_helpers/test_clocks/${clock.id}/advance`, { frozen_time: target });
      await waitFor('test clock ready', async () => (await stripe('GET', `/test_helpers/test_clocks/${clock.id}`)).status === 'ready', 180000);
      await W('POST', '/__e2e/clock', { body: { offset_ms: target * 1000 - Date.now() } });
      await waitFor('renewal invoice.paid', async () => (await acct(sub(B.token))).paid_until > before + 300 * DAY);
    });
    await step('full refund -> charge.refunded -> revoked', async () => {
      const charges = await stripe('GET', '/charges', { customer: B.customer, limit: 5 });
      must(charges.data.length, 'a charge exists');
      await stripe('POST', '/refunds', { charge: charges.data[0].id });
      await waitFor('charge.refunded', async () => (await acct(sub(B.token))).revoked === true);
    });
    await step('cancel -> customer.subscription.deleted -> free', async () => {
      await stripe('DELETE', `/subscriptions/${C.subscription.id}`);
      await waitFor('customer.subscription.deleted', async () => {
        const a = await acct(sub(C.token));
        return !a.paid_until || a.paid_until <= Date.now() + 366 * DAY;
      });
    });
    await step('forged webhook rejected by the local Worker', async () => {
      const r = await W('POST', '/stripe/webhook', { raw: '{"id":"evt_forged","type":"invoice.paid"}', headers: { 'Stripe-Signature': 't=1,v1=00' } });
      must(r.status === 400, 'status ' + r.status);
    });
  } finally {
    if (clock && !opt('keep')) await stripe('DELETE', `/test_helpers/test_clocks/${clock.id}`).catch((e) => console.log('cleanup: ' + e.message));
    if (dev) await dev.stop();
    await local.close();
    rmSync(persist, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r[1]).length;
  console.log(`\nStripe test-mode e2e: ${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
