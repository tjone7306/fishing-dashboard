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
/** A verifier returns an account id, or {id, sid, exp} (exp in seconds) so live sockets can be tied to the
 *  session; `live` (optional) is async (env, sid, accountId) => null | 'signin' | 'device_removed'. */
export function registerAppSessionVerifier(fn, live = null) {
  if (typeof fn === 'function' && !APP_SESSION.includes(fn)) APP_SESSION.push(fn);
  if (typeof live === 'function') APP_SESSION_LIVE = live;
}
let APP_SESSION_LIVE = null;

/**
 * Returns {acct, dev, sid, exp} or {status, error}. dev = the request's device id, sid = the app session
 * id (null for a web token), exp = when the credential expires (seconds). A WebSocket ticket carries all
 * three so the open socket ends when the credential would (see socketCheck below).
 */
export async function chatPrincipal(env, req, nowMs) {
  const tok = bearer(req);
  let id = null, sid = null, exp = null;
  const p = await verifyToken(tokenSecrets(env), tok, Math.floor(nowMs / 1000));
  if (p) { id = p.sub; exp = p.exp; }
  for (const v of APP_SESSION) {
    if (id || !tok) break;
    const r = await v(env, tok, nowMs, req).catch(() => null);
    if (r && typeof r === 'object') { id = r.id || null; sid = r.sid || null; exp = r.exp || null; } else id = r || null;
  }
  const acct = id ? await getAccount(env, id) : null;
  if (!acct) return { status: 401, error: 'signin' };
  const dev = deviceIdFrom(req);
  if (!deviceAllowed(acct, dev)) return { status: 401, error: 'device_removed' };
  return { acct, dev, sid, exp };
}

/**
 * Is an open socket (or a ticket about to become one) still backed by a live sign-in? `att` = {d: device,
 * s: app session id, x: credential expiry in seconds}. Returns null, or {code, reason} to close with:
 *   4001 signin / device_removed  final: the device was signed out, removed or the account deleted
 *   4002 reauth                   the credential expired or the app session ended: the client fetches a new
 *                                 ticket with its current token and reconnects (a dead token then gets 401)
 *   4003 <membership code>        the pass or subscription ended
 * Re-checked on every frame the socket sends and every frame fanned out to it, so a lost phone that was
 * signed out stops receiving messages at the next one.
 */
export async function socketCheck(env, att, acct, nowMs) {
  if (!acct) return { code: 4001, reason: 'signin' };
  if (att.x && nowMs / 1000 >= att.x) return { code: 4002, reason: 'reauth' };
  if (!deviceAllowed(acct, att.d || null)) return { code: 4001, reason: 'device_removed' };
  if (att.s) {
    // A session that ended (sign-out, refresh rotation) closes with 4002: the app then asks for a new ticket
    // with whatever token it holds now, which works after a refresh and answers 401 after a sign-out.
    const r = APP_SESSION_LIVE ? await APP_SESSION_LIVE(env, att.s, acct.id).catch(() => 'signin') : 'signin';
    if (r === 'device_removed') return { code: 4001, reason: r };
    if (r) return { code: 4002, reason: 'reauth' };
  }
  const m = memberBlock(env, acct, nowMs);
  if (m) return { code: 4003, reason: m };
  return null;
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

/** `auth` = {dev, sid, exp} from chatPrincipal(): the socket stays tied to that sign-in (socketCheck). */
export async function signTicket(env, acctId, threadId, nowMs, auth = {}) {
  const p = { a: acctId, t: threadId, exp: Math.floor(nowMs / 1000) + TICKET_TTL_SEC, n: randomId(12) };
  if (auth.dev) p.d = auth.dev;
  if (auth.sid) p.s = auth.sid;
  if (auth.exp) p.x = auth.exp;
  const body = b64url(enc.encode(JSON.stringify(p)));
  return `ct1.${body}.${b64url(await hmac(env.HMAC_SECRET, 'chatws1.' + body))}`;
}

/** {a, t, d, s, x} or null (bad, tampered or expired). Accepts HMAC_SECRET_PREVIOUS during a rotation. */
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
  return { n: typeof p.n === 'string' ? p.n : null, exp: p.exp, a: p.a, t: p.t, d: typeof p.d === 'string' ? p.d : null, s: typeof p.s === 'string' ? p.s : null, x: Number(p.x) || null };
}
