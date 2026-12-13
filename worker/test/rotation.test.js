// Secret rotation (docs/RUNBOOK-KEYS-AND-REFUNDS.md): dual-key verification windows.
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { signToken, verifyToken, tokenSecrets } from '../src/token.js';
import { signStripePayload } from '../src/stripe.js';
import { hmacHex } from '../src/crypto.js';
import { makeEnv, req } from './helpers.js';
import * as F from './fixtures.js';

const OLD = 'old-hmac-secret-for-tests', NEW = 'new-hmac-secret-for-tests';
const call = (env, r) => worker.fetch(r, env);
const sub = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).sub;

async function signIn(t, email, intent = 'trial') {
  const r = await call(t.env, req('POST', intent === 'restore' ? '/restore' : '/auth/start', { body: { email, turnstile: 'tok', intent } }));
  expect(r.status).toBe(200);
  const mail = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mail.text)[1];
  return (await call(t.env, req('POST', '/auth/confirm', { body: { nonce } }))).json();
}
function rotate(t, { previous = true, accountIdSecret = OLD } = {}) {
  t.env.HMAC_SECRET = NEW;
  if (previous) t.env.HMAC_SECRET_PREVIOUS = OLD; else delete t.env.HMAC_SECRET_PREVIOUS;
  if (accountIdSecret) t.env.ACCOUNT_ID_SECRET = accountIdSecret; else delete t.env.ACCOUNT_ID_SECRET;
}

describe('HMAC_SECRET rotation', () => {
  it('tokens signed with the previous secret keep working during the window and are re-issued with the new one', async () => {
    const t = makeEnv({ HMAC_SECRET: OLD });
    const j = await signIn(t, 'rotate@example.com');
    rotate(t);
    const r = await call(t.env, req('POST', '/pass/refresh', { token: j.token }));
    expect(r.status).toBe(200);
    const fresh = (await r.json()).token;
    expect(await verifyToken(NEW, fresh, Math.floor(t.now / 1000))).not.toBeNull();
    expect(await verifyToken(OLD, fresh, Math.floor(t.now / 1000))).toBeNull();
    // window closed: old tokens stop working, new ones still do
    rotate(t, { previous: false });
    expect((await call(t.env, req('POST', '/pass/refresh', { token: j.token }))).status).toBe(401);
    expect((await call(t.env, req('POST', '/pass/refresh', { token: fresh }))).status).toBe(200);
  });

  it('account ids stay the same when ACCOUNT_ID_SECRET keeps the old value (no orphaned accounts)', async () => {
    const t = makeEnv({ HMAC_SECRET: OLD });
    const before = await signIn(t, 'keep.id@example.com');
    rotate(t, { previous: true, accountIdSecret: OLD });
    const after = await signIn(t, 'keep.id@example.com', 'restore');
    expect(sub(after.token)).toBe(sub(before.token));
    expect(after.state).toBe('trial');
    // what the runbook warns about: rotating without ACCOUNT_ID_SECRET orphans the account
    rotate(t, { previous: true, accountIdSecret: null });
    const orphan = await signIn(t, 'keep.id@example.com', 'restore');
    expect(sub(orphan.token)).not.toBe(sub(before.token));
    expect(orphan.state).toBe('free');
  });

  it('reminder opt-out links signed with the previous secret work only during the window', async () => {
    const t = makeEnv({ HMAC_SECRET: OLD });
    const j = await signIn(t, 'optout.rot@example.com');
    const id = sub(j.token);
    const s = (await hmacHex(OLD, 'unsub:' + id)).slice(0, 32);
    rotate(t);
    expect((await call(t.env, req('GET', `/reminders/off?a=${id}&s=${s}`))).status).toBe(200);
    rotate(t, { previous: false });
    expect((await call(t.env, req('GET', `/reminders/off?a=${id}&s=${s}`))).status).toBe(400);
  });

  it('tokenSecrets: current first, previous second, no blanks or duplicates; no secret verifies nothing', async () => {
    expect(tokenSecrets({ HMAC_SECRET: 'a', HMAC_SECRET_PREVIOUS: 'b' })).toEqual(['a', 'b']);
    expect(tokenSecrets({ HMAC_SECRET: 'a', HMAC_SECRET_PREVIOUS: '' })).toEqual(['a']);
    expect(tokenSecrets({ HMAC_SECRET: 'a', HMAC_SECRET_PREVIOUS: 'a' })).toEqual(['a']);
    const tok = await signToken('a', { sub: 'x', st: 'trial', exp: 2000 });
    expect(await verifyToken([], tok, 1000)).toBeNull();
    expect(await verifyToken(['z', 'a'], tok, 1000)).not.toBeNull();
  });
});

describe('Stripe webhook signing secret roll', () => {
  async function post(t, event, header) {
    return call(t.env, req('POST', '/stripe/webhook', { raw: JSON.stringify(event), headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' } }));
  }
  it('during Stripe\'s overlap the header carries both signatures; the new secret alone verifies it', async () => {
    const t = makeEnv({ STRIPE_WEBHOOK_SECRET: 'whsec_new_test' });
    const e = F.chargeRefunded(false);
    const raw = JSON.stringify(e), ts = Math.floor(t.now / 1000);
    const oldSig = (await signStripePayload(raw, 'whsec_old_test', ts)).split(',')[1];
    const newSig = (await signStripePayload(raw, 'whsec_new_test', ts)).split(',')[1];
    expect((await post(t, e, `t=${ts},${oldSig},${newSig}`)).status).toBe(200);
  });
  it('STRIPE_WEBHOOK_SECRET_PREVIOUS accepts the old secret until removed', async () => {
    const t = makeEnv({ STRIPE_WEBHOOK_SECRET: 'whsec_new_test', STRIPE_WEBHOOK_SECRET_PREVIOUS: 'whsec_old_test' });
    const e1 = F.chargeRefunded(false);
    const ts = Math.floor(t.now / 1000);
    expect((await post(t, e1, await signStripePayload(JSON.stringify(e1), 'whsec_old_test', ts))).status).toBe(200);
    delete t.env.STRIPE_WEBHOOK_SECRET_PREVIOUS;
    const e2 = { ...F.chargeRefunded(true), id: 'evt_test_after_roll' };
    expect((await post(t, e2, await signStripePayload(JSON.stringify(e2), 'whsec_old_test', ts))).status).toBe(400);
    expect((await post(t, e2, await signStripePayload(JSON.stringify(e2), 'whsec_new_test', ts))).status).toBe(200);
  });
});
