// Stripe: webhook signature check, Checkout Session (created by the Worker, subscription mode),
// customer portal session, and the event -> account record mapping. TEST mode only until Tim
// switches keys. The secret key is env.STRIPE_SECRET_KEY (Worker secret), webhook secret
// env.STRIPE_WEBHOOK_SECRET. No Payment Link is used (correction 2).
import { hmacHex, safeEqual } from './crypto.js';
import { apiBase } from './guard.js';
import { SELLER_NAME } from './email.js';
import { noteCheckoutName } from './profile.js';

export const SIG_TOLERANCE_SEC = 300;

/** Parse "t=...,v1=...,v1=...,v0=..." */
export function parseSigHeader(h) {
  const out = { t: null, v1: [] };
  for (const part of String(h || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') out.t = Number(v);
    else if (k === 'v1') out.v1.push(v);
  }
  return out;
}

/**
 * Verify Stripe-Signature over the RAW body: HMAC-SHA256(secret, `${t}.${body}`) hex == any v1,
 * and |now - t| <= tolerance. Returns {ok, reason}.
 */
export async function verifyStripeSignature(rawBody, header, secret, nowSec, tolerance = SIG_TOLERANCE_SEC) {
  if (!secret) return { ok: false, reason: 'no secret' };
  const { t, v1 } = parseSigHeader(header);
  if (!t || !Number.isFinite(t) || !v1.length) return { ok: false, reason: 'bad header' };
  if (Math.abs(nowSec - t) > tolerance) return { ok: false, reason: 'timestamp outside tolerance' };
  const want = await hmacHex(secret, `${t}.${rawBody}`);
  return v1.some((s) => safeEqual(s, want)) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

/** Test helper / fixture generator: build a valid header for a body. */
export async function signStripePayload(rawBody, secret, t) {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${rawBody}`)}`;
}

/** application/x-www-form-urlencoded with Stripe's bracket notation for nested objects/arrays. */
export function formEncode(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (typeof item === 'object' ? formEncode(item, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(item)}`)));
    else if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out.join('&');
}

/** apiVersion: optional per-call Stripe-Version (checkout-session create only). extraHeaders: e.g. {'Idempotency-Key': ...}
 *  (worker/src/refund.js). Errors carry .status and .code. */
export async function stripeApi(env, method, path, params, fetchImpl = fetch, apiVersion, extraHeaders = null) {
  if (!env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY not set');
  const init = {
    method,
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': apiVersion || env.STRIPE_API_VERSION || '2025-03-31.basil', ...(extraHeaders || {}) },
  };
  let url = apiBase(env, 'STRIPE_API_BASE', 'https://api.stripe.com') + '/v1' + path;
  if (params && method === 'GET') url += '?' + formEncode(params);
  else if (params) init.body = formEncode(params);
  const r = await fetchImpl(url, init);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error('stripe ' + r.status + ' ' + ((j.error && j.error.type) || '')), { status: r.status, code: (j.error && j.error.code) || null });
  return j;
}

// Seller name on Checkout. The Stripe account's public business name belongs to another business
// (shared account), so every session overrides it per session; nothing is changed at account level.
// branding_settings needs API version 2025-09-30.clover or later, so ONLY the session-create call
// sends this version (every other call keeps env.STRIPE_API_VERSION). 2025-09-30.clover also makes
// `flexible` the default billing mode for new subscriptions, so classic is pinned explicitly below
// to keep subscriptions/invoices exactly as they were under basil.
export const CHECKOUT_API_VERSION = '2025-09-30.clover';
export const CHECKOUT_DISPLAY_NAME = SELLER_NAME; // 'Before You Fish', same as paid/terms.html
export const CHECKOUT_ICON_PATH = '/icon-b4u-512.png'; // public 512x512 PNG on the site
// Checkout's default subscription "payment method reuse agreement" names the ACCOUNT business name
// (branding display_name only changes the header). We hide it and show equivalent text naming the
// seller. Stripe: when customizing this you own its compliance (card network rules); the
// payment-method-specific text Stripe adds is unchanged. Set false to fall back to Stripe's text.
export const CHECKOUT_CUSTOM_REUSE_AGREEMENT = true;
export function reuseAgreementText(site) {
  return `By subscribing, you authorize ${CHECKOUT_DISPLAY_NAME} (b4u.fish) to charge your payment method for this payment ` +
    `and for each yearly renewal, according to the [web pass terms](${site}/paid/terms.html), until you cancel. ` +
    'You can cancel any time from "Manage or cancel" on the pass page.';
}

/** Params for the Worker-created Checkout Session (subscription mode, no Stripe trial). */
export function checkoutParams(acct, cfg, env) {
  const site = env.SITE_ORIGIN || cfg.site_origin;
  const p = {
    mode: 'subscription',
    line_items: [{ price: env.STRIPE_PRICE_ID || cfg.stripe_price_id, quantity: 1 }],
    client_reference_id: acct.id,
    metadata: { account_id: acct.id },
    subscription_data: { metadata: { account_id: acct.id }, billing_mode: { type: 'classic' } },
    success_url: `${site}/paid/pass.html?claim={CHECKOUT_SESSION_ID}`,
    cancel_url: `${site}/paid/pass.html?checkout=cancelled`,
    billing_address_collection: 'auto',
    branding_settings: { display_name: CHECKOUT_DISPLAY_NAME, icon: { type: 'url', url: site + CHECKOUT_ICON_PATH } },
  };
  if (CHECKOUT_CUSTOM_REUSE_AGREEMENT) {
    p.consent_collection = { payment_method_reuse_agreement: { position: 'hidden' } };
    p.custom_text = { after_submit: { message: reuseAgreementText(site) } };
  }
  if (acct.customer_id) p.customer = acct.customer_id; // reuse, don't create a second Customer
  else p.customer_email = acct.email; // prefilled and locked on the Checkout page
  if (cfg.promo && cfg.promo.active && cfg.promo.code) p.discounts = [{ promotion_code: cfg.promo.code }];
  else p.allow_promotion_codes = 'true';
  return p;
}

export const createCheckoutSession = (env, acct, cfg, f) =>
  stripeApi(env, 'POST', '/checkout/sessions', checkoutParams(acct, cfg, env), f, env.STRIPE_CHECKOUT_API_VERSION || CHECKOUT_API_VERSION);
export const getCheckoutSession = (env, id, f) => stripeApi(env, 'GET', `/checkout/sessions/${encodeURIComponent(id)}`, { 'expand[]': 'subscription' }, f);
export const createPortalSession = (env, customer, returnUrl, f) => stripeApi(env, 'POST', '/billing_portal/sessions', { customer, return_url: returnUrl }, f);

/** Account id carried by an event object (metadata first; subscription details on invoices). */
export function accountIdFromObject(o) {
  if (!o) return null;
  return (o.metadata && o.metadata.account_id)
    || o.client_reference_id
    || (o.subscription_details && o.subscription_details.metadata && o.subscription_details.metadata.account_id)
    || (o.parent && o.parent.subscription_details && o.parent.subscription_details.metadata && o.parent.subscription_details.metadata.account_id)
    || null;
}
export function subscriptionIdFromObject(o) {
  if (!o) return null;
  const s = o.subscription || (o.parent && o.parent.subscription_details && o.parent.subscription_details.subscription);
  return typeof s === 'string' ? s : (s && s.id) || null;
}

/** Period end (ms) of a paid invoice: the latest line period end. */
export function invoicePeriodEndMs(inv) {
  const lines = (inv.lines && inv.lines.data) || [];
  let end = 0;
  for (const l of lines) if (l.period && l.period.end > end) end = l.period.end;
  if (!end && inv.period_end) end = inv.period_end;
  return end ? end * 1000 : null;
}

/**
 * Apply one Stripe event to an account record (pure, no I/O). Returns {changed, note}.
 * checkout.session.completed   trial -> paid; save customer + subscription ids and the name typed at
 *                              Checkout (customer_details.name, cleaned: src/profile.js)
 * invoice.paid                 paid_until = period end + grace; fills in a missing Checkout name from
 *                              customer_name (how accounts from before the name was kept catch up)
 * invoice.payment_failed       no change (Smart Retries run; deleted is the real signal)
 * customer.subscription.updated  remember cancel_at_period_end (access continues to period end)
 * customer.subscription.deleted  drop to free
 * charge.refunded (full)       revoke
 * charge.dispute.created       revoke + flag
 */
export function applyEvent(acct, event, nowMs, graceDays = 7) {
  const o = event.data && event.data.object;
  const grace = graceDays * 864e5;
  // A self-serve refund (worker/src/refund.js) ended this subscription: a late or replayed
  // checkout / invoice event for it (or a /claim reload) must not re-grant the pass.
  const refundedSub = acct.self_refund && acct.self_refund.subscription;
  if (refundedSub && (event.type === 'checkout.session.completed' || event.type === 'invoice.paid')
    && subscriptionIdFromObject(o) === refundedSub) return { changed: false, note: 'refunded subscription' };
  // Subscription events about a different subscription than the one on record (a spare one bought in a second
  // tab, or a late "deleted" for last year's) must not end or mark the live pass.
  if ((event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted')
    && acct.subscription_id && o.id && o.id !== acct.subscription_id) return { changed: false, note: 'other subscription' };
  switch (event.type) {
    case 'checkout.session.completed': {
      if (o.mode && o.mode !== 'subscription') return { changed: false, note: 'not a subscription' };
      if (o.status && o.status !== 'complete') return { changed: false, note: 'not complete' };
      const sub = o.subscription && typeof o.subscription === 'object' ? o.subscription : null;
      // A Checkout Session stays "complete" for good, so /claim (a reload of the success page) or a replayed
      // event must not bring back a pass that a refund, a dispute or an immediate cancellation ended.
      // Buying again makes a new subscription, which does restore access.
      const sid = subscriptionIdFromObject(o);
      if (acct.revoked && sid && sid === acct.subscription_id) return { changed: false, note: 'revoked subscription' };
      if (sub && sub.status === 'canceled') return { changed: false, note: 'cancelled subscription' };
      acct.customer_id = (typeof o.customer === 'string' ? o.customer : o.customer && o.customer.id) || acct.customer_id;
      acct.subscription_id = sid || acct.subscription_id;
      const periodEnd = sub && (sub.current_period_end || (sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end));
      // Until invoice.paid arrives, grant a year from now (+grace); invoice.paid sets the exact date.
      const until = periodEnd ? periodEnd * 1000 + grace : nowMs + 365 * 864e5 + grace;
      acct.paid_until = Math.max(acct.paid_until || 0, until);
      if (acct.trial_end && acct.trial_end > nowMs) acct.trial_end = nowMs; // trial converted: used up
      acct.revoked = false;
      noteCheckoutName(acct, o.customer_details && o.customer_details.name);
      return { changed: true, note: 'paid' };
    }
    case 'invoice.paid': {
      const end = invoicePeriodEndMs(o);
      if (!end) return { changed: false, note: 'no period' };
      acct.paid_until = Math.max(acct.paid_until || 0, end + grace);
      acct.subscription_id = subscriptionIdFromObject(o) || acct.subscription_id;
      if (typeof o.customer === 'string') acct.customer_id = o.customer;
      acct.revoked = false;
      noteCheckoutName(acct, o.customer_name, { onlyIfMissing: true });
      return { changed: true, note: 'extended' };
    }
    case 'invoice.payment_failed':
      return { changed: false, note: 'retrying' };
    case 'customer.subscription.updated':
      acct.cancel_at_period_end = !!o.cancel_at_period_end;
      return { changed: true, note: 'updated' };
    case 'customer.subscription.deleted':
      acct.paid_until = Math.min(acct.paid_until || 0, nowMs) || null;
      acct.cancel_at_period_end = false;
      return { changed: true, note: 'ended' };
    case 'charge.refunded':
      if (o.amount_refunded >= o.amount) { acct.revoked = true; acct.paid_until = null; return { changed: true, note: 'refunded' }; }
      return { changed: false, note: 'partial refund' };
    case 'charge.dispute.created':
      acct.revoked = true; acct.flagged = true; acct.paid_until = null;
      return { changed: true, note: 'disputed' };
    default:
      return { changed: false, note: 'ignored' };
  }
}

export const HANDLED_EVENTS = [
  'checkout.session.completed', 'invoice.paid', 'invoice.payment_failed', 'customer.subscription.updated',
  'customer.subscription.deleted', 'charge.refunded', 'charge.dispute.created',
];
