// Web Push for alerts: VAPID (RFC 8292) + message encryption (RFC 8291, aes128gcm / RFC 8188).
// WebCrypto only, no dependency. Keys come from env NAMES only:
//   VAPID_PUBLIC_KEY   base64url, 65-byte uncompressed P-256 point (also handed to the browser)
//   VAPID_PRIVATE_KEY  base64url, 32-byte private scalar (Worker secret; never in wrangler.toml)
//   VAPID_SUBJECT      optional "mailto:" contact for the push services (defaults to the support address)
// Generate a pair once, offline: npx web-push generate-vapid-keys (Tim, at launch; see docs/SOCIAL-ALERTS.md).
//
// sendWebPush() is the real sender; runAlerts() takes any sender with the same shape, so tests use a fake
// and never reach a push service.
import { b64url, b64urlToBytes } from '../crypto.js';
import { SUPPORT_EMAIL } from '../email.js';

const enc = new TextEncoder();

// Push services a browser can hand us. Anything else is refused at subscribe time (the Worker never
// POSTs to an arbitrary URL a client supplied).
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/, /^web\.push\.apple\.com$/, /(^|\.)push\.apple\.com$/];

/** Validate a PushSubscription JSON ({endpoint, keys: {p256dh, auth}}). Returns the clean record or null. */
export function cleanPushSub(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 1000) return null;
  let u;
  try { u = new URL(s.endpoint); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !PUSH_HOSTS.some((re) => re.test(u.hostname))) return null;
  const k = s.keys || {};
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(k.p256dh) || !/^[A-Za-z0-9_-]+={0,2}$/.test(k.auth)) return null;
  let pk, au;
  try { pk = b64urlToBytes(k.p256dh.replace(/=+$/, '')); au = b64urlToBytes(k.auth.replace(/=+$/, '')); } catch (e) { return null; }
  if (pk.length !== 65 || pk[0] !== 4 || au.length !== 16) return null;
  return { endpoint: u.href, p256dh: b64url(pk), auth: b64url(au) };
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hmacRaw(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/**
 * RFC 8291 encryption of `plaintext` (Uint8Array) for one subscription. `asKeys` / `salt` are injectable
 * for test vectors. Returns the aes128gcm body (header + one record).
 */
export async function encryptPayload(plaintext, p256dhB64, authB64, { asKeys = null, salt = null } = {}) {
  const ua = b64urlToBytes(p256dhB64);
  const authSecret = b64urlToBytes(authB64);
  const pair = asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const prkKey = await hmacRaw(authSecret, ecdh);
  const ikm = await hmacRaw(prkKey, concat(enc.encode('WebPush: info\0'), ua, asPub, new Uint8Array([1])));
  const s = salt || crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacRaw(s, ikm);
  const cek = (await hmacRaw(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacRaw(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return concat(s, rs, new Uint8Array([asPub.length]), asPub, ct);
}

const keyCache = new Map();
async function vapidKey(env) {
  const id = env.VAPID_PUBLIC_KEY + '|' + env.VAPID_PRIVATE_KEY;
  if (keyCache.has(id)) return keyCache.get(id);
  const pub = b64urlToBytes(env.VAPID_PUBLIC_KEY);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY must be a 65-byte P-256 point');
  const jwk = { kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE_KEY, x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33)), ext: false };
  const k = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  keyCache.set(id, k);
  return k;
}

/** "vapid t=<ES256 JWT>, k=<public key>" for the push service that owns `endpoint`. */
export async function vapidAuth(env, endpoint, nowMs) {
  const aud = new URL(endpoint).origin;
  const sub = env.VAPID_SUBJECT || `mailto:${SUPPORT_EMAIL}`;
  const head = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64url(enc.encode(JSON.stringify({ aud, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(env), enc.encode(head + '.' + body)));
  return `vapid t=${head}.${body}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

/** Seconds a push service may hold the message for an offline phone: 12 hours, but never past the end of the
 *  fishing day it is about (a score for a day that is over is noise). */
export function pushTtl(message, nowMs) {
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(message && message.day)) ? Date.parse(message.day + 'T07:00:00Z') + 864e5 : NaN; // Arizona midnight
  const left = Number.isFinite(end) ? Math.floor((end - nowMs) / 1000) : Infinity;
  return Math.max(0, Math.min(43200, left));
}

/**
 * Send one push. `sub` = {endpoint, p256dh, auth}; `message` = small JSON object (the service worker
 * shows it). Returns {ok, status, gone} (gone = the browser unsubscribed: delete the row).
 */
export async function sendWebPush(env, sub, message, nowMs, fetchFn) {
  const body = await encryptPayload(enc.encode(JSON.stringify(message)), sub.p256dh, sub.auth);
  const r = await fetchFn(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint, nowMs),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(pushTtl(message, nowMs)), Urgency: 'normal',
    },
    body,
  });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410 };
}
