// paid/pass.html + paid/js/pass-page.js: the "Request a refund" button (POST /refund on the Worker).
// Runs the real page module against the real pass.html in jsdom with a fake fetch (no network).
// Needs jsdom (dev only):  cd paid/test && npm install
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) {
  console.error('refund-page.test: jsdom missing. Run: cd paid/test && npm install');
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HTML = readFileSync(path.join(ROOT, 'paid/pass.html'), 'utf8');
const now = Math.floor(Date.now() / 1000);
const tok = (st, exp = now + 300 * 86400) => 'v1.' + Buffer.from(JSON.stringify({ sub: 'a', st, exp })).toString('base64url') + '.sig';
const KEY = 'b4u_pass_v1';
const tick = () => new Promise((r) => setTimeout(r, 0));

test('refund button: shown for a paid pass, hidden for a trial, posts /refund with the token and shows the answer', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(HTML, { url: 'https://b4u.fish/paid/pass.html' });
  const w = dom.window;
  const calls = [];
  let refreshTok = tok('paid');
  let refundAnswer = null;
  let confirmed = true;
  w.confirm = () => confirmed;
  w.localStorage.setItem(KEY, tok('paid'));
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.endsWith('/pass/refresh')) return new Response(JSON.stringify({ token: refreshTok }), { status: 200 });
    if (u.endsWith('/refund')) return new Response(JSON.stringify(refundAnswer.body), { status: refundAnswer.status });
    return new Response('{}', { status: 404 });
  };
  for (const [k, v] of Object.entries({ window: w, document: w.document, localStorage: w.localStorage, sessionStorage: w.sessionStorage,
    location: w.location, history: w.history, fetch: fakeFetch })) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  await import('../js/pass-page.js');
  for (let i = 0; i < 5; i++) await tick();
  const $ = (id) => w.document.getElementById(id);

  assert.equal($('refund').hidden, false, 'paid pass sees the button');
  assert.equal($('refund').textContent, 'Request a refund');

  // cancelled confirm: nothing is sent
  confirmed = false;
  $('refund').click();
  await tick();
  assert.equal(calls.filter((c) => c.url.endsWith('/refund')).length, 0);
  confirmed = true;

  // refunded: token replaced (state free), message shown, button stays for the "already refunded" answer
  refundAnswer = { status: 200, body: { result: 'refunded', message: 'Done: your payment was refunded in full and your web pass has ended.', token: tok('free') } };
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  const rc = calls.filter((c) => c.url.endsWith('/refund'));
  assert.equal(rc.length, 1);
  assert.equal(rc[0].url, 'https://b4ufish-pass.b4ufish.workers.dev/refund');
  assert.equal(rc[0].init.method, 'POST');
  assert.equal(rc[0].init.headers.Authorization, 'Bearer ' + tok('paid'));
  assert.match($('msg').textContent, /refunded in full/);
  assert.equal(w.localStorage.getItem(KEY), tok('free'));
  assert.equal($('manage').hidden, true);
  assert.equal($('refund').hidden, false);
  assert.equal($('refund').disabled, false);

  // outside the window: the Worker's message is shown as text (never as HTML)
  refundAnswer = { status: 403, body: { error: 'outside_window', support_notified: true, message: 'Automatic refunds are only available within 7 days of purchase. <b>x</b>' } };
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.match($('msg').textContent, /only available within 7 days/);
  assert.equal($('msg').querySelector('b'), null);

  // no message from the Worker: falls back to a local text by error code
  refundAnswer = { status: 404, body: { error: 'nothing_to_refund' } };
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.match($('msg').textContent, /nothing to refund/i);

  // signed out: 401 clears the token and shows the sign-in card
  refundAnswer = { status: 401, body: { error: 'signin' } };
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.match($('msg').textContent, /Sign in/);
  assert.equal(w.localStorage.getItem(KEY), null);
  assert.equal($('status-card').hidden, true);

  // trial: no refund button (the Worker would answer "nothing to refund" anyway); ended trial: hidden too.
  // (The handler re-renders from the stored token at the end, which is how the state change is applied here.)
  w.localStorage.setItem(KEY, tok('trial', now + 3 * 86400));
  refundAnswer = { status: 404, body: { error: 'nothing_to_refund', message: 'There is nothing to refund.' } };
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal($('refund').hidden, true, 'trial does not see the button');
  w.localStorage.setItem(KEY, tok('trial', now - 60));
  $('refund').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal($('refund').hidden, true, 'ended trial does not see the button');
});

test('pass page terms box points to the 7-day self-serve refund', () => {
  assert.match(HTML, /<button id="refund" type="button" hidden>Request a refund<\/button>/);
  assert.match(HTML, /Full refund within 7 days of purchase with "Request a refund" on this page/);
});
