// App session tokens (B4UFish iPhone app), behind SOCIAL_APP_ACCOUNTS (default "off").
//
// Token: "as1.<b64url(JSON {s: session id, a: account id, exp})>.<b64url(HMAC-SHA256(HMAC_SECRET, 'appsess1.' + body))>"
// Opaque to the app. Every use also checks:
//   - the KV session record aps:<session id> (so sign-out, refresh rotation and account deletion end it at once),
//   - that the request's X-B4U-Device is the device the session was issued to, and
//   - that this device is still on the account's two-device list (devices.js): the app and the web share
//     the same two slots, so a third sign-in anywhere bumps the oldest, app or web.
// With the flag off no app token verifies anywhere.
import { b64url, b64urlToBytes, hmac, safeEqual, randomId } from '../crypto.js';
import { tokenSecrets } from '../token.js';
import { getAccount } from '../store.js';
import { deviceIdFrom, deviceAllowed } from '../devices.js';
import { registerAppSessionVerifier } from '../chat/auth.js';

export const APP_SESSION_DAYS = 30;
const enc = new TextEncoder();
const dec = new TextDecoder();
export const appAccountsEnabled = (env) => !!env && env.SOCIAL_APP_ACCOUNTS === 'on';
const sessKey = (sid) => 'aps:' + sid;

export async function issueAppSession(env, acct, dev, now) {
  // One session per device: a new sign-in on the same device ends the previous one, so the list on the
  // record stays complete (at most one entry per listed device) and deletion can end every session.
  await endAppSessions(env, acct, { devices: [dev], tombstone: false });
  const sid = randomId(18);
  const exp = Math.floor(now / 1000) + APP_SESSION_DAYS * 86400;
  await env.ACCOUNTS.put(sessKey(sid), JSON.stringify({ a: acct.id, d: dev, exp, created: now }), { expirationTtl: APP_SESSION_DAYS * 86400 });
  // Keep a short list on the record so deletion / device bumps can end the sessions.
  const live = (Array.isArray(acct.app_sessions) ? acct.app_sessions : []).filter((s) => s && s.exp > now / 1000);
  live.unshift({ sid, d: dev, exp });
  acct.app_sessions = live.slice(0, 8);
  // c = the record's creation time: an account deleted and made again (same id, same email) never honours
  // a token from before the deletion.
  const body = b64url(enc.encode(JSON.stringify({ s: sid, a: acct.id, c: acct.created, exp })));
  const token = `as1.${body}.${b64url(await hmac(env.HMAC_SECRET, 'appsess1.' + body))}`;
  return { token, expires_at: exp * 1000, sid };
}

/** {sid, a, exp} from a well-signed, unexpired token (no KV), or null. */
export async function parseAppToken(env, token, now) {
  if (typeof token !== 'string' || token.length > 500) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'as1') return null;
  let good = false;
  for (const s of tokenSecrets(env)) {
    if (safeEqual(b64url(await hmac(s, 'appsess1.' + parts[1])), parts[2])) { good = true; break; }
  }
  if (!good) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64urlToBytes(parts[1]))); } catch (e) { return null; }
  if (!p || typeof p.s !== 'string' || typeof p.a !== 'string' || !(p.exp > now / 1000)) return null;
  return { sid: p.s, a: p.a, c: p.c, exp: p.exp };
}

/**
 * Resolve an app session token to {acct, sid} or {error: 'signin'|'device_removed'}. `req` gives the
 * device header. Returns {error:'signin'} for anything that isn't a live app session (incl. flag off).
 */
export async function appSession(env, req, token, now) {
  if (!appAccountsEnabled(env)) return { error: 'signin' };
  const p = await parseAppToken(env, token, now);
  if (!p) return { error: 'signin' };
  const s = await env.ACCOUNTS.get(sessKey(p.sid), 'json');
  if (!s || s.a !== p.a) return { error: 'signin' };
  if (s.bumped) return { error: 'device_removed' }; // tombstone: this device was bumped by the two-device limit
  const acct = await getAccount(env, p.a);
  if (!acct || acct.created !== p.c) return { error: 'signin' };
  const dev = deviceIdFrom(req);
  if (!dev || dev !== s.d || !deviceAllowed(acct, dev)) return { error: 'device_removed' };
  return { acct, sid: p.sid, exp: p.exp };
}

/** For open chat sockets: null while the session is live, else 'signin' | 'device_removed'. */
export async function appSessionLive(env, sid, accountId) {
  if (!appAccountsEnabled(env)) return 'signin';
  const s = await env.ACCOUNTS.get(sessKey(sid), 'json');
  if (!s || s.a !== accountId) return 'signin';
  return s.bumped ? 'device_removed' : null;
}

export async function endAppSession(env, acct, sid) {
  await env.ACCOUNTS.delete(sessKey(sid));
  if (Array.isArray(acct.app_sessions)) acct.app_sessions = acct.app_sessions.filter((s) => s && s.sid !== sid);
}

/** End the sessions of devices that were bumped off the two-device list (or all of them, on deletion).
 *  A bumped device's record becomes a small tombstone until the token would have expired, so the app is
 *  told device_removed (not just signin) and can explain why. */
export async function endAppSessions(env, acct, { devices = null, tombstone = true } = {}) {
  const keep = [];
  const nowSec = Math.floor(Date.now() / 1000);
  for (const s of Array.isArray(acct.app_sessions) ? acct.app_sessions : []) {
    if (!s) continue;
    if (devices === null || (!tombstone && devices.includes(s.d))) await env.ACCOUNTS.delete(sessKey(s.sid));
    else if (devices.includes(s.d)) {
      await env.ACCOUNTS.put(sessKey(s.sid), JSON.stringify({ a: acct.id, d: s.d, bumped: true }), { expirationTtl: Math.max(60, Math.min(s.exp - nowSec, APP_SESSION_DAYS * 86400)) });
    } else keep.push(s);
  }
  acct.app_sessions = keep;
}

/** End app sessions whose device is no longer on the two-device list (after a web sign-in or
 *  "sign out other devices" changed it). No-op for accounts that never used the app. */
export async function pruneAppSessions(env, acct) {
  if (!Array.isArray(acct.app_sessions) || !acct.app_sessions.length) return;
  const listed = new Set((Array.isArray(acct.devices) ? acct.devices : []).map((d) => d && d.id));
  await endAppSessions(env, acct, { devices: acct.app_sessions.filter((x) => x && !listed.has(x.d)).map((x) => x.d) });
}

// Chat accepts app sessions through its one resolver (chat/auth.js chatPrincipal). The device check
// there runs again on the account record; this one also pins the session to its own device.
registerAppSessionVerifier(async (env, token, now, req) => {
  if (!req || !String(token).startsWith('as1.')) return null;
  const r = await appSession(env, req, token, now);
  return r.acct ? { id: r.acct.id, sid: r.sid, exp: r.exp } : null;
}, appSessionLive);
