// /app/* routes: the B4UFish iPhone app's way into the ONE b4u.fish account system (docs/chat-api.md
// section 14). Flag SOCIAL_APP_ACCOUNTS (default "off"): every /app/* path answers 404 not_found before
// anything else runs, and no app session token verifies anywhere.
//
//   POST /app/auth/apple         {identity_token, nonce}        Sign in with Apple -> app session
//   POST /app/auth/email/start   {email}                        emails a 6-digit code (10 minutes)
//   POST /app/auth/email/verify  {email, code}                  -> app session
//   POST /app/session/refresh    (app token)                    -> fresh app session (old one ends)
//   POST /app/auth/signout       (app token)                    ends this session
//   GET  /app/me                 (app token)                    account summary
//   POST /app/link-transaction   (app token) {signed_transaction} StoreKit 2 JWS -> App Store membership
//   GET  /app/entitlement, GET /app/devices, POST /app/devices/remove: only with CROSS_PLATFORM_PASS="on"
//                                (src/cross/pass.js, docs/CROSS-PLATFORM-PASS.md); 404 like any unknown route when off
//
// Every route needs the X-B4U-Device header (the app's own random id, 16-64 chars [A-Za-z0-9_-]).
// Accounts are the same KV records as the web pass (acct:<id>, id = HMAC of the normalized email), so an
// app member who signs in with the email they use on b4u.fish IS that web member.
import CONFIG from '../../../premium.config.json';
import { bearer } from '../token.js';
import { hmacHex, safeEqual } from '../crypto.js';
import { accountId, newAccount, getAccount, putAccount, entitlement } from '../store.js';
import { deviceIdFrom, registerDevice } from '../devices.js';
import { normalizeEmail, isDisposable, sendEmail, appCodeEmail } from '../email.js';
import { profileOf, greetingName } from '../profile.js';
import { chatEnabled } from '../chat/service.js';
import { getHandle, formatHandle } from '../chat/handles.js';
import { verifyIdentityToken, verifiedEmail, revokeAppleTokens } from './siwa.js';
import { verifyTransaction } from './storekit.js';
import { appAccountsEnabled, issueAppSession, appSession, endAppSession, endAppSessions, pruneAppSessions } from './session.js';
import { crossEnabled, entitlementView, devicesRoute } from '../cross/pass.js';
import { appDbReady, overLimit, saveCode, takeAttempt, consumeCode, dropCode } from './store.js';

export const CODE_TTL_SEC = 10 * 60;
export const CODE_MAX_TRIES = 5;
/** Strict limits (no Turnstile in the app). Counted per HMAC'd email / account and per HMAC'd IP, with
 *  atomic D1 counters (store.js), so parallel requests can't slip past them. */
export const APP_LIMITS = {
  code_per_email: [5, 3600],      // codes sent to one address per hour
  code_per_ip: [10, 3600],        // code requests from one network per hour
  verify_per_email: [10, 3600],   // code guesses for one address per hour (plus 5 per code)
  verify_per_ip: [30, 3600],
  apple_per_ip: [30, 3600],
  link_per_account: [20, 3600],
};

/**
 * Per-IP limiter key. The IP is never stored: the key is an HMAC of (day, IP) that changes every UTC day,
 * and the counters are deleted after 2 days by the hourly cleanup. (The web routes use Turnstile instead and no IP at all;
 * the app has no Turnstile, so this is the trade-off, see docs/SOCIAL-OVERNIGHT.md.)
 */
export async function ipKey(env, req, now) {
  const ip = req.headers.get('CF-Connecting-IP') || 'no-ip';
  const day = new Date(now).toISOString().slice(0, 10);
  return (await hmacHex(env.HMAC_SECRET, `appip1:${day}:${ip}`)).slice(0, 24);
}

function sixDigits() {
  const u = new Uint32Array(1);
  do { crypto.getRandomValues(u); } while (u[0] >= 4294000000); // drop the biased tail
  return String(u[0] % 1e6).padStart(6, '0');
}
const codeHash = (env, id, code) => hmacHex(env.HMAC_SECRET, `appcode1:${id}:${code}`);

/** What the app may show about its account. Never the full email or the account id. */
export async function accountView(env, acct, now) {
  const ent = entitlement(acct, now);
  const appUntil = Number(acct.app_paid_until) || 0;
  const app = appUntil > now;
  const web = ent.state === 'paid';
  const state = app || web ? 'paid' : ent.state;
  const source = app && web ? 'app_store+web' : app ? 'app_store' : web ? 'web' : ent.state === 'trial' ? 'web_trial' : null;
  const until = Math.max(app ? appUntil : 0, ent.until || 0) || null;
  let handle = null;
  if (chatEnabled(env) && env.CHAT_DB) handle = formatHandle(await getHandle(env.CHAT_DB, acct.id).catch(() => null));
  return {
    profile: profileOf(acct),
    handle,
    membership: { state, source, until },
    app_account_token: acct.app_account_token || null,
    sign_in: { apple: !!acct.apple_sub, email: !!acct.email },
  };
}

function ensureAppAccountToken(acct) {
  if (!acct.app_account_token) acct.app_account_token = crypto.randomUUID();
  return acct.app_account_token;
}

/** Register the device on the shared two-device list, end bumped app sessions, issue a session, save. */
async function startSession(env, acct, dev, now, extra) {
  const bumped = registerDevice(acct, dev, now);
  if (bumped.length) await endAppSessions(env, acct, { devices: bumped });
  const aat = ensureAppAccountToken(acct);
  const s = await issueAppSession(env, acct, dev, now);
  await putAccount(env, acct, now);
  await env.ACCOUNTS.put('aat:' + aat, acct.id);
  return { token: s.token, expires_at: s.expires_at, ...extra, account: await accountView(env, acct, now) };
}

/** Find or create the account for a verified Apple identity. */
export async function accountForApple(env, claims, now) {
  const sub = claims.sub;
  const ve = verifiedEmail(claims);
  let id = await env.ACCOUNTS.get('apple:' + sub);
  let acct = id ? await getAccount(env, id) : null;
  let linked = acct ? 'apple' : null;
  if (!acct && ve) {
    // Same id rule as the web (HMAC of the normalized email): a web member who signs in with Apple
    // using the same verified address lands in their existing account. A private relay address
    // (privaterelay.appleid.com / private.icloud.com) only matches a web account made with that relay address.
    const norm = normalizeEmail(ve.email);
    if (norm) {
      id = await accountId(env, norm);
      acct = await getAccount(env, id);
      linked = acct ? 'email' : 'new';
      if (!acct) acct = newAccount(id, ve.email, now);
    }
  }
  if (!acct) {
    // No email shared (later sign-ins never include one): an Apple-only account keyed on the sub.
    id = (await hmacHex(env.ACCOUNT_ID_SECRET || env.HMAC_SECRET, 'apple:' + sub)).slice(0, 32);
    acct = (await getAccount(env, id)) || newAccount(id, null, now);
    linked = 'new';
  }
  if (acct.apple_sub && acct.apple_sub !== sub) await env.ACCOUNTS.delete('apple:' + acct.apple_sub);
  acct.apple_sub = sub;
  if (ve) {
    if (!acct.email) acct.email = ve.email;
    if (ve.relay) acct.email_private_relay = true;
  }
  await env.ACCOUNTS.put('apple:' + sub, acct.id);
  return { acct, linked };
}

/** Everything app-specific to remove on POST /account/delete (works whatever the flag). */
export async function purgeAppAccount(env, acct) {
  await endAppSessions(env, acct);
  if (acct.apple_sub) await env.ACCOUNTS.delete('apple:' + acct.apple_sub);
  if (acct.app_account_token) await env.ACCOUNTS.delete('aat:' + acct.app_account_token);
  const orig = acct.app_store && acct.app_store.original_transaction_id;
  if (orig && (await env.ACCOUNTS.get('ast:' + orig)) === acct.id) await env.ACCOUNTS.delete('ast:' + orig);
  await dropCode(env, acct.id);
  return { siwa_revoke: revokeAppleTokens(env, acct) };
}

/** Cross pass: this transaction id was refunded/revoked earlier on this account (a copy signed before the refund). */
function revokedBefore(acct, tx) {
  const s = acct.app_store;
  return !!(s && s.original_transaction_id === tx.original_transaction_id && Array.isArray(s.revoked_tx) && s.revoked_tx.includes(tx.transaction_id));
}

/**
 * Cross pass on, link-transaction for a revoked or expired transaction (docs/CROSS-PLATFORM-PASS.md section 5).
 * Revoked (refund, revocationDate) and linked to this account: the App Store membership ends now and the
 * transaction id is remembered so an older copy of it can't restore it. Expired: nothing changes (the
 * membership already ends on the verified expiry). Returns [status, body].
 */
async function crossLapsed(env, acct, tx, v, now) {
  const s = acct.app_store;
  const mine = !!(s && s.original_transaction_id === tx.original_transaction_id);
  const revoked = v.revoked || revokedBefore(acct, tx);
  // Only the current (newest) period's refund ends the membership; a refund of an older, already-ended period
  // is remembered but doesn't cancel a renewal that is still paid.
  const current = mine && (tx.transaction_id === s.last_transaction_id || tx.expires >= Number(s.expires || 0) || !!s.revoked);
  if (revoked && mine) {
    const ids = (Array.isArray(s.revoked_tx) ? s.revoked_tx : []).filter((x) => x !== tx.transaction_id);
    ids.unshift(tx.transaction_id);
    s.revoked_tx = ids.slice(0, 10);
    if (current && (v.revoked || !s.revoked)) s.revoked = { at: tx.revocation_date || (s.revoked && s.revoked.at) || now, reason: tx.revocation_reason ?? null, transaction_id: tx.transaction_id };
    s.checked_at = now;
    if (current) acct.app_paid_until = null;
    await putAccount(env, acct, now);
  }
  return [402, { error: revoked ? 'subscription_revoked' : 'subscription_expired', entitlement: entitlementView(env, acct, now) }];
}

export async function appRoute(env, req, p, h) {
  const { json, body, now, fx } = h;
  const out = (status, b, extra) => json(env, req, status, b, extra);
  if (!appAccountsEnabled(env)) return out(404, { error: 'not_found' });
  if (!appDbReady(env)) return out(503, { error: 'app_unavailable' }); // needs CHAT_DB (same database as chat)
  const limited = async (bucket, key, [limit, win]) => overLimit(env, `${bucket}:${key}`, limit, win, now);
  const tooMany = () => out(429, { error: 'rate_limited', retry_after: 3600 }, { 'Retry-After': '3600' });
  const dev = deviceIdFrom(req);

  // ---- sign in ----
  if (req.method === 'POST' && p === '/app/auth/apple') {
    if (!dev) return out(400, { error: 'device_required' });
    if (await limited('app_ip', await ipKey(env, req, now), APP_LIMITS.apple_per_ip)) return tooMany();
    const b = await body(req);
    const v = await verifyIdentityToken(env, b.identity_token, b.nonce, now, fx);
    if (v.error) return out(v.status, { error: v.error });
    const { acct, linked } = await accountForApple(env, v.claims, now);
    return out(200, await startSession(env, acct, dev, now, { created: linked === 'new', linked }));
  }

  if (req.method === 'POST' && p === '/app/auth/email/start') {
    if (!dev) return out(400, { error: 'device_required' });
    const b = await body(req);
    const email = normalizeEmail(b.email);
    if (!email) return out(400, { error: 'bad_email' });
    if (isDisposable(email)) return out(400, { error: 'disposable_email' });
    if (await limited('app_ip', await ipKey(env, req, now), APP_LIMITS.code_per_ip)) return tooMany();
    const id = await accountId(env, email);
    if (await limited('app_code', id, APP_LIMITS.code_per_email)) return tooMany();
    const code = sixDigits();
    await saveCode(env, id, await codeHash(env, id, code), now + CODE_TTL_SEC * 1000, now);
    const name = greetingName(await getAccount(env, id).catch(() => null));
    // Sent to the NORMALIZED address (the one the account id is made from), so a "+tag" variant typed by
    // someone else can never receive the code for another mailbox's account.
    await sendEmail(env, { to: email, ...appCodeEmail({ code, minutes: CODE_TTL_SEC / 60, name }) }, fx);
    return out(200, { ok: true, expires_in: CODE_TTL_SEC }); // same answer whether or not the account exists
  }

  if (req.method === 'POST' && p === '/app/auth/email/verify') {
    if (!dev) return out(400, { error: 'device_required' });
    const b = await body(req);
    const email = normalizeEmail(b.email);
    if (!email) return out(400, { error: 'bad_email' });
    if (typeof b.code !== 'string' || !/^\d{6}$/.test(b.code)) return out(400, { error: 'bad_code' });
    if (await limited('app_ip_verify', await ipKey(env, req, now), APP_LIMITS.verify_per_ip)) return tooMany();
    const id = await accountId(env, email);
    if (await limited('app_verify', id, APP_LIMITS.verify_per_email)) return tooMany();
    // The attempt is spent atomically BEFORE the comparison: at most CODE_MAX_TRIES guesses per code, even in parallel.
    const rec = await takeAttempt(env, id, CODE_MAX_TRIES, now);
    if (!rec) return out(400, { error: 'code_expired' });
    if (!safeEqual(await codeHash(env, id, b.code), rec.hash)) {
      const left = CODE_MAX_TRIES - rec.tries;
      if (left <= 0) await dropCode(env, id); // burned: ask for a new code
      return out(400, { error: left <= 0 ? 'code_expired' : 'wrong_code', attempts_left: Math.max(0, left) });
    }
    if (!(await consumeCode(env, id, rec.hash))) return out(400, { error: 'code_expired' }); // single use, also under races
    let acct = await getAccount(env, id);
    const created = !acct;
    if (!acct) acct = newAccount(id, String(b.email).trim(), now);
    return out(200, await startSession(env, acct, dev, now, { created, linked: created ? 'new' : 'email' }));
  }

  // ---- signed-in app routes ----
  const who = await appSession(env, req, bearer(req), now);
  if (who.error) return out(401, { error: who.error });
  const acct = who.acct;

  if (req.method === 'GET' && p === '/app/me') return out(200, { account: await accountView(env, acct, now) });

  // Cross-platform pass (flag CROSS_PLATFORM_PASS, default off: these fall through to the 404 below).
  if (crossEnabled(env)) {
    if (req.method === 'GET' && p === '/app/entitlement') return out(200, entitlementView(env, acct, now));
    const r = await devicesRoute(env, req, p, {
      out, body, acct, dev, pruneAppSessions, listPath: '/app/devices', removePath: '/app/devices/remove',
      save: (a) => putAccount(env, a, now),
    });
    if (r) return r;
  }

  if (req.method === 'POST' && p === '/app/session/refresh') {
    await endAppSession(env, acct, who.sid);
    const s = await issueAppSession(env, acct, dev, now);
    await putAccount(env, acct, now);
    return out(200, { token: s.token, expires_at: s.expires_at, account: await accountView(env, acct, now) });
  }

  if (req.method === 'POST' && p === '/app/auth/signout') {
    await endAppSession(env, acct, who.sid);
    await putAccount(env, acct, now);
    return out(200, { ok: true });
  }

  if (req.method === 'POST' && p === '/app/link-transaction') {
    if (await limited('app_link', acct.id, APP_LIMITS.link_per_account)) return tooMany();
    const b = await body(req);
    if (typeof b.signed_transaction !== 'string') return out(400, { error: 'bad_transaction' });
    const cross = crossEnabled(env);
    const v = await verifyTransaction(env, b.signed_transaction, now, { lenient: cross });
    if (v.error) return out(v.status, { error: v.error });
    const tx = v.tx;
    if (cross && (v.revoked || v.expired || revokedBefore(acct, tx))) return out(...await crossLapsed(env, acct, tx, v, now));
    // One App Store subscription belongs to one b4u.fish account (it can move only after that account is deleted).
    const owner = await env.ACCOUNTS.get('ast:' + tx.original_transaction_id);
    if (owner && owner !== acct.id && (await getAccount(env, owner))) return out(409, { error: 'linked_to_other_account' });
    if (tx.app_account_token && tx.app_account_token !== acct.app_account_token) {
      const o = await env.ACCOUNTS.get('aat:' + tx.app_account_token);
      if (o && o !== acct.id && (await getAccount(env, o))) return out(409, { error: 'linked_to_other_account' });
    }
    const aat = ensureAppAccountToken(acct);
    const prev = acct.app_store && acct.app_store.original_transaction_id === tx.original_transaction_id ? acct.app_store : null;
    if (acct.app_store && !prev && (await env.ACCOUNTS.get('ast:' + acct.app_store.original_transaction_id)) === acct.id) {
      await env.ACCOUNTS.delete('ast:' + acct.app_store.original_transaction_id);
    }
    // A replayed older transaction of the same subscription never shortens the membership. (Cross pass on: a
    // refunded link's old expiry no longer counts; only this new, unrevoked transaction does.)
    const expires = Math.max(tx.expires, prev && !(cross && prev.revoked) ? prev.expires : 0);
    acct.app_store = {
      source: 'app_store', original_transaction_id: tx.original_transaction_id, last_transaction_id: tx.transaction_id,
      product_id: tx.product_id, environment: tx.environment, expires, linked_at: prev ? prev.linked_at : now, checked_at: now,
    };
    if (cross && prev && Array.isArray(prev.revoked_tx)) acct.app_store.revoked_tx = prev.revoked_tx;
    // Cross pass on: no grace, the App Store side ends on Apple's verified expiresDate.
    acct.app_paid_until = cross ? expires : expires + CONFIG.grace_days * 864e5;
    await putAccount(env, acct, now);
    await env.ACCOUNTS.put('ast:' + tx.original_transaction_id, acct.id);
    await env.ACCOUNTS.put('aat:' + aat, acct.id);
    return out(200, {
      ok: true, app_account_token: aat, original_transaction_id: tx.original_transaction_id, expires_at: expires, account: await accountView(env, acct, now),
      ...(cross ? { entitlement: entitlementView(env, acct, now) } : {}),
    });
  }

  return out(404, { error: 'not_found' });
}
