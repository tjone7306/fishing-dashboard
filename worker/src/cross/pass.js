// Cross-platform pass (docs/CROSS-PLATFORM-PASS.md): ONE B4UFish subscription, bought on the web (Stripe) or in
// the app (App Store), unlocks both the b4u.fish pass and the app for the same account. The iPhone app counts
// as one of the account's 2 devices (the shared list in devices.js), and the list can be seen and edited from
// both sides.
//
// Flag CROSS_PLATFORM_PASS (default "off"). Off: passEntitlement() IS store.js entitlement(), the routes here
// answer exactly what an unknown route answers today, and link-transaction keeps today's behaviour.
//
//   GET  /devices               (web token)  -> {max, devices:[{handle, kind, label, last_sign_in, this_device}]}
//   POST /devices/remove        (web token)  {handle}
//   GET  /app/entitlement       (app token)  -> combined entitlement (section 3.1)
//   GET  /app/devices           (app token)
//   POST /app/devices/remove    (app token)  {handle}
import { entitlement } from '../store.js';
import { hmacHex } from '../crypto.js';
import { MAX_DEVICES, hasDeviceList } from '../devices.js';

export const crossEnabled = (env) => !!env && env.CROSS_PLATFORM_PASS === 'on';
const HANDLE_RE = /^[0-9a-f]{22}$/;
export const LABELS = { app: 'iPhone app', web: 'Web browser' };

/** The App Store side, from the record. Flag on: no grace; ends on the verified expiresDate; revoked = off. */
export function appEntitlement(acct, now) {
  const s = acct && acct.app_store;
  if (!s || !s.original_transaction_id) return { active: false, until: null, linked: false, revoked: false, environment: null };
  const revoked = !!s.revoked;
  const exp = Number(s.expires) || 0;
  // Older records carry the flag-off 7-day grace in app_paid_until: clamp to Apple's own expiry.
  const until = revoked ? null : Math.min(exp, Number(acct.app_paid_until) || 0) || null;
  return { active: !!until && until > now, until, linked: true, revoked, environment: s.environment || null };
}

/**
 * The entitlement every web pass gate uses. Flag off: exactly store.js entitlement(). Flag on: paid when the
 * web pass or the App Store subscription is active; {state, until, source}.
 */
export function passEntitlement(env, acct, now) {
  const web = entitlement(acct, now);
  if (!crossEnabled(env)) return web;
  const app = appEntitlement(acct, now);
  const webPaid = web.state === 'paid';
  if (!app.active) return { ...web, source: webPaid ? 'web' : 'none' };
  return {
    state: 'paid',
    until: Math.max(app.until, webPaid ? web.until : 0),
    source: webPaid ? 'both' : 'app',
  };
}

/** GET /app/entitlement body (also returned by link-transaction when the flag is on). */
export function entitlementView(env, acct, now) {
  const web = entitlement(acct, now);
  const app = appEntitlement(acct, now);
  const pe = passEntitlement(env, acct, now);
  const active = pe.state === 'paid';
  return {
    active,
    paid_until: active ? pe.until : null,
    source: pe.source || 'none',
    web: { active: web.state === 'paid', state: web.state, until: web.until, cancel_at_period_end: !!acct.cancel_at_period_end },
    app,
    trial: { active: web.state === 'trial', until: web.state === 'trial' ? web.until : null },
    devices: { max: MAX_DEVICES, used: hasDeviceList(acct) ? acct.devices.filter(Boolean).length : 0 },
    checked_at: now,
  };
}

// ---------- device list ----------

/** Opaque per-device handle: the raw device id is never shown to another device. */
export async function deviceHandle(env, id) {
  return (await hmacHex(env.HMAC_SECRET, 'devhandle1:' + id)).slice(0, 22);
}

const isAppDevice = (acct, id) => Array.isArray(acct.app_sessions) && acct.app_sessions.some((s) => s && s.d === id);

export async function listDevices(env, acct, currentDev) {
  const list = hasDeviceList(acct) ? acct.devices.filter((d) => d && d.id) : [];
  const devices = [];
  for (const d of [...list].sort((a, b) => (b.at || 0) - (a.at || 0))) {
    const kind = isAppDevice(acct, d.id) ? 'app' : 'web';
    const handle = await deviceHandle(env, d.id);
    const at = d.at || null, mine = d.id === currentDev;
    // id / last_seen / current: aliases of handle / last_sign_in / this_device (the iOS client, X2, decodes those).
    devices.push({ handle, kind, label: LABELS[kind], last_sign_in: at, this_device: mine, id: handle, last_seen: at, current: mine });
  }
  return { max: MAX_DEVICES, devices };
}

/**
 * Remove the device with `handle` from the account's list. Returns {ok:true} or {status, error}.
 * The caller saves the record AFTER pruneAppSessions (passed in to avoid an import cycle with app/session.js).
 */
export async function removeDevice(env, acct, handle, currentDev, pruneAppSessions) {
  if (typeof handle !== 'string' || !HANDLE_RE.test(handle)) return { status: 400, error: 'bad_handle' };
  const list = hasDeviceList(acct) ? acct.devices.filter(Boolean) : [];
  let hit = null;
  for (const d of list) if ((await deviceHandle(env, d.id)) === handle) { hit = d; break; }
  if (!hit) return { status: 404, error: 'unknown_device' };
  if (hit.id === currentDev) return { status: 400, error: 'this_device' };
  acct.devices = list.filter((d) => d !== hit);
  await pruneAppSessions(env, acct); // an app install on the removed device: its session becomes a device_removed tombstone
  return { ok: true };
}

/**
 * Shared handler for both sides. `who` = {acct, dev}. `save(acct)` persists the record. Returns a Response
 * via `out(status, body)`, or null when `p` is not one of the routes here.
 */
export async function devicesRoute(env, req, p, { out, body, acct, dev, save, pruneAppSessions, listPath, removePath }) {
  if (req.method === 'GET' && p === listPath) return out(200, await listDevices(env, acct, dev));
  if (req.method === 'POST' && p === removePath) {
    const b = await body(req);
    const r = await removeDevice(env, acct, b && (b.handle !== undefined ? b.handle : b.device_id), dev, pruneAppSessions); // device_id: alias (X2)
    if (r.error) return out(r.status, { error: r.error });
    await save(acct);
    return out(200, { ok: true, ...(await listDevices(env, acct, dev)) });
  }
  return null;
}

// ---------- App Store refunds / revocations (used by link-transaction and the notifications stub) ----------

/** This transaction id was refunded/revoked earlier on this account (a copy signed before the refund). */
export function revokedBefore(acct, tx) {
  const s = acct && acct.app_store;
  return !!(s && s.original_transaction_id === tx.original_transaction_id && Array.isArray(s.revoked_tx) && s.revoked_tx.includes(tx.transaction_id));
}

/**
 * A verified transaction that is revoked (`isRevoked`, or remembered as revoked) or expired. Revoked and linked to
 * this account: the transaction id is remembered (last 10) so an older copy can't restore it, and if it is the
 * current period the App Store membership ends now (app_paid_until null, app_store.revoked set). A refund of an
 * older, already-ended period doesn't cancel a renewal that is still paid. Expired: nothing changes (the
 * membership already ends on the verified expiry). Mutates `acct`; returns {revoked, changed}.
 */
export function applyLapse(acct, tx, isRevoked, now) {
  const s = acct.app_store;
  const mine = !!(s && s.original_transaction_id === tx.original_transaction_id);
  const revoked = !!isRevoked || revokedBefore(acct, tx);
  if (!revoked || !mine) return { revoked, changed: false };
  const current = tx.transaction_id === s.last_transaction_id || tx.expires >= Number(s.expires || 0) || !!s.revoked;
  const ids = (Array.isArray(s.revoked_tx) ? s.revoked_tx : []).filter((x) => x !== tx.transaction_id);
  ids.unshift(tx.transaction_id);
  s.revoked_tx = ids.slice(0, 10);
  if (current && (isRevoked || !s.revoked)) {
    s.revoked = { at: tx.revocation_date || (s.revoked && s.revoked.at) || now, reason: tx.revocation_reason ?? null, transaction_id: tx.transaction_id };
  }
  s.checked_at = now;
  if (current) acct.app_paid_until = null;
  return { revoked, changed: true };
}

/**
 * A verified, unrevoked, unexpired transaction for the subscription ALREADY linked to this account (renewal
 * from a server notification). Never shortens a verified expiry; never restores a remembered revoked id.
 * Mutates `acct`; returns true when it changed.
 */
export function applyRenewal(acct, tx, now) {
  const s = acct.app_store;
  if (!s || s.original_transaction_id !== tx.original_transaction_id || revokedBefore(acct, tx)) return false;
  const expires = Math.max(tx.expires, s.revoked ? 0 : Number(s.expires) || 0);
  if (!s.revoked && expires === Number(s.expires) && acct.app_paid_until === expires) return false;
  delete s.revoked;
  Object.assign(s, { last_transaction_id: tx.transaction_id, expires, checked_at: now, environment: tx.environment });
  acct.app_paid_until = expires;
  return true;
}
