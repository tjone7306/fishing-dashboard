// Signed pass token: "v1.<b64url(JSON payload)>.<b64url(HMAC-SHA256)>".
// Payload {sub: account id, st: 'trial'|'paid', exp, iat} (seconds). Stored by the browser in
// localStorage and sent as "Authorization: Bearer <token>" (not a cookie). The payload is readable
// (the site shows the trial countdown from it) but can't be forged without HMAC_SECRET.
// Tokens are short-lived (<= 7 days) and gated requests also re-check the KV record, so
// revocations (refund, dispute, cancel) take effect immediately.
import { b64url, b64urlToBytes, hmac, safeEqual } from './crypto.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const MAX_TOKEN_SECONDS = 7 * 86400;

export async function signToken(secret, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = b64url(await hmac(secret, 'v1.' + body));
  return `v1.${body}.${sig}`;
}

/** Returns the payload, or null if malformed, tampered or expired. */
export async function verifyToken(secret, token, nowSec) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const want = b64url(await hmac(secret, 'v1.' + parts[1]));
  if (!safeEqual(want, parts[2])) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64urlToBytes(parts[1]))); } catch (e) { return null; }
  if (!p || typeof p.exp !== 'number' || p.exp <= nowSec) return null;
  return p;
}

export function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}
