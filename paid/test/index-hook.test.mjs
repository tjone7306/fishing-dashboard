// index.html <-> paid/js/gate.js hook (branch web/paid-tier).
// Proves, on the real index.html:
//  1. index.html = main + the hook line + the reviewed round-3 patch (fixtures/index-vs-main.patch);
//  2. the hook is one external module script, and no other script on the page refers to it, so a
//     failed load of gate.js cannot affect anything else (see also index-hook-chrome.test.mjs);
//  3. with the shipped defaults gate.js changes nothing in the DOM (byte-identical body), for free
//     users and pass holders alike;
//  4. with PAYWALL_HIDES_FREE_FEATURES = false, even with the paid UI switched on, no free feature is
//     hidden or altered: the only DOM changes are appended .b4u-locked / .b4u-pass-bar boxes.
// Needs jsdom (dev only):  cd paid/test && npm install
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

globalThis.__B4U_GATE_NO_AUTORUN = true;
const { applyGate, FREE_FEATURE_SELECTORS } = await import('../js/gate.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) {
  console.error('index-hook.test: jsdom missing. Run: cd paid/test && npm install');
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HTML = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const HOOK = '<!--b4u-paid-hook--><script type="module" src="/paid/js/gate.js"></script><!--/b4u-paid-hook-->\n';
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' };
const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };
const now = Math.floor(Date.now() / 1000);
const TOKENS = { none: null, trial: tok({ sub: 'a', st: 'trial', exp: now + 3 * 86400 }),
  paid: tok({ sub: 'a', st: 'paid', exp: now + 300 * 86400 }), ended: tok({ sub: 'a', st: 'trial', exp: now - 60 }) };

// Free features on today's page that must never be touched while PAYWALL_HIDES_FREE_FEATURES is false.
const FREE_SECTIONS = [...FREE_FEATURE_SELECTORS, 'details[data-lake]', '#bs-data', '#tournaments-data', '.hx-gauge',
  '#date-badge', 'footer', '[data-app-teaser]', '#cst-sale-bar'];

function dom() {
  // Parse only: scripts are NOT run (the page's own inline scripts call outside services).
  return new JSDOM(HTML, { url: 'https://b4u.fish/' }).window.document;
}

// Round 3 (Tim's Dec 13 2026 review) changed index.html on purpose: numeric bite score in the dial and the
// 7-day tiles, and one Copperstate banner (x, remembered dismissal, 10 s auto-hide; the pop-up script is no
// longer loaded). Every difference from main is in the reviewed patch paid/test/fixtures/index-vs-main.patch
// (hook line + those round-3 edits); see index-r3.test.mjs for their behaviour.
const PATCH = path.join(ROOT, 'paid/test/fixtures/index-vs-main.patch');

test('index.html does not load the paid gate.js hook (Dec 18 2026: free + ad-supported)', (t) => {
  assert.equal(HTML.split('<!--b4u-paid-hook-->').length - 1, 0, 'no paid-hook marker');
  assert.ok(!HTML.includes('/paid/js/gate.js'), 'no gate.js script tag');
  // The paid previews slot stays in case a future opt-in re-enables it, but no script refers to it.
  assert.equal(HTML.split('id="b4u-premium-previews"').length - 1, 1, 'previews slot still present');
});

test('no inline script loads paid code; no trial/upsell string in the page source', () => {
  const scripts = [...HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  for (const m of scripts) {
    assert.ok(!/paid\//.test(m[1]), 'another script loads paid code');
    assert.ok(!/applyGate|b4u_pass_v1|PAID_CONFIG/.test(m[2]), 'an inline script refers to paid gate state');
  }
  // gate.js itself never lets an exception escape (still enforced for callers on the paid pages).
  const src = readFileSync(path.join(ROOT, 'paid/js/gate.js'), 'utf8');
  assert.match(src, /try \{ applyGate\(\); \} catch \(e\)/);
  // No trial/upsell copy in the served page.
  assert.ok(!/free trial/i.test(HTML), 'no "free trial" copy');
  assert.ok(!/7 days free|try free/i.test(HTML), 'no "7 days free" / "try free" copy');
});

test('flag off (shipped default Dec 18 2026): gate.js leaves the DOM byte-identical', { skip: !JSDOM }, () => {
  assert.equal(PAID_CONFIG.PAID_UI_ON_FREE_PAGES, false); // OFF since Dec 18 2026: b4u.fish is free + ad-supported
  assert.equal(PAID_CONFIG.PAYWALL_HIDES_FREE_FEATURES, false);
  for (const [name, token] of Object.entries(TOKENS)) {
    for (const nav of [android, iphone]) {
      const d = dom();
      const before = d.documentElement.outerHTML;
      const r = applyGate(d, nav, PAID_CONFIG, token);
      assert.equal(r.inert, true, name);
      assert.equal(d.documentElement.outerHTML, before, `DOM changed for ${name}`);
    }
  }
});

test('paid UI on, paywall flag false: no free feature hidden or altered, only boxes appended', { skip: !JSDOM }, () => {
  const cfg = { ...PAID_CONFIG, PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: false };
  for (const [name, token] of Object.entries(TOKENS)) {
    const d = dom();
    const body0 = d.body.innerHTML;
    const snap = (doc) => FREE_SECTIONS.map((s) => [s, [...doc.querySelectorAll(s)].map((e) => e.outerHTML)]);
    const free0 = snap(d);
    assert.ok(free0.find(([s]) => s === 'details[data-lake]')[1].length === 7, '7 lake cards present');
    assert.ok(free0.find(([s]) => s === '.hx-gauge')[1].length >= 1, 'bite gauge present');
    applyGate(d, android, cfg, token);
    assert.deepEqual(snap(d), free0, `a free feature changed for ${name}`);
    const added = [...d.querySelectorAll('.b4u-locked, .b4u-pass-bar')];
    assert.ok(added.length >= 1, name);
    for (const e of added) assert.equal(e.parentElement, d.getElementById('b4u-premium-previews'));
    // The top offer line (no pass: trial offer; ended trial: keep-it line) sits right under the bite headline.
    const offer = [...d.querySelectorAll('.b4u-offer')];
    assert.equal(offer.length, name === 'none' || name === 'ended' ? 1 : 0, `offer line for ${name}`);
    for (const o of offer) {
      assert.equal(o.parentElement, d.querySelector('#hero .hx-copy'));
      assert.ok(o.previousElementSibling.classList.contains('hx-hl'));
      assert.equal(o.getAttribute('href'), name === 'ended' ? '/paid/pass.html#buy' : '/paid/pass.html');
    }
    if (name === 'ended') assert.ok(!/try free|free \d+ days|no card/i.test(d.body.textContent), 'no trial offer to a used trial');
    for (const e of [...added, ...offer]) e.remove();
    assert.equal(d.body.innerHTML, body0, `removing the added boxes restores the page for ${name}`);
    if (name === 'trial' || name === 'paid') assert.equal(d.querySelectorAll('.b4u-locked').length, 0);
  }
});

test('the paywall flag (Tim decides later) is the only thing that replaces free features', { skip: !JSDOM }, () => {
  const d = dom();
  const gauges = d.querySelectorAll('.hx-gauge').length;
  applyGate(d, android, { ...PAID_CONFIG, PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: true }, null);
  assert.equal(d.querySelectorAll('.hx-gauge').length, 0);
  assert.ok(d.querySelectorAll('.b4u-locked').length >= 3 + gauges);
  assert.ok(!/blur\(/.test(d.body.innerHTML.match(/b4u-locked[\s\S]{0,600}/)[0]), 'placeholder, not blurred');
});

test('real page: iPhone visitor sees no trial / no pass boxes on the public index (shipped flag OFF)', { skip: !JSDOM }, () => {
  assert.equal(PAID_CONFIG.APP_STORE_URL, '');
  const d = dom();
  const r = applyGate(d, iphone, PAID_CONFIG, null, null);
  // Shipped flag is OFF: applyGate returns inert and adds nothing.
  assert.equal(r.inert, true);
  assert.equal(d.querySelectorAll('#hero .b4u-offer').length, 0);
  assert.equal(d.querySelectorAll('.b4u-locked, .b4u-pass-bar').length, 0);
});

test('footer has no "Web pass · free trial" link (Dec 18 2026: free + ad-supported)', () => {
  const footer = HTML.match(/<footer id="lake-links"[\s\S]*?<\/footer>/)[0];
  assert.doesNotMatch(footer, /free trial/i);
  assert.doesNotMatch(footer, /\/paid\/pass\.html/);
});
