// Two-device soft limit for the web pass.
//
// Each browser keeps a random device id (paid/js/pass.js, localStorage) and sends it as the
// X-B4U-Device header. The account record keeps `devices`: the newest MAX_DEVICES ids by last
// magic-link sign-in ([{id, at}], newest first). Signing in again on a listed device only moves it
// to the front; a third device bumps the oldest. The id is random (not a fingerprint): it says
// nothing about the device and is never derived from IP, user agent or hardware.
//
// Legacy records (no `devices` array, i.e. created before this shipped) are not limited until the
// next sign-in on a current client creates the list.
//
// "Not you? Sign out other devices" (link in every magic-link email): see signoutLink() below and
// the /devices/signout route in index.js.
import { b64url, hmac, randomId, safeEqual } from './crypto.js';

export const DEVICE_HEADER = 'X-B4U-Device';
export const MAX_DEVICES = 2;
export const SIGNOUT_TTL_SEC = 24 * 3600;
const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** The request's device id, or null when missing or malformed. */
export function deviceIdFrom(req) {
  const v = req.headers.get(DEVICE_HEADER);
  return v && DEVICE_RE.test(v) ? v : null;
}

export const hasDeviceList = (acct) => !!acct && Array.isArray(acct.devices);

/** Add (or move to the front) `dev` on the record. Returns the ids that were bumped. */
export function registerDevice(acct, dev, nowMs, max = MAX_DEVICES) {
  const list = hasDeviceList(acct) ? acct.devices.filter((d) => d && d.id !== dev) : [];
  list.sort((a, b) => (b.at || 0) - (a.at || 0));
  list.unshift({ id: dev, at: nowMs });
  acct.devices = list.slice(0, max);
  return list.slice(max).map((d) => d.id);
}

/** Legacy records (no list) allow everything; otherwise the device must be listed. A missing
 *  header on a listed record is refused (see REPORT / docs: every current client sends it). */
export function deviceAllowed(acct, dev) {
  if (!hasDeviceList(acct)) return true;
  return !!dev && acct.devices.some((d) => d && d.id === dev);
}

// ---------- sign-out-other-devices link ----------
// Link: <site>/paid/pass.html#signout=<account id>.<exp seconds>.<nonce>.<sig>
//  - sig = HMAC-SHA256(HMAC_SECRET, "signout1:<id>.<exp>.<nonce>"), so the id/expiry can't be edited;
//  - nonce is a KV key so:<nonce> (TTL = the link lifetime), deleted when the link is used (single use);
//  - in the URL fragment, so it never reaches a server log, and opening it only shows a page:
//    the action needs a POST from the Confirm button (email scanners/prefetchers can't burn it).

const sigInput = (id, exp, nonce) => `signout1:${id}.${exp}.${nonce}`;

export async function signoutLink(env, site, id, nowMs) {
  const nonce = randomId(18);
  const exp = Math.floor(nowMs / 1000) + SIGNOUT_TTL_SEC;
  await env.ACCOUNTS.put('so:' + nonce, id, { expirationTtl: SIGNOUT_TTL_SEC });
  const sig = b64url(await hmac(env.HMAC_SECRET, sigInput(id, exp, nonce)));
  return `${site}/paid/pass.html#signout=${id}.${exp}.${nonce}.${sig}`;
}

/** Parse + check signature and expiry (no KV). Returns {id, exp, nonce} or {error}. */
export async function checkSignoutToken(secrets, token, nowSec) {
  const parts = typeof token === 'string' && token.length <= 300 ? token.split('.') : [];
  if (parts.length !== 4) return { error: 'bad_link' };
  const [id, expS, nonce, sig] = parts;
  if (!/^[0-9a-f]{32}$/.test(id) || !/^\d{1,12}$/.test(expS) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return { error: 'bad_link' };
  let good = false;
  for (const s of [].concat(secrets).filter(Boolean)) {
    if (safeEqual(b64url(await hmac(s, sigInput(id, expS, nonce))), sig)) { good = true; break; }
  }
  if (!good) return { error: 'bad_link' };
  const exp = Number(expS);
  if (exp <= nowSec) return { error: 'link_expired' };
  return { id, exp, nonce };
}
