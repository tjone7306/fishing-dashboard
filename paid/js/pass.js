// b4u.fish web pass: client-side token handling.
// The Worker issues a signed token (HMAC, see worker/src/token.js). It is kept in localStorage and
// sent as "Authorization: Bearer <token>". It is NOT a cookie (GitHub Pages can't set HttpOnly
// cookies and a workers.dev cookie would be third-party). The payload is readable (for the trial
// countdown) but can't be forged; the Worker re-checks KV on every gated request.
import { PAID_CONFIG } from './paid-config.js';

const KEY = 'b4u_pass_v1';
// Two-device limit (worker/src/devices.js): a random id for this browser, sent as X-B4U-Device on
// every Worker request. Random only: never derived from the device, IP or browser.
const DEVICE_KEY = 'b4u_device_v1';
export const DEVICE_HEADER = 'X-B4U-Device';
// Set when the Worker answers 401 {error:'device_removed'}, so any page can say why.
const SIGNED_OUT_KEY = 'b4u_pass_signed_out';
export const DEVICE_REMOVED_MESSAGE = 'You were signed out because your pass was used on another device';

export function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(u8);
}

/** Read the (unverified) payload of a token: {sub, st: 'trial'|'paid', exp, iat}. */
export function readPayload(token) {
  try {
    const [, body] = String(token).split('.');
    return JSON.parse(b64urlDecode(body));
  } catch (e) { return null; }
}

export function getToken(store = globalThis.localStorage) {
  try { return store.getItem(KEY); } catch (e) { return null; }
}
export function setToken(t, store = globalThis.localStorage) {
  try { t ? store.setItem(KEY, t) : store.removeItem(KEY); } catch (e) {}
  if (t) { try { store.removeItem(SIGNED_OUT_KEY); } catch (e) {} } // a fresh sign-in clears the notice
}

function newDeviceId(c = globalThis.crypto) {
  if (c && typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
  const u8 = new Uint8Array(16);
  c.getRandomValues(u8);
  return [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** This browser's device id (created once, kept in localStorage). */
export function getDeviceId(store = globalThis.localStorage) {
  let id = null;
  try { id = store.getItem(DEVICE_KEY); } catch (e) {}
  if (id && /^[A-Za-z0-9_-]{16,64}$/.test(id)) return id;
  id = newDeviceId();
  try { store.setItem(DEVICE_KEY, id); } catch (e) {}
  return id;
}
export function deviceHeaders(store = globalThis.localStorage) {
  return { [DEVICE_HEADER]: getDeviceId(store) };
}

export function signedOutReason(store = globalThis.localStorage) {
  try { return store.getItem(SIGNED_OUT_KEY); } catch (e) { return null; }
}
export function clearSignedOut(store = globalThis.localStorage) {
  try { store.removeItem(SIGNED_OUT_KEY); } catch (e) {}
}
/** Call with a Worker 401 body. device_removed: drop the token and remember why. Returns the reason. */
export function noteAuthFailure(status, j, store = globalThis.localStorage) {
  if (status !== 401) return null;
  setToken(null, store);
  if (j && j.error === 'device_removed') {
    try { store.setItem(SIGNED_OUT_KEY, 'device_removed'); } catch (e) {}
    return 'device_removed';
  }
  return 'signin';
}

/** Local view of the pass state for UI only (the Worker decides access). */
export function passState(token, nowMs = Date.now()) {
  const p = token && readPayload(token);
  if (!p || !p.exp) return { state: 'none' };
  const msLeft = p.exp * 1000 - nowMs;
  if (msLeft <= 0 || p.st === 'free') return { state: 'expired', kind: p.st };
  return { state: p.st === 'paid' ? 'paid' : 'trial', msLeft, daysLeft: Math.ceil(msLeft / 864e5), exp: p.exp };
}

export function workerUrl(path) {
  return PAID_CONFIG.WORKER_BASE.replace(/\/$/, '') + path;
}

/** fetch() to the Worker with the device header (and the token when there is one). */
export async function workerFetch(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, deviceHeaders());
  return fetch(workerUrl(path), Object.assign({}, opts, { headers, cache: 'no-store' }));
}

export async function authedFetch(path, opts = {}) {
  const t = getToken();
  const headers = Object.assign({}, opts.headers || {}, deviceHeaders());
  if (t) headers.Authorization = 'Bearer ' + t;
  return fetch(workerUrl(path), Object.assign({}, opts, { headers, cache: 'no-store' }));
}

/** Ask the Worker for a fresh token (trial/paid state read from KV). */
export async function refreshPass() {
  if (PAID_CONFIG.WORKER_BASE && getToken()) {
    try {
      const r = await authedFetch('/pass/refresh', { method: 'POST' });
      if (r.ok) { const j = await r.json(); if (j.token) setToken(j.token); }
      else if (r.status === 401) noteAuthFailure(401, await r.json().catch(() => ({})));
    } catch (e) { /* offline: keep the cached token, the Worker still checks */ }
  }
  const st = passState(getToken());
  if (st.state === 'none' && signedOutReason()) st.signedOut = signedOutReason();
  return st;
}
