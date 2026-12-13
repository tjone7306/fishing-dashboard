#!/usr/bin/env node
// Creates the "b4u.fish web pass" product and its $1.99/year recurring price in Stripe TEST mode.
// NOT RUN by Claude. Tim runs it once after creating a Stripe account:
//   STRIPE_SECRET_KEY=sk_test_... node worker/scripts/create-stripe-product.mjs
// It refuses live keys. Prints the price id to put in premium.config.json (stripe_price_id) and
// worker/wrangler.toml (STRIPE_PRICE_ID). Safe to re-run: it reuses the product by lookup_key.
import { readFileSync } from 'node:fs';
import { formEncode } from '../src/stripe.js';

const cfg = JSON.parse(readFileSync(new URL('../../premium.config.json', import.meta.url)));
const key = process.env.STRIPE_SECRET_KEY || '';
if (!/^(sk|rk)_test_/.test(key)) {
  console.error('Set STRIPE_SECRET_KEY to a TEST key (sk_test_... or rk_test_...). Live keys are refused.');
  process.exit(2);
}
async function api(method, path, params) {
  const url = 'https://api.stripe.com/v1' + path + (method === 'GET' && params ? '?' + formEncode(params) : '');
  const r = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : formEncode(params || {}),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${j.error && j.error.message}`);
  return j;
}
const LOOKUP = 'b4ufish_web_pass_yearly';
const existing = await api('GET', '/prices', { 'lookup_keys[]': LOOKUP, active: 'true' });
if (existing.data.length) {
  const p = existing.data[0];
  if (p.unit_amount !== cfg.price_cents || p.currency !== cfg.currency) {
    // Stripe prices can't be edited. An old price (e.g. the earlier $2.00 draft) must be archived
    // in the dashboard first; then re-run this script to create the $1.99 one.
    console.error(`Price ${p.id} is ${p.unit_amount} ${p.currency}, but premium.config.json says ${cfg.price_cents} ${cfg.currency}. ` +
      'Archive it in the Stripe dashboard (Product catalog), then re-run.');
    process.exit(3);
  }
  console.log('Price already exists:', p.id, p.unit_amount, p.currency);
  process.exit(0);
}
const product = await api('POST', '/products', {
  name: cfg.product_name,
  description: 'Yearly web pass for b4u.fish: ' + cfg.paid_features.join('; '),
  statement_descriptor: 'B4U.FISH PASS',
  metadata: { app: 'b4ufish-web' },
});
const price = await api('POST', '/prices', {
  product: product.id, currency: cfg.currency, unit_amount: cfg.price_cents,
  recurring: { interval: cfg.interval }, lookup_key: LOOKUP, transfer_lookup_key: 'true', tax_behavior: 'unspecified',
});
console.log('Product:', product.id);
console.log('Price:  ', price.id, '-> premium.config.json stripe_price_id and wrangler.toml STRIPE_PRICE_ID');
