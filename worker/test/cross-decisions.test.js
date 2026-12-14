// Cross-platform pass DECISIONS (Dec 13 2026 9:44 PM; docs/CROSS-PLATFORM-PASS.md sections 2, 3.1, 8):
//   1. an active App Store 7-day trial unlocks the app AND the website (still no web trial for the app);
//   2. web Stripe checkout refused while an App Store subscription/trial is active; /app/entitlement tells the
//      app when the web pass already covers it (purchase.*);
//   3. App Store Server Notifications v2: verified JWS (outer + nested), every handled type, idempotent per UUID.
// Apple, Stripe and email are faked; fixture notifications are signed with a FAKE Apple-shaped chain.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fakeChain, signTransaction, txPayload } from './app-fakes.js';
import {
  DAY, call, J, crossEnv, appCall, webCall, appIn, webIn, acctOf, linkTx, entitlementOf, webState, notify,
  uuid, setAcctFields,
} from './cross-helpers.js';
import { req } from './helpers.js';

const REFUSED = "You already have B4UFish through the App Store, so you're all set.";
const ORIG = '2000000111111111';

/** App install signed in and linked to the default fixture subscription (expires in 364 days). */
async function linked(t, email, over = {}) {
  const s = await appIn(t, email);
  const { r } = await linkTx(t, s, over);
  expect(r.status).toBe(200);
  return s;
}

// ---------------------------------------------------------------------------------------------
describe('DECISIONS 1: the App Store 7-day trial unlocks both', () => {
  it('trial transaction (offerType 1): app + website unlocked, app.trial true; ends on Apple\'s date', async () => {
    const t = await crossEnv();
    const s = await linked(t, 'trial1@example.com', { offerType: 1, offerDiscountType: 'FREE_TRIAL', expiresDate: t.now + 7 * DAY });
    const e = await entitlementOf(t, s);
    expect(e).toMatchObject({ active: true, source: 'app', paid_until: t.now + 7 * DAY, app: { active: true, trial: true, until: t.now + 7 * DAY } });
    const w = await webIn(t, 'trial1@example.com');
    expect(w.confirm).toMatchObject({ state: 'paid', source: 'app', until: t.now + 7 * DAY });
    t.advance(7 * DAY + 1000);
    expect(await entitlementOf(t, s)).toMatchObject({ active: false, source: 'none', app: { active: false, trial: false } });
    expect(await webState(t, w, 'trial1@example.com')).not.toBe('paid');
  });

  it('a PAID introductory offer (offerDiscountType PAY_UP_FRONT) unlocks both but is not marked as the trial', async () => {
    const t = await crossEnv();
    const s = await linked(t, 'intro@example.com', { offerType: 1, offerDiscountType: 'PAY_UP_FRONT' });
    expect(await entitlementOf(t, s)).toMatchObject({ active: true, app: { trial: false } });
  });

  it('a trial that converts (DID_RENEW without offerType) drops the trial marker', async () => {
    const t = await crossEnv();
    const s = await linked(t, 'trial2@example.com', { offerType: 1, expiresDate: t.now + 7 * DAY });
    const { r } = await notify(t, 'DID_RENEW', { tx: { transactionId: '2000000200000002', expiresDate: t.now + 372 * DAY } });
    expect(r.result).toBe('applied');
    expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: t.now + 372 * DAY, app: { trial: false } });
  });

  it('a web trial still does not unlock the app (no web trial for the app)', async () => {
    const t = await crossEnv();
    await webIn(t, 'webtrial@example.com');
    const s = await appIn(t, 'webtrial@example.com');
    expect(await entitlementOf(t, s)).toMatchObject({ active: false, source: 'none', trial: { active: true } });
  });

  it('flag off: the trial transaction never unlocks the website and the record keeps today\'s shape', async () => {
    const t = await crossEnv({ cross: 'off' });
    const s = await linked(t, 'trialoff@example.com', { offerType: 1, expiresDate: t.now + 7 * DAY });
    expect(Object.keys((await acctOf(t, 'trialoff@example.com')).app_store).sort()).toEqual(
      ['environment', 'expires', 'last_transaction_id', 'linked_at', 'checked_at', 'original_transaction_id', 'product_id', 'source'].sort());
    expect(s).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------
describe('DECISIONS 2: no double billing', () => {
  it('web checkout refused while the App Store subscription or trial is active, with the agreed message', async () => {
    const t = await crossEnv();
    const s = await linked(t, 'co1@example.com', { offerType: 1, expiresDate: t.now + 7 * DAY });
    const w = await webIn(t, 'co1@example.com');
    expect(await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev })).toEqual({ status: 409, error: 'already_paid', source: 'app', message: REFUSED });
    expect((await entitlementOf(t, s)).purchase).toEqual({ iap_allowed: true, iap_message: null, web_checkout_allowed: false, web_checkout_message: REFUSED });
    // trial over: checkout opens again (Stripe faked)
    t.advance(8 * DAY);
    const again = await webIn(t, 'co1@example.com', w.dev);
    const co = await webCall(t, 'POST', '/checkout', { token: again.token, dev: w.dev });
    expect(co.status).toBe(200);
    expect(co.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });

  it('refused also when the web pass is paid without a Stripe subscription id but the App Store is active', async () => {
    const t = await crossEnv();
    await linked(t, 'co2@example.com');
    const w = await webIn(t, 'co2@example.com');
    await setAcctFields(t, 'co2@example.com', { paid_until: t.now + 10 * DAY });
    expect(await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev })).toMatchObject({ status: 409, source: 'app', message: REFUSED });
  });

  it('refunded App Store subscription: checkout allowed again', async () => {
    const t = await crossEnv();
    await linked(t, 'co3@example.com');
    const w = await webIn(t, 'co3@example.com');
    await notify(t, 'REFUND', { tx: { revocationDate: t.now - 10, revocationReason: 0 } });
    expect((await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev })).status).toBe(200);
  });

  it('flag off: an App Store link changes nothing about web checkout (today: goes to Stripe)', async () => {
    const t = await crossEnv({ cross: 'off' });
    await linked(t, 'cooff@example.com');
    const w = await webIn(t, 'cooff@example.com');
    const co = await webCall(t, 'POST', '/checkout', { token: w.token, dev: w.dev });
    expect(co.status).toBe(200);
    expect(co.message).toBeUndefined();
  });

  it('app side: web pass active -> iap_allowed false with "already active via web pass"; both / none -> allowed', async () => {
    const t = await crossEnv();
    await webIn(t, 'iap@example.com');
    await setAcctFields(t, 'iap@example.com', { paid_until: t.now + 300 * DAY, subscription_id: 'sub_1', customer_id: 'cus_1' });
    const s = await appIn(t, 'iap@example.com');
    expect((await entitlementOf(t, s)).purchase).toEqual({
      iap_allowed: false, iap_message: 'Already active via your b4u.fish web pass.', web_checkout_allowed: true, web_checkout_message: null,
    });
    await linkTx(t, s);
    expect((await entitlementOf(t, s)).purchase).toMatchObject({ iap_allowed: true, web_checkout_allowed: false });
    const t2 = await crossEnv();
    const s2 = await appIn(t2, 'none@example.com');
    expect((await entitlementOf(t2, s2)).purchase).toEqual({ iap_allowed: true, iap_message: null, web_checkout_allowed: true, web_checkout_message: null });
  });
});

// ---------------------------------------------------------------------------------------------
describe('DECISIONS 3: App Store Server Notifications v2 (POST /app-store/notifications)', () => {
  describe('flag', () => {
    it('wrangler ships it off: CROSS_PLATFORM_PASS off and no separate switch to forget', () => {
      const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
      expect(/^CROSS_PLATFORM_PASS = "off"$/m.test(toml)).toBe(true);
      expect(/^APP_STORE_NOTIFICATIONS\s*=/m.test(toml)).toBe(false);
    });
    for (const flag of [undefined, 'off', 'true', 'ON']) {
      it(`CROSS_PLATFORM_PASS=${flag}: 404 like any unknown route, account untouched (even with the old APP_STORE_NOTIFICATIONS=on)`, async () => {
        const t = await crossEnv({ cross: flag });
        t.env.APP_STORE_NOTIFICATIONS = 'on';
        await linked(t, 'asnoff@example.com');
        const before = JSON.stringify(await acctOf(t, 'asnoff@example.com'));
        expect((await notify(t, 'REFUND', { tx: { revocationDate: t.now } })).r).toEqual({ status: 404, error: 'not_found' });
        expect(await J(await call(t.env, req('POST', '/app-store/nope', { body: {} })))).toEqual({ status: 404, error: 'not_found' });
        expect(JSON.stringify(await acctOf(t, 'asnoff@example.com'))).toBe(before);
      });
    }
    it('GET on the path is not the handler', async () => {
      const t = await crossEnv();
      expect((await J(await call(t.env, req('GET', '/app-store/notifications')))).status).not.toBe(200);
    });
  });

  describe('verification', () => {
    it('outer payload signed by a chain that does not end at the trusted root: 400, nothing changes', async () => {
      const t = await crossEnv();
      await linked(t, 'v1@example.com');
      const other = await fakeChain(t.now);
      expect((await notify(t, 'REFUND', { chain: other, tx: { revocationDate: t.now } })).r).toEqual({ status: 400, error: 'bad_signature' });
      expect((await acctOf(t, 'v1@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    });
    it('nested signedTransactionInfo or signedRenewalInfo from another chain: 400', async () => {
      const t = await crossEnv();
      await linked(t, 'v2@example.com');
      const other = await fakeChain(t.now);
      expect((await notify(t, 'REFUND', { txChain: other, tx: { revocationDate: t.now } })).r).toEqual({ status: 400, error: 'bad_signature' });
      expect((await notify(t, 'DID_CHANGE_RENEWAL_STATUS', { renewalChain: other, renewal: { autoRenewStatus: 0 } })).r).toEqual({ status: 400, error: 'bad_signature' });
      expect((await acctOf(t, 'v2@example.com')).app_store.auto_renew).toBeUndefined();
    });
    it('renewal info for another subscription: 400', async () => {
      const t = await crossEnv();
      await linked(t, 'v3@example.com');
      expect((await notify(t, 'DID_CHANGE_RENEWAL_STATUS', { renewal: { originalTransactionId: '2000000999999999', autoRenewStatus: 0 } })).r)
        .toEqual({ status: 400, error: 'bad_notification' });
    });
    it('chain problems: leaf not signed by the intermediate, missing Apple marker extensions, expired leaf, wrong alg', async () => {
      const t = await crossEnv();
      await linked(t, 'v4@example.com');
      for (const opts of [{ leafSignedBy: 'stranger' }, { leafExt: false }, { midExt: false }, { midCA: false }]) {
        const bad = await fakeChain(t.now, opts);
        t.env.__appleRootsDer = [t.chain.root, bad.root];
        expect((await notify(t, 'REFUND', { chain: bad, tx: { revocationDate: t.now } })).r, JSON.stringify(opts)).toEqual({ status: 400, error: 'bad_signature' });
      }
      const old = await fakeChain(t.now, { leafNotAfter: t.now - DAY });
      t.env.__appleRootsDer = [t.chain.root, old.root];
      expect((await notify(t, 'REFUND', { chain: old, tx: { revocationDate: t.now } })).r).toEqual({ status: 400, error: 'bad_signature' });
      const hs = await signTransaction(t.chain, { notificationType: 'REFUND', notificationUUID: uuid(), data: {} }, { alg: 'ES384' });
      expect((await notify(t, 'REFUND', { raw: hs })).r).toEqual({ status: 400, error: 'bad_signature' });
      expect((await acctOf(t, 'v4@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    });
    it('tampered payload (signature no longer matches): 400', async () => {
      const t = await crossEnv();
      const jws = await signTransaction(t.chain, { notificationType: 'TEST', notificationUUID: uuid(), data: { bundleId: 'com.tim.lakeglance' } });
      const [h, , sig] = jws.split('.');
      const forged = Buffer.from(JSON.stringify({ notificationType: 'REFUND', notificationUUID: uuid(), data: { bundleId: 'com.tim.lakeglance' } })).toString('base64url');
      expect((await notify(t, 'REFUND', { raw: `${h}.${forged}.${sig}` })).r).toEqual({ status: 400, error: 'bad_signature' });
    });
    it('bad bodies: missing, not a JWS, oversize, bad or missing notificationUUID, missing transaction', async () => {
      const t = await crossEnv();
      const post = async (b) => J(await call(t.env, req('POST', '/app-store/notifications', { body: b })));
      expect(await post({})).toEqual({ status: 400, error: 'bad_notification' });
      expect(await post({ signedPayload: 42 })).toEqual({ status: 400, error: 'bad_notification' });
      expect(await post({ signedPayload: 'a'.repeat(70000) })).toEqual({ status: 400, error: 'bad_notification' });
      expect(await post({ signedPayload: 'not.a.jws!' })).toEqual({ status: 400, error: 'bad_transaction' });
      expect((await notify(t, 'REFUND', { id: 'not-a-uuid' })).r).toEqual({ status: 400, error: 'bad_notification' });
      const noTx = await signTransaction(t.chain, { notificationType: 'REFUND', notificationUUID: uuid(), data: { bundleId: 'com.tim.lakeglance', environment: 'Production' } });
      expect((await notify(t, 'REFUND', { raw: noTx })).r).toEqual({ status: 400, error: 'bad_notification' });
    });
    it('another app, another App Apple ID, Sandbox, other product: acknowledged (200) and ignored', async () => {
      const t = await crossEnv();
      await linked(t, 'v5@example.com');
      const refund = { tx: { revocationDate: t.now } };
      expect((await notify(t, 'REFUND', { ...refund, data: { bundleId: 'com.other.app' } })).r).toEqual({ status: 200, ok: true, result: 'ignored_other_app' });
      t.env.APP_APPLE_ID = '6700000001';
      expect((await notify(t, 'REFUND', refund)).r.result).toBe('ignored_other_app');
      t.env.APP_APPLE_ID = '6700000000';
      expect((await notify(t, 'REFUND', { ...refund, data: { environment: 'Sandbox' } })).r.result).toBe('ignored_sandbox');
      expect((await notify(t, 'REFUND', { tx: { revocationDate: t.now, productId: 'com.tim.other' } })).r.result).toBe('ignored_wrong_product');
      expect((await acctOf(t, 'v5@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
      // Sandbox allowed only with APP_STORE_ALLOW_SANDBOX=true (TestFlight testing)
      t.env.APP_STORE_ALLOW_SANDBOX = 'true';
      expect((await notify(t, 'REFUND', { tx: { revocationDate: t.now, environment: 'Sandbox' }, data: { environment: 'Sandbox' } })).r.result).toBe('applied');
    });
    it('unknown subscription: 200 not_linked, nothing stored about it', async () => {
      const t = await crossEnv();
      const keysBefore = t.env.ACCOUNTS.m.size;
      const { r } = await notify(t, 'DID_RENEW', { tx: { originalTransactionId: '2000000777777777' }, renewal: { originalTransactionId: '2000000777777777' } });
      expect(r).toEqual({ status: 200, ok: true, result: 'not_linked' });
      expect(await t.env.ACCOUNTS.get('ast:2000000777777777')).toBeNull();
      expect(t.env.ACCOUNTS.m.size).toBe(keysBefore + 1); // only the asn:<uuid> marker
    });
    it('types we do not act on (TEST, PRICE_INCREASE, CONSUMPTION_REQUEST, RENEWAL_EXTENSION): 200 ignored_type', async () => {
      const t = await crossEnv();
      await linked(t, 'v6@example.com');
      for (const type of ['TEST', 'PRICE_INCREASE', 'CONSUMPTION_REQUEST', 'RENEWAL_EXTENSION', 'SOMETHING_NEW']) {
        expect((await notify(t, type)).r, type).toEqual({ status: 200, ok: true, result: 'ignored_type' });
      }
    });
  });

  describe('idempotency', () => {
    it('same notificationUUID twice (any case): the second is a 200 duplicate no-op, even with different content', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'idem@example.com');
      const id = uuid();
      expect((await notify(t, 'DID_RENEW', { id, tx: { transactionId: '2000000200000010', expiresDate: t.now + 729 * DAY } })).r.result).toBe('applied');
      const rec = JSON.stringify(await acctOf(t, 'idem@example.com'));
      expect((await notify(t, 'DID_RENEW', { id })).r).toEqual({ status: 200, ok: true, duplicate: true });
      expect((await notify(t, 'REFUND', { id: id.toUpperCase(), tx: { revocationDate: t.now } })).r).toEqual({ status: 200, ok: true, duplicate: true });
      expect(JSON.stringify(await acctOf(t, 'idem@example.com'))).toBe(rec);
      expect((await entitlementOf(t, s)).paid_until).toBe(t.now + 729 * DAY);
    });
    it('an ignored notification is also remembered (Apple retries get the same 200)', async () => {
      const t = await crossEnv();
      const id = uuid();
      expect((await notify(t, 'TEST', { id })).r.result).toBe('ignored_type');
      expect((await notify(t, 'TEST', { id })).r).toEqual({ status: 200, ok: true, duplicate: true });
    });
    it('a 400 is not remembered (a correctly signed retry with the same UUID is handled)', async () => {
      const t = await crossEnv();
      await linked(t, 'idem2@example.com');
      const id = uuid();
      expect((await notify(t, 'REFUND', { id, chain: await fakeChain(t.now), tx: { revocationDate: t.now } })).r.status).toBe(400);
      expect((await notify(t, 'REFUND', { id, tx: { revocationDate: t.now } })).r.result).toBe('applied');
    });
  });

  describe('types', () => {
    it('DID_RENEW / SUBSCRIBED / OFFER_REDEEMED / DID_CHANGE_RENEWAL_PREF extend to the new verified expiry; web pass follows', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'renew@example.com');
      const w = await webIn(t, 'renew@example.com');
      let exp = t.now + 364 * DAY;
      for (const [i, type] of ['DID_RENEW', 'SUBSCRIBED', 'OFFER_REDEEMED', 'DID_CHANGE_RENEWAL_PREF', 'RENEWAL_EXTENDED'].entries()) {
        exp += 30 * DAY;
        expect((await notify(t, type, { tx: { transactionId: '20000003000000' + i, expiresDate: exp } })).r.result, type).toBe('applied');
        expect((await acctOf(t, 'renew@example.com')).app_paid_until).toBe(exp);
      }
      expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: exp, source: 'app' });
      // late, older renewal: no change; renewal never shortens
      expect((await notify(t, 'DID_RENEW', { tx: { transactionId: '2000000300000099', expiresDate: t.now + 100 * DAY } })).r.result).toBe('no_change');
      // past the first expiry the website still opens on the renewed period
      t.advance(400 * DAY);
      expect(await webState(t, w, 'renew@example.com')).toBe('paid');
    });

    it('DID_RENEW for an expired or revoked transaction does not extend', async () => {
      const t = await crossEnv();
      await linked(t, 'renew2@example.com');
      expect((await notify(t, 'DID_RENEW', { renewal: false, tx: { transactionId: '2000000300000201', expiresDate: t.now - DAY } })).r.result).toBe('no_change');
      expect((await notify(t, 'DID_RENEW', { renewal: false, tx: { transactionId: '2000000300000202', expiresDate: t.now + 999 * DAY, revocationDate: t.now } })).r.result).toBe('no_change');
      expect((await acctOf(t, 'renew2@example.com')).app_paid_until).toBe(t.now + 364 * DAY);
    });

    it('DID_CHANGE_RENEWAL_STATUS: auto-renew off/on is recorded (app.will_renew); access unchanged', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'status@example.com');
      expect((await entitlementOf(t, s)).app.will_renew).toBeNull();
      expect((await notify(t, 'DID_CHANGE_RENEWAL_STATUS', { subtype: 'AUTO_RENEW_DISABLED', renewal: { autoRenewStatus: 0 } })).r.result).toBe('applied');
      expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: t.now + 364 * DAY, app: { will_renew: false } });
      expect((await notify(t, 'DID_CHANGE_RENEWAL_STATUS', { subtype: 'AUTO_RENEW_DISABLED', renewal: { autoRenewStatus: 0 } })).r.result).toBe('no_change');
      expect((await notify(t, 'DID_CHANGE_RENEWAL_STATUS', { subtype: 'AUTO_RENEW_ENABLED', renewal: { autoRenewStatus: 1 } })).r.result).toBe('applied');
      expect((await entitlementOf(t, s)).app.will_renew).toBe(true);
      // a late retry of an OLDER notification (renewal info signed earlier) can't flip it back
      expect((await notify(t, 'DID_RENEW', { renewal: { autoRenewStatus: 0, signedDate: t.now - 60 * 60e3 }, tx: { expiresDate: t.now + 364 * DAY } })).r.result).toBe('no_change');
      expect((await entitlementOf(t, s)).app.will_renew).toBe(true);
      // a re-link of the same subscription keeps the status
      await linkTx(t, s);
      expect((await entitlementOf(t, s)).app.will_renew).toBe(true);
    });

    it('EXPIRED: access ends on Apple\'s date; app gets inactive, website falls back; a stale EXPIRED after a renewal is ignored', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'exp@example.com', { expiresDate: t.now + 10 * DAY });
      const w = await webIn(t, 'exp@example.com');
      t.advance(10 * DAY + 60e3);
      const { r } = await notify(t, 'EXPIRED', { subtype: 'VOLUNTARY', tx: { expiresDate: t.now - 60e3 }, renewal: { autoRenewStatus: 0 } });
      expect(r.result).toBe('applied');
      const a = await acctOf(t, 'exp@example.com');
      expect(a.app_paid_until).toBe(t.now - 60e3);
      expect(a.app_store.expired).toEqual({ at: t.now - 60e3, subtype: 'VOLUNTARY' });
      expect(await entitlementOf(t, s)).toMatchObject({ active: false, source: 'none', app: { will_renew: false } });
      expect(await webState(t, w, 'exp@example.com')).not.toBe('paid');
      // resubscribe (new period) then a late EXPIRED for the OLD period: no change
      expect((await notify(t, 'SUBSCRIBED', { subtype: 'RESUBSCRIBE', tx: { transactionId: '2000000400000001', expiresDate: t.now + 365 * DAY } })).r.result).toBe('applied');
      expect((await acctOf(t, 'exp@example.com')).app_store.expired).toBeUndefined();
      expect((await notify(t, 'EXPIRED', { subtype: 'VOLUNTARY', tx: { expiresDate: t.now - 60e3 } })).r.result).toBe('no_change');
      expect((await entitlementOf(t, s)).active).toBe(true);
    });

    it('EXPIRED delivered before the stored expiry (billing retry gave up early): access ends now, never later', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'exp2@example.com');
      expect((await notify(t, 'EXPIRED', { subtype: 'BILLING_RETRY' })).r.result).toBe('applied');
      expect((await acctOf(t, 'exp2@example.com')).app_paid_until).toBe(t.now);
      expect((await entitlementOf(t, s)).active).toBe(false);
    });

    it('DID_FAIL_TO_RENEW + GRACE_PERIOD: access continues to the verified grace end, then GRACE_PERIOD_EXPIRED ends it', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'grace@example.com', { expiresDate: t.now + 2 * DAY });
      const w = await webIn(t, 'grace@example.com');
      const graceEnd = t.now + 2 * DAY + 16 * DAY;
      const { r } = await notify(t, 'DID_FAIL_TO_RENEW', { subtype: 'GRACE_PERIOD', tx: { expiresDate: t.now + 2 * DAY }, renewal: { gracePeriodExpiresDate: graceEnd, isInBillingRetryPeriod: true } });
      expect(r.result).toBe('applied');
      t.advance(5 * DAY); // past expiresDate, inside grace
      expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: graceEnd, app: { active: true, grace_until: graceEnd } });
      expect(await webState(t, w, 'grace@example.com')).toBe('paid');
      expect((await notify(t, 'GRACE_PERIOD_EXPIRED', { tx: { expiresDate: t.now - 3 * DAY } })).r.result).toBe('applied');
      expect(await entitlementOf(t, s)).toMatchObject({ active: false, app: { grace_until: null } });
      expect(await webState(t, w, 'grace@example.com')).not.toBe('paid');
      // a second GRACE_PERIOD_EXPIRED: nothing left to change
      expect((await notify(t, 'GRACE_PERIOD_EXPIRED', { tx: { expiresDate: t.now - 3 * DAY } })).r.result).toBe('no_change');
    });

    it('DID_FAIL_TO_RENEW without grace: billing retry noted, access still ends on expiresDate; recovery renews', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'retry@example.com', { expiresDate: t.now + DAY });
      expect((await notify(t, 'DID_FAIL_TO_RENEW', { tx: { expiresDate: t.now + DAY }, renewal: { isInBillingRetryPeriod: true } })).r.result).toBe('applied');
      expect((await acctOf(t, 'retry@example.com')).app_store.billing_retry).toBe(true);
      t.advance(DAY + 1000);
      expect((await entitlementOf(t, s)).active).toBe(false);
      expect((await notify(t, 'DID_RENEW', { subtype: 'BILLING_RECOVERY', tx: { transactionId: '2000000500000001', expiresDate: t.now + 365 * DAY } })).r.result).toBe('applied');
      const a = await acctOf(t, 'retry@example.com');
      expect(a.app_store.billing_retry).toBeUndefined();
      expect((await entitlementOf(t, s))).toMatchObject({ active: true, paid_until: t.now + 365 * DAY });
    });

    it('grace end before the stored expiry is ignored (never shortens; never extends past Apple\'s grace date)', async () => {
      const t = await crossEnv();
      await linked(t, 'grace2@example.com');
      await notify(t, 'DID_FAIL_TO_RENEW', { subtype: 'GRACE_PERIOD', renewal: { gracePeriodExpiresDate: t.now + 10 * DAY } });
      const a = await acctOf(t, 'grace2@example.com');
      expect(a.app_paid_until).toBe(t.now + 364 * DAY);
      expect(a.app_store.grace_until).toBeUndefined();
    });

    it('REFUND and REVOKE end access at once on app and web; REFUND_REVERSED restores it', async () => {
      for (const type of ['REFUND', 'REVOKE']) {
        const t = await crossEnv();
        const s = await linked(t, 'rf@example.com');
        const w = await webIn(t, 'rf@example.com');
        expect(await webState(t, w, 'rf@example.com')).toBe('paid');
        const { r } = await notify(t, type, { tx: { revocationDate: t.now - 5, revocationReason: 1 } });
        expect(r.result, type).toBe('applied');
        const a = await acctOf(t, 'rf@example.com');
        expect(a.app_paid_until).toBeNull();
        expect(a.app_store.revoked).toMatchObject({ reason: 1, at: t.now - 5 });
        expect(await entitlementOf(t, s)).toMatchObject({ active: false, app: { revoked: true } });
        expect(await webState(t, w, 'rf@example.com')).not.toBe('paid');
        // the pre-refund JWS can't bring it back through link-transaction
        const old = await signTransaction(t.chain, txPayload(t.now));
        expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: old } })).status).toBe(402);
        expect((await notify(t, 'REFUND_REVERSED')).r.result).toBe('applied');
        expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: t.now + 364 * DAY });
      }
    });

    it('a refund of an OLDER period does not cancel the current paid renewal', async () => {
      const t = await crossEnv();
      const s = await linked(t, 'oldrf@example.com');
      await notify(t, 'DID_RENEW', { tx: { transactionId: '2000000600000002', expiresDate: t.now + 729 * DAY } });
      expect((await notify(t, 'REFUND', { tx: { transactionId: '2000000123456789', revocationDate: t.now } })).r.result).toBe('applied');
      expect(await entitlementOf(t, s)).toMatchObject({ active: true, paid_until: t.now + 729 * DAY });
    });
  });
});
