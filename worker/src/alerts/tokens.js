// One-click unsubscribe tokens for alert messages (no sign-in needed).
//
//   "au1.<scope>.<account id>.<b64url(HMAC-SHA256(HMAC_SECRET, 'alertunsub1:' + scope + '.' + account id))>"
//   scope = a subscription id (al_...) = stop this lake's alerts, or "all" = stop every alert.
//
// Stateless (nothing stored): the token only names a subscription and its owner, and the routes delete
// at most that. It never expires, because List-Unsubscribe links must keep working in old emails; it is
// harmless once used (deleting an absent subscription changes nothing). Accepts HMAC_SECRET_PREVIOUS
// during a rotation. Its own prefix, so it can't be mistaken for any other signature in the Worker.
import { b64url, hmac, safeEqual } from '../crypto.js';
import { tokenSecrets } from '../token.js';

const SCOPE = /^(all|al_[A-Za-z0-9_-]{16})$/;
const ACCT = /^[0-9a-f]{32}$/;
const input = (scope, acct) => `alertunsub1:${scope}.${acct}`;

export async function signUnsub(env, scope, accountId) {
  if (!SCOPE.test(scope) || !ACCT.test(accountId)) throw new Error('bad unsubscribe scope');
  return `au1.${scope}.${accountId}.${b64url(await hmac(env.HMAC_SECRET, input(scope, accountId)))}`;
}

/** {scope, account} or null. */
export async function verifyUnsub(env, token) {
  if (typeof token !== 'string' || token.length > 200) return null;
  const p = token.split('.');
  if (p.length !== 4 || p[0] !== 'au1' || !SCOPE.test(p[1]) || !ACCT.test(p[2])) return null;
  for (const s of tokenSecrets(env)) {
    if (safeEqual(b64url(await hmac(s, input(p[1], p[2]))), p[3])) return { scope: p[1], account: p[2] };
  }
  return null;
}

/** Link to the Worker's unsubscribe page (GET shows a Confirm button; POST does it, RFC 8058 one-click). */
export function unsubUrl(env, token) {
  return `${String(env.WORKER_ORIGIN || '').replace(/\/$/, '')}/alerts/unsubscribe?t=${encodeURIComponent(token)}`;
}
