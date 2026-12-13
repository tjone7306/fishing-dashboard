import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.__B4U_GATE_NO_AUTORUN = true;
const { applyGate, ctaTarget, passBar } = await import('../js/gate.js');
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

test('device-aware CTA (iPad reporting as Mac goes to the app)', () => {
  assert.equal(ctaTarget(iphone), 'app');
  assert.equal(ctaTarget({ userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 5 }), 'app');
  assert.equal(ctaTarget(android), 'web-pass');
  assert.equal(ctaTarget({ userAgent: 'Mozilla/5.0 (Macintosh)', maxTouchPoints: 0 }), 'web-pass');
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
