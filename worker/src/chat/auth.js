// Who is calling the chat API (docs/chat-api.md section 2).
//
// ONE resolver for every chat request: chatPrincipal(). Tonight it accepts the web pass token (v1.,
// worker/src/token.js) plus the X-B4U-Device two-device check, exactly like the other pass routes.
// Phase A2 (Sign in with Apple / app email code) plugs its app session token in at APP_SESSION below
// (src/app/session.js registers it); nothing else in the chat code changes, because everything
// downstream only sees the account record.
import { verifyToken, tokenSecrets, bearer } from '../token.js';
import { getAccount, entitlement } from '../store.js';
import { deviceIdFrom, deviceAllowed } from '../devices.js';
import { b64url, b64urlToBytes, hmac, safeEqual, randomId } from '../crypto.js';
import { TICKET_TTL_SEC } from './limits.js';

/**
 * App session verifiers (phase A2). Each is async (env, token, nowMs, req) => account id | null and is
 * tried after the web token. Registered with registerAppSessionVerifier() from the module that issues
 * app session tokens (src/app/session.js, only verifies while SOCIAL_APP_ACCOUNTS="on").
 */
const APP_SESSION = [];
export function registerAppSessionVerifier(fn) { if (typeof fn === 'function' && !APP_SESSION.includes(fn)) APP_SESSION.push(fn); }

/** Returns {acct} or {status, error}. */
export async function chatPrincipal(env, req, nowMs) {
  const tok = bearer(req);
  let id = null;
  const p = await verifyToken(tokenSecrets(env), tok, Math.floor(nowMs / 1000));
  if (p) id = p.sub;
  for (const v of APP_SESSION) { if (id || !tok) break; id = await v(env, tok, nowMs, req).catch(() => null); }
  const acct = id ? await getAccount(env, id) : null;
  if (!acct) return { status: 401, error: 'signin' };
  if (!deviceAllowed(acct, deviceIdFrom(req))) return { status: 401, error: 'device_removed' };
  return { acct };
}

/**
 * Membership for chat. null = allowed, else the error code. Paid web pass, or an App Store
 * subscription (A2 records it as acct.app_paid_until, ms), or a trial while SOCIAL_CHAT_TRIAL="true".
 */
export function memberBlock(env, acct, nowMs) {
  if (!acct || acct.revoked) return 'pass_required';
  const ent = entitlement(acct, nowMs);
  if (ent.state === 'paid' || Number(acct.app_paid_until) > nowMs) return null;
  if (ent.state === 'trial') return env.SOCIAL_CHAT_TRIAL === 'true' ? null : 'paid_only';
  return 'pass_required';
}

// ---------- WebSocket tickets ----------
// "ct1.<b64url(JSON {a: account id, t: thread id, exp, n})>.<b64url(HMAC-SHA256(HMAC_SECRET, 'chatws1.' + body))>"
// Browsers can't put an Authorization header on a WebSocket, so the socket URL carries this 60-second
// ticket instead of the session token. Different prefix from every other signature in the Worker.
const enc = new TextEncoder();
const dec = new TextDecoder();

export async function signTicket(env, acctId, threadId, nowMs) {
  const body = b64url(enc.encode(JSON.stringify({ a: acctId, t: threadId, exp: Math.floor(nowMs / 1000) + TICKET_TTL_SEC, n: randomId(6) })));
  return `ct1.${body}.${b64url(await hmac(env.HMAC_SECRET, 'chatws1.' + body))}`;
}

/** {a, t} or null (bad, tampered or expired). Accepts HMAC_SECRET_PREVIOUS during a rotation. */
export async function verifyTicket(env, ticket, nowMs) {
  if (typeof ticket !== 'string' || ticket.length > 400) return null;
  const parts = ticket.split('.');
  if (parts.length !== 3 || parts[0] !== 'ct1') return null;
  let good = false;
  for (const s of tokenSecrets(env)) {
    if (safeEqual(b64url(await hmac(s, 'chatws1.' + parts[1])), parts[2])) { good = true; break; }
  }
  if (!good) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64urlToBytes(parts[1]))); } catch (e) { return null; }
  if (!p || typeof p.a !== 'string' || typeof p.t !== 'string' || !(p.exp > nowMs / 1000)) return null;
  return { a: p.a, t: p.t };
}
