// "Your lake turned on" alerts, web client: pure helpers + the Worker API (docs/SOCIAL-ALERTS.md).
// No DOM here. Loaded only through paid/js/alerts-boot.js when PAID_CONFIG.SOCIAL_ALERTS is true.
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, noteAuthFailure, getToken, passState } from './pass.js';

export const alertsOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_ALERTS && cfg.WORKER_BASE);
export const alertsSignedIn = (token = getToken(), now = Date.now()) => {
  const s = passState(token, now);
  return s.state === 'paid' || s.state === 'trial';
};

// The push service worker lives next to the paid pages with a scope that no page uses, so it never
// takes over page loads from the site's own sw.js (it only receives pushes and notification taps).
export const SW_URL = './alerts-sw.js';
export const SW_SCOPE = './alerts-push/';

const MESSAGES = {
  rate_limited: 'Slow down a little. Try again in a moment.',
  pass_required: 'Lake alerts come with the web pass or the B4UFish app subscription.',
  paid_only: 'Lake alerts start when your pass does.',
  exists: 'You already have an alert for this lake.',
  too_many: 'You have the most lake alerts allowed. Remove one to add another.',
  push_unavailable: 'Browser notifications are not available yet. Email works.',
  bad_subscription: 'This browser could not turn on notifications.',
  signin: 'Sign in again to change your alerts.',
  device_removed: 'You were signed out on this device.',
  bad_quiet: 'Quiet hours have to leave at least an hour a day for alerts to arrive.',
  alerts_unavailable: 'Alerts are taking a break. Try again later.',
};
export function errorText(r) {
  const b = (r && r.body) || {};
  return MESSAGES[b.error] || b.message || (r && r.status === 0 ? 'No connection. Try again.' : 'Something went wrong. Try again.');
}

export async function call(path, { method = 'GET', body, fetchFn = authedFetch } = {}) {
  try {
    const r = await fetchFn(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) noteAuthFailure(401, j);
    return { ok: r.ok, status: r.status, body: j };
  } catch (e) { return { ok: false, status: 0, body: {} }; }
}
export const alertsApi = (fetchFn) => ({
  me: () => call('/alerts/me', { fetchFn }),
  create: (b) => call('/alerts/subscriptions', { method: 'POST', body: b, fetchFn }),
  update: (id, b) => call(`/alerts/subscriptions/${encodeURIComponent(id)}`, { method: 'POST', body: b, fetchFn }),
  remove: (id) => call(`/alerts/subscriptions/${encodeURIComponent(id)}/delete`, { method: 'POST', body: {}, fetchFn }),
  prefs: (b) => call('/alerts/prefs', { method: 'POST', body: b, fetchFn }),
  stopAll: () => call('/alerts/unsubscribe-all', { method: 'POST', body: {}, fetchFn }),
  pushOn: (subscription) => call('/alerts/push/subscribe', { method: 'POST', body: { subscription }, fetchFn }),
  pushOff: (endpoint) => call('/alerts/push/unsubscribe', { method: 'POST', body: { endpoint }, fetchFn }),
  test: (channel) => call('/alerts/test', { method: 'POST', body: { channel }, fetchFn }),
});

/** Verdict words for a threshold (the site's tiers). */
export function tierWord(n) {
  return n >= 85 ? 'Drop everything' : n >= 70 ? 'Solid bite' : n >= 55 ? 'Workable' : 'Tough day';
}
/** Threshold choices: every 5 between min and max, plus `current` when it is in between (the Worker takes any
 *  whole number, so an alert set elsewhere may be at 72). */
export function thresholdOptions(me, current = null) {
  const t = (me && me.threshold) || { min: 40, max: 95 };
  const out = [];
  for (let n = Math.ceil(t.min / 5) * 5; n <= t.max; n += 5) out.push(n);
  if (Number.isInteger(current) && !out.includes(current)) out.push(current);
  return out.sort((a, b) => a - b).map((n) => ({ value: n, label: `${n}+ (${tierWord(n)})` }));
}
/** "9:00 PM" for minutes after midnight. */
export function clock(min) {
  const h = Math.floor(min / 60), m = min % 60;
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
export const quietText = (q) => (q ? `Quiet ${clock(q.start)} to ${clock(q.end)} (Arizona time)` : 'No quiet hours');
/** Half-hour steps for the quiet-hours pickers. */
export const halfHours = () => Array.from({ length: 48 }, (_, i) => ({ value: i * 30, label: clock(i * 30) }));

/** The bell's words for a lake: {on, text, label}. */
export function bellText(sub, lakeName, allPaused = false) {
  if (!sub) return { on: false, text: 'Alert me when it turns on', label: `Alert me when ${lakeName} turns on` };
  const t = `Alert on: ${sub.threshold}+`;
  const off = sub.paused || allPaused;
  return { on: true, text: off ? `${t} (paused)` : t, label: `${lakeName} alert is on at ${sub.threshold} or better${off ? ', paused' : ''}. Change it` };
}
export const subFor = (me, lake) => ((me && me.subscriptions) || []).find((s) => s.lake === lake) || null;
export const lakeName = (me, key) => (((me && me.lakes) || []).find((l) => l.key === key) || {}).name || key;
export function channelsText(ch) {
  const w = { email: 'email', push: 'browser', apns: 'iPhone' };
  return ch.map((c) => w[c] || c).join(' + ');
}

/** Can this alert reach the member at all right now? (Push-only with no browser left = no.) */
export function reachable(me, s) {
  const on = (me && me.channels) || {};
  return s.channels.some((c) => !!on[c] && (c !== 'push' || (me.push && me.push.devices > 0)));
}
/**
 * Channels to save from the bell panel. `boxes` = {email, push: bool | null}, null = a box this browser can't
 * use. Push is one setting per alert but a registration per browser, so a channel this browser can't show or
 * never had on (another browser, the iPhone app) is kept, not dropped. `wasOn` = push is on in this browser.
 */
export function channelsToSave(sub, boxes, wasOn) {
  const had = new Set(sub ? sub.channels : []);
  const keep = (c, v) => (v === null ? had.has(c) : v);
  const push = boxes.push === false && !wasOn ? had.has('push') : keep('push', boxes.push);
  return [keep('email', boxes.email) && 'email', push && 'push', had.has('apns') && 'apns'].filter(Boolean);
}

/** VAPID public key (base64url) -> Uint8Array for PushManager.subscribe. */
export function keyBytes(b64) {
  const s = String(b64).replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (String(b64).length % 4)) % 4);
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
/** Can this browser do web push at all? (iPhone Safari only from a Home Screen web app.) */
export function pushSupported(win = globalThis) {
  return !!(win && win.navigator && 'serviceWorker' in win.navigator && win.PushManager && win.Notification);
}

/** Turn on push on this browser: permission (from a tap), service worker, subscription, tell the Worker. */
export async function enablePush(api, vapidKey, win = globalThis) {
  if (!pushSupported(win) || !vapidKey) return { ok: false, reason: 'unsupported' };
  const perm = await win.Notification.requestPermission();
  if (perm !== 'granted') return { ok: false, reason: 'denied' };
  const reg = await win.navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
  const key = keyBytes(vapidKey);
  let sub = await reg.pushManager.getSubscription();
  const old = sub && sub.options && sub.options.applicationServerKey;
  if (old && String(new Uint8Array(old)) !== String(key)) { await sub.unsubscribe(); sub = null; } // made for an older site key: pushes to it would be refused
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const r = await api.pushOn(sub.toJSON ? sub.toJSON() : sub);
  return r.ok ? { ok: true, devices: r.body.devices } : { ok: false, reason: 'server', r };
}
export async function disablePush(api, win = globalThis) {
  if (!pushSupported(win)) return { ok: true };
  const reg = await win.navigator.serviceWorker.getRegistration(SW_SCOPE);
  const sub = reg && await reg.pushManager.getSubscription();
  if (!sub) return { ok: true };
  await api.pushOff(sub.endpoint);
  await sub.unsubscribe().catch(() => {});
  return { ok: true };
}
/** Signing out on a shared computer: stop this browser's notifications without the Worker (the sign-in is going
 *  away). The push service then answers "gone" and the Worker forgets the browser at the next alert. */
export async function forgetPush(win = globalThis) {
  if (!pushSupported(win)) return;
  try {
    const reg = await win.navigator.serviceWorker.getRegistration(SW_SCOPE);
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch (e) { /* nothing to stop */ }
}
/** Is push on for THIS browser? */
export async function pushActive(win = globalThis) {
  if (!pushSupported(win)) return false;
  try {
    const reg = await win.navigator.serviceWorker.getRegistration(SW_SCOPE);
    return !!(reg && await reg.pushManager.getSubscription());
  } catch (e) { return false; }
}
