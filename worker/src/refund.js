// Self-serve refund: POST /refund (token). Wired in index.js; all logic lives here.
//
// Policy (paid/terms.html §5): a FULL refund on request from the pass page within 7 days of the
// purchase (the latest paid charge's `created`, so a yearly renewal gets the same 7 days). Outside
// that window, or anything unusual (partial refund already made, a second self-serve refund, a $0
// invoice), no refund is made here: the request goes to SUPPORT_EMAIL by email and Tim decides.
//
// Order of operations (never leave an active pass after a refund):
//   1. find the charge: subscription -> latest_invoice (expand payments) -> charge / payment_intent;
//      fallback: the customer's latest charge;
//   2. POST /v1/refunds {charge}, Idempotency-Key "refund-<charge id>" (a double click, a retry, or two
//      tabs all get the SAME refund back from Stripe, never a second one);
//   3. record it on the account and revoke at once (same transition as the charge.refunded webhook),
//      written to KV BEFORE trying to cancel;
//   4. DELETE /v1/subscriptions/<id> (stops next year's renewal; same transition as
//      customer.subscription.deleted). If that fails the account stays revoked, self_refund.cancel_pending
//      is set, the error is logged and support is emailed; the next /refund call retries the cancel.
// The webhooks that follow (charge.refunded, customer.subscription.deleted) apply the same transitions
// again, so they are no-ops; applyEvent ignores checkout/invoice events for the refunded subscription.
//
// KV:  rf:<account id>  "one decision per account per day" marker (24 h TTL). Set only once a decision
//      was reached (refunded / already refunded / sent to support). Stripe errors (5xx, network, or a
//      permission 4xx) set nothing, so the buyer can simply try again after a transient failure.
// Account record:  self_refund = {charge, refund, amount, currency, at, subscription, cancel_pending}
import { stripeApi, applyEvent } from './stripe.js';
import { sendEmail, SUPPORT_EMAIL } from './email.js';
import { putAccount } from './store.js';

export const REFUND_WINDOW_DAYS = 7;
export const REFUND_MARKER_TTL_SEC = 86400;
export const refundMarkerKey = (id) => 'rf:' + id;
export const refundIdempotencyKey = (chargeId) => 'refund-' + chargeId;

const idOf = (x) => (typeof x === 'string' ? x : (x && x.id) || null);
const money = (cents, cur = 'usd') => `${(cents / 100).toFixed(2)} ${String(cur).toUpperCase()}`;
const isoDay = (sec) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

const MSG = {
  refunded: 'Done: your payment was refunded in full and your web pass has ended. The refund shows on your card in about 5 to 10 days.',
  already: 'This payment has already been refunded. Your web pass has ended, and nothing more will be charged.',
  nothing: 'There is nothing to refund: this account has no web pass payment (the free trial is never charged).',
  outside: `Automatic refunds are only available within ${REFUND_WINDOW_DAYS} days of purchase. We've passed your request to support (${SUPPORT_EMAIL}), who will reply by email.`,
  support: `We've passed your refund request to support (${SUPPORT_EMAIL}), who will reply by email.`,
  supportFailed: `Please email ${SUPPORT_EMAIL} for a refund (include the email you bought the pass with).`,
  disputed: `This payment is under a card dispute, so it can't be refunded here. Please email ${SUPPORT_EMAIL}.`,
  limited: `You already made a refund request today. Try again tomorrow, or email ${SUPPORT_EMAIL}.`,
  stripe: 'We could not reach the payment system. Nothing was changed; please try again in a few minutes.',
};

/** Latest paid charge for the account, or null when there is none. Throws on Stripe errors. */
export async function findLatestCharge(env, acct, f) {
  let chargeId = null, piId = null, sawInvoice = false;
  if (acct.subscription_id) {
    let sub = null;
    try {
      sub = await stripeApi(env, 'GET', `/subscriptions/${encodeURIComponent(acct.subscription_id)}`, { 'expand[]': 'latest_invoice.payments' }, f);
    } catch (e) { if (e.status !== 404) throw e; } // gone: fall back to the customer's charges
    const inv = sub && sub.latest_invoice && typeof sub.latest_invoice === 'object' ? sub.latest_invoice : null;
    if (inv) {
      sawInvoice = true;
      if (!inv.amount_paid) return null; // $0 invoice (100% promo): nothing was charged
      chargeId = idOf(inv.charge); piId = idOf(inv.payment_intent); // pre-basil API versions
      const pays = (inv.payments && inv.payments.data) || []; // 2025-03-31.basil: invoice payments
      const p = pays.find((x) => x.status === 'paid') || pays[0];
      if (p && p.payment) { chargeId = chargeId || idOf(p.payment.charge); piId = piId || idOf(p.payment.payment_intent); }
    }
  }
  if (chargeId) return stripeApi(env, 'GET', `/charges/${encodeURIComponent(chargeId)}`, null, f);
  let list = null;
  if (piId) list = await stripeApi(env, 'GET', '/charges', { payment_intent: piId, limit: 10 }, f);
  else if (!sawInvoice && acct.customer_id) list = await stripeApi(env, 'GET', '/charges', { customer: acct.customer_id, limit: 10 }, f);
  const paid = ((list && list.data) || []).filter((c) => c.paid && c.status === 'succeeded').sort((a, b) => b.created - a.created);
  return paid[0] || null;
}

function revokeLikeWebhook(acct, charge, now) {
  applyEvent(acct, { type: 'charge.refunded', data: { object: { ...charge, amount_refunded: charge.amount } } }, now);
}

/** Cancel now; true when the subscription is gone (also when it already was). */
async function cancelSubscription(env, acct, subId, now, f) {
  try {
    await stripeApi(env, 'DELETE', `/subscriptions/${encodeURIComponent(subId)}`, null, f, undefined, { 'Idempotency-Key': 'cancel-' + subId });
  } catch (e) {
    // Already gone / already canceled is fine; anything else is a real failure.
    const sub = e.status === 404 ? null : await stripeApi(env, 'GET', `/subscriptions/${encodeURIComponent(subId)}`, null, f).catch(() => ({}));
    if (sub && sub.status !== 'canceled') { console.error('refund: cancel failed for', subId, e.message); return false; }
  }
  applyEvent(acct, { type: 'customer.subscription.deleted', data: { object: { id: subId } } }, now);
  return true;
}

async function emailSupport(env, f, subject, lines) {
  try {
    await sendEmail(env, { to: SUPPORT_EMAIL, subject, text: lines.join('\n'), html: '<pre style="font-family:inherit">' + lines.join('\n').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) + '</pre>' }, f);
    return true;
  } catch (e) { console.error('refund: support email failed', e.message); return false; }
}

function chargeLines(acct, ch, reason) {
  return [
    `Refund request from the b4u.fish pass page (${reason}). No refund was made automatically.`,
    `Account email: ${acct.email}`,
    `Charge: ${ch.id}`,
    `Charged: ${isoDay(ch.created)}`,
    `Amount: ${money(ch.amount, ch.currency)}${ch.amount_refunded ? ` (already refunded: ${money(ch.amount_refunded, ch.currency)})` : ''}`,
    `Customer: ${acct.customer_id || '-'}   Subscription: ${acct.subscription_id || '-'}`,
    'Refund by hand in Stripe if appropriate (docs/RUNBOOK-KEYS-AND-REFUNDS.md §6).',
  ];
}

/**
 * Handle a refund request for an authenticated account. Mutates `acct` (and saves it) when the state
 * changes. Returns {status, body}; index.js adds a fresh token to 2xx answers.
 */
export async function requestRefund(env, acct, now, f) {
  const done = acct.self_refund;
  // Already self-refunded this subscription: idempotent answer, no Stripe refund call. Retries a
  // cancel that failed last time.
  if (done && (!acct.subscription_id || done.subscription === acct.subscription_id)) {
    if (done.cancel_pending && done.subscription && await cancelSubscription(env, acct, done.subscription, now, f)) {
      done.cancel_pending = false;
      await putAccount(env, acct, now);
    }
    return { status: 200, body: { result: 'already_refunded', message: MSG.already, charge: done.charge, cancel_pending: !!done.cancel_pending } };
  }
  if (!acct.subscription_id && !acct.customer_id) return { status: 404, body: { error: 'nothing_to_refund', message: MSG.nothing } };
  if (acct.flagged) return { status: 409, body: { error: 'disputed', message: MSG.disputed } };
  const marker = refundMarkerKey(acct.id);
  if (await env.ACCOUNTS.get(marker)) return { status: 429, body: { error: 'rate_limited', message: MSG.limited } };
  const decided = () => env.ACCOUNTS.put(marker, String(now), { expirationTtl: REFUND_MARKER_TTL_SEC });

  let ch;
  try { ch = await findLatestCharge(env, acct, f); } catch (e) {
    console.error('refund: charge lookup failed', e.message);
    return { status: 502, body: { error: 'stripe_unavailable', message: MSG.stripe } };
  }
  if (!ch) return { status: 404, body: { error: 'nothing_to_refund', message: MSG.nothing } };
  if (ch.disputed) return { status: 409, body: { error: 'disputed', message: MSG.disputed } };

  if (ch.refunded || ch.amount_refunded >= ch.amount) {
    // Refunded already (by Tim in the dashboard, or a request whose KV write was lost): make sure
    // access is off, same as the charge.refunded webhook. No second refund, no email.
    if (!acct.revoked) { revokeLikeWebhook(acct, ch, now); await putAccount(env, acct, now); }
    await decided();
    return { status: 200, body: { result: 'already_refunded', message: MSG.already, charge: ch.id } };
  }

  const inWindow = now - ch.created * 1000 <= REFUND_WINDOW_DAYS * 864e5;
  // Outside the window, partially refunded, or a second self-serve refund on a new purchase: support.
  const reason = !inWindow ? `outside the ${REFUND_WINDOW_DAYS}-day window`
    : ch.amount_refunded > 0 ? 'charge is partially refunded'
    : done ? `account already had a self-serve refund (${done.charge})` : null;
  if (reason) {
    const sent = await emailSupport(env, f, `b4u.fish refund request: ${acct.email}`, chargeLines(acct, ch, reason));
    if (sent) await decided();
    return { status: 403, body: { error: inWindow ? 'needs_support' : 'outside_window', support_notified: sent, message: sent ? (inWindow ? MSG.support : MSG.outside) : MSG.supportFailed } };
  }

  // 1) refund (idempotent per charge)
  let refund;
  try {
    refund = await stripeApi(env, 'POST', '/refunds', {
      charge: ch.id, reason: 'requested_by_customer', metadata: { account_id: acct.id, source: 'self_serve_pass_page' },
    }, f, undefined, { 'Idempotency-Key': refundIdempotencyKey(ch.id) });
  } catch (e) {
    if (e.code === 'charge_already_refunded') {
      if (!acct.revoked) { revokeLikeWebhook(acct, ch, now); await putAccount(env, acct, now); }
      await decided();
      return { status: 200, body: { result: 'already_refunded', message: MSG.already, charge: ch.id } };
    }
    console.error('refund: refund failed for', ch.id, e.message);
    return { status: 502, body: { error: 'stripe_unavailable', message: MSG.stripe } };
  }
  // 2) revoke + record, saved before the cancel so a failure below can't leave an active pass
  const subId = acct.subscription_id;
  acct.self_refund = { charge: ch.id, refund: refund.id || null, amount: ch.amount, currency: ch.currency || 'usd', at: now, subscription: subId || null, cancel_pending: !!subId };
  revokeLikeWebhook(acct, ch, now);
  await putAccount(env, acct, now);
  await decided();
  // 3) cancel the renewal
  if (subId) {
    if (await cancelSubscription(env, acct, subId, now, f)) acct.self_refund.cancel_pending = false;
    else await emailSupport(env, f, `b4u.fish: cancel subscription ${subId} by hand`, [
      `A self-serve refund succeeded (refund ${refund.id}, charge ${ch.id}) for ${acct.email},`,
      `but cancelling subscription ${subId} failed. The pass is already revoked.`,
      'Cancel it in Stripe (Subscriptions -> Cancel immediately); the next /refund request from the buyer also retries.',
    ]);
    await putAccount(env, acct, now);
  }
  return { status: 200, body: { result: 'refunded', message: MSG.refunded, charge: ch.id, refund: refund.id || null, amount: ch.amount, currency: ch.currency || 'usd', cancel_pending: !!acct.self_refund.cancel_pending } };
}
