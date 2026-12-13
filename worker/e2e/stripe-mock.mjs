// Local Stripe TEST-mode mock for the b4u.fish web pass Worker (no accounts, no keys, no network).
//
// Implements the Stripe endpoints the Worker calls, with test-mode shapes (API 2025-03-31.basil):
//   POST /v1/checkout/sessions            GET /v1/checkout/sessions/:id (?expand[]=subscription)
//   GET  /v1/subscriptions/:id (?expand[]=latest_invoice[.payments])   POST /v1/billing_portal/sessions
//   DELETE /v1/subscriptions/:id (cancel now; records customer.subscription.deleted)
//   POST /v1/customers   GET /v1/customers/:id     GET /v1/charges/:id   GET /v1/charges?payment_intent=|customer=
//   POST /v1/refunds {charge|payment_intent} (Idempotency-Key replays the first refund; records charge.refunded)
// Events recorded by DELETE /v1/subscriptions and POST /v1/refunds are NOT delivered automatically (real
// Stripe sends them asynchronously); deliver them with POST /__mock/events/:evt/resend.
// and sends properly signed webhooks (Stripe-Signature: t=<unix>,v1=HMAC-SHA256(whsec, "t.body"))
// for checkout.session.completed, invoice.paid, invoice.payment_failed,
// customer.subscription.updated / .deleted, charge.refunded and charge.dispute.created.
// Also mocks Resend (POST /emails) and Turnstile (POST /turnstile/v0/siteverify).
//
// Stripe API calls must carry "Authorization: Bearer sk_test_..." (or rk_test_); live keys get 401.
//
// Control API (what a customer / Stripe would do), all under /__mock:
//   POST /__mock/checkout/:cs/pay          {deliver?}      customer pays: customer + subscription + invoice + charge
//   POST /__mock/subscriptions/:sub/renew  {deliver?}      next yearly invoice paid
//   POST /__mock/subscriptions/:sub/fail   {deliver?}      renewal payment failed
//   POST /__mock/subscriptions/:sub/cancel {at_period_end} portal cancel (updated) or immediate end (deleted)
//   POST /__mock/charges/:ch/refund        {amount?}       full refund by default
//   POST /__mock/charges/:ch/dispute
//   POST /__mock/events/:evt/resend                        redeliver the same event (replay)
//   POST /__mock/clock {offset_ms}                         shift the mock's clock (fake time)
//   GET  /__mock/events | /__mock/emails | /__mock/requests | /__mock/state
//
// Library:  const m = await startStripeMock({ webhookUrl, webhookSecret, priceId, now })
// CLI:      node e2e/stripe-mock.mjs --port 12111 --webhook http://127.0.0.1:8787/stripe/webhook \
//               --whsec whsec_test_local --price price_test_mock --seconds 900
import { createServer } from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';

const YEAR = 365 * 86400;
const rid = (p, n = 14) => `${p}_test_${randomBytes(n).toString('base64url').replace(/[-_]/g, 'x').slice(0, n + 6)}`;

/** Stripe bracket-notation form decoding: a[b][0][c]=1 -> {a:{b:[{c:'1'}]}} */
export function formDecode(str) {
  const out = {};
  for (const [k0, v] of new URLSearchParams(str)) {
    const keys = k0.replace(/\]/g, '').split('[');
    let o = out;
    keys.forEach((k, i) => {
      const last = i === keys.length - 1;
      const nextIsIdx = !last && /^\d+$/.test(keys[i + 1]);
      if (last) {
        if (Array.isArray(o) && k === '') o.push(v); else o[k] = v;
      } else {
        if (o[k] === undefined) o[k] = nextIsIdx ? [] : {};
        o = o[k];
      }
    });
  }
  return out;
}

export function signPayload(raw, secret, tSec) {
  return `t=${tSec},v1=${createHmac('sha256', secret).update(`${tSec}.${raw}`).digest('hex')}`;
}

export async function startStripeMock({ port = 0, webhookUrl = null, webhookSecret = 'whsec_test_local_mock',
  priceId = 'price_test_mock', amount = 199, now = () => Date.now(), log = () => {} } = {}) {
  let offset = 0;
  const clock = () => now() + offset;
  const sec = () => Math.floor(clock() / 1000);
  const S = { customers: {}, sessions: {}, subscriptions: {}, invoices: {}, charges: {}, disputes: {}, portal: [],
    refunds: {}, idempotent: {}, events: [], deliveries: [], emails: [], requests: [], turnstile: [] };
  let base = '';

  const event = (type, object, extra = {}) => {
    const e = { id: rid('evt'), object: 'event', api_version: '2025-03-31.basil', created: sec(), livemode: false,
      pending_webhooks: 1, request: { id: null, idempotency_key: null }, type, data: { object: JSON.parse(JSON.stringify(object)), ...extra } };
    S.events.push(e);
    return e;
  };
  // Like Stripe, signatures use REAL time even when the (test) clock is shifted.
  async function deliver(e, { secret = webhookSecret, tSec = Math.floor(now() / 1000), mutate } = {}) {
    if (!webhookUrl) return { status: 0, note: 'no webhook url' };
    let raw = JSON.stringify(e);
    const sig = signPayload(raw, secret, tSec);
    if (mutate) raw = mutate(raw);
    const r = await fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': sig }, body: raw });
    const text = await r.text();
    const d = { event: e.id, type: e.type, status: r.status, body: text };
    S.deliveries.push(d);
    log(`webhook ${e.type} -> ${r.status}`);
    return d;
  }
  async function emit(list, doDeliver) {
    const out = [];
    for (const e of list) out.push(doDeliver === false ? { event: e.id, type: e.type, status: null } : await deliver(e));
    return out;
  }

  const subPeriodEnd = (sub) => sub.items.data[0].current_period_end;
  function newInvoiceAndCharge(sub, start, end, paid = true) {
    const inv = { id: rid('in'), object: 'invoice', customer: sub.customer, status: paid ? 'paid' : 'open', amount_paid: paid ? amount : 0,
      amount_due: amount, currency: 'usd', billing_reason: start === sub.start_date ? 'subscription_create' : 'subscription_cycle',
      parent: { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: { ...sub.metadata } } },
      lines: { object: 'list', data: [{ id: rid('il'), object: 'line_item', amount, period: { start, end },
        pricing: { price_details: { price: priceId } } }] }, period_start: start, period_end: end, livemode: false };
    S.invoices[inv.id] = inv;
    let ch = null;
    if (paid) {
      const pi = rid('pi');
      ch = { id: rid('ch'), object: 'charge', amount, amount_refunded: 0, currency: 'usd', customer: sub.customer, paid: true,
        refunded: false, status: 'succeeded', payment_intent: pi, created: sec(), livemode: false };
      S.charges[ch.id] = ch;
      sub.latest_charge = ch.id;
      // 2025-03-31.basil: the charge is reached through invoice.payments (expand only)
      inv._payments = { object: 'list', data: [{ id: rid('inpay'), object: 'invoice_payment', status: 'paid', amount_paid: amount,
        payment: { type: 'payment_intent', payment_intent: pi } }] };
    }
    sub.latest_invoice = inv.id;
    return { inv, ch };
  }

  // ---------------- Stripe API ----------------
  function stripeErr(res, status, message, type = 'invalid_request_error', param) {
    send(res, status, { error: { type, message, ...(param ? { param } : {}) } });
  }
  function api(method, path, q, b, res, version = '', idemKey = null) {
    let m;
    if (method === 'POST' && path === '/v1/checkout/sessions') {
      if (b.mode !== 'subscription') return stripeErr(res, 400, 'mode must be subscription for this mock', undefined, 'mode');
      // branding_settings exists from API version 2025-09-30.clover (date-prefixed versions sort as strings)
      if (b.branding_settings && !(String(version).slice(0, 10) >= '2025-09-30'))
        return stripeErr(res, 400, 'Received unknown parameter: branding_settings', undefined, 'branding_settings');
      if (b.branding_settings) {
        const bs = b.branding_settings;
        if (bs.display_name !== undefined && (typeof bs.display_name !== 'string' || !bs.display_name)) return stripeErr(res, 400, 'Invalid display_name', undefined, 'branding_settings[display_name]');
        for (const k of ['icon', 'logo']) {
          const im = bs[k]; if (!im) continue;
          if (!['url', 'file'].includes(im.type)) return stripeErr(res, 400, `Invalid ${k}.type`, undefined, `branding_settings[${k}][type]`);
          if (im.type === 'url' && !/^https:\/\//.test(im.url || '')) return stripeErr(res, 400, `${k}.url required`, undefined, `branding_settings[${k}][url]`);
        }
      }
      const reuse = b.consent_collection && b.consent_collection.payment_method_reuse_agreement;
      if (reuse && !['auto', 'hidden'].includes(reuse.position)) return stripeErr(res, 400, 'Invalid position', undefined, 'consent_collection[payment_method_reuse_agreement][position]');
      if (b.custom_text) for (const [k, v] of Object.entries(b.custom_text)) if (v && v.message && v.message.length > 1200) return stripeErr(res, 400, 'Text can be up to 1200 characters', undefined, `custom_text[${k}][message]`);
      const li = (b.line_items || [])[0] || {};
      if (li.price !== priceId) return stripeErr(res, 400, `No such price: '${li.price}'`, undefined, 'line_items[0][price]');
      if (b.customer && b.customer_email) return stripeErr(res, 400, 'You may only specify one of these parameters: customer, customer_email.');
      if (b.customer && !S.customers[b.customer]) return stripeErr(res, 400, `No such customer: '${b.customer}'`, undefined, 'customer');
      if (!/\{CHECKOUT_SESSION_ID\}/.test(b.success_url || '')) return stripeErr(res, 400, 'success_url should contain {CHECKOUT_SESSION_ID}');
      if (b.discounts && b.allow_promotion_codes) return stripeErr(res, 400, 'You may only specify one of these parameters: allow_promotion_codes, discounts.');
      const id = rid('cs', 24);
      const cs = { id, object: 'checkout.session', mode: 'subscription', status: 'open', payment_status: 'unpaid', livemode: false,
        url: `${base}/pay/${id}`, client_reference_id: b.client_reference_id || null, metadata: b.metadata || {},
        customer: b.customer || null, customer_email: b.customer_email || null,
        customer_details: b.customer_email ? { email: b.customer_email } : null, subscription: null,
        success_url: b.success_url.replace('{CHECKOUT_SESSION_ID}', id), cancel_url: b.cancel_url,
        _subscription_metadata: (b.subscription_data && b.subscription_data.metadata) || {}, _line_items: b.line_items,
        branding_settings: b.branding_settings || null,
        expires_at: sec() + 86400, created: sec() };
      S.sessions[id] = cs;
      return send(res, 200, publicSession(cs, false));
    }
    if (method === 'GET' && (m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path))) {
      const cs = S.sessions[m[1]];
      if (!cs) return stripeErr(res, 404, `No such checkout.session: '${m[1]}'`, undefined, 'session');
      const exp = [].concat(q.getAll('expand[]'), q.getAll('expand[0]'));
      return send(res, 200, publicSession(cs, exp.includes('subscription')));
    }
    if (method === 'GET' && (m = /^\/v1\/subscriptions\/([^/]+)$/.exec(path))) {
      const s = S.subscriptions[m[1]];
      if (!s) return stripeErr(res, 404, `No such subscription: '${m[1]}'`);
      const exp = [].concat(q.getAll('expand[]'), q.getAll('expand[0]'));
      const o = { ...s };
      if (exp.some((e) => e.startsWith('latest_invoice')) && S.invoices[s.latest_invoice]) {
        o.latest_invoice = publicInvoice(S.invoices[s.latest_invoice], exp.includes('latest_invoice.payments'));
      }
      return send(res, 200, o);
    }
    if (method === 'DELETE' && (m = /^\/v1\/subscriptions\/([^/]+)$/.exec(path))) {
      const s = S.subscriptions[m[1]];
      if (!s) return stripeErr(res, 404, `No such subscription: '${m[1]}'`, undefined, 'id');
      if (idemKey && S.idempotent[idemKey]) return send(res, 200, S.idempotent[idemKey]);
      if (s.status === 'canceled') return stripeErr(res, 400, 'This subscription is already canceled.');
      Object.assign(s, { status: 'canceled', canceled_at: sec(), ended_at: sec() });
      event('customer.subscription.deleted', s);
      if (idemKey) S.idempotent[idemKey] = { ...s };
      return send(res, 200, s);
    }
    if (method === 'GET' && path === '/v1/charges') {
      const pi = q.get('payment_intent'), cus = q.get('customer');
      const data = Object.values(S.charges).filter((c) => (pi ? c.payment_intent === pi : true) && (cus ? c.customer === cus : true))
        .sort((a, b) => b.created - a.created).slice(0, Number(q.get('limit') || 10));
      return send(res, 200, { object: 'list', data, has_more: false, url: '/v1/charges' });
    }
    if (method === 'POST' && path === '/v1/refunds') {
      if (idemKey && S.idempotent[idemKey]) return send(res, 200, S.idempotent[idemKey]); // replay, no 2nd refund
      const ch = b.charge ? S.charges[b.charge] : Object.values(S.charges).find((c) => c.payment_intent === b.payment_intent);
      if (!ch) return stripeErr(res, 404, `No such charge: '${b.charge || b.payment_intent}'`, undefined, 'charge');
      if (ch.amount_refunded >= ch.amount) return send(res, 400, { error: { type: 'invalid_request_error', code: 'charge_already_refunded', message: `Charge ${ch.id} has already been refunded.` } });
      const amt = b.amount ? Math.min(Number(b.amount), ch.amount - ch.amount_refunded) : ch.amount - ch.amount_refunded;
      const rf = { id: rid('re'), object: 'refund', amount: amt, charge: ch.id, payment_intent: ch.payment_intent, currency: ch.currency,
        reason: b.reason || null, metadata: b.metadata || {}, status: 'succeeded', created: sec() };
      S.refunds[rf.id] = rf;
      ch.amount_refunded += amt;
      ch.refunded = ch.amount_refunded >= ch.amount;
      event('charge.refunded', ch);
      if (idemKey) S.idempotent[idemKey] = rf;
      return send(res, 200, rf);
    }
    if (method === 'POST' && path === '/v1/billing_portal/sessions') {
      if (!S.customers[b.customer]) return stripeErr(res, 400, `No such customer: '${b.customer}'`, undefined, 'customer');
      const ps = { id: rid('bps'), object: 'billing_portal.session', customer: b.customer, return_url: b.return_url || null,
        url: `${base}/portal/${b.customer}`, livemode: false, created: sec() };
      S.portal.push(ps);
      return send(res, 200, ps);
    }
    if (method === 'POST' && path === '/v1/customers') {
      const c = { id: rid('cus'), object: 'customer', email: b.email || null, metadata: b.metadata || {}, livemode: false, created: sec() };
      S.customers[c.id] = c;
      return send(res, 200, c);
    }
    if (method === 'GET' && (m = /^\/v1\/customers\/([^/]+)$/.exec(path))) {
      const c = S.customers[m[1]];
      return c ? send(res, 200, c) : stripeErr(res, 404, `No such customer: '${m[1]}'`);
    }
    if (method === 'GET' && (m = /^\/v1\/charges\/([^/]+)$/.exec(path))) {
      const c = S.charges[m[1]];
      return c ? send(res, 200, c) : stripeErr(res, 404, `No such charge: '${m[1]}'`);
    }
    return stripeErr(res, 404, `Unrecognized request URL (${method}: ${path}).`);
  }
  function publicInvoice(inv, withPayments) {
    const o = {};
    for (const [k, v] of Object.entries(inv)) if (!k.startsWith('_')) o[k] = v;
    if (withPayments) o.payments = inv._payments || { object: 'list', data: [] };
    return o;
  }
  function publicSession(cs, expandSub) {
    const o = {};
    for (const [k, v] of Object.entries(cs)) if (!k.startsWith('_')) o[k] = v;
    if (expandSub && cs.subscription) o.subscription = S.subscriptions[cs.subscription];
    return o;
  }

  // ---------------- control API ----------------
  async function control(method, path, b, res) {
    let m;
    if (method === 'POST' && (m = /^\/__mock\/checkout\/([^/]+)\/pay$/.exec(path))) {
      const cs = S.sessions[m[1]];
      if (!cs) return send(res, 404, { error: 'no session' });
      if (cs.status === 'complete') return send(res, 409, { error: 'already paid' });
      let cus = cs.customer && S.customers[cs.customer];
      if (!cus) {
        cus = { id: rid('cus'), object: 'customer', email: cs.customer_email, metadata: {}, livemode: false, created: sec() };
        S.customers[cus.id] = cus;
      }
      const start = sec(), end = start + YEAR;
      const sub = { id: rid('sub'), object: 'subscription', customer: cus.id, status: 'active', cancel_at_period_end: false,
        metadata: { ...cs._subscription_metadata }, start_date: start, livemode: false,
        items: { object: 'list', data: [{ id: rid('si'), object: 'subscription_item', price: { id: priceId, unit_amount: amount, recurring: { interval: 'year' } },
          current_period_start: start, current_period_end: end }] } };
      S.subscriptions[sub.id] = sub;
      const { inv, ch } = newInvoiceAndCharge(sub, start, end, true);
      Object.assign(cs, { status: 'complete', payment_status: 'paid', customer: cus.id, subscription: sub.id,
        customer_details: { email: cus.email } });
      const evs = [event('checkout.session.completed', publicSession(cs, false)), event('invoice.paid', publicInvoice(inv, false))];
      return send(res, 200, { session: cs.id, customer: cus.id, subscription: sub.id, invoice: inv.id, charge: ch.id,
        deliveries: await emit(evs, b.deliver) });
    }
    if (method === 'POST' && (m = /^\/__mock\/subscriptions\/([^/]+)\/(renew|fail|cancel)$/.exec(path))) {
      const sub = S.subscriptions[m[1]];
      if (!sub) return send(res, 404, { error: 'no subscription' });
      if (m[2] === 'renew' || m[2] === 'fail') {
        const start = subPeriodEnd(sub), end = start + YEAR;
        const paid = m[2] === 'renew';
        const { inv, ch } = newInvoiceAndCharge(sub, start, end, paid);
        if (paid) Object.assign(sub.items.data[0], { current_period_start: start, current_period_end: end });
        else sub.status = 'past_due';
        const evs = [event(paid ? 'invoice.paid' : 'invoice.payment_failed', publicInvoice(inv, false))];
        return send(res, 200, { invoice: inv.id, charge: ch && ch.id, deliveries: await emit(evs, b.deliver) });
      }
      // cancel
      if (b.at_period_end) {
        const prev = { cancel_at_period_end: sub.cancel_at_period_end };
        sub.cancel_at_period_end = true;
        sub.cancel_at = subPeriodEnd(sub);
        return send(res, 200, { deliveries: await emit([event('customer.subscription.updated', sub, { previous_attributes: prev })], b.deliver) });
      }
      sub.status = 'canceled';
      sub.canceled_at = sec();
      sub.ended_at = sec();
      return send(res, 200, { deliveries: await emit([event('customer.subscription.deleted', sub)], b.deliver) });
    }
    if (method === 'POST' && (m = /^\/__mock\/charges\/([^/]+)\/(refund|dispute)$/.exec(path))) {
      const ch = S.charges[m[1]];
      if (!ch) return send(res, 404, { error: 'no charge' });
      if (m[2] === 'refund') {
        const amt = Math.min(Number(b.amount || ch.amount - ch.amount_refunded), ch.amount - ch.amount_refunded);
        ch.amount_refunded += amt;
        ch.refunded = ch.amount_refunded >= ch.amount;
        return send(res, 200, { refunded: amt, deliveries: await emit([event('charge.refunded', ch)], b.deliver) });
      }
      const dp = { id: rid('dp'), object: 'dispute', charge: ch.id, amount: ch.amount, currency: 'usd', reason: 'fraudulent',
        status: 'needs_response', livemode: false };
      S.disputes[dp.id] = dp;
      ch.disputed = true;
      return send(res, 200, { dispute: dp.id, deliveries: await emit([event('charge.dispute.created', dp)], b.deliver) });
    }
    if (method === 'POST' && (m = /^\/__mock\/events\/([^/]+)\/resend$/.exec(path))) {
      const e = S.events.find((x) => x.id === m[1]);
      if (!e) return send(res, 404, { error: 'no event' });
      return send(res, 200, await deliver(e));
    }
    if (method === 'POST' && path === '/__mock/clock') {
      offset = Number(b.offset_ms) || 0;
      return send(res, 200, { offset_ms: offset, now: clock() });
    }
    if (method === 'GET' && path === '/__mock/events') return send(res, 200, S.events);
    if (method === 'GET' && path === '/__mock/emails') return send(res, 200, S.emails);
    if (method === 'GET' && path === '/__mock/requests') return send(res, 200, S.requests);
    if (method === 'GET' && path === '/__mock/state') return send(res, 200, S);
    return send(res, 404, { error: 'unknown control route' });
  }

  function send(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Request-Id': rid('req') });
    res.end(JSON.stringify(obj));
  }

  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://mock');
    const path = u.pathname;
    try {
      if (path.startsWith('/v1/')) {
        const auth = req.headers.authorization || '';
        const key = (/^Bearer (\S+)$/.exec(auth) || [])[1] || '';
        const form = req.method === 'GET' ? {} : formDecode(raw.toString('utf8'));
        const idem = req.headers['idempotency-key'] || null;
        S.requests.push({ method: req.method, path, query: u.search, form, stripe_version: req.headers['stripe-version'] || null,
          key_prefix: key.slice(0, 8), idempotency_key: idem });
        if (/^(sk|rk)_live_/.test(key)) return stripeErr(res, 401, 'This mock only accepts TEST-mode keys.', 'invalid_request_error');
        if (!/^(sk|rk)_test_/.test(key)) return stripeErr(res, 401, 'Invalid API Key provided.', 'invalid_request_error');
        return api(req.method, path, u.searchParams, form, res, req.headers['stripe-version'] || '', idem);
      }
      if (path === '/emails' && req.method === 'POST') { // Resend
        if (!/^Bearer re_/.test(req.headers.authorization || '')) return send(res, 401, { name: 'missing_api_key' });
        const m = JSON.parse(raw.toString('utf8'));
        const id = rid('email');
        S.emails.push({ id, at: clock(), ...m });
        return send(res, 200, { id });
      }
      if (path === '/turnstile/v0/siteverify' && req.method === 'POST') {
        const fd = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] || '' } }).formData();
        const ok = !!fd.get('secret') && !!fd.get('response') && fd.get('response') !== 'bad-turnstile';
        S.turnstile.push({ ok });
        return send(res, 200, { success: ok, 'error-codes': ok ? [] : ['invalid-input-response'] });
      }
      if (path.startsWith('/__mock/')) return control(req.method, path, raw.length ? JSON.parse(raw.toString('utf8')) : {}, res);
      if (path.startsWith('/pay/') || path.startsWith('/portal/')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('Stripe mock hosted page (Checkout / customer portal stand-in). Use the /__mock control API.');
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 500, { error: { type: 'api_error', message: String(e && e.message) } });
    }
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
  return {
    url: base, state: S, clock, deliver, event, webhookSecret, priceId,
    setWebhookUrl(u) { webhookUrl = u; },
    setOffset(ms) { offset = ms; },
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

// ---------------- CLI ----------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
  const m = await startStripeMock({ port: Number(arg('port', 12111)), webhookUrl: arg('webhook', null),
    webhookSecret: arg('whsec', 'whsec_test_local_mock'), priceId: arg('price', 'price_test_mock'), log: (s) => console.log(s) });
  const secs = Number(arg('seconds', 900));
  console.log(`stripe mock on ${m.url} for ${secs}s (STRIPE_API_BASE=${m.url} RESEND_API_BASE=${m.url} TURNSTILE_API_BASE=${m.url})`);
  setTimeout(() => m.close().then(() => process.exit(0)), secs * 1000);
}
