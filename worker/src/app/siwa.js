// Sign in with Apple: identity token verification (docs/chat-api.md section 14).
//
// The app does ASAuthorizationAppleIDProvider with request.nonce = SHA-256 hex of a fresh random string
// (the "raw nonce") and sends the identity token + the raw nonce here. The Worker checks:
//   - RS256 signature against Apple's published keys (https://appleid.apple.com/auth/keys), fetched and
//     cached (memory + KV for a day; refetched at most once a minute when an unknown kid shows up);
//   - iss = https://appleid.apple.com, aud = one of APPLE_SIWA_AUDIENCES (default the app's bundle id
//     com.tim.lakeglance), exp in the future, iat not in the future;
//   - nonce claim = SHA-256 hex(raw nonce), and that nonce has not been used before (replay guard, an
//     atomic insert in D1 app_nonces, kept until the token would have expired anyway).
// Never calls Apple in tests: the keys come through env.__fetch (helpers.js) like every other outbound call.
import { decodeJws, verifyJwsRs256, sha256Hex } from './jose.js';
import { apiBase } from '../guard.js';
import { firstUseOfNonce } from './store.js';

export const APPLE_ISSUER = 'https://appleid.apple.com';
export const APPLE_KEYS_PATH = '/auth/keys';
export const DEFAULT_BUNDLE_ID = 'com.tim.lakeglance';
const KEYS_KV = 'apple:jwks';
const KEYS_TTL_MS = 24 * 3600e3;
const REFETCH_MIN_MS = 60e3;
const SKEW_SEC = 120;
const NONCE_RE = /^[A-Za-z0-9._~-]{16,128}$/;
const SUB_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const audiences = (env) => String(env.APPLE_SIWA_AUDIENCES || env.APP_BUNDLE_ID || DEFAULT_BUNDLE_ID)
  .split(',').map((s) => s.trim()).filter(Boolean);

// Module cache (one per isolate). Tests reset it with resetAppleKeyCache().
let mem = { keys: null, at: 0, tried: 0 };
export function resetAppleKeyCache() { mem = { keys: null, at: 0, tried: 0 }; }

async function fetchKeys(env, fetchFn, now) {
  mem.tried = now;
  const base = apiBase(env, 'APPLE_ID_API_BASE', APPLE_ISSUER);
  const r = await fetchFn(base + APPLE_KEYS_PATH, { method: 'GET', headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('apple keys ' + r.status);
  const j = await r.json();
  const keys = (j && Array.isArray(j.keys) ? j.keys : []).filter((k) => k && k.kty === 'RSA' && typeof k.kid === 'string' && k.n && k.e);
  if (!keys.length) throw new Error('apple keys empty');
  mem = { keys, at: now, tried: now };
  await env.ACCOUNTS.put(KEYS_KV, JSON.stringify({ keys, at: now }), { expirationTtl: KEYS_TTL_MS / 1000 }).catch(() => {});
  return keys;
}

/** The JWK for `kid`, or null. Throws only when Apple's key list can't be had at all. */
export async function appleKey(env, kid, fetchFn, now) {
  if (!mem.keys || now - mem.at > KEYS_TTL_MS) {
    const kv = await env.ACCOUNTS.get(KEYS_KV, 'json').catch(() => null);
    if (kv && Array.isArray(kv.keys) && now - kv.at < KEYS_TTL_MS) mem = { keys: kv.keys, at: kv.at, tried: mem.tried };
    else await fetchKeys(env, fetchFn, now);
  }
  let k = mem.keys.find((x) => x.kid === kid);
  if (!k && now - mem.tried > REFETCH_MIN_MS) { // Apple rotated keys: refetch, but not more than once a minute
    await fetchKeys(env, fetchFn, now);
    k = mem.keys.find((x) => x.kid === kid);
  }
  return k || null;
}

/**
 * Verify an identity token. Returns {claims} or {error, status}. Error codes:
 * bad_token (malformed / bad signature / wrong issuer / unknown key), wrong_audience, token_expired,
 * bad_nonce (missing or doesn't match), token_replayed, apple_unavailable (keys couldn't be fetched).
 */
export async function verifyIdentityToken(env, token, rawNonce, now, fetchFn) {
  const bad = (error, status = 401) => ({ error, status });
  const d = decodeJws(token, 8192);
  if (!d || d.header.alg !== 'RS256' || typeof d.header.kid !== 'string') return bad('bad_token');
  let jwk;
  try { jwk = await appleKey(env, d.header.kid, fetchFn, now); } catch (e) { return bad('apple_unavailable', 503); }
  if (!jwk || !(await verifyJwsRs256(d, jwk))) return bad('bad_token');
  const c = d.payload;
  const nowSec = Math.floor(now / 1000);
  if (c.iss !== APPLE_ISSUER) return bad('bad_token');
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.some((a) => audiences(env).includes(a))) return bad('wrong_audience');
  if (typeof c.exp !== 'number' || c.exp <= nowSec) return bad('token_expired');
  if (typeof c.iat !== 'number' || c.iat > nowSec + SKEW_SEC) return bad('bad_token');
  if (typeof c.sub !== 'string' || !SUB_RE.test(c.sub)) return bad('bad_token');
  if (typeof rawNonce !== 'string' || !NONCE_RE.test(rawNonce) || typeof c.nonce !== 'string') return bad('bad_nonce', 400);
  if (c.nonce !== (await sha256Hex(rawNonce))) return bad('bad_nonce', 400);
  // Replay guard: one atomic INSERT in D1 (a KV read-then-write could let two parallel requests through).
  if (!(await firstUseOfNonce(env, c.nonce, (c.exp + SKEW_SEC) * 1000))) return bad('token_replayed');
  return { claims: c };
}

const RELAY_DOMAINS = ['privaterelay.appleid.com', 'private.icloud.com'];
export const isRelayEmail = (email) => RELAY_DOMAINS.includes(String(email || '').split('@')[1]?.toLowerCase());

/** Apple's verified email from the claims, or null. Apple sends booleans as true or "true". */
export function verifiedEmail(c) {
  const yes = (v) => v === true || v === 'true';
  if (typeof c.email !== 'string' || !yes(c.email_verified)) return null;
  return { email: c.email, relay: yes(c.is_private_email) || isRelayEmail(c.email) };
}

/**
 * Token revocation on account deletion (App Store Review 5.1.1(v)). STUB: never calls Apple tonight.
 * The real call is POST https://appleid.apple.com/auth/revoke with client_id, a client_secret JWT
 * (ES256, signed with the Sign in with Apple key) and the refresh token from exchanging the
 * authorization_code at sign-in. Env names (secrets set by Tim, never in the repo):
 *   APPLE_TEAM_ID, APPLE_SIWA_KEY_ID, APPLE_SIWA_PRIVATE_KEY (secret, .p8 contents), APPLE_SIWA_CLIENT_ID
 *   APPLE_SIWA_REVOKE = "on" (flag, default off)
 */
export function revokeAppleTokens(env, acct) {
  if (!acct || !acct.apple_sub) return { status: 'none' };
  const configured = !!(env.APPLE_TEAM_ID && env.APPLE_SIWA_KEY_ID && env.APPLE_SIWA_PRIVATE_KEY && env.APPLE_SIWA_CLIENT_ID);
  return { status: 'stub', would_revoke: env.APPLE_SIWA_REVOKE === 'on' && configured };
}
