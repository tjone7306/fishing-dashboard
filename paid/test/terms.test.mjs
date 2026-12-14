// paid/terms.html: DRAFT Terms of Sale (from docs/drafts/terms-draft.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const T = readFileSync(path.join(ROOT, 'paid/terms.html'), 'utf8');
const DRAFT = readFileSync(path.join(ROOT, 'docs/drafts/terms-draft.md'), 'utf8');

function htmlFiles(dir, out = []) {
  for (const n of readdirSync(dir)) {
    if (['.git', 'node_modules', '_site', 'worker', 'tools', 'docs'].includes(n)) continue;
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) htmlFiles(p, out);
    else if (n.endsWith('.html')) out.push(p);
  }
  return out;
}

test('approved: no DRAFT banner or title (Dec 13 2026), still noindex', () => {
  assert.ok(!/DRAFT/.test(T));
  assert.ok(!T.includes('draft-banner'));
  assert.match(T, /<meta name="robots" content="noindex[^"]*">/);
  assert.match(T, /<title>Terms of Sale /);
});

test('carries every section of the draft, including renewal and refund terms', () => {
  const heads = [...DRAFT.matchAll(/\*\*(\d)\. ([^*]+?)\.\*\*/g)].map((m) => `${m[1]}. ${m[2]}`);
  assert.equal(heads.length, 9);
  for (const h of heads) assert.ok(T.includes(`<h2>${h}</h2>`), h);
  assert.match(T, /renews automatically every year/);
  assert.match(T, /A refunded pass ends right away/);
});

test('refunds: on request by email to the support address (self-serve refund pulled Dec 13 2026)', () => {
  const sec = /<p id="refunds">([\s\S]*?)<\/p>/.exec(T)[1].replace(/\s+/g, ' ');
  assert.match(sec, /Refunds are available on request/);
  assert.ok(!/Request a refund/.test(sec));
  assert.ok(!/pass page:/.test(sec));
  assert.match(sec, /cancel the renewal/);
  assert.match(sec, /mailto:timjones\+b4ufish@mail\.grokbot\.com/);
  assert.ok(!/Request a refund/.test(DRAFT));
});

test('not linked from any live page; only the pass page links to it', () => {
  const linkers = htmlFiles(ROOT).filter((f) => /terms\.html/.test(readFileSync(f, 'utf8')) && !f.endsWith('paid/terms.html'));
  assert.deepEqual(linkers.map((f) => path.relative(ROOT, f)), ['paid/pass.html']);
  assert.ok(!readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8').includes('terms'));
});

test('terms mention the 2-device limit', () => {
  assert.match(T, /id="device-limit"[^>]*>One pass is for one person: it works on up to 2 devices at a time/);
});
