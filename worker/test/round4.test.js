// Round 4 decisions (Dec 13 2026): $1.99/year, US only, refunds on request, launch on workers.dev
// (no DNS change at GoDaddy), CORS from https://b4u.fish and www to that origin.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import worker, { runReminders, CONFIG, isPlaceholder, setupPlaceholders } from '../src/index.js';
import { trialReminderEmail } from '../src/email.js';
import { makeEnv, req } from './helpers.js';

const DAY = 864e5, HOUR = 3600e3;
const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const tomlVar = (k) => (new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm').exec(toml) || [])[1];
const call = (env, r) => worker.fetch(r, env);

async function startTrial(t, email = 'angler@example.com') {
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  await call(t.env, req('POST', '/auth/confirm', { body: { nonce } }));
}

describe('price: $1.99/year everywhere the Worker uses it', () => {
  it('premium.config.json is 199 cents / "$1.99/year"', () => {
    expect(CONFIG.price_cents).toBe(199);
    expect(CONFIG.price_text).toBe('$1.99/year');
    expect(CONFIG.currency).toBe('usd');
  });
  it('trial reminder email says $1.99/year (default and from CONFIG)', () => {
    const base = { trialEnd: Date.UTC(2026, 11, 20, 16), buyLink: 'https://b4u.fish/paid/pass.html#buy', unsubscribeLink: 'https://x.workers.dev/reminders/off' };
    for (const m of [trialReminderEmail(base), trialReminderEmail({ ...base, priceText: CONFIG.price_text })]) {
      expect(m.html).toContain('$1.99/year');
      expect(m.text).toContain('$1.99/year');
      expect(m.html + m.text).not.toMatch(/\$2(\.00)?\b/);
    }
  });
  it('create-stripe-product uses premium.config.json price_cents for unit_amount and refuses a mismatched old price', () => {
    const src = readFileSync(new URL('../scripts/create-stripe-product.mjs', import.meta.url), 'utf8');
    expect(src).toMatch(/unit_amount:\s*cfg\.price_cents/);
    expect(src).toMatch(/p\.unit_amount !== cfg\.price_cents/);
    expect(src).toContain('$1.99/year');
    expect(src).not.toMatch(/unit_amount:\s*200\b/);
  });
});

describe('launch on workers.dev (no DNS change)', () => {
  it('wrangler.toml: workers_dev on, no custom-domain route, WORKER_ORIGIN is a workers.dev URL', () => {
    expect(toml).toMatch(/^workers_dev\s*=\s*true/m);
    expect(toml).not.toMatch(/^\s*routes\s*=/m);
    expect(tomlVar('WORKER_ORIGIN')).toMatch(/^https:\/\/b4ufish-pass\.[A-Za-z0-9_-]+\.workers\.dev$/);
    expect(tomlVar('SITE_ORIGIN')).toBe('https://b4u.fish');
    expect(tomlVar('ALLOWED_ORIGINS').split(',').map((s) => s.trim()).sort()).toEqual(['https://b4u.fish', 'https://www.b4u.fish']);
  });

  it('CORS with the shipped vars: b4u.fish and www get the header from the workers.dev origin; others do not', async () => {
    const t = makeEnv({ ALLOWED_ORIGINS: tomlVar('ALLOWED_ORIGINS'), SITE_ORIGIN: tomlVar('SITE_ORIGIN') });
    for (const o of ['https://b4u.fish', 'https://www.b4u.fish']) {
      const pre = await call(t.env, req('OPTIONS', '/auth/start', { headers: { Origin: o } }));
      expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(o);
      expect(pre.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
      const h = await call(t.env, req('GET', '/health', { headers: { Origin: o } }));
      expect(h.headers.get('Access-Control-Allow-Origin')).toBe(o);
      expect(h.headers.get('Vary')).toBe('Origin');
    }
    for (const o of ['https://evil.example', 'http://b4u.fish', 'https://b4u.fish.evil.example', 'https://b4ufish-pass.x.workers.dev']) {
      const r = await call(t.env, req('OPTIONS', '/auth/start', { headers: { Origin: o } }));
      expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });

  it('/health lists leftover placeholders (the shipped wrangler.toml has two), none once set', async () => {
    // Placeholder detection itself (the shipped wrangler.toml now has real values, checked below).
    expect(setupPlaceholders({ WORKER_ORIGIN: 'https://b4ufish-pass.ACCOUNT_SUBDOMAIN_PLACEHOLDER.workers.dev', STRIPE_PRICE_ID: 'price_PLACEHOLDER' })).toEqual(['WORKER_ORIGIN', 'STRIPE_PRICE_ID']);
    expect(setupPlaceholders({ WORKER_ORIGIN: tomlVar('WORKER_ORIGIN'), STRIPE_PRICE_ID: tomlVar('STRIPE_PRICE_ID') })).toEqual([]);
    expect(isPlaceholder('https://b4ufish-pass.<account>.workers.dev')).toBe(true);
    const t = makeEnv();
    const j = await (await call(t.env, req('GET', '/health'))).json();
    expect(j).toEqual({ ok: true, setup_placeholders: [] });
  });

  it('reminder cron never emails a broken unsubscribe link: with a placeholder WORKER_ORIGIN it sends nothing and keeps the due key', async () => {
    const t = makeEnv({ WORKER_ORIGIN: 'https://b4ufish-pass.ACCOUNT_SUBDOMAIN_PLACEHOLDER.workers.dev' });
    await startTrial(t);
    const before = t.calls.filter((c) => c.url.includes('resend')).length;
    t.advance(5 * DAY + HOUR);
    const r = await runReminders(t.env);
    expect(r).toMatchObject({ sent: [], error: 'WORKER_ORIGIN is not set' });
    expect(t.calls.filter((c) => c.url.includes('resend')).length).toBe(before);
    expect([...t.env.ACCOUNTS.m.keys()].some((k) => k.startsWith('due:'))).toBe(true);
    // Once Tim sets the real workers.dev URL, the next hourly run sends it with that link.
    t.env.WORKER_ORIGIN = 'https://b4ufish-pass.tims-acct.workers.dev/';
    const r2 = await runReminders(t.env);
    expect(r2.sent.length).toBe(1);
    const mail = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
    expect(mail.text).toMatch(/https:\/\/b4ufish-pass\.tims-acct\.workers\.dev\/reminders\/off\?a=/);
    expect(mail.text).toContain('$1.99/year');
  });
});
