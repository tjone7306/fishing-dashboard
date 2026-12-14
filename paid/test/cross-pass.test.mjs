// Cross-platform pass, pass page side (paid/js/cross-pass.js, docs/CROSS-PLATFORM-PASS.md). Runs without jsdom:
// a tiny fake DOM below covers what the module touches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const X = await import('../js/cross-pass.js');
const { PAID_CONFIG } = await import('../js/paid-config.js');

// ---------- fake DOM ----------
class Node {
  constructor(doc, tag, text) {
    this.ownerDocument = doc; this.tagName = tag; this.nodeType = tag ? 1 : 3; this._text = text || '';
    this.childNodes = []; this.parentNode = null; this.attrs = {}; this.hidden = false; this.listeners = {};
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() { const s = this.parentNode && this.parentNode.childNodes; return s ? s[s.indexOf(this) + 1] || null : null; }
  get id() { return this.attrs.id; }
  get textContent() { return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { if (this.nodeType === 3) this._text = String(v); else { this.childNodes = []; if (v !== '') this.appendChild(this.ownerDocument.createTextNode(String(v))); } }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  appendChild(c) { return this.insertBefore(c, null); }
  insertBefore(c, ref) {
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
    c.parentNode = this; return c;
  }
  removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn(); }
  all() { return [this, ...this.childNodes.flatMap((c) => (c.nodeType === 1 ? c.all() : []))]; }
}
class Doc {
  constructor() { this.body = new Node(this, 'body'); this.created = 0; }
  createElement(t) { this.created++; return new Node(this, t); }
  createTextNode(t) { return new Node(this, null, t); }
  getElementById(id) { return this.body.all().find((n) => n.id === id) || null; }
}
const TERMS_SENTENCE = 'On iPhone, the B4UFish app has its own App Store subscription; this web pass is separate.';
function page() {
  const doc = new Doc();
  const mk = (tag, id, parent = doc.body) => { const e = doc.createElement(tag); e.setAttribute('id', id); parent.appendChild(e); return e; };
  const status = mk('div', 'status-card');
  mk('div', 'status-text', status).textContent = 'Your web pass is active.';
  mk('div', 'profile-card');
  const terms = mk('div', 'terms');
  terms.appendChild(doc.createTextNode('Web pass: $1.99/year. '));
  terms.appendChild(doc.createTextNode('.\n    ' + TERMS_SENTENCE + '\n    '));
  terms.appendChild(doc.createElement('br'));
  doc.created = 0;
  return doc;
}
const H = (n) => n.toString(16).padStart(22, 'a');
const LIST = {
  max: 2, source: 'app',
  devices: [
    { handle: H(1), kind: 'app', label: 'iPhone app', last_sign_in: Date.UTC(2026, 11, 13), this_device: false },
    { handle: H(2), kind: 'web', label: 'Web browser', last_sign_in: Date.UTC(2026, 11, 12), this_device: true },
  ],
};
function fakeFetch(routes) {
  const seen = [];
  const f = async (p, opts = {}) => {
    seen.push({ p, opts });
    const [status, body] = typeof routes[p] === 'function' ? routes[p](opts) : routes[p] || [404, { error: 'not_found' }];
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  f.seen = seen;
  return f;
}
const ctxFor = (doc, fetchFn, over = {}) => ({
  doc, cfg: { CROSS_PLATFORM_PASS: true }, authedFetch: fetchFn, signedIn: true, paid: true,
  noteAuthFailure: () => { ctxFor.noted = (ctxFor.noted || 0) + 1; }, rerender: () => { ctxFor.rerendered = (ctxFor.rerendered || 0) + 1; },
  confirmFn: () => true, ...over,
});

// ---------- flag off ----------
test('flag ships false in paid-config.js', () => {
  assert.equal(PAID_CONFIG.CROSS_PLATFORM_PASS, false);
  assert.match(read('paid/js/paid-config.js'), /^\s*CROSS_PLATFORM_PASS: false,$/m);
});

test('flag off: mountCross makes no request and changes nothing on the page', async () => {
  for (const cfg of [PAID_CONFIG, {}, { CROSS_PLATFORM_PASS: 'true' }, { CROSS_PLATFORM_PASS: 1 }, null]) {
    const doc = page();
    const before = JSON.stringify(doc.body.all().map((n) => [n.id, n.textContent, n.hidden]));
    const f = fakeFetch({ '/devices': [200, LIST] });
    assert.equal(X.mountCross(ctxFor(doc, f, { cfg })), null);
    assert.equal(f.seen.length, 0);
    assert.equal(doc.created, 0);
    assert.equal(JSON.stringify(doc.body.all().map((n) => [n.id, n.textContent, n.hidden])), before);
  }
});

test('flag off: pass.html and terms.html keep today\'s wording (no cross markup in the HTML)', () => {
  const pass = read('paid/pass.html');
  assert.ok(pass.includes(TERMS_SENTENCE));
  assert.ok(!/cross-pass|cross-devices|cross-terms|CROSS_PLATFORM/.test(pass));
  const terms = read('paid/terms.html');
  assert.ok(terms.includes("doesn't unlock the app, and the app doesn't unlock the web pass"));
  assert.ok(!/cross-pass|cross-devices|cross-terms|CROSS_PLATFORM/.test(terms));
});

test('pass-page.js calls the hooks (mount + checkout refusal line), nothing else changed there', () => {
  const src = read('paid/js/pass-page.js');
  assert.match(src, /import \{ mountCross, checkoutRefusal \} from '\.\/cross-pass\.js';/);
  assert.match(src, /mountCross\(\{ doc: document, cfg: PAID_CONFIG,/);
  assert.equal((src.match(/mountCross/g) || []).length, 2);
  // buy(): one added line, before today's messages
  assert.match(src, /else if \(checkoutRefusal\(r\.status, r\.j\)\) msg\(checkoutRefusal\(r\.status, r\.j\)\);[^\n]*\n  else msg\(r\.status === 401 \? 'Sign in with your email first\.' : 'Could not open checkout; try again\.'\);/);
  assert.equal((src.match(/checkoutRefusal/g) || []).length, 3);
});

test('checkoutRefusal (DECISIONS 2): only the cross pass 409 source app gets the App Store message', () => {
  assert.equal(X.checkoutRefusal(409, { error: 'already_paid', source: 'app' }), "You already have B4UFish through the App Store, so you're all set.");
  assert.equal(X.CHECKOUT_REFUSED_APP, "You already have B4UFish through the App Store, so you're all set.");
  // today's answers (flag off never sends source app): the page keeps its own wording
  assert.equal(X.checkoutRefusal(409, { error: 'already_paid' }), null);
  assert.equal(X.checkoutRefusal(401, { error: 'signin' }), null);
  assert.equal(X.checkoutRefusal(409, null), null);
  assert.equal(X.checkoutRefusal(200, { url: 'https://checkout.stripe.com/x', source: 'app' }), null);
});

// ---------- pure helpers ----------
test('deviceRows: titles, this device not removable, junk handles dropped', () => {
  const rows = X.deviceRows({ devices: [...LIST.devices, { handle: '<script>', kind: 'app' }, null, { handle: H(3), kind: 'evil', this_device: false }] });
  assert.deepEqual(rows.map((r) => [r.title, r.removable, r.kind]), [
    ['iPhone app', true, 'app'], ['Web browser (this device)', false, 'web'], ['Web browser', true, 'web'],
  ]);
  assert.match(rows[0].detail, /^Signed in /);
  assert.deepEqual(X.deviceRows(null), []);
  assert.deepEqual(X.deviceRows({ devices: 'x' }), []);
});

test('statusFor: App Store wording for app / both, page line kept for web / none', () => {
  assert.match(X.statusFor('app'), /App Store subscription/);
  assert.match(X.statusFor('both'), /App Store/);
  assert.equal(X.statusFor('web'), null);
  assert.equal(X.statusFor('none'), null);
  assert.equal(X.statusFor(undefined), null);
});

// ---------- flag on ----------
test('flag on: "Your devices" card after the status card lists the app install and the browser', async () => {
  const doc = page();
  const f = fakeFetch({ '/devices': [200, LIST] });
  const data = await X.mountCross(ctxFor(doc, f));
  assert.equal(data.source, 'app');
  const card = doc.getElementById('cross-devices-card');
  assert.ok(card && !card.hidden);
  assert.equal(doc.getElementById('status-card').nextSibling, card);
  const items = doc.getElementById('cross-devices-list').childNodes;
  assert.equal(items.length, 2);
  assert.match(items[0].textContent, /^iPhone app · Signed in .* Sign out$/);
  assert.match(items[1].textContent, /^Web browser \(this device\) · Signed in /);
  assert.ok(!items[1].textContent.includes('Sign out'));
  assert.match(card.textContent, /up to 2 devices at a time, web browsers and the B4UFish iPhone app/);
  assert.equal(doc.getElementById('status-text').textContent, X.STATUS_BY_SOURCE.app);
  // terms line: the one-account wording replaces the "separate" sentence only
  const terms = doc.getElementById('terms');
  assert.ok(!terms.textContent.includes('this web pass is separate'));
  assert.ok(terms.textContent.includes(X.ONE_ACCOUNT_LINE));
  assert.ok(terms.textContent.startsWith('Web pass: $1.99/year. '));
  assert.equal(f.seen[0].p, '/devices');
  // rendering again does not duplicate the card or the terms line
  await X.mountCross(ctxFor(doc, f));
  assert.equal(doc.body.all().filter((n) => n.id === 'cross-devices-card').length, 1);
  assert.equal(doc.body.all().filter((n) => n.id === 'cross-terms-line').length, 1);
});

test('flag on, web pass (not App Store): status line untouched; trial: never rewritten', async () => {
  const doc = page();
  await X.mountCross(ctxFor(doc, fakeFetch({ '/devices': [200, { ...LIST, source: 'web' }] })));
  assert.equal(doc.getElementById('status-text').textContent, 'Your web pass is active.');
  const doc2 = page();
  await X.mountCross(ctxFor(doc2, fakeFetch({ '/devices': [200, LIST] }), { paid: false }));
  assert.equal(doc2.getElementById('status-text').textContent, 'Your web pass is active.');
});

test('flag on, signed out: card hidden, no request', async () => {
  const doc = page();
  const f = fakeFetch({ '/devices': [200, LIST] });
  await X.mountCross(ctxFor(doc, f, { signedIn: false }));
  assert.equal(doc.getElementById('cross-devices-card').hidden, true);
  assert.equal(f.seen.length, 0);
});

test('remove the iPhone app: confirm, POST /devices/remove {handle}, list re-rendered, message', async () => {
  const doc = page();
  let asked = '';
  const f = fakeFetch({
    '/devices': [200, LIST],
    '/devices/remove': (o) => [200, { ok: true, max: 2, devices: [LIST.devices[1]], source: 'none', _sent: JSON.parse(o.body) }],
  });
  await X.mountCross(ctxFor(doc, f, { confirmFn: (q) => { asked = q; return true; } }));
  doc.getElementById('cross-devices-list').childNodes[0].all().find((n) => n.tagName === 'button').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(asked, /Sign out the iPhone app\?/);
  const post = f.seen.find((s) => s.p === '/devices/remove');
  assert.equal(post.opts.method, 'POST');
  assert.deepEqual(JSON.parse(post.opts.body), { handle: H(1) });
  assert.equal(doc.getElementById('cross-devices-list').childNodes.length, 1);
  assert.equal(doc.getElementById('cross-devices-msg').textContent, 'The iPhone app was signed out.');
});

test('remove cancelled at the confirm: no request', async () => {
  const doc = page();
  const f = fakeFetch({ '/devices': [200, LIST] });
  await X.mountCross(ctxFor(doc, f, { confirmFn: () => false }));
  doc.getElementById('cross-devices-list').childNodes[0].all().find((n) => n.tagName === 'button').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(f.seen.filter((s) => s.p === '/devices/remove').length, 0);
});

test('remove errors: unknown_device reloads the list and says so; this_device explains', async () => {
  for (const [err, text] of [['unknown_device', X.REMOVE_ERRORS.unknown_device], ['this_device', X.REMOVE_ERRORS.this_device], ['server', 'Could not sign out that device; try again.']]) {
    const doc = page();
    const f = fakeFetch({ '/devices': [200, LIST], '/devices/remove': [err === 'unknown_device' ? 404 : 400, { error: err }] });
    await X.mountCross(ctxFor(doc, f));
    doc.getElementById('cross-devices-list').childNodes[0].all().find((n) => n.tagName === 'button').click();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(doc.getElementById('cross-devices-msg').textContent, text, err);
    assert.equal(f.seen.filter((s) => s.p === '/devices').length, err === 'unknown_device' ? 2 : 1, err);
  }
});

test('401 (this browser was removed elsewhere): noteAuthFailure + re-render, no card content', async () => {
  const doc = page();
  ctxFor.noted = 0; ctxFor.rerendered = 0;
  const r = await X.mountCross(ctxFor(doc, fakeFetch({ '/devices': [401, { error: 'device_removed' }] })));
  assert.equal(r, null);
  assert.equal(ctxFor.noted, 1);
  assert.equal(ctxFor.rerendered, 1);
  assert.equal(doc.getElementById('cross-devices-list'), null);
});

test('older Worker (404) or network error: card hidden, page otherwise unchanged', async () => {
  const doc = page();
  await X.mountCross(ctxFor(doc, fakeFetch({})));
  assert.equal(doc.getElementById('cross-devices-card').hidden, true);
  assert.equal(doc.getElementById('status-text').textContent, 'Your web pass is active.');
  const doc2 = page();
  await X.mountCross(ctxFor(doc2, async () => { throw new Error('offline'); }));
  assert.equal(doc2.getElementById('cross-devices-list'), null);
});
