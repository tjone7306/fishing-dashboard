// StoreKit 2 signed transaction (JWS) verification (docs/chat-api.md section 14.4).
//
// The app sends Transaction.jsonRepresentation's JWS (VerificationResult.jwsRepresentation). We check,
// fully offline (no call to Apple):
//   1. header alg ES256 with an x5c chain of exactly 3 certificates [leaf, intermediate, root];
//   2. the root is byte-for-byte Apple Root CA - G3 (embedded public cert, apple-root.js);
//   3. intermediate signed by the root, leaf signed by the intermediate (ECDSA P-256/P-384),
//      intermediate is a CA, issuer/subject names chain, every cert valid at the JWS signedDate,
//      Apple's marker extensions present (leaf 1.2.840.113635.100.6.11.1, intermediate 1.2.840.113635.100.6.2.1);
//   4. the JWS signature with the leaf key;
//   5. the payload: bundleId, productId, auto-renewable type, environment (Production; Sandbox only with
//      APP_STORE_ALLOW_SANDBOX="true"), not revoked, not expired.
// Tests inject a fake root with env.__appleRootsDer (a list of DER bytes); production always uses G3.
import { decodeJws, parseCert, certKey, verifyCertSignature, verifyJwsEs256, b64ToBytes, bytesEqual } from './jose.js';
import { APPLE_ROOT_CA_G3_B64 } from './apple-root.js';
import { DEFAULT_BUNDLE_ID } from './siwa.js';

export const DEFAULT_PRODUCT_IDS = 'com.tim.lakeglance.yearly';
export const OID_LEAF_RECEIPT = '1.2.840.113635.100.6.11.1';
export const OID_WWDR_INTERMEDIATE = '1.2.840.113635.100.6.2.1';
const ROOT_G3 = b64ToBytes(APPLE_ROOT_CA_G3_B64);
const SKEW_MS = 5 * 60e3;

const trustedRoots = (env) => (Array.isArray(env.__appleRootsDer) ? env.__appleRootsDer : [ROOT_G3]);
export const productIds = (env) => String(env.APP_STORE_PRODUCT_IDS || DEFAULT_PRODUCT_IDS).split(',').map((s) => s.trim()).filter(Boolean);

/** Verify the signature + chain only. Returns {payload} or {error}. */
export async function verifySignedJws(env, jws, now, maxLen = 20000) {
  const d = decodeJws(jws, maxLen);
  if (!d) return { error: 'bad_transaction' };
  const x5c = d.header.x5c;
  if (d.header.alg !== 'ES256' || !Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((c) => typeof c === 'string' && c.length < 8000)) {
    return { error: 'bad_signature' };
  }
  let leaf, mid, root;
  try { [leaf, mid, root] = x5c.map((c) => parseCert(b64ToBytes(c))); } catch (e) { return { error: 'bad_signature' }; }
  if (!trustedRoots(env).some((r) => bytesEqual(r, root.der))) return { error: 'bad_signature' };
  // Certificates are checked at the time Apple signed the JWS (a transaction stays valid after the
  // leaf certificate rolls over), but that time may not be in the future.
  const sd = Number(d.payload.signedDate);
  const at = Number.isFinite(sd) && sd > 0 && sd <= now + SKEW_MS ? sd : now;
  for (const c of [leaf, mid, root]) if (!(c.notBefore <= at && at <= c.notAfter)) return { error: 'bad_signature' };
  if (!bytesEqual(leaf.issuer, mid.subject) || !bytesEqual(mid.issuer, root.subject)) return { error: 'bad_signature' };
  if (!mid.isCA || !mid.extensions.has(OID_WWDR_INTERMEDIATE) || !leaf.extensions.has(OID_LEAF_RECEIPT)) return { error: 'bad_signature' };
  if (!(await verifyCertSignature(mid, root)) || !(await verifyCertSignature(leaf, mid))) return { error: 'bad_signature' };
  let key;
  try { key = await certKey(leaf); } catch (e) { key = null; }
  if (!key || leaf.curve !== '1.2.840.10045.3.1.7' || !(await verifyJwsEs256(d, key))) return { error: 'bad_signature' };
  return { payload: d.payload };
}

/**
 * Full check of a subscription transaction. Returns
 * {tx: {original_transaction_id, transaction_id, product_id, expires, environment, app_account_token}}
 * or {error, status}.
 * lenient (CROSS_PLATFORM_PASS on, docs/CROSS-PLATFORM-PASS.md section 5): a revoked or expired transaction that
 * passes every other check comes back as {tx, revoked: bool, expired: bool} (tx also has revocation_date /
 * revocation_reason) so the caller can clear a refunded membership; the signature checks are the same.
 */
export async function verifyTransaction(env, jws, now, { lenient = false } = {}) {
  const v = await verifySignedJws(env, jws, now);
  if (v.error) return { error: v.error, status: 400 };
  const p = v.payload;
  const bundle = env.APP_BUNDLE_ID || DEFAULT_BUNDLE_ID;
  if (p.bundleId !== bundle) return { error: 'wrong_app', status: 400 };
  if (!productIds(env).includes(p.productId)) return { error: 'wrong_product', status: 400 };
  if (p.type !== undefined && p.type !== 'Auto-Renewable Subscription') return { error: 'wrong_product', status: 400 };
  const envName = p.environment || 'Production';
  if (envName !== 'Production' && env.APP_STORE_ALLOW_SANDBOX !== 'true') return { error: 'sandbox_not_allowed', status: 400 };
  const orig = String(p.originalTransactionId || '');
  if (!/^\d{1,32}$/.test(orig)) return { error: 'bad_transaction', status: 400 };
  const expires = Number(p.expiresDate);
  if (!lenient) {
    if (p.revocationDate) return { error: 'subscription_revoked', status: 402 };
    if (!Number.isFinite(expires) || expires <= now) return { error: 'subscription_expired', status: 402 };
  } else if (!Number.isFinite(expires) || expires <= 0) return { error: 'bad_transaction', status: 400 };
  const aat = typeof p.appAccountToken === 'string' && /^[0-9a-fA-F-]{36}$/.test(p.appAccountToken) ? p.appAccountToken.toLowerCase() : null;
  const tx = {
    original_transaction_id: orig, transaction_id: String(p.transactionId || ''), product_id: p.productId,
    expires, environment: envName, app_account_token: aat,
  };
  // offer_type 1 = introductory offer; free_trial: it is the free trial (offerDiscountType FREE_TRIAL; older payloads
  // without that field: any intro offer, since B4UFish's only intro offer is the 7-day free trial).
  if (lenient) {
    tx.offer_type = p.offerType === undefined ? null : Number(p.offerType);
    tx.free_trial = tx.offer_type === 1 && (p.offerDiscountType === undefined || p.offerDiscountType === 'FREE_TRIAL');
  }
  if (!lenient) return { tx };
  const revoked = !!p.revocationDate;
  if (revoked) { tx.revocation_date = Number(p.revocationDate) || now; tx.revocation_reason = p.revocationReason === undefined ? null : Number(p.revocationReason); }
  return { tx, revoked, expired: !revoked && expires <= now };
}
