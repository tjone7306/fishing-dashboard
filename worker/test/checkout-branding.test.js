// Seller name on Stripe Checkout: per-session branding override (no account-level change).
import { describe, it, expect } from 'vitest';
import {
  checkoutParams, formEncode, createCheckoutSession, getCheckoutSession, createPortalSession,
  CHECKOUT_API_VERSION, CHECKOUT_DISPLAY_NAME, reuseAgreementText,
} from '../src/stripe.js';
import { SELLER_NAME } from '../src/email.js';
import { newAccount } from '../src/store.js';
import CONFIG from '../../premium.config.json';

const ENV = { STRIPE_SECRET_KEY: 'sk_test_PLACEHOLDER', STRIPE_PRICE_ID: 'price_test_123', SITE_ORIGIN: 'https://b4u.fish', STRIPE_API_VERSION: '2025-03-31.basil' };

function recorder() {
  const calls = [];
  const f = async (url, init) => { calls.push({ url: String(url), init }); return Response.json({ id: 'cs_test_x', url: 'https://checkout.stripe.com/c/pay/cs_test_x' }); };
  return { calls, f };
}

describe('Checkout branding (seller name)', () => {
  it('display name is the legal seller name used on the terms page and in emails', () => {
    expect(CHECKOUT_DISPLAY_NAME).toBe('Before You Fish');
    expect(CHECKOUT_DISPLAY_NAME).toBe(SELLER_NAME);
    expect(CHECKOUT_API_VERSION).toBe('2025-09-30.clover');
  });

  it('params carry branding_settings, classic billing mode and the seller-named reuse agreement', () => {
    const p = checkoutParams(newAccount('acct1', 'angler@example.com', 0), CONFIG, ENV);
    expect(p.branding_settings).toEqual({ display_name: 'Before You Fish', icon: { type: 'url', url: 'https://b4u.fish/icon-b4u-512.png' } });
    expect(p.subscription_data.billing_mode).toEqual({ type: 'classic' });
    expect(p.subscription_data.metadata.account_id).toBe('acct1');
    expect(p.consent_collection).toEqual({ payment_method_reuse_agreement: { position: 'hidden' } });
    expect(p.custom_text.after_submit.message).toBe(reuseAgreementText('https://b4u.fish'));
    expect(p.custom_text.after_submit.message).toContain('authorize Before You Fish');
    expect(p.custom_text.after_submit.message).toContain('https://b4u.fish/paid/terms.html');
    expect(p.custom_text.after_submit.message.length).toBeLessThanOrEqual(1200);
    expect(p.custom_text.after_submit.message).not.toMatch(/Origin QR|Limit Lock/i);
  });

  it('create call sends the branding params in the form body with Stripe-Version 2025-09-30.clover', async () => {
    const { calls, f } = recorder();
    await createCheckoutSession(ENV, newAccount('acct1', 'angler@example.com', 0), CONFIG, f);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(init.method).toBe('POST');
    expect(init.headers['Stripe-Version']).toBe('2025-09-30.clover');
    const body = new URLSearchParams(init.body);
    expect(body.get('branding_settings[display_name]')).toBe('Before You Fish');
    expect(body.get('branding_settings[icon][type]')).toBe('url');
    expect(body.get('branding_settings[icon][url]')).toBe('https://b4u.fish/icon-b4u-512.png');
    expect(body.get('subscription_data[billing_mode][type]')).toBe('classic');
    expect(body.get('consent_collection[payment_method_reuse_agreement][position]')).toBe('hidden');
    expect(body.get('custom_text[after_submit][message]')).toContain('Before You Fish');
    expect(formEncode({ a: 1 })).toBe('a=1'); // encoder unchanged
  });

  it('STRIPE_CHECKOUT_API_VERSION can override the create-call version', async () => {
    const { calls, f } = recorder();
    await createCheckoutSession({ ...ENV, STRIPE_CHECKOUT_API_VERSION: '2026-11-18.endive' }, newAccount('a', 'e@x.co', 0), CONFIG, f);
    expect(calls[0].init.headers['Stripe-Version']).toBe('2026-11-18.endive');
  });

  it('every other Stripe call keeps the configured (basil) version', async () => {
    const { calls, f } = recorder();
    await getCheckoutSession(ENV, 'cs_test_abc', f);
    await createPortalSession(ENV, 'cus_1', 'https://b4u.fish/paid/pass.html', f);
    expect(calls.map((c) => c.init.headers['Stripe-Version'])).toEqual(['2025-03-31.basil', '2025-03-31.basil']);
    await getCheckoutSession({ STRIPE_SECRET_KEY: 'sk_test_x' }, 'cs_test_abc', f);
    expect(calls[2].init.headers['Stripe-Version']).toBe('2025-03-31.basil');
  });
});
