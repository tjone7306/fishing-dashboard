// Round 4 decisions (Dec 13 2026): $1.99/year, free features stay, 7-day no-card trial (no demo lake),
// US only, refunds on request, workers.dev launch target.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PAID_CONFIG } from '../js/paid-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const T = read('paid/terms.html');
const PASS = read('paid/pass.html');
const DRAFT = read('docs/drafts/terms-draft.md');

test('price is $1.99/year in config, premium.json, client config and the pass page', () => {
  const cfg = JSON.parse(read('premium.config.json'));
  const pub = JSON.parse(read('premium.json'));
  for (const j of [cfg, pub]) { assert.equal(j.price_cents, 199); assert.equal(j.price_text, '$1.99/year'); }
  assert.equal(PAID_CONFIG.PRICE_TEXT, '$1.99/year');
  assert.match(PASS, /<span id="price">\$1\.99\/year<\/span>/);
  assert.match(T, /<b>\$1\.99 per year<\/b>/);
  assert.match(DRAFT, /\*\*\$1\.99 per year\*\*/);
});

test('no $2 price is left in any tracked file', () => {
  let hits = '';
  try {
    hits = execFileSync('git', ['grep', '-nE', String.raw`\$2(\.00)?(/year| per year|\]| USD)|\[\$2|price_cents": 200|unit_amount: ?200\b`, '--', '.', ':!paid/test/round4.test.mjs'],
      { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (e) { if (e.status !== 1) throw e; } // git grep exits 1 when nothing matches
  assert.equal(hits, '', hits);
});

test('free features stay: paywall flag off, UI flag OFF (Dec 18 2026, free + ad-supported), no demo lake', () => {
  assert.equal(PAID_CONFIG.PAYWALL_HIDES_FREE_FEATURES, false);
  assert.equal(PAID_CONFIG.PAID_UI_ON_FREE_PAGES, false);
  assert.equal(PAID_CONFIG.TRIAL_DAYS, 7);
  assert.equal(JSON.parse(read('premium.config.json')).trial_days, 7);
  assert.match(PASS, /No card needed for the trial/);
  assert.ok(!/demo[ _-]?lake/i.test(PASS + T + read('paid/js/gate.js') + read('paid/js/paid-config.js')));
});

test('US only on the terms and pass pages (and the privacy draft)', () => {
  assert.match(T, /id="us-only"><b>The web pass is sold in the United States only\.<\/b>/);
  assert.match(PASS, /id="us-only"><b>US only:<\/b> sold in the United States/);
  assert.match(DRAFT, /sold in the United States only/);
  assert.match(read('docs/drafts/privacy-draft.md'), /sold in the United States only/);
});

test('refunds on request through the Stripe customer portal or by hand; proposal gone; terms approved, no DRAFT banner', () => {
  // Self-serve refund (worker/src/refund.js) pulled Dec 13 2026: refunds are by email request again.
  assert.match(T, /id="refunds">Refunds are available on request\./);
  assert.match(T, /Stripe customer portal[\s\S]{0,80}or by\s+hand/);
  assert.ok(!/Proposed|14 days/.test(T));
  assert.ok(!/Proposed|within 14 days/.test(DRAFT));
  assert.ok(!/DRAFT/.test(T));
  assert.match(PASS, /Refunds on request/);
  assert.ok(!/Request a refund/.test(PASS));
});

test('terms: no undecided brackets left; effective date set (Dec 13 2026)', () => {
  const tbd = [...T.matchAll(/<span class="tbd">([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(tbd, []);
  const body = T.replace(/<!--[\s\S]*?-->/g, '').replace(/<style>[\s\S]*?<\/style>/, '');
  assert.equal(body.match(/\[[^\]]*\]/g), null);
  assert.match(T, /Effective December 13, 2026/);
  const page = DRAFT.split('\n---\n')[1];
  assert.equal(page.match(/\[[^\]]*\]/g), null);
  assert.match(T, /Seller: <b>Before You Fish<\/b>/);
  assert.match(T, /timjones\+b4ufish@mail\.grokbot\.com/);
});

test('workers.dev launch target in the client config comment and wrangler.toml', () => {
  assert.equal(PAID_CONFIG.WORKER_BASE, 'https://b4ufish-pass.b4ufish.workers.dev'); // deployed Dec 13 2026
  assert.match(read('paid/js/paid-config.js'), /workers\.dev/);
  const toml = read('worker/wrangler.toml');
  assert.match(toml, /^WORKER_ORIGIN = "https:\/\/b4ufish-pass\.b4ufish\.workers\.dev"/m);
  assert.match(toml, /^ALLOWED_ORIGINS = "https:\/\/b4u\.fish,https:\/\/www\.b4u\.fish"/m);
  assert.ok(!/^\s*routes\s*=/m.test(toml));
});
