// b4u.fish web pass: client-side token handling.
// The Worker issues a signed token (HMAC, see worker/src/token.js). It is kept in localStorage and
// sent as "Authorization: Bearer <token>". It is NOT a cookie (GitHub Pages can't set HttpOnly
// cookies and a workers.dev cookie would be third-party). The payload is readable (for the trial
// countdown) but can't be forged; the Worker re-checks KV on every gated request.
import { PAID_CONFIG } from './paid-config.js';

const KEY = 'b4u_pass_v1';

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

export async function authedFetch(path, opts = {}) {
  const t = getToken();
  const headers = Object.assign({}, opts.headers || {});
  if (t) headers.Authorization = 'Bearer ' + t;
  return fetch(workerUrl(path), Object.assign({}, opts, { headers, cache: 'no-store' }));
}

/** Ask the Worker for a fresh token (trial/paid state read from KV). */
export async function refreshPass() {
  if (!PAID_CONFIG.WORKER_BASE || !getToken()) return passState(getToken());
  try {
    const r = await authedFetch('/pass/refresh', { method: 'POST' });
    if (r.ok) { const j = await r.json(); if (j.token) setToken(j.token); }
    else if (r.status === 401) setToken(null);
  } catch (e) { /* offline: keep the cached token, the Worker still checks */ }
  return passState(getToken());
}
