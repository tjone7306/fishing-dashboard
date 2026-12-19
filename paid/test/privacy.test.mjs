// The live privacy page (privacy/index.html) reflects that B4UFish and b4u.fish are free (Dec 18 2026):
// no web pass, free trial, or subscription copy; accurate data-collection, contact, and deletion info.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const page = read('privacy/index.html');
const text = page.replace(/<[^>]+>/g, ' ').replace(/&rsquo;/g, '’').replace(/&ldquo;|&rdquo;/g, '"').replace(/\s+/g, ' ');

test('privacy page: reflects free model, keeps app privacy, contact and deletion info', () => {
  assert.match(page, /<p class="date">Effective December 18, 2026<\/p>/);
  assert.match(page, /B4UFish app collects no personal data/);
  assert.match(page, /When-In-Use location/);
  assert.ok(page.includes('mailto:timjones+b4ufish@mail.grokbot.com'));
  assert.match(text, /deletion/i);
  assert.doesNotMatch(text, /Tim Jones|support@b4u\.fish/);
});

test('privacy page: no web pass, trial, Stripe or subscription copy (Dec 18 2026)', () => {
  assert.doesNotMatch(page, /id="web-pass"/);
  assert.doesNotMatch(page, /\/paid\/pass\.html/);
  assert.doesNotMatch(text, /web pass|free trial|Stripe|subscription/i);
});

test('privacy draft says the same things', () => {
  const draft = read('docs/drafts/privacy-draft.md');
  for (const re of [/keyed hash/, /random device id/i, /screen name/, /Friendly messages/, /name you typed at checkout/,
    /shown only to you/, /never reach us/, /\*\*Resend\*\*/, /Delete my data/, /Effective December 13, 2026/]) assert.match(draft, re);
});
