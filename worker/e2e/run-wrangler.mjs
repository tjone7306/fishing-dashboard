// End-to-end, wrangler target: runs the Worker in local `wrangler dev` (workerd + miniflare: local KV,
// R2 and rate-limit bindings; no Cloudflare login, nothing deployed) against the local Stripe mock.
//   cd worker && npm run e2e:wrangler
// Uses wrangler's programmatic API (unstable_dev), so the dev server is stopped cleanly at the end.
// State goes to a throwaway temp folder.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';
import { startStripeMock } from './stripe-mock.mjs';
import { runScenario } from './scenario.mjs';
import { E2E_TEST_ENV } from './env.mjs';

async function cronCheck(base) {
  const { makeClient } = await import('./scenario.mjs');
  const W = makeClient(base);
  const email = 'cron.e2e@example.com';
  await W('POST', '/auth/start', { body: { email, turnstile: 'ok', intent: 'trial' } });
  const mails = async () => (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === email);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec((await mails()).at(-1).text)[1];
  if ((await W('POST', '/auth/confirm', { body: { nonce } })).json.state !== 'trial') return false;
  const off = (await W('GET', '/__e2e/clock')).json.now - Date.now();
  await W('POST', '/__e2e/clock', { body: { offset_ms: off + 5 * 864e5 + 3600e3 } });
  const r = await fetch(base + '/cdn-cgi/local/scheduled?cron=' + encodeURIComponent('17 * * * *'));
  if (!r.ok) return false;
  for (let i = 0; i < 50; i++) {
    const m = await mails();
    if (m.some((x) => /ends in 2 days/.test(x.subject))) return true;
    await new Promise((res) => setTimeout(res, 100));
  }
  return false;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.WRANGLER_SEND_METRICS = 'false';

const mock = await startStripeMock({ priceId: E2E_TEST_ENV.STRIPE_PRICE_ID, webhookSecret: E2E_TEST_ENV.STRIPE_WEBHOOK_SECRET });
const persist = mkdtempSync(path.join(tmpdir(), 'b4u-wrangler-e2e-'));
let dev, code = 1;
try {
  dev = await unstable_dev(path.join(HERE, '../src/index.js'), {
    config: path.join(HERE, '../wrangler.toml'),
    local: true,
    persistTo: persist,
    ip: '127.0.0.1',
    vars: { ...E2E_TEST_ENV, STRIPE_API_BASE: mock.url, RESEND_API_BASE: mock.url, TURNSTILE_API_BASE: mock.url },
    logLevel: 'warn',
    experimental: { disableExperimentalWarning: true, testMode: true },
  });
  const base = `http://${dev.address}:${dev.port}`;
  mock.setWebhookUrl(base + '/stripe/webhook');
  console.log(`wrangler dev (local) on ${base}; Stripe mock on ${mock.url}`);
  const out = await runScenario({ worker: base, mock, hmacSecret: E2E_TEST_ENV.HMAC_SECRET, priceId: E2E_TEST_ENV.STRIPE_PRICE_ID,
    log: (s) => console.log(s) });
  // Wrangler only: the real cron path (scheduled() -> fake clock -> reminders) via the local trigger.
  const cron = await cronCheck(base);
  console.log(`${cron ? 'ok  ' : 'FAIL'} scheduled() cron trigger sends the 48-hour reminder (wrangler /cdn-cgi/local/scheduled)`);
  const failed = out.failed + (cron ? 0 : 1), passed = out.passed + (cron ? 1 : 0);
  console.log(`\nwrangler e2e: ${passed} passed, ${failed} failed`);
  code = failed ? 1 : 0;
} catch (e) {
  console.error('wrangler e2e could not run:', e && e.stack || e);
} finally {
  if (dev) await dev.stop();
  await mock.close();
  rmSync(persist, { recursive: true, force: true });
}
process.exitCode = code;
