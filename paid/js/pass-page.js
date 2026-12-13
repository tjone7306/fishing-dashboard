// paid/pass.html: start trial, sign in (magic link), confirm, buy (Worker-created Checkout Session),
// claim after Stripe, manage/cancel (Stripe customer portal), request a refund, sign out, delete my data,
// screen name + "Friendly messages" switch (POST /account/profile), the "Signed in as" line,
// two-device limit notice ("signed out because your pass was used on another device") and the
// "Not you? Sign out other devices" confirm page (#signout=<link> from the magic-link email).
import { PAID_CONFIG } from './paid-config.js';
import {
  getToken, setToken, passState, authedFetch, workerFetch, refreshPass, readPayload,
  noteAuthFailure, signedOutReason, clearSignedOut, DEVICE_REMOVED_MESSAGE,
  getProfile, setProfile, keepSession,
} from './pass.js';
import { track } from './analytics.js';

const $ = (id) => document.getElementById(id);
const msg = (t) => { $('msg').textContent = t; };
const DEMO = !PAID_CONFIG.WORKER_BASE;
let turnstileToken = '';

async function post(path, body, auth = false) {
  const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
  const r = auth ? await authedFetch(path, opts) : await workerFetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (auth && r.status === 401 && noteAuthFailure(401, j) === 'device_removed') render();
  return { ok: r.ok, status: r.status, j };
}

/** "Sign in again" after a device_removed sign-out: clear the local token, show the sign-in form. */
export function signInAgain() {
  setToken(null);
  clearSignedOut();
  render();
  msg('');
  const e = $('email');
  if (e) e.focus();
}

export function render() {
  const st = passState(getToken());
  const signedIn = st.state === 'trial' || st.state === 'paid' || st.state === 'expired';
  const removed = !signedIn && signedOutReason() === 'device_removed';
  $('signedout-card').hidden = !removed;
  $('signedout-text').textContent = removed ? DEVICE_REMOVED_MESSAGE : '';
  $('status-card').hidden = !signedIn;
  $('signin-card').hidden = removed || st.state === 'trial' || st.state === 'paid';
  $('b4u-account-tools').hidden = !signedIn;
  $('buy').hidden = st.state === 'paid';
  $('manage').hidden = st.state !== 'paid';
  // Paid now, or ended (which may be a past pass); the Worker answers "nothing to refund" for trial-only.
  $('refund').hidden = !(st.state === 'paid' || (st.state === 'expired' && st.kind !== 'trial'));
  if (st.state === 'trial') $('status-text').textContent = `Free trial: ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'} left (ends ${new Date(st.exp * 1000).toLocaleString()}).`;
  else if (st.state === 'paid') $('status-text').textContent = 'Your web pass is active.';
  else if (st.state === 'expired') $('status-text').textContent = 'Your trial or pass has ended.';
  if (st.state === 'expired') { $('signin-title').textContent = 'Get the web pass'; track('paywall_view', { state: st.state }); }
  renderProfile(signedIn);
}

/** "Signed in as <name>" + the screen-name card. The name comes from the cached Worker profile
 *  (pass.js getProfile: null when signed out or bumped) and is set with textContent only. The card
 *  shows only once the Worker has answered with a profile, so an older Worker simply shows nothing. */
function renderProfile(signedIn) {
  const p = signedIn ? getProfile() : null;
  $('who').hidden = !p;
  $('who-name').textContent = p ? p.display_name : '';
  $('profile-card').hidden = !p;
  if (!p) { nameDirty = false; $('screen-name').value = ''; $('profile-msg').textContent = ''; return; }
  if (!nameDirty) $('screen-name').value = p.screen_name || '';
  $('screen-clear').hidden = !p.screen_name;
  $('friendly').checked = p.friendly !== false;
}

/** The name for greetings ("Welcome back, X."): the screen name only, and only while "Friendly
 *  messages" is on. No Checkout name (a full billing name reads like a bank) and never the masked
 *  email (greeting "an…@example.com" reads like a robot): without a screen name the greeting simply
 *  has no name. Every message using it is set with textContent. */
export function greetName(p = getProfile()) {
  const n = p && p.friendly !== false && typeof p.screen_name === 'string' ? p.screen_name.trim() : '';
  return n || null;
}

let nameDirty = false; // typed but not saved: a re-render must not wipe it
const pmsg = (t) => { $('profile-msg').textContent = t; };
async function saveProfile(change, done) {
  if (DEMO) return pmsg('Demo mode: the Worker is not deployed yet.');
  for (const id of ['screen-save', 'screen-clear', 'friendly']) $(id).disabled = true;
  let r;
  try { r = await post('/account/profile', change, true); } catch (e) { r = { ok: false, status: 0, j: {} }; }
  for (const id of ['screen-save', 'screen-clear', 'friendly']) $(id).disabled = false;
  if (r.ok && r.j.profile) {
    setProfile(r.j.profile);
    if ('screen_name' in change) nameDirty = false;
    render();
    return pmsg(typeof done === 'function' ? done() : done); // a function: built from the saved profile
  }
  render(); // also puts the switch back when the change was not saved
  if (r.status === 401) return msg(r.j.error === 'device_removed' ? '' : 'Sign in with your email first.');
  pmsg(r.j.message || (r.status === 429 ? 'Too many changes; try again in an hour.' : 'Could not save; try again.'));
}
function saveScreenName(e) {
  e.preventDefault();
  const v = $('screen-name').value.replace(/\s+/g, ' ').trim();
  if (!v) return saveProfile({ screen_name: null }, 'Screen name cleared.');
  return saveProfile({ screen_name: v }, () => (greetName() ? `Saved. ${greetName()} it is.` : 'Saved.'));
}

async function startEmail(e) {
  e.preventDefault();
  if (DEMO) return msg('Demo mode: the Worker is not deployed yet, so no email is sent.');
  const email = $('email').value;
  const intent = getToken() ? 'signin' : 'trial';
  $('send').disabled = true;
  const r = await post('/auth/start', { email, turnstile: turnstileToken, intent });
  $('send').disabled = false;
  if (r.ok) { msg('Check your email for the link (it works for 15 minutes).'); track('trial_start', { intent }); }
  else msg({ bad_email: 'That email address looks wrong.', disposable_email: 'Please use a regular email address.', turnstile: 'Please complete the check and try again.', rate_limited: 'Too many tries; wait a few minutes.' }[r.j.error] || 'Something went wrong; try again.');
  if (window.turnstile) window.turnstile.reset();
}

async function confirm(nonce) {
  const r = await post('/auth/confirm', { nonce });
  history.replaceState(null, '', location.pathname);
  $('confirm-card').hidden = true;
  if (!r.ok) return msg(r.status === 410 ? 'That link has expired. Enter your email again.' : 'Could not sign in; try again.');
  keepSession(r.j);
  track('trial_verified', { trial_started: !!r.j.trial_started });
  const g = greetName();
  msg(r.j.trial_started ? 'Your 7-day free trial has started. Pick a screen name below if you want the bite pages to use it.'
    : r.j.had_trial && r.j.state === 'free' ? 'This email has already had its free trial.'
      : g ? `Welcome back, ${g}.` : 'Signed in.');
  render();
}

const SIGNOUT_ERRORS = {
  link_used: 'This sign-out link was already used. Each link works once.',
  link_expired: 'This sign-out link has expired (links work for 24 hours). Request a new sign-in email to get a new one.',
  bad_link: 'This sign-out link is not valid. Use the link from your most recent b4u.fish email.',
  rate_limited: 'Too many tries; wait a few minutes.',
};
/** "Not you? Sign out other devices": runs only after a tap on Confirm (scanner-safe). */
export async function signoutOthers(link) {
  const r = await post('/devices/signout', { link }, true);
  history.replaceState(null, '', location.pathname);
  $('signout-card').hidden = true;
  if (!r.ok) return msg(SIGNOUT_ERRORS[r.j.error] || 'Could not sign out other devices; try again.');
  if (r.j.kept_this_device) msg('Done: your other devices were signed out. This device stays signed in.');
  else {
    const p = readPayload(getToken() || '');
    if (p && p.sub === String(link).split('.')[0]) setToken(null); // this browser was signed out too
    msg('Done: every device was signed out. Sign in again with your email on the devices you use.');
  }
  render();
}

async function buy() {
  track('checkout_start', {});
  const r = await post('/checkout', {}, true);
  if (r.ok && r.j.url) location.href = r.j.url;
  else msg(r.status === 401 ? 'Sign in with your email first.' : 'Could not open checkout; try again.');
}

async function claim(sessionId) {
  msg('Confirming your payment...');
  for (let i = 0; i < 6; i++) { // webhook may lag a few seconds; /claim also asks Stripe directly
    const r = await post('/claim', { session_id: sessionId }, true);
    if (r.ok && r.j.token) { keepSession(r.j); if (r.j.state === 'paid') { history.replaceState(null, '', location.pathname); msg(greetName() ? `Thanks, ${greetName()}. Your web pass is active.` : 'Thanks! Your web pass is active.'); return render(); } }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  msg('Payment received but not confirmed yet. Refresh this page in a minute, or sign in by email.');
}

async function manage() {
  const r = await post('/portal', {}, true);
  if (r.ok && r.j.url) location.href = r.j.url;
  else if (r.j.login_url) location.href = r.j.login_url;
  else msg('Could not open the billing portal; try again.');
}

const REFUND_MSG = {
  signin: 'Sign in with your email first.',
  nothing_to_refund: 'There is nothing to refund: the free trial is never charged.',
  rate_limited: 'You already made a refund request today. Try again tomorrow.',
  stripe_unavailable: 'Could not reach the payment system; nothing was changed. Try again in a few minutes.',
};
async function requestRefund() {
  if (!window.confirm('Request a refund? Within 7 days of purchase you get a full refund and your web pass ends right away.')) return;
  $('refund').disabled = true;
  let r;
  try { r = await post('/refund', {}, true); } catch (e) { r = { ok: false, status: 0, j: {} }; }
  $('refund').disabled = false;
  if (r.j.token) keepSession(r.j);
  else if (r.status === 401) setToken(null);
  if (r.j.error === 'device_removed') { msg(''); render(); return; } // the signed-out card explains it
  msg(r.j.message || REFUND_MSG[r.j.error] || (r.ok ? 'Done.' : 'Could not send the refund request; try again, or email ' + PAID_CONFIG.SUPPORT_EMAIL + '.'));
  render();
}

async function del() {
  if (!window.confirm('Delete your b4u.fish web pass record? Stripe keeps its own billing records.')) return;
  const r = await post('/account/delete', {}, true);
  if (r.ok) { setToken(null); msg('Deleted.'); render(); }
  else msg(r.j.error === 'cancel_first' ? 'Cancel the subscription first (Manage or cancel), then delete.' : 'Could not delete; try again.');
}

function loadTurnstile() {
  if (!PAID_CONFIG.TURNSTILE_SITE_KEY || DEMO) return;
  window.onTurnstileLoad = () => window.turnstile.render('#turnstile', { sitekey: PAID_CONFIG.TURNSTILE_SITE_KEY, callback: (t) => { turnstileToken = t; } });
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstileLoad&render=explicit';
  s.async = true; s.defer = true;
  document.head.appendChild(s);
}

async function main() {
  $('price').textContent = PAID_CONFIG.PRICE_TEXT;
  try {
    const prem = await (await fetch('../premium.json', { cache: 'no-store' })).json();
    $('features').innerHTML = '';
    for (const f of prem.paid_features || []) { const li = document.createElement('li'); li.textContent = f; $('features').appendChild(li); }
    if (prem.price_text) $('price').textContent = prem.price_text;
  } catch (e) { /* premium.json is optional for this page */ }
  $('email-form').addEventListener('submit', startEmail);
  $('buy').addEventListener('click', buy);
  $('manage').addEventListener('click', manage);
  $('refund').addEventListener('click', requestRefund);
  $('signout').addEventListener('click', () => { setToken(null); render(); });
  $('delete').addEventListener('click', del);
  $('signin-again').addEventListener('click', signInAgain);
  $('profile-form').addEventListener('submit', saveScreenName);
  $('screen-name').addEventListener('input', () => { nameDirty = true; });
  $('screen-clear').addEventListener('click', () => saveProfile({ screen_name: null }, 'Screen name cleared.'));
  $('friendly').addEventListener('change', () => saveProfile({ friendly: $('friendly').checked }, $('friendly').checked ? 'Friendly messages are on.' : 'Friendly messages are off.'));
  const hash = new URLSearchParams(location.hash.slice(1));
  const q = new URLSearchParams(location.search);
  if (hash.get('confirm')) {
    // Scanner-safe: only a human tap POSTs the nonce.
    $('confirm-card').hidden = false;
    $('confirm').addEventListener('click', () => confirm(hash.get('confirm')), { once: true });
  }
  if (hash.get('signout')) {
    // Same scanner-safe pattern: opening the link does nothing until Confirm is tapped (POST).
    $('signout-card').hidden = false;
    $('signout-confirm').addEventListener('click', () => signoutOthers(hash.get('signout')), { once: true });
  }
  if (DEMO) msg('Demo mode: the Worker is not deployed yet.');
  else if (q.get('claim')) await claim(q.get('claim'));
  else await refreshPass();
  if (q.get('checkout') === 'cancelled') msg('Checkout cancelled; nothing was charged.');
  render();
  if (location.hash === '#buy' && passState(getToken()).state !== 'paid') track('paywall_view', { from: 'email' });
  loadTurnstile();
}
export const ready = globalThis.__B4U_PASS_PAGE_NO_AUTORUN ? Promise.resolve() : main();
