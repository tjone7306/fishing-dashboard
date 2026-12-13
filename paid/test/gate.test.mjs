import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.__B4U_GATE_NO_AUTORUN = true;
const { applyGate, ctaTarget } = await import('../js/gate.js');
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

test('free user gets placeholder previews, free features untouched by default', () => {
  const gauge = el('div');
  const d = fakeDoc([gauge]);
  const r = applyGate(d, android, { PAYWALL_HIDES_FREE_FEATURES: false, TRIAL_DAYS: 7, PRICE_TEXT: '$2/year' }, null);
  assert.equal(r.entitled, false);
  assert.equal(r.added, 3);
  assert.equal(gauge.replaced, null);
  const html = JSON.stringify(d.body);
  assert.ok(!/bite_score|\d+\s*ft/.test(html), 'no real values in placeholders');
});

test('flag on: free features replaced (not blurred) for free users only', () => {
  const gauge = el('div');
  const r = applyGate(fakeDoc([gauge]), android, { PAYWALL_HIDES_FREE_FEATURES: true, TRIAL_DAYS: 7, PRICE_TEXT: '$2/year' }, null);
  assert.equal(r.added, 4);
  assert.ok(gauge.replaced);
  const g2 = el('div');
  const t = tok({ sub: 'a', st: 'trial', exp: Math.floor(Date.now() / 1000) + 3600 });
  const r2 = applyGate(fakeDoc([g2]), android, { PAYWALL_HIDES_FREE_FEATURES: true }, t);
  assert.equal(r2.entitled, true);
  assert.equal(r2.added, 0);
  assert.equal(g2.replaced, null);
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
