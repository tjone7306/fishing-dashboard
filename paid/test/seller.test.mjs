// Round 3: the paid pages name "Before You Fish" as seller (never a person) and the shared support email.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PAID_CONFIG } from '../js/paid-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const R = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const EM = 'timjones+b4ufish@mail.grokbot.com';

test('config files carry the support email', () => {
  assert.equal(JSON.parse(R('premium.config.json')).support_email, EM);
  assert.equal(JSON.parse(R('premium.json')).support_email, EM);
  assert.equal(PAID_CONFIG.SUPPORT_EMAIL, EM);
  assert.equal(PAID_CONFIG.SELLER_NAME, 'Before You Fish');
});

test('terms and pass page: seller is Before You Fish, contact is the support email', () => {
  const terms = R('paid/terms.html');
  assert.match(terms, /Seller: <b>Before You Fish<\/b>, Arizona, USA\. Contact: <a href="mailto:timjones\+b4ufish@mail\.grokbot\.com">/);
  assert.ok(!/DRAFT/.test(terms), 'terms approved by Tim Dec 13 2026: no DRAFT marking');
  const pass = R('paid/pass.html');
  assert.ok(pass.includes('Before You Fish') && pass.includes(`mailto:${EM}`));
  // the privacy page already uses the same address
  assert.ok(R('privacy/index.html').includes(EM));
});

test('no personal name as seller and no old support address on paid pages or drafts', () => {
  for (const f of ['paid/terms.html', 'paid/pass.html', 'paid/bite.html', 'paid/3d.html',
    'docs/drafts/terms-draft.md', 'docs/drafts/privacy-draft.md', 'premium.config.json', 'worker/src/email.js']) {
    const s = R(f);
    assert.doesNotMatch(s, /Tim Jones|support@b4u\.fish/, f);
    assert.doesNotMatch(s, /Seller:[^\n]*Tim/, f);
  }
});
