// b4u.fish web pass Worker. NOT DEPLOYED (Tim deploys it after creating the accounts).
//
// Routes (CORS locked to SITE_ORIGIN, token in "Authorization: Bearer"):
//   POST /auth/start      {email, turnstile, intent:'trial'|'signin'}  -> emails a magic link (Resend)
//   POST /auth/confirm    {nonce}                  -> starts the trial (once per email) / signs in; returns token;
//                                                     registers the X-B4U-Device id (two-device limit, devices.js)
//   POST /restore         {email, turnstile}       -> same as /auth/start with intent 'signin'
//   POST /pass/refresh    (token)                  -> fresh token from the KV record (alias: /refresh)
//   POST /checkout        (token)                  -> creates a Stripe Checkout Session, returns {url}
//   POST /claim           (token) {session_id}     -> reads the record; falls back to asking Stripe if
//                                                     the webhook hasn't landed yet; returns token
//   POST /portal          (token)                  -> Stripe customer portal session {url} (cancel there)
//   POST /stripe/webhook  (Stripe-Signature)       -> updates the KV record
//   GET  /topo/<lake>/<file>, /topo/manifest.json (token) -> R2, only with an active trial/pass
//   POST /account/delete  (token)                  -> deletes the KV record (privacy: delete my data)
//   POST /account/profile (token) {screen_name?, friendly?} -> save or clear the screen name and the
//                                                     "Friendly messages" switch (src/profile.js)
//   POST /devices/signout {link}                   -> "Not you? Sign out other devices" (signed, single-use,
//                                                     24 h link from the magic-link email; POST only)
//   GET  /devices, POST /devices/remove {handle}    -> cross-platform pass device list (web + app installs);
//                                                     404 unless CROSS_PLATFORM_PASS=on (docs/CROSS-PLATFORM-PASS.md)
//   POST /app-store/notifications {signedPayload}  -> App Store Server Notifications v2 (src/cross/asn.js);
//                                                     404 unless CROSS_PLATFORM_PASS=on
//   POST /refund          pulled Dec 13 2026: answers 410 Gone
//   GET  /reminders/off?a=<id>&s=<sig>             -> trial reminder opt-out
//   POST /plans/set {lake, date} (token)            -> "Planning to go" (src/plans.js; 404 unless SOCIAL_PLANS=on)
//   POST /plans/cancel {date}   (token)             -> cancel that day's plan
//   GET  /plans/mine            (token)             -> your plans for today .. today+6
//   GET  /plans/counts?date=    (token)             -> banded per-lake counts ("a few" below 3)
//   GET  /plans/public          (none, cached 5 min) -> anonymous counts, 3+ only (docs/SOCIAL-COUNTS.md)
//   /chat/*                                        -> 1:1 member chat (src/chat/, docs/chat-api.md; 404 unless SOCIAL_CHAT=on)
//   /app/*                                         -> B4UFish iPhone app accounts: Sign in with Apple, email code,
//                                                     StoreKit 2 transaction link (src/app/, docs/chat-api.md
//                                                     section 14; 404 unless SOCIAL_APP_ACCOUNTS=on)
//   scheduled (hourly cron)                        -> trial-ending reminders ~48 h before the end
//                                                     (+ plan-count reconcile when SOCIAL_PLANS=on)
// Every token-authenticated route also checks the X-B4U-Device header against the record's device
// list (newest 2 sign-ins); a removed device gets 401 {error:'device_removed'}.
// Every answer that carries a token also carries `profile` {screen_name, display_name, name_source,
// friendly}: display_name is the screen name, else the Checkout name, else a masked email.
// Abuse protection: Cloudflare Turnstile + rate limits keyed on the (HMAC'd) email and the route.
// No IP hashing and no fingerprinting anywhere (per-IP limits, if wanted, are a Cloudflare dashboard
// WAF rate-limiting rule, which needs no code and stores nothing here).
import CONFIG from '../../premium.config.json';
import { randomId, hmacHex, safeEqual } from './crypto.js';
import { sendPaidEvent } from './analytics.js';
import { apiBase, e2eEnabled, withE2EClock, E2E_CLOCK_KEY } from './guard.js';
import { signToken, verifyToken, tokenSecrets, bearer, MAX_TOKEN_SECONDS } from './token.js';
import { DEVICE_HEADER, deviceIdFrom, registerDevice, deviceAllowed, signoutLink, checkSignoutToken } from './devices.js';
import { normalizeEmail, isDisposable, sendEmail, magicLinkEmail, trialReminderEmail } from './email.js';
import {
  accountId, newAccount, getAccount, putAccount, deleteAccount, entitlement, startTrial, dueKey, findBy,
} from './store.js';
import {
  verifyStripeSignature, createCheckoutSession, getCheckoutSession, createPortalSession, applyEvent,
  accountIdFromObject, subscriptionIdFromObject, stripeApi,
} from './stripe.js';
import {
  plansEnabled, planBlock, validDate, validLake, setPlan, cancelPlan, myPlans, bandedCounts, purgePlans,
  reconcilePlans, phxDate, publicCounts, PUBLIC_MAX_AGE,
} from './plans.js';
import { cleanScreenName, profileOf, greetingName } from './profile.js';
import { chatRoute, onScreenNameSaved, onAccountDeleted, afterAccountDeleted, chatCron } from './chat/routes.js';
import { chatEnabled } from './chat/service.js';
import { appRoute, purgeAppAccount } from './app/routes.js';
import { appSession, pruneAppSessions, appAccountsEnabled } from './app/session.js';
import { crossEnabled, passEntitlement, devicesRoute, appEntitlement, CHECKOUT_REFUSED_APP } from './cross/pass.js'; // CROSS_PLATFORM_PASS (default off)
import { asnEnabled, handleNotification, ASN_PATH } from './cross/asn.js'; // App Store Server Notifications v2 (CROSS_PLATFORM_PASS)
import { appHousekeeping } from './app/store.js';
// 1:1 chat Durable Object (docs/chat-api.md). Exported so wrangler can bind it; unused while SOCIAL_CHAT is off.
export { ChatThread } from './chat/thread-do.js';

export { CONFIG };
const MAGIC_TTL_SEC = 15 * 60;
const TOPO_FILE = /^\/topo\/(?:manifest\.json|[a-z]{3,12}\/(?:meta\.json|height\.u16\.gz|mask\.png|aerial\.webp))$/;

const nowMs = (env) => (env.__now ? env.__now() : Date.now());
const fx = (env) => env.__fetch || fetch;

// ---------- Setup checks (launch target: workers.dev, decided Dec 13 2026) ----------
// wrangler.toml ships placeholders. Until Tim sets the real values, /health lists them and the
// reminder cron refuses to send emails with a broken unsubscribe link.
export const isPlaceholder = (v) => !v || /PLACEHOLDER|[<>]/.test(String(v));
export function setupPlaceholders(env) {
  return ['WORKER_ORIGIN', 'STRIPE_PRICE_ID'].filter((k) => isPlaceholder(env[k]));
}

// ---------- HTTP helpers ----------
function cors(env, req) {
  const origin = req.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || env.SITE_ORIGIN || CONFIG.site_origin).split(',').map((s) => s.trim());
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': `Authorization, Content-Type, ${DEVICE_HEADER}`,
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && allowed.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}
function json(env, req, status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(env, req), ...extra },
  });
}
async function body(req) {
  // Always an object: a JSON body of null, a number or an array would otherwise throw in the handlers (500).
  try { const j = await req.json(); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; } catch (e) { return {}; }
}

// ---------- abuse protection ----------
export async function verifyTurnstile(env, token) {
  if (!env.TURNSTILE_SECRET_KEY) return env.ALLOW_NO_TURNSTILE === 'true'; // local dev only
  if (!token) return false;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET_KEY);
  form.append('response', String(token));
  const r = await fx(env)(apiBase(env, 'TURNSTILE_API_BASE', 'https://challenges.cloudflare.com') + '/turnstile/v0/siteverify', { method: 'POST', body: form });
  const j = await r.json().catch(() => ({}));
  return !!j.success;
}

/** Rate limit keyed on route + account id (an HMAC of the email). Uses the Workers Rate Limiting
 *  binding when present, else a small KV counter. Never keyed on IP. */
export async function rateLimited(env, bucket, key, limit, windowSec) {
  const binding = env['RL_' + bucket.toUpperCase()];
  if (binding && typeof binding.limit === 'function') {
    const { success } = await binding.limit({ key: `${bucket}:${key}` });
    return !success;
  }
  const slot = Math.floor(nowMs(env) / 1000 / windowSec);
  const k = `rl:${bucket}:${key}:${slot}`;
  const n = Number((await env.ACCOUNTS.get(k)) || 0) + 1;
  await env.ACCOUNTS.put(k, String(n), { expirationTtl: Math.max(60, windowSec * 2) });
  return n > limit;
}

// ---------- tokens ----------
async function tokenFor(env, acct) {
  const now = nowMs(env);
  const ent = passEntitlement(env, acct, now); // = entitlement() unless CROSS_PLATFORM_PASS is on (then App Store counts too)
  const exp = Math.floor(Math.min(ent.until || now + 86400e3, now + MAX_TOKEN_SECONDS * 1000) / 1000);
  const st = ent.state === 'paid' ? 'paid' : ent.state === 'trial' ? 'trial' : 'free';
  return { token: await signToken(env.HMAC_SECRET, { sub: acct.id, st, exp, iat: Math.floor(now / 1000) }), state: st, until: ent.until, profile: profileOf(acct), ...(crossEnabled(env) ? { source: ent.source } : {}) };
}
/** Token + KV record + device check. Returns {acct} or {res} (a 401 to send back).
 *  {app: true}: an app session token (src/app/session.js, only while SOCIAL_APP_ACCOUNTS="on") is accepted
 *  too. Only the account routes the app needs take it (delete, profile); web pass routes (checkout,
 *  portal, refund, topo) never do. */
async function authAccount(env, req, { app = false } = {}) {
  const tok = bearer(req);
  if (app && typeof tok === 'string' && tok.startsWith('as1.')) {
    const r = await appSession(env, req, tok, nowMs(env));
    return r.error ? { res: json(env, req, 401, { error: r.error }) } : { acct: r.acct, appSid: r.sid };
  }
  const p = await verifyToken(tokenSecrets(env), tok, Math.floor(nowMs(env) / 1000));
  const acct = p ? await getAccount(env, p.sub) : null;
  if (!acct) return { res: json(env, req, 401, { error: 'signin' }) };
  if (!deviceAllowed(acct, deviceIdFrom(req))) return { res: json(env, req, 401, { error: 'device_removed' }) };
  return { acct };
}

// ---------- handlers ----------
async function authStart(env, req, forcedIntent) {
  const b = await body(req);
  const email = normalizeEmail(b.email);
  const intent = forcedIntent || (b.intent === 'trial' ? 'trial' : 'signin');
  if (!email) return json(env, req, 400, { error: 'bad_email' });
  if (isDisposable(email)) return json(env, req, 400, { error: 'disposable_email' });
  if (!(await verifyTurnstile(env, b.turnstile))) return json(env, req, 403, { error: 'turnstile' });
  const id = await accountId(env, email);
  if (await rateLimited(env, 'auth', id, 5, 3600)) return json(env, req, 429, { error: 'rate_limited' });
  const nonce = randomId(24);
  await env.ACCOUNTS.put('ml:' + nonce, JSON.stringify({ id, email: String(b.email).trim(), intent, created: nowMs(env) }), { expirationTtl: MAGIC_TTL_SEC });
  const site = env.SITE_ORIGIN || CONFIG.site_origin;
  const link = `${site}/paid/pass.html#confirm=${nonce}`;
  // Sent whether or not the account exists (signing out devices of a missing record is a no-op).
  const signout = await signoutLink(env, site, id, nowMs(env));
  // "Hi <screen name>," for a returning person who picked one (and has Friendly messages on). The name
  // goes only into the email, which reaches the address owner; the answer below is the same either way.
  const name = greetingName(await getAccount(env, id).catch(() => null));
  await sendEmail(env, { to: String(b.email).trim(), ...magicLinkEmail({ link, intent, signoutLink: signout, name }) }, fx(env));
  return json(env, req, 200, { ok: true }); // same answer whether or not the account exists
}

async function authConfirm(env, req) {
  const b = await body(req);
  if (!b.nonce || typeof b.nonce !== 'string' || b.nonce.length > 64) return json(env, req, 400, { error: 'bad_nonce' });
  // Reusable within its 15 minutes (scanner-safe); the page only POSTs after a human taps Confirm.
  const ml = await env.ACCOUNTS.get('ml:' + b.nonce, 'json');
  if (!ml) return json(env, req, 410, { error: 'link_expired' });
  const now = nowMs(env);
  let acct = await getAccount(env, ml.id);
  if (!acct) acct = newAccount(ml.id, ml.email, now);
  let trialStarted = false;
  if (ml.intent === 'trial') {
    trialStarted = startTrial(acct, now, CONFIG.trial_days);
    if (trialStarted) await env.ACCOUNTS.put(dueKey(acct, CONFIG.trial_reminder_hours_before_end), '1');
  }
  // Two-device limit: this device goes to the front of the list; a third device bumps the oldest.
  // No header = a page script from before the limit shipped: the list is left alone (a listed record
  // will then refuse that header-less client on its next request, and the fresh page signs in again).
  const dev = deviceIdFrom(req);
  if (dev) registerDevice(acct, dev, now);
  await pruneAppSessions(env, acct); // an app device bumped by this sign-in loses its app session too
  await putAccount(env, acct, now);
  const t = await tokenFor(env, acct);
  return json(env, req, 200, { ...t, trial_started: trialStarted, had_trial: !!acct.trial_start && !trialStarted });
}

async function refresh(env, req) {
  const { acct, res } = await authAccount(env, req);
  if (res) return res;
  return json(env, req, 200, await tokenFor(env, acct));
}

async function checkout(env, req) {
  const { acct, res } = await authAccount(env, req);
  if (res) return res;
  if (await rateLimited(env, 'checkout', acct.id, 10, 3600)) return json(env, req, 429, { error: 'rate_limited' });
  const ent = entitlement(acct, nowMs(env));
  if (ent.state === 'paid' && acct.subscription_id) return json(env, req, 409, { error: 'already_paid' });
  // Cross pass on: an active App Store subscription (the 7-day App Store trial included) already unlocks the web
  // pass; never bill twice (DECISIONS 2).
  if (crossEnabled(env) && appEntitlement(acct, nowMs(env)).active) return json(env, req, 409, { error: 'already_paid', source: 'app', message: CHECKOUT_REFUSED_APP });
  const s = await createCheckoutSession(env, acct, CONFIG, fx(env));
  return json(env, req, 200, { url: s.url });
}

async function claim(env, req) {
  const { acct, res } = await authAccount(env, req);
  if (res) return res;
  const b = await body(req);
  const now = nowMs(env);
  if (entitlement(acct, now).state !== 'paid' && typeof b.session_id === 'string' && /^cs_[A-Za-z0-9_]{8,200}$/.test(b.session_id)) {
    // Webhook not processed yet: look the session up ourselves.
    const s = await getCheckoutSession(env, b.session_id, fx(env));
    if (accountIdFromObject(s) === acct.id && s.status === 'complete') {
      applyEvent(acct, { type: 'checkout.session.completed', data: { object: s } }, now, CONFIG.grace_days);
      await putAccount(env, acct, now);
    }
  }
  return json(env, req, 200, await tokenFor(env, acct));
}

async function portal(env, req) {
  const { acct, res } = await authAccount(env, req);
  if (res) return res;
  if (!acct.customer_id) return json(env, req, 404, { error: 'no_subscription', login_url: CONFIG.portal_login_url });
  const site = env.SITE_ORIGIN || CONFIG.site_origin;
  const s = await createPortalSession(env, acct.customer_id, `${site}/paid/pass.html`, fx(env));
  return json(env, req, 200, { url: s.url });
}

export async function webhook(env, req) {
  const raw = await req.text(); // raw body: the signature is over the exact bytes
  const sigNow = env.__e2eClock ? Date.now() : nowMs(env); // Stripe signs with real time
  // During a webhook-secret roll Stripe signs with both secrets; STRIPE_WEBHOOK_SECRET_PREVIOUS also
  // lets the Worker accept the old one, so the order of the two changes doesn't matter (runbook).
  let v = { ok: false };
  for (const secret of [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_WEBHOOK_SECRET_PREVIOUS].filter(Boolean)) {
    v = await verifyStripeSignature(raw, req.headers.get('Stripe-Signature'), secret, Math.floor(sigNow / 1000));
    if (v.ok) break;
  }
  if (!v.ok) return new Response('bad signature', { status: 400 });
  const event = JSON.parse(raw);
  if (await env.ACCOUNTS.get('evt:' + event.id)) return new Response('duplicate', { status: 200 });
  const o = event.data && event.data.object;
  let acct = await getAccount(env, accountIdFromObject(o));
  if (!acct) acct = await findBy(env, 'sub:', subscriptionIdFromObject(o) || (event.type.startsWith('customer.subscription') ? o.id : null));
  if (!acct) acct = await findBy(env, 'cus:', typeof o.customer === 'string' ? o.customer : null);
  if (!acct && event.type === 'charge.dispute.created' && typeof o.charge === 'string') {
    // Disputes carry the charge id, not the customer: look the charge up.
    const ch = await stripeApi(env, 'GET', `/charges/${encodeURIComponent(o.charge)}`, null, fx(env)).catch(() => null);
    if (ch && typeof ch.customer === 'string') acct = await findBy(env, 'cus:', ch.customer);
  }
  let note = 'no account';
  if (acct) {
    const now = nowMs(env);
    const r = applyEvent(acct, event, now, CONFIG.grace_days);
    note = r.note;
    if (r.changed) await putAccount(env, acct, now);
    if (event.type === 'checkout.session.completed' && r.note === 'paid') await sendPaidEvent(env, event, now, fx(env));
  }
  await env.ACCOUNTS.put('evt:' + event.id, '1', { expirationTtl: 30 * 86400 });
  return new Response(JSON.stringify({ received: true, note }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function topo(env, req, path) {
  if (!TOPO_FILE.test(path)) return json(env, req, 404, { error: 'not_found' });
  const { acct, res } = await authAccount(env, req); // token + KV re-check (revocations apply at once) + device
  if (res) return res;
  const ent = passEntitlement(env, acct, nowMs(env));
  if (ent.state === 'free') return json(env, req, 402, { error: 'pass_required' });
  const obj = await env.TOPO.get(path.slice('/topo/'.length));
  if (!obj) return json(env, req, 404, { error: 'not_found' });
  const type = path.endsWith('.json') ? 'application/json' : path.endsWith('.webp') ? 'image/webp' : path.endsWith('.png') ? 'image/png' : 'application/octet-stream';
  // .gz is served as bytes (no Content-Encoding) and the viewer inflates it; "private" keeps it out of
  // shared caches, and the site's sw.js only caches same-origin requests, never this origin.
  return new Response(obj.body, { status: 200, headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600', ...cors(env, req) } });
}

async function deleteMe(env, req) {
  const { acct, res } = await authAccount(env, req, { app: true });
  if (res) return res;
  // Stripe keeps its own billing records (legal requirement); an active subscription should be
  // cancelled in the portal first.
  if (acct.subscription_id && entitlement(acct, nowMs(env)).state === 'paid' && !acct.cancel_at_period_end) {
    return json(env, req, 409, { error: 'cancel_first' });
  }
  await purgePlans(env, acct, nowMs(env)); // "who's going" plans (none exist while SOCIAL_PLANS is off)
  await onAccountDeleted(env, acct, nowMs(env)); // chat handle, settings, blocks, message bodies (whenever CHAT_DB is bound, even with chat off)
  // App sessions, Sign in with Apple link (+ token revocation, a stub tonight), App Store link. The App Store
  // keeps billing the subscription until the person cancels it in iPhone Settings: the answer says so.
  const app = await purgeAppAccount(env, acct);
  const appStoreActive = !!(acct.app_store && Number(acct.app_store.expires) > nowMs(env));
  await deleteAccount(env, acct);
  await afterAccountDeleted(env, acct); // catches a chat write that raced the first purge
  return json(env, req, 200, { deleted: true, ...(appStoreActive ? { app_store_subscription_active: true } : {}), ...(acct.apple_sub ? { apple_revoke: app.siwa_revoke.status } : {}) });
}

/**
 * Save or clear the screen name and the "Friendly messages" switch. Body: {screen_name, friendly},
 * each optional; screen_name null or "" clears it. The name is cleaned and checked in src/profile.js
 * (length, links / emails / phone numbers, basic profanity); a refused name changes nothing and the
 * answer says why in plain words. Nothing is written when nothing changed (KV writes are limited).
 */
async function saveProfile(env, req) {
  const { acct, res } = await authAccount(env, req, { app: true }); // token (web or app session) + KV re-check + device check
  if (res) return res;
  if (await rateLimited(env, 'profile', acct.id, 20, 3600)) return json(env, req, 429, { error: 'rate_limited' });
  const b = await body(req);
  let changed = false;
  if ('screen_name' in b) {
    if (b.screen_name === null || b.screen_name === '') {
      if (acct.screen_name) { delete acct.screen_name; changed = true; }
    } else {
      const c = cleanScreenName(b.screen_name);
      if (!c.name) return json(env, req, 400, { error: 'bad_screen_name', reason: c.reason, message: c.message });
      if (c.name !== acct.screen_name) { acct.screen_name = c.name; changed = true; }
    }
  }
  if ('friendly' in b) {
    if (typeof b.friendly !== 'boolean') return json(env, req, 400, { error: 'bad_friendly' });
    if (!!acct.friendly_off !== !b.friendly) {
      if (b.friendly) delete acct.friendly_off; else acct.friendly_off = true;
      changed = true;
    }
  }
  if (changed) await putAccount(env, acct, nowMs(env));
  if (changed && 'screen_name' in b) await onScreenNameSaved(env, acct, nowMs(env)); // chat handle follows the name (no-op while chat is off)
  return json(env, req, 200, { ok: true, profile: profileOf(acct) });
}

/**
 * "Not you? Sign out other devices". The link opens paid/pass.html, which POSTs it here only after a
 * tap on Confirm. Order: signature + expiry (no KV), rate limit, then the single-use nonce is deleted
 * BEFORE the device list changes. The confirming browser keeps its slot only if it is on the list AND
 * presents a valid token for the same account; otherwise every device is signed out (a stranger who
 * got hold of the link can't keep their own device signed in by pressing the button). Same answer
 * whether or not the account record exists.
 */
async function devicesSignout(env, req) {
  const b = await body(req);
  const now = nowMs(env);
  const v = await checkSignoutToken(tokenSecrets(env), b.link, Math.floor(now / 1000));
  if (v.error) return json(env, req, v.error === 'link_expired' ? 410 : 400, { error: v.error });
  if (await rateLimited(env, 'auth', 'signout:' + v.id, 5, 3600)) return json(env, req, 429, { error: 'rate_limited' });
  const owner = await env.ACCOUNTS.get('so:' + v.nonce);
  if (owner !== v.id) return json(env, req, 410, { error: 'link_used' });
  await env.ACCOUNTS.delete('so:' + v.nonce); // consume first: a retry can't act twice
  const acct = await getAccount(env, v.id);
  let kept = false;
  if (acct) {
    const dev = deviceIdFrom(req);
    const p = await verifyToken(tokenSecrets(env), bearer(req), Math.floor(now / 1000));
    const listed = Array.isArray(acct.devices) && acct.devices.find((d) => d && d.id === dev);
    kept = !!(dev && listed && p && p.sub === acct.id);
    acct.devices = kept ? [listed] : [];
    await pruneAppSessions(env, acct); // app sessions on the signed-out devices end too
    await putAccount(env, acct, now);
  }
  return json(env, req, 200, { ok: true, kept_this_device: kept });
}

export async function unsubscribeSig(env, id, secret = env.HMAC_SECRET) { return (await hmacHex(secret, 'unsub:' + id)).slice(0, 32); }
async function remindersOff(env, req, url) {
  const id = url.searchParams.get('a'), s = url.searchParams.get('s');
  let ok = false;
  if (id && s) for (const secret of tokenSecrets(env)) if (safeEqual(s, await unsubscribeSig(env, id, secret))) { ok = true; break; }
  if (!ok) return new Response('Bad link', { status: 400 });
  const acct = await getAccount(env, id);
  if (acct) { acct.reminders_opt_out = true; await putAccount(env, acct, nowMs(env)); }
  return new Response('Done: no more trial reminder emails.', { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

/**
 * Hourly cron: send the trial-ending reminder about 48 h before trial_end (correction 6).
 * Lists due:<time>:<id> keys up to now; skips paid, opted-out, already-reminded or already-ended trials.
 */
export async function runReminders(env) {
  const now = nowMs(env);
  const site = env.SITE_ORIGIN || CONFIG.site_origin;
  const nowIso = new Date(now).toISOString();
  const sent = [], skipped = [];
  // The unsubscribe link must point at this Worker (workers.dev at launch). Never email a broken
  // link: with WORKER_ORIGIN unset or a placeholder, send nothing and keep every due key for later.
  if (isPlaceholder(env.WORKER_ORIGIN)) return { sent, skipped, error: 'WORKER_ORIGIN is not set' };
  let cursor;
  do {
    const page = await env.ACCOUNTS.list({ prefix: 'due:', cursor });
    for (const { name } of page.keys) {
      const rest = name.slice(4);
      const at = rest.slice(0, 24), id = rest.slice(25);
      if (at > nowIso) continue; // not due yet (keys sort by time)
      const acct = await getAccount(env, id);
      const ent = passEntitlement(env, acct, now);
      if (acct && ent.state === 'trial' && !acct.trial_reminded && !acct.reminders_opt_out) {
        const sig = await unsubscribeSig(env, id);
        const msg = trialReminderEmail({
          trialEnd: acct.trial_end, priceText: CONFIG.price_text, name: greetingName(acct),
          buyLink: `${site}/paid/pass.html#buy`,
          unsubscribeLink: `${env.WORKER_ORIGIN.replace(/\/$/, '')}/reminders/off?a=${id}&s=${sig}`,
        });
        try {
          await sendEmail(env, { to: acct.email, ...msg }, fx(env));
          acct.trial_reminded = true;
          await putAccount(env, acct, now);
          sent.push(id);
        } catch (e) { skipped.push(id); continue; } // keep the key, retry next hour
      } else skipped.push(id);
      await env.ACCOUNTS.delete(name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return { sent, skipped };
}

/** Cross-platform pass device list for the pass page (src/cross/pass.js): GET /devices, POST /devices/remove.
 *  Flag off: the same 404 as any unknown route. Web tokens only (the app uses /app/devices). */
async function webDevicesRoute(env, req, p) {
  if (!crossEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  const { acct, res } = await authAccount(env, req);
  if (res) return res;
  const now = nowMs(env);
  const out = (status, b) => json(env, req, status, b);
  const r = await devicesRoute(env, req, p, {
    out: (status, b) => out(status, status === 200 ? { ...b, source: passEntitlement(env, acct, now).source } : b),
    body, acct, dev: deviceIdFrom(req), pruneAppSessions, listPath: '/devices', removePath: '/devices/remove',
    save: (a) => putAccount(env, a, now),
  });
  return r || json(env, req, 404, { error: 'not_found' });
}

/** "Who's going" (src/plans.js). Same answer as an unknown route while SOCIAL_PLANS is not "on". */
async function plansRoute(env, req, p, url) {
  if (!plansEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (p === '/plans/public' && req.method === 'GET') return publicPlansRoute(env, req);
  const write = req.method === 'POST' && (p === '/plans/set' || p === '/plans/cancel');
  const read = req.method === 'GET' && (p === '/plans/mine' || p === '/plans/counts');
  if (!write && !read) return json(env, req, 404, { error: 'not_found' });
  const { acct, res } = await authAccount(env, req); // token + KV re-check + device check
  if (res) return res;
  const now = nowMs(env);
  const ent = passEntitlement(env, acct, now);
  if (read) {
    if (ent.state === 'free') return json(env, req, 402, { error: 'pass_required' });
    if (p === '/plans/mine') return json(env, req, 200, { plans: await myPlans(env, acct, now) });
    const date = url.searchParams.get('date') || phxDate(now);
    if (!validDate(date, now)) return json(env, req, 400, { error: 'bad_date' });
    return json(env, req, 200, await bandedCounts(env, date));
  }
  const block = planBlock(acct, ent, env);
  if (block) return json(env, req, block === 'pass_required' ? 402 : 403, { error: block });
  if (await rateLimited(env, 'plans', acct.id, 30, 3600)) return json(env, req, 429, { error: 'rate_limited' });
  const b = await body(req);
  if (!validDate(b.date, now)) return json(env, req, 400, { error: 'bad_date' });
  if (p === '/plans/cancel') return json(env, req, 200, await cancelPlan(env, acct, b.date));
  if (!validLake(b.lake)) return json(env, req, 400, { error: 'bad_lake' });
  return json(env, req, 200, await setPlan(env, acct, b.lake, b.date));
}

/** GET /plans/public: no auth, no cookies, cache-friendly (one edge-cached copy per colo for 5 minutes,
 *  so a busy lake page costs at most 7 KV reads per colo per 5 minutes). Any Origin may read it. */
async function publicPlansRoute(env, req) {
  const edge = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const key = new Request(new URL('/plans/public', req.url).toString(), { method: 'GET' });
  const hit = edge && await edge.match(key).catch(() => null);
  const res = hit || new Response(JSON.stringify(await publicCounts(env, nowMs(env))), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${PUBLIC_MAX_AGE}` },
  });
  if (edge && !hit) await edge.put(key, res.clone()).catch(() => {});
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', '*');
  out.headers.delete('Vary');
  return out;
}

/** /__e2e/* (local end-to-end harness only; 404 unless e2eEnabled: E2E_TEST_CLOCK=true + a TEST key). */
async function e2eRoute(env, req, p) {
  if (!e2eEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (p === '/__e2e/clock' && req.method === 'POST') {
    const b = await body(req);
    const off = Number(b.offset_ms);
    if (!Number.isFinite(off) || Math.abs(off) > 3 * 365 * 864e5) return json(env, req, 400, { error: 'bad_offset' });
    await env.ACCOUNTS.put(E2E_CLOCK_KEY, String(Math.round(off)));
    return json(env, req, 200, { offset_ms: Math.round(off), now: Date.now() + Math.round(off) });
  }
  if (p === '/__e2e/clock' && req.method === 'GET') return json(env, req, 200, { now: nowMs(env) });
  if (p === '/__e2e/reminders' && req.method === 'POST') return json(env, req, 200, await runReminders(env));
  if (p === '/__e2e/topo-seed' && req.method === 'POST') { // local R2 starts empty under wrangler dev
    await env.TOPO.put('bartlett/meta.json', JSON.stringify({ lake: 'bartlett', e2e: true }));
    return json(env, req, 200, { ok: true });
  }
  if (p === '/__e2e/account' && req.method === 'POST') { // inspect the KV record by account id
    const b = await body(req);
    return json(env, req, 200, { account: await getAccount(env, b.id) });
  }
  return json(env, req, 404, { error: 'not_found' });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env, req) });
    try {
      env = await withE2EClock(env);
      if (p.startsWith('/__e2e/')) return await e2eRoute(env, req, p);
      if (p.startsWith('/plans/')) return await plansRoute(env, req, p, url);
      if (p.startsWith('/chat/')) return await chatRoute(env, req, p, url, { json, body, now: nowMs(env), fx: fx(env) });
      if (p.startsWith('/app/')) return await appRoute(env, req, p, { json, body, now: nowMs(env), fx: fx(env) });
      if (p === '/devices' || p === '/devices/remove') return await webDevicesRoute(env, req, p);
      if (p === ASN_PATH && req.method === 'POST' && asnEnabled(env)) {
        const [status, b] = await handleNotification(env, await body(req), nowMs(env));
        return json(env, req, status, b);
      }
      if (req.method === 'POST') {
        if (p === '/auth/start') return await authStart(env, req);
        if (p === '/restore') return await authStart(env, req, 'signin');
        if (p === '/auth/confirm') return await authConfirm(env, req);
        if (p === '/pass/refresh' || p === '/refresh') return await refresh(env, req);
        if (p === '/checkout') return await checkout(env, req);
        if (p === '/claim') return await claim(env, req);
        if (p === '/portal') return await portal(env, req);
        if (p === '/stripe/webhook') return await webhook(env, req);
        if (p === '/account/delete') return await deleteMe(env, req);
        if (p === '/account/profile') return await saveProfile(env, req);
        if (p === '/devices/signout') return await devicesSignout(env, req);
        if (p === '/refund') return json(env, req, 410, { error: 'gone' }); // self-serve refund pulled Dec 13 2026
      }
      if (req.method === 'GET') {
        if (p.startsWith('/topo/')) return await topo(env, req, p);
        if (p === '/reminders/off') return await remindersOff(env, req, url);
        if (p === '/health') return json(env, req, 200, { ok: true, setup_placeholders: setupPlaceholders(env) });
      }
      return json(env, req, 404, { error: 'not_found' });
    } catch (e) {
      return json(env, req, 500, { error: 'server' }); // never echo internals or secrets
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(withE2EClock(env).then(runReminders));
    if (plansEnabled(env)) ctx.waitUntil(withE2EClock(env).then((e) => reconcilePlans(e, nowMs(e))));
    if (chatEnabled(env)) ctx.waitUntil(withE2EClock(env).then((e) => chatCron(e, nowMs(e))));
    if (appAccountsEnabled(env)) ctx.waitUntil(withE2EClock(env).then((e) => appHousekeeping(e, nowMs(e))));
  },
};
