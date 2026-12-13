// The live privacy page (privacy/index.html) has a web pass section that matches
// docs/drafts/privacy-draft.md: what is stored, who processes it, who sees the names, how to delete.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const page = read('privacy/index.html');
const m = page.match(/<section id="web-pass">([\s\S]*?)<\/section>/);
const text = m ? m[1].replace(/<[^>]+>/g, ' ').replace(/&rsquo;/g, '’').replace(/&ldquo;|&rdquo;/g, '"').replace(/\s+/g, ' ') : '';

test('privacy page: one web pass section, new effective date, app part unchanged', () => {
  assert.ok(m, 'section#web-pass exists');
  assert.equal(page.match(/id="web-pass"/g).length, 1);
  assert.match(page, /<p class="date">Effective December 13, 2026<\/p>/);
  assert.match(page, /B4UFish app collects no personal data/);
  assert.match(page, /When-In-Use location/);
  assert.ok(page.includes('mailto:timjones+b4ufish@mail.grokbot.com'));
});

test('privacy page web pass section: screen name, device id, Stripe, Resend and deletion', () => {
  assert.match(text, /email address/i);
  assert.match(text, /keyed hash/i);
  assert.match(text, /random device id/i);
  assert.match(text, /at most 2/);
  assert.match(text, /screen name/i);
  assert.match(text, /Friendly messages/);
  assert.match(text, /Stripe Checkout/);
  assert.match(text, /shown only to you/);
  assert.match(text, /processed by Stripe/);
  assert.match(text, /never reach us/);
  assert.match(text, /Resend/);
  assert.match(text, /Delete my data/);
  assert.match(m[1], /href="https:\/\/b4u\.fish\/paid\/pass\.html"/);
  assert.doesNotMatch(text, /Tim Jones|support@b4u\.fish/);
});

test('privacy draft says the same things', () => {
  const draft = read('docs/drafts/privacy-draft.md');
  for (const re of [/keyed hash/, /random device id/i, /screen name/, /Friendly messages/, /name you typed at checkout/,
    /shown only to you/, /never reach us/, /\*\*Resend\*\*/, /Delete my data/, /Effective December 13, 2026/]) assert.match(draft, re);
});
