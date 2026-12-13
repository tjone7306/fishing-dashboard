// End-to-end (in-process target): the Worker's fetch handler behind a real local HTTP server, talking
// over HTTP to the local Stripe / Resend / Turnstile mock (e2e/stripe-mock.mjs), which delivers
// signed webhooks back to it. Same scenario as `npm run e2e:wrangler` (e2e/scenario.mjs).
// No network beyond 127.0.0.1, no accounts, no real keys.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import worker from '../src/index.js';
import { FakeKV, FakeR2 } from './helpers.js';
import { startStripeMock } from '../e2e/stripe-mock.mjs';
import { runScenario } from '../e2e/scenario.mjs';
import { E2E_TEST_ENV } from '../e2e/env.mjs';

let mock, srv, base, env;

function serveWorker(env) {
  return createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length && !['GET', 'HEAD'].includes(req.method) ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const r = await worker.fetch(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body }), env);
    const out = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(out);
  });
}

beforeAll(async () => {
  mock = await startStripeMock({ priceId: E2E_TEST_ENV.STRIPE_PRICE_ID, webhookSecret: E2E_TEST_ENV.STRIPE_WEBHOOK_SECRET });
  env = { ...E2E_TEST_ENV, ACCOUNTS: new FakeKV(), TOPO: new FakeR2({}),
    STRIPE_API_BASE: mock.url, RESEND_API_BASE: mock.url, TURNSTILE_API_BASE: mock.url };
  srv = serveWorker(env);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
  mock.setWebhookUrl(base + '/stripe/webhook');
});
afterAll(async () => {
  await mock.close();
  srv.closeAllConnections?.();
  await new Promise((r) => srv.close(r));
});

describe('e2e (in-process Worker + local Stripe mock)', () => {
  it('runs the full trial -> checkout -> webhook -> claim -> renew/cancel/refund/dispute -> reminder flow', async () => {
    const lines = [];
    const out = await runScenario({ worker: base, mock, hmacSecret: env.HMAC_SECRET, priceId: env.STRIPE_PRICE_ID, log: (s) => lines.push(s) });
    const failed = out.results.filter((r) => !r.ok);
    console.log(lines.join('\n') + `\n${out.passed} passed, ${out.failed} failed`);
    expect(failed).toEqual([]);
    expect(out.passed).toBeGreaterThanOrEqual(20);
  }, 60000);

  it('the /__e2e routes and the fake clock are off without E2E_TEST_CLOCK or with a live-looking key', async () => {
    const mk = (over) => ({ ...env, ...over });
    for (const e of [mk({ E2E_TEST_CLOCK: undefined }), mk({ STRIPE_SECRET_KEY: 'sk_live_NOT_A_REAL_KEY' }), mk({ STRIPE_SECRET_KEY: 'rk_live_NOT_REAL' })]) {
      const r = await worker.fetch(new Request('http://w/__e2e/clock', { method: 'POST', body: '{"offset_ms":1000}' }), e);
      expect(r.status).toBe(404);
    }
  });

  it('API base overrides only accept the real host or a local http mock', async () => {
    const { apiBase } = await import('../src/guard.js');
    expect(apiBase({}, 'STRIPE_API_BASE', 'https://api.stripe.com')).toBe('https://api.stripe.com');
    expect(apiBase({ STRIPE_API_BASE: 'http://127.0.0.1:1234/' }, 'STRIPE_API_BASE', 'https://api.stripe.com')).toBe('http://127.0.0.1:1234');
    expect(apiBase({ STRIPE_API_BASE: 'http://localhost:9' }, 'STRIPE_API_BASE', 'https://api.stripe.com')).toBe('http://localhost:9');
    for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example', 'http://10.0.0.1:80', 'https://api.stripe.com.evil.example']) {
      expect(() => apiBase({ STRIPE_API_BASE: bad }, 'STRIPE_API_BASE', 'https://api.stripe.com')).toThrow();
    }
  });

  it('wrangler.toml sets none of the local-test switches', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    for (const k of ['E2E_TEST_CLOCK', 'STRIPE_API_BASE', 'RESEND_API_BASE', 'TURNSTILE_API_BASE']) expect(toml).not.toMatch(new RegExp(`^\\s*${k}\\s*=`, 'm'));
  });
});

describe('real Stripe test-mode runner (npm run e2e:stripe-test) preflight, offline', () => {
  it('refuses live keys and incomplete settings before any network call', async () => {
    const { preflightEnv } = await import('../e2e/run-stripe-test.mjs');
    const ok = { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', STRIPE_PRICE_ID: 'price_x' };
    expect(preflightEnv(ok)).toEqual([]);
    expect(preflightEnv({ ...ok, STRIPE_SECRET_KEY: 'rk_test_x' })).toEqual([]);
    expect(preflightEnv({ ...ok, STRIPE_SECRET_KEY: 'sk_live_x' })[0]).toMatch(/LIVE key/);
    expect(preflightEnv({ ...ok, STRIPE_SECRET_KEY: 'rk_live_x' })[0]).toMatch(/LIVE key/);
    expect(preflightEnv({ ...ok, STRIPE_SECRET_KEY: 'pk_test_x' })[0]).toMatch(/TEST key/);
    expect(preflightEnv({ ...ok, STRIPE_WEBHOOK_SECRET: '' })[0]).toMatch(/whsec_/);
    expect(preflightEnv({ ...ok, STRIPE_API_BASE: 'http://127.0.0.1:1' })[0]).toMatch(/Unset STRIPE_API_BASE/);
  });
});
