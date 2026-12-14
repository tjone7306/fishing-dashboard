// App Store Server Notifications v2 (docs/CROSS-PLATFORM-PASS.md section 8). STUB: written against Apple's
// documented format and tested with a fake certificate chain only; never tested against Apple. Flag
// APP_STORE_NOTIFICATIONS (default "off") AND CROSS_PLATFORM_PASS "on": otherwise POST /app-store/notifications
// is the same 404 as any unknown route. Nothing is registered with Apple (Launch checklist: Tim sets the URL in
// App Store Connect).
//
// Body {signedPayload}: a JWS signed by Apple (same x5c chain check as StoreKit transactions, storekit.js). Its
// payload {notificationType, subtype, notificationUUID, data:{bundleId, environment, signedTransactionInfo}}.
// The inner signedTransactionInfo is verified the same way. Handling, for the subscription linked to a b4u.fish
// account (KV ast:<originalTransactionId>):
//   REFUND, REVOKE                    -> membership ends now (applyLapse), as a refunded link-transaction does
//   REFUND_REVERSED                   -> the transaction id is forgotten as revoked and the expiry restored
//   DID_RENEW, SUBSCRIBED, OFFER_REDEEMED, DID_CHANGE_RENEWAL_PREF -> new verified expiresDate (applyRenewal)
//   everything else (EXPIRED, DID_FAIL_TO_RENEW, GRACE_PERIOD_EXPIRED, TEST, ...) -> acknowledged, no change
//     (expiry already ends the membership on Apple's date)
// Idempotent per notificationUUID (KV asn:<uuid>, 30 days). Answers 200 when handled or ignored (Apple retries
// anything else), 400 for a bad signature or body.
import { getAccount, putAccount } from '../store.js';
import { verifySignedJws, verifyTransaction } from '../app/storekit.js';
import { DEFAULT_BUNDLE_ID } from '../app/siwa.js';
import { crossEnabled, applyLapse, applyRenewal } from './pass.js';

export const asnEnabled = (env) => crossEnabled(env) && env.APP_STORE_NOTIFICATIONS === 'on';
const RENEWAL = new Set(['DID_RENEW', 'SUBSCRIBED', 'OFFER_REDEEMED', 'DID_CHANGE_RENEWAL_PREF']);
const REVOKE = new Set(['REFUND', 'REVOKE']);

export async function handleNotification(env, body, now) {
  const sp = body && typeof body.signedPayload === 'string' && body.signedPayload.length < 60000 ? body.signedPayload : null;
  if (!sp) return [400, { error: 'bad_notification' }];
  const outer = await verifySignedJws(env, sp, now);
  if (outer.error) return [400, { error: outer.error }];
  const n = outer.payload || {};
  const type = String(n.notificationType || '');
  const uuid = typeof n.notificationUUID === 'string' && /^[0-9a-fA-F-]{36}$/.test(n.notificationUUID) ? n.notificationUUID.toLowerCase() : null;
  if (!uuid) return [400, { error: 'bad_notification' }];
  if (await env.ACCOUNTS.get('asn:' + uuid)) return [200, { ok: true, duplicate: true }];
  const done = async (result) => {
    await env.ACCOUNTS.put('asn:' + uuid, '1', { expirationTtl: 30 * 86400 });
    return [200, { ok: true, result }];
  };
  const d = n.data || {};
  if (d.bundleId !== (env.APP_BUNDLE_ID || DEFAULT_BUNDLE_ID)) return done('ignored_other_app');
  if (!REVOKE.has(type) && !RENEWAL.has(type) && type !== 'REFUND_REVERSED') return done('ignored_type');
  if (typeof d.signedTransactionInfo !== 'string') return [400, { error: 'bad_notification' }];
  const v = await verifyTransaction(env, d.signedTransactionInfo, now, { lenient: true });
  if (v.error) return v.status === 400 && /signature|bad_transaction/.test(v.error) ? [400, { error: v.error }] : done('ignored_' + v.error);
  const tx = v.tx;
  const id = await env.ACCOUNTS.get('ast:' + tx.original_transaction_id);
  const acct = id ? await getAccount(env, id) : null;
  if (!acct || !acct.app_store || acct.app_store.original_transaction_id !== tx.original_transaction_id) return done('not_linked');
  let changed = false;
  if (REVOKE.has(type)) {
    if (!tx.revocation_date) tx.revocation_date = now;
    changed = applyLapse(acct, tx, true, now).changed;
  } else if (type === 'REFUND_REVERSED') {
    const s = acct.app_store;
    if (Array.isArray(s.revoked_tx)) s.revoked_tx = s.revoked_tx.filter((x) => x !== tx.transaction_id);
    if (s.revoked && s.revoked.transaction_id === tx.transaction_id) delete s.revoked;
    changed = true;
    if (!v.revoked && !v.expired) applyRenewal(acct, tx, now);
  } else if (!v.revoked && !v.expired) changed = applyRenewal(acct, tx, now);
  if (changed) await putAccount(env, acct, now);
  return done(changed ? 'applied' : 'no_change');
}
