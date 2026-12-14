// App Store Server Notifications v2 (docs/CROSS-PLATFORM-PASS.md section 8). POST /app-store/notifications.
// Behind CROSS_PLATFORM_PASS (default "off"): off, the path is the same 404 as any unknown route. Written against
// Apple's documented format and tested with a FAKE certificate chain and fixture payloads only; nothing has been
// sent by Apple yet and no URL is registered (Launch checklist: Tim sets it in App Store Connect).
//
// Verification, fully offline (no call to Apple):
//   - body {signedPayload}: compact JWS, ES256, x5c chain [leaf, WWDR intermediate, Apple Root CA - G3], every
//     certificate checked (src/app/storekit.js verifySignedJws, the same check StoreKit transactions get);
//   - payload.data.bundleId = APP_BUNDLE_ID; data.appAppleId = APP_APPLE_ID when that var is set;
//     data.environment Production (Sandbox only with APP_STORE_ALLOW_SANDBOX="true");
//   - the nested data.signedTransactionInfo AND data.signedRenewalInfo are separate JWS, verified the same way;
//     the transaction also passes the bundle / product / type checks (verifyTransaction lenient) and the renewal
//     info must name the same originalTransactionId.
// The subscription is found by originalTransactionId (KV ast:<id>, written by POST /app/link-transaction).
// Unknown subscription -> 200 {result:'not_linked'}, nothing stored, nothing logged about it.
//
//   SUBSCRIBED, DID_RENEW, OFFER_REDEEMED,       new verified expiresDate (applyRenewal: never shortens, clears
//   DID_CHANGE_RENEWAL_PREF, RENEWAL_EXTENDED    grace / billing retry / expired; an older period is no_change)
//   DID_CHANGE_RENEWAL_STATUS                    app_store.auto_renew from renewal info autoRenewStatus (access
//                                                unchanged; the app/pass page can say "won't renew")
//   DID_FAIL_TO_RENEW                            subtype GRACE_PERIOD: access continues to the verified
//                                                gracePeriodExpiresDate (Apple's billing grace, only when Tim
//                                                turns it on in App Store Connect); otherwise billing retry,
//                                                access ends on expiresDate as usual
//   GRACE_PERIOD_EXPIRED                         grace dropped: access ends now (back to expiresDate, past)
//   EXPIRED                                      the current period is over: app_paid_until = its expiresDate
//                                                (never later), grace dropped, app_store.expired {at, subtype}
//   REFUND, REVOKE                               membership ends now (applyLapse), as a refunded link does
//   REFUND_REVERSED                              the transaction is no longer remembered as revoked; restored
//   anything else (TEST, CONSUMPTION_REQUEST,    acknowledged, no change (RENEWAL_EXTENSION, Apple's mass
//   PRICE_INCREASE, RENEWAL_EXTENSION, ...)      extension summary, has no transaction; each account's own
//                                                RENEWAL_EXTENDED follows)
// Known limits (docs section 8): KV has no compare-and-swap, so a notification racing another write of the same
// account can lose one update (the app re-links on every launch, which re-verifies and repairs refunds/renewals);
// a wrong APP_BUNDLE_ID / APP_APPLE_ID answers 200 ignored_other_app, so Apple won't resend those.
// Idempotent per notificationUUID (KV asn:<uuid>, 30 days; written after the change is saved, so a crash in
// between lets Apple's retry finish the job and every handler is safe to run twice). Answers 200 when handled,
// ignored or a duplicate (Apple retries anything else); 400 for a bad signature or body.
import { getAccount, putAccount } from '../store.js';
import { verifySignedJws, verifyTransaction } from '../app/storekit.js';
import { DEFAULT_BUNDLE_ID } from '../app/siwa.js';
import { crossEnabled, applyLapse, applyRenewal } from './pass.js';

export const ASN_PATH = '/app-store/notifications';
export const asnEnabled = (env) => crossEnabled(env);
const RENEWAL = new Set(['DID_RENEW', 'SUBSCRIBED', 'OFFER_REDEEMED', 'DID_CHANGE_RENEWAL_PREF', 'RENEWAL_EXTENDED']);
const REVOKE = new Set(['REFUND', 'REVOKE']);
export const HANDLED = new Set([...RENEWAL, ...REVOKE, 'REFUND_REVERSED', 'DID_CHANGE_RENEWAL_STATUS', 'DID_FAIL_TO_RENEW',
  'GRACE_PERIOD_EXPIRED', 'EXPIRED']);
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_BODY = 60000;
const SUBTYPE_RE = /^[A-Z_]{1,40}$/;

/** Verified renewal info for `orig`, or {error}. Absent -> {info:null}. */
async function renewalInfo(env, d, orig, now) {
  if (d.signedRenewalInfo === undefined) return { info: null };
  if (typeof d.signedRenewalInfo !== 'string') return { error: 'bad_notification' };
  const r = await verifySignedJws(env, d.signedRenewalInfo, now);
  if (r.error) return { error: r.error };
  const p = r.payload;
  if (String(p.originalTransactionId || '') !== orig) return { error: 'bad_notification' };
  const grace = Number(p.gracePeriodExpiresDate);
  return {
    info: {
      auto_renew: p.autoRenewStatus === 1 ? true : p.autoRenewStatus === 0 ? false : null,
      grace_until: Number.isFinite(grace) && grace > 0 ? grace : null,
      signed: Number(p.signedDate) || 0,
    },
  };
}

/** The current period of the linked subscription (not an older one arriving late). */
const isCurrent = (s, tx) => tx.transaction_id === s.last_transaction_id || tx.expires >= (Number(s.expires) || 0);

export async function handleNotification(env, body, now) {
  const sp = body && typeof body.signedPayload === 'string' && body.signedPayload.length < MAX_BODY ? body.signedPayload : null;
  if (!sp) return [400, { error: 'bad_notification' }];
  const outer = await verifySignedJws(env, sp, now, MAX_BODY);
  if (outer.error) return [400, { error: outer.error }];
  const n = outer.payload || {};
  const type = String(n.notificationType || '');
  const subtype = typeof n.subtype === 'string' && SUBTYPE_RE.test(n.subtype) ? n.subtype : null;
  const uuid = typeof n.notificationUUID === 'string' && UUID_RE.test(n.notificationUUID) ? n.notificationUUID.toLowerCase() : null;
  if (!uuid || !type) return [400, { error: 'bad_notification' }];
  if (await env.ACCOUNTS.get('asn:' + uuid)) return [200, { ok: true, duplicate: true }];
  const done = async (result) => {
    await env.ACCOUNTS.put('asn:' + uuid, '1', { expirationTtl: 30 * 86400 });
    return [200, { ok: true, result }];
  };
  const d = n.data && typeof n.data === 'object' ? n.data : {};
  if (d.bundleId !== (env.APP_BUNDLE_ID || DEFAULT_BUNDLE_ID)) return done('ignored_other_app');
  if (env.APP_APPLE_ID && d.appAppleId !== undefined && String(d.appAppleId) !== String(env.APP_APPLE_ID)) return done('ignored_other_app');
  if ((d.environment || 'Production') !== 'Production' && env.APP_STORE_ALLOW_SANDBOX !== 'true') return done('ignored_sandbox');
  if (!HANDLED.has(type)) return done('ignored_type');
  if (typeof d.signedTransactionInfo !== 'string') return [400, { error: 'bad_notification' }];
  const v = await verifyTransaction(env, d.signedTransactionInfo, now, { lenient: true });
  if (v.error) return v.status === 400 && /signature|bad_transaction/.test(v.error) ? [400, { error: v.error }] : done('ignored_' + v.error);
  const tx = v.tx;
  const ri = await renewalInfo(env, d, tx.original_transaction_id, now);
  if (ri.error) return [400, { error: ri.error }];
  const id = await env.ACCOUNTS.get('ast:' + tx.original_transaction_id);
  const acct = id ? await getAccount(env, id) : null;
  if (!acct || !acct.app_store || acct.app_store.original_transaction_id !== tx.original_transaction_id) return done('not_linked');
  const s = acct.app_store;
  let changed = false;
  // Auto-renew status: only from renewal info signed after the one we last used (a late retry can't flip it back).
  if (ri.info && ri.info.auto_renew !== null && ri.info.signed >= (Number(s.renewal_signed) || 0)) {
    if (s.auto_renew !== ri.info.auto_renew || s.renewal_signed !== ri.info.signed) changed = true;
    s.auto_renew = ri.info.auto_renew;
    s.renewal_signed = ri.info.signed;
  }
  if (REVOKE.has(type)) {
    if (!tx.revocation_date) tx.revocation_date = now;
    changed = applyLapse(acct, tx, true, now).changed || changed;
  } else if (type === 'REFUND_REVERSED') {
    if (Array.isArray(s.revoked_tx)) s.revoked_tx = s.revoked_tx.filter((x) => x !== tx.transaction_id);
    if (s.revoked && s.revoked.transaction_id === tx.transaction_id) delete s.revoked;
    changed = true;
    if (!v.revoked && !v.expired) applyRenewal(acct, tx, now, { restore: true });
  } else if (RENEWAL.has(type)) {
    if (!v.revoked && !v.expired) changed = applyRenewal(acct, tx, now) || changed;
  } else if (type === 'DID_FAIL_TO_RENEW') {
    const g = ri.info && ri.info.grace_until;
    if (!s.revoked && isCurrent(s, tx)) {
      s.billing_retry = true;
      if (subtype === 'GRACE_PERIOD' && g && g > (Number(s.expires) || 0) && g !== s.grace_until) {
        s.grace_until = g;
        acct.app_paid_until = g;
      }
      s.checked_at = now;
      changed = true;
    }
  } else if (type === 'GRACE_PERIOD_EXPIRED') {
    if (s.grace_until && isCurrent(s, tx)) {
      delete s.grace_until;
      if (!s.revoked) acct.app_paid_until = Math.min(Number(acct.app_paid_until) || 0, Number(s.expires) || 0) || null;
      s.checked_at = now;
      changed = true;
    }
  } else if (type === 'EXPIRED') {
    if (isCurrent(s, tx) && !s.revoked) {
      const end = Math.min(Number(s.expires) || tx.expires, now); // ends on Apple's date, never later than now
      delete s.grace_until;
      delete s.billing_retry;
      s.expired = { at: end, subtype };
      acct.app_paid_until = Math.min(Number(acct.app_paid_until) || 0, end) || null;
      s.checked_at = now;
      changed = true;
    }
  }
  // DID_CHANGE_RENEWAL_STATUS: only the auto-renew status (above) changes.
  if (changed) await putAccount(env, acct, now);
  return done(changed ? 'applied' : 'no_change');
}
