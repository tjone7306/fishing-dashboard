import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.__B4U_GATE_NO_AUTORUN = true;
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const { applyGate, ctaTarget, passBar, placeholderBox, heroOffer, offerFor, lockedLinkFor } = await import('../js/gate.js');
const { passState, readPayload } = await import('../js/pass.js');

// Tiny fake DOM: enough for applyGate.
function el(tag) {
  return { tag, children: [], style: {}, attrs: {}, textContent: '', replaced: null,
    setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; },
    append(...c) { this.children.push(...c); }, replaceWith(n) { this.replaced = n; } };
}
function fakeDoc(freeEls = []) {
  const body = el('body');
  return { body, createElement: el, getElementById: () => null,
    querySelectorAll: (sel) => (sel === '.hx-gauge' ? freeEls : []) };
}
const tok = (p) => 'v1.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };
const android = { userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' };

const ipadMac = { userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 5 };
const STORE = 'https://apps.apple.com/us/app/b4ufish/id1234567890'; // test value only

test('APP_STORE_URL ships empty: every device, iPhone included, gets the web pass trial', async () => {
  const { PAID_CONFIG } = await import('../js/paid-config.js');
  assert.equal(PAID_CONFIG.APP_STORE_URL, '');
  for (const nav of [iphone, ipadMac, android, { userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 0 }]) {
    assert.equal(ctaTarget(nav), 'web-pass', nav.userAgent);
    assert.equal(ctaTarget(nav, PAID_CONFIG), 'web-pass', nav.userAgent);
  }
  const box = placeholderBox({ createElement: el }, { title: 'T', text: 'x' }, ctaTarget(iphone));
  const a = box.children[2];
  assert.equal(a.href, '/paid/pass.html');
  assert.equal(a.textContent, `Try free for ${PAID_CONFIG.TRIAL_DAYS} days, then ${PAID_CONFIG.PRICE_TEXT}`);
});

test('iPhone CTA: web pass when APP_STORE_URL is empty, the app only once it is set', () => {
  const doc = { createElement: el };
  const empty = { APP_STORE_URL: '' };
  assert.equal(ctaTarget(iphone, empty), 'web-pass');
  assert.equal(ctaTarget(iphone, {}), 'web-pass');
  assert.equal(ctaTarget(iphone, { APP_STORE_URL: 'not a url' }), 'web-pass');
  const r = applyGate(fakeDoc(), iphone, { PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: false, APP_STORE_URL: '' }, null);
  assert.equal(r.cta, 'web-pass');
  const set = { APP_STORE_URL: STORE };
  assert.equal(ctaTarget(iphone, set), 'app');
  assert.equal(ctaTarget(ipadMac, set), 'app');
  assert.equal(ctaTarget(android, set), 'web-pass');
  const app = placeholderBox(doc, { title: 'T', text: 'x' }, ctaTarget(iphone, set), set).children[2];
  assert.equal(app.href, STORE);
  assert.equal(app.textContent, 'Get it in the B4UFish app');
  // 'app' with no URL configured never produces a dead link.
  assert.equal(placeholderBox(doc, { title: 'T', text: 'x' }, 'app', empty).children[2].href, '/paid/pass.html');
});

test('no id0000000000 placeholder App Store link anywhere in the repo', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const self = 'paid/test/gate.test.mjs'; // this test names the string to assert its absence
  const bad = files.filter((f) => f !== self && !/node_modules\//.test(f) && !/\.(png|jpe?g|gif|webp|ico|glb|bin|gz|zip|pdf|woff2?)$/i.test(f)
    && existsSync(path.join(root, f)) && readFileSync(path.join(root, f), 'latin1').includes('id' + '0000000000'));
  assert.deepEqual(bad, []);
});

test('flag off is inert: nothing added, nothing replaced (shipped on since Dec 13 2026)', async () => {
  const { PAID_CONFIG } = await import('../js/paid-config.js');
  assert.equal(PAID_CONFIG.PAID_UI_ON_FREE_PAGES, true);
  assert.equal(PAID_CONFIG.PAYWALL_HIDES_FREE_FEATURES, false);
  const OFF = { ...PAID_CONFIG, PAID_UI_ON_FREE_PAGES: false };
  const gauge = el('div');
  const d = fakeDoc([gauge]);
  for (const t of [null, tok({ sub: 'a', st: 'trial', exp: Math.floor(Date.now() / 1000) + 3600 })]) {
    const r = applyGate(d, android, OFF, t);
    assert.equal(r.inert, true);
    assert.equal(r.added, 0);
  }
  assert.equal(d.body.children.length, 0);
  assert.equal(gauge.replaced, null);
});

test('UI on: free user gets placeholder previews, free features untouched while the paywall flag is false', () => {
  const gauge = el('div');
  const d = fakeDoc([gauge]);
  const r = applyGate(d, android, { PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: false, TRIAL_DAYS: 7, PRICE_TEXT: '$1.99/year' }, null);
  assert.equal(r.entitled, false);
  assert.equal(r.added, 3);
  assert.equal(gauge.replaced, null);
  const html = JSON.stringify(d.body);
  assert.ok(!/bite_score|\d+\s*ft/.test(html), 'no real values in placeholders');
});

test('flag on: free features replaced (not blurred) for free users only', () => {
  const gauge = el('div');
  const r = applyGate(fakeDoc([gauge]), android, { PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: true, TRIAL_DAYS: 7, PRICE_TEXT: '$1.99/year' }, null);
  assert.equal(r.added, 4);
  assert.ok(gauge.replaced);
  const g2 = el('div');
  const t = tok({ sub: 'a', st: 'trial', exp: Math.floor(Date.now() / 1000) + 3600 });
  const d2 = fakeDoc([g2]);
  const r2 = applyGate(d2, android, { PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: true }, t);
  assert.equal(r2.entitled, true);
  assert.equal(r2.added, 1); // only the success bar
  assert.equal(d2.body.children[0].className, 'b4u-pass-bar');
  assert.equal(g2.replaced, null);
});

test('success / restore bar', () => {
  const now = Math.floor(Date.now() / 1000);
  const bar = (p) => passBar({ createElement: el }, passState(p ? tok(p) : null));
  assert.equal(bar(null), null);
  const trial = bar({ st: 'trial', exp: now + 2 * 86400 - 60 });
  assert.match(trial.children[0].textContent, /trial: 2 days left/);
  assert.deepEqual(trial.children.slice(1).map((a) => a.href), ['/paid/bite.html', '/paid/3d.html']);
  assert.match(bar({ st: 'paid', exp: now + 86400 }).children[0].textContent, /Web pass active/);
  const ended = bar({ st: 'trial', exp: now - 10 });
  assert.match(ended.children[0].textContent, /trial has ended/);
  assert.equal(ended.children[1].href, '/paid/pass.html');
});

test('passState reads trial countdown from the token payload', () => {
  const now = 1_800_000_000_000;
  const t = tok({ sub: 'a', st: 'trial', exp: now / 1000 + 2.5 * 86400 });
  assert.equal(readPayload(t).st, 'trial');
  const s = passState(t, now);
  assert.equal(s.state, 'trial'); assert.equal(s.daysLeft, 3);
  assert.equal(passState(t, now + 3 * 864e5).state, 'expired');
  assert.equal(passState('garbage').state, 'none');
  assert.equal(passState(tok({ st: 'paid', exp: now / 1000 + 10 }), now).state, 'paid');
});

// Top offer line (gate.js 2b). Fake hero: #hero .hx-copy > .hx-hl, enough for heroOffer().
function heroDoc() {
  const body = el('body');
  const hl = el('div'); hl.className = 'hx-hl';
  const copy = el('div');
  copy.children.push(hl);
  hl.after = (n) => { copy.children.splice(copy.children.indexOf(hl) + 1, 0, n); n.parent = copy; };
  copy.querySelector = (sel) => (sel === '.hx-hl' ? hl : sel === '.b4u-offer' ? copy.children.find((c) => c.className === 'b4u-offer') || null : null);
  return { body, copy, createElement: el, getElementById: () => null, querySelectorAll: () => [],
    querySelector: (sel) => (sel === '#hero .hx-copy' ? copy : null) };
}
const offers = (d) => d.copy.children.filter((c) => c.className === 'b4u-offer');
const ON = { PAID_UI_ON_FREE_PAGES: true, PAYWALL_HIDES_FREE_FEATURES: false, TRIAL_DAYS: 7, PRICE_TEXT: '$1.99/year' };

test('top offer line: shown under the headline for no-pass visitors (iPhone and desktop), links to the pass page', () => {
  for (const nav of [iphone, android]) {
    const d = heroDoc();
    const r = applyGate(d, nav, ON, null, null);
    const o = offers(d);
    assert.equal(o.length, 1);
    assert.equal(d.copy.children.indexOf(o[0]), 1, 'right after .hx-hl');
    assert.equal(o[0].href, '/paid/pass.html');
    assert.equal(o[0].textContent, 'Web pass: 3D lake views + bite scores for 15 lakes. Free 7 days, no card\u00a0\u2192');
    assert.match(o[0].style.cssText, /#ffc56b/);
    assert.match(o[0].style.cssText, /rgba\(19,32,46/);
    assert.ok(!/animation|transition|position:\s*fixed/.test(o[0].style.cssText), 'no animation, not a pop-up');
    assert.equal(r.added, 4); // offer + 3 locked previews
  }
});

test('top offer line: never for active trial or paid, ended paid, Worker free token or bumped device; not added twice', () => {
  const now = Math.floor(Date.now() / 1000);
  for (const p of [{ st: 'trial', exp: now + 3 * 86400 }, { st: 'paid', exp: now + 300 * 86400 }, { st: 'paid', exp: now - 60 }, { st: 'free', exp: now + 86400 }]) {
    const d = heroDoc();
    applyGate(d, iphone, ON, tok({ sub: 'a', ...p }), null);
    assert.equal(offers(d).length, 0, p.st);
  }
  assert.equal(offerFor({ state: 'none', signedOut: 'device_removed' }, ON), null, 'bumped device: no line');
  assert.equal(heroOffer(heroDoc(), ON, { state: 'none', signedOut: 'device_removed' }), null);
  const d = heroDoc();
  applyGate(d, android, ON, null, null);
  applyGate(d, android, ON, null, null);
  assert.equal(offers(d).length, 1);
  assert.equal(heroOffer({ createElement: el }), null, 'no hero on the page: nothing added');
});

test('top offer line: inert when PAID_UI_ON_FREE_PAGES is false', () => {
  for (const nav of [iphone, android]) {
    const d = heroDoc();
    const r = applyGate(d, nav, { ...ON, PAID_UI_ON_FREE_PAGES: false }, null, null);
    assert.equal(r.inert, true);
    assert.equal(offers(d).length, 0);
    assert.equal(d.copy.children.length, 1);
  }
});

const TRIAL_WORDS = /try free|free trial|free \d+ days|no card/i;
const boxLinks = (d) => d.body.children.filter((c) => c.className === 'b4u-locked').map((b) => b.children[2]);
const allText = (d) => [...d.copy.children, ...d.body.children].map(function t(n) { return (n.textContent || '') + ' ' + (n.children || []).map(t).join(' '); }).join(' ');

test('ended trial: "Your trial ended. Keep it for <price>" top line to #buy, and no trial offer anywhere', () => {
  const now = Math.floor(Date.now() / 1000);
  for (const nav of [iphone, android]) {
    const d = heroDoc();
    const r = applyGate(d, nav, ON, tok({ sub: 'a', st: 'trial', exp: now - 60 }), null);
    const o = offers(d);
    assert.equal(o.length, 1);
    assert.equal(d.copy.children.indexOf(o[0]), 1, 'right after .hx-hl');
    assert.equal(o[0].textContent, 'Your trial ended. Keep it for $1.99/year →');
    assert.equal(o[0].href, '/paid/pass.html#buy');
    const links = boxLinks(d);
    assert.equal(links.length, 3);
    for (const a of links) { assert.equal(a.textContent, 'Keep it for $1.99/year'); assert.equal(a.href, '/paid/pass.html#buy'); }
    assert.ok(!TRIAL_WORDS.test(allText(d)), 'no trial offer to a used trial');
    assert.equal(r.added, 5); // pass bar + top line + 3 boxes
  }
  // The price comes from PAID_CONFIG.PRICE_TEXT.
  assert.equal(offerFor({ state: 'expired', kind: 'trial' }, { ...ON, PRICE_TEXT: '$2.49/year' }).text, 'Your trial ended. Keep it for $2.49/year →');
});

test('ended paid pass (or a Worker free token): renew bar kept, boxes say "Renew or restore", never a trial offer', () => {
  const now = Math.floor(Date.now() / 1000);
  for (const p of [{ st: 'paid', exp: now - 60 }, { st: 'free', exp: now + 86400 }]) {
    const d = heroDoc();
    applyGate(d, android, ON, tok({ sub: 'a', ...p }), null);
    assert.equal(offers(d).length, 0, p.st);
    const bar = d.body.children.find((c) => c.className === 'b4u-pass-bar');
    assert.equal(bar.children.at(-1).textContent, 'Renew or restore');
    for (const a of boxLinks(d)) { assert.equal(a.textContent, 'Renew or restore'); assert.equal(a.href, '/paid/pass.html'); }
    assert.ok(!TRIAL_WORDS.test(allText(d)), p.st);
  }
  assert.deepEqual(lockedLinkFor({ state: 'expired', kind: 'paid' }, ON), { href: '/paid/pass.html', text: 'Renew or restore' });
  assert.equal(lockedLinkFor({ state: 'none' }, ON), null);
  assert.equal(lockedLinkFor({ state: 'trial' }, ON), null);
});

test('ended trial with an App Store URL set: the app link stays (it is not a trial offer)', () => {
  const now = Math.floor(Date.now() / 1000);
  const d = heroDoc();
  applyGate(d, iphone, { ...ON, APP_STORE_URL: STORE }, tok({ sub: 'a', st: 'trial', exp: now - 60 }), null);
  for (const a of boxLinks(d)) { assert.equal(a.href, STORE); assert.equal(a.textContent, 'Get it in the B4UFish app'); }
});
