// b4u.fish free-page hook for the paid tier (branch web/paid-tier).
// index.html loads it ON THIS BRANCH ONLY, as one external module at the end of <body>:
//   <!--b4u-paid-hook--><script type="module" src="/paid/js/gate.js"></script><!--/b4u-paid-hook-->
// The live site is built from main, so nothing changes until Tim merges.
//
// Inert by default. With the defaults in paid-config.js:
//   PAID_UI_ON_FREE_PAGES = false        -> applyGate() makes NO change to the page at all;
//   PAYWALL_HIDES_FREE_FEATURES = false  -> even when the UI is on, no free feature is hidden or altered.
// If this file (or anything it imports) fails to load, the browser skips this one module script and
// the rest of the page runs as before: no inline script on the page refers to it
// (paid/test/index-hook.test.mjs checks both).
//
// What it does when PAID_UI_ON_FREE_PAGES is true:
//  1. Adds locked PLACEHOLDER previews of the premium features (3D cross-section, statewide bite
//     scores, hourly best times) for people without a pass. Grey boxes with a lock, never blurred
//     real values: no premium value is ever in the page.
//  2. Device-aware call to action: iPhone/iPad -> the B4UFish app, but ONLY once PAID_CONFIG.APP_STORE_URL
//     is set (B4UFish is not public on the App Store yet); until then every device, iPhone included,
//     gets the web pass trial. (iPadOS reports "Macintosh"; maxTouchPoints catches it.)
//  2b. Top offer line: one slim navy + gold link under the bite headline at the top of the page.
//     No pop-up, no animation, no dismiss; nothing is hidden or moved (one added <a> in the hero copy).
//      - no pass or trial (state 'none', not a bumped device): the free-trial line -> /paid/pass.html;
//      - an ended TRIAL (state 'expired', kind 'trial'): "Your trial ended. Keep it for <price>" ->
//        /paid/pass.html#buy (the buy button). Nobody who used a trial is offered "Try free" again:
//        the locked boxes say "Keep it for <price>" too, and an ended paid pass (or a Worker 'free'
//        token, which cannot tell a lapsed trial from a lapsed pass) gets "Renew or restore";
//      - pass / trial holders and bumped devices: no line (they keep the pass bar).
//  3. Success / restore bar: pass or trial holders get a small "Web pass active" bar with links to
//     the paid pages; an ended pass or trial gets a "Renew or restore" link to the pass page.
//  3b. Signed-in name: the pass bar ends with "Signed in as <name>" (screen name, Checkout name or
//     masked email, from the cached profile in pass.js; never for a signed-out or bumped device).
//     The page has no top bar, so the name lives in the bar that already carries the pass state.
//  3c. Friendly line (friendly.js): a signed-in person WITH a screen name and "Friendly messages" on
//     gets one short named line under the bite headline at the top of the page on every kind of day
//     (peak, good, fair, tough, skip, and cold or windy days named together with the bite; nothing
//     for anyone else). It is one added <p>; the dial, the headline and every free feature stay as
//     they are.
//  4. Only when PAYWALL_HIDES_FREE_FEATURES is also true (Tim decides later) does it replace today's
//     free sections with placeholder boxes for non-pass users. Honest note: those values are public
//     in lakes.json and the page's #bs-data, which app build 43 reads, so this is on-screen gating
//     only (see docs/PAID-TIER.md).
import { PAID_CONFIG } from './paid-config.js';
import { getToken, passState, signedOutReason, getProfile, DEVICE_REMOVED_MESSAGE } from './pass.js';
import { friendlyFor, renderFriendly } from './friendly.js';
import { PREMIUM_PREVIEWS, ctaTarget, placeholderBox } from './placeholders.js';
import { plansOn, fetchCounts, shortChip } from './plans.js';

export { PREMIUM_PREVIEWS, ctaTarget, placeholderBox };

// Candidate selectors for today's FREE features (only used when PAYWALL_HIDES_FREE_FEATURES is true).
// Confirm with Tim.
export const FREE_FEATURE_SELECTORS = ['.hx-gauge', '#hero-wind', '.fcst-wind', '.lk-cons'];

/** The success / restore bar (null when there is nothing to say). Text only, no pass data beyond the
 * trial countdown that is already readable in the token. */
export function passBar(doc, st, name = null) {
  let text, links;
  if (st.state === 'paid' || st.state === 'trial') {
    text = st.state === 'trial' ? `Web pass trial: ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'} left.` : 'Web pass active.';
    links = [['/paid/bite.html', 'Bite scores and best times'], ['/paid/3d.html', '3D cross-sections']];
  } else if (st.state === 'expired') {
    text = st.kind === 'paid' ? 'Your web pass has ended.' : 'Your web pass trial has ended.';
    links = [['/paid/pass.html', 'Renew or restore']];
  } else if (st.signedOut === 'device_removed') { // two-device limit (pass.js)
    text = DEVICE_REMOVED_MESSAGE;
    links = [['/paid/pass.html', 'Sign in again']];
  } else {
    return null;
  }
  const bar = doc.createElement('div');
  bar.className = 'b4u-pass-bar';
  bar.setAttribute('role', 'status');
  bar.style.cssText = 'margin:10px auto;max-width:960px;padding:8px 12px;border-radius:10px;background:#13202e;border:1px solid rgba(245,180,76,.35);color:#eaf1f8;font:14px/1.4 system-ui,sans-serif';
  const t = doc.createElement('span'); t.textContent = text + ' ';
  bar.append(t);
  if (name && st.state !== 'none') {
    const w = doc.createElement('span'); w.className = 'b4u-who'; w.textContent = 'Signed in as ';
    const b = doc.createElement('b'); b.textContent = name; // text only: a name is never parsed as HTML
    b.style.cssText = 'overflow-wrap:anywhere';
    w.append(b, '. ');
    bar.append(w);
  }
  for (const [href, label] of links) {
    const a = doc.createElement('a'); a.href = href; a.textContent = label;
    a.style.cssText = 'display:inline-flex;align-items:center;min-height:44px;margin:-8px 0 -8px 8px;padding:10px 0;box-sizing:border-box;font-weight:600;color:#ffc56b';
    bar.append(a);
  }
  return bar;
}

/** Today's entry of the home page's own bite data (#bs-data), the same one the dial uses. */
export function todayBite(doc) {
  try {
    const bs = JSON.parse(doc.getElementById('bs-data').textContent);
    const by = bs.by_day || [];
    const t = by.find((d) => d && d.is_today) || by[0];
    return t ? { day: t, date: t.date || bs.today_date } : null;
  } catch (e) { return null; }
}

/** The friendly line under the bite headline (see 3c above). Returns the added element or null. */
export function heroFriendly(doc, profile) {
  if (!profile || !profile.screen_name || profile.friendly === false) return null; // nobody to greet: touch nothing
  const hl = doc.querySelector('#hero .hx-copy .hx-hl');
  const t = hl && todayBite(doc);
  const f = t && friendlyFor(profile, t.day, t.date, 'phoenix');
  if (!f) return null;
  const p = doc.createElement('p');
  p.className = 'b4u-friendly';
  p.setAttribute('role', 'note');
  p.style.cssText = 'margin:10px 0 0;max-width:430px;font:500 15px/1.35 system-ui,sans-serif;color:#eaf1f8;text-shadow:0 1px 8px rgba(0,0,0,.8);overflow-wrap:anywhere';
  renderFriendly(p, f);
  p.querySelector('b').style.color = '#ffc56b';
  hl.after(p);
  return p;
}

/** Top-line text + link for a pass state (2b above), or null when the state gets no line. */
export function offerFor(st, cfg = PAID_CONFIG) {
  const c = cfg || PAID_CONFIG;
  if (st.state === 'none' && !st.signedOut) {
    const days = c.TRIAL_DAYS || PAID_CONFIG.TRIAL_DAYS;
    return { href: '/paid/pass.html', text: `3D lake views + bite scores. Free ${days} days\u00a0\u2192` };
  }
  if (st.state === 'expired' && st.kind === 'trial') {
    return { href: '/paid/pass.html#buy', text: `Your trial ended. Keep it for ${c.PRICE_TEXT || PAID_CONFIG.PRICE_TEXT}\u00a0\u2192` };
  }
  return null;
}

/** Locked-box link for an ended pass or trial (never a trial offer), or null to keep the default. */
export function lockedLinkFor(st, cfg = PAID_CONFIG) {
  if (st.state !== 'expired') return null;
  if (st.kind === 'trial') return { href: '/paid/pass.html#buy', text: `Keep it for ${(cfg && cfg.PRICE_TEXT) || PAID_CONFIG.PRICE_TEXT}` };
  return { href: '/paid/pass.html', text: 'Renew or restore' };
}

/** The top offer line (2b above). Returns the added element or null (no line for this state, no
 * hero headline, or already there). */
export function heroOffer(doc, cfg = PAID_CONFIG, st = { state: 'none' }) {
  if (typeof doc.querySelector !== 'function') return null;
  const o = offerFor(st, cfg);
  if (!o) return null;
  const copy = doc.querySelector('#hero .hx-copy');
  const hl = copy && copy.querySelector('.hx-hl');
  if (!hl || copy.querySelector('.b4u-offer')) return null;
  const a = doc.createElement('a');
  a.className = 'b4u-offer';
  a.href = o.href;
  a.textContent = o.text;
  // Site navy + gold, same values as the pass bar and the locked boxes. Static: no animation.
  // 44 px tall so it is a comfortable tap target (a11y pass, Dec 15 2026).
  a.style.cssText = 'display:inline-block;box-sizing:border-box;max-width:100%;min-height:44px;margin:10px 0 0;padding:12px 14px;border-radius:10px;background:rgba(19,32,46,.92);border:1px solid rgba(245,180,76,.55);color:#ffc56b;font:600 14px/1.35 system-ui,sans-serif;text-decoration:none;text-shadow:none;overflow-wrap:anywhere';
  hl.after(a);
  return a;
}

export function applyGate(doc = document, nav = navigator, cfg = PAID_CONFIG, token = getToken(), profile = getProfile()) {
  const st = passState(token);
  if (st.state === 'none' && signedOutReason() === 'device_removed') st.signedOut = 'device_removed';
  const entitled = st.state === 'paid' || st.state === 'trial';
  const cta = ctaTarget(nav, cfg);
  if (!cfg || !cfg.PAID_UI_ON_FREE_PAGES) return { inert: true, entitled, cta, added: 0 };
  const added = [];
  const host = doc.getElementById('b4u-premium-previews') || doc.body;
  const who = st.state === 'none' ? null : profile; // signed out or bumped: never a name
  const bar = passBar(doc, st, who && who.display_name);
  if (bar) { host.appendChild(bar); added.push(bar); }
  const line = entitled ? heroFriendly(doc, who) : null;
  if (line) added.push(line);
  const offer = heroOffer(doc, cfg, st);
  if (offer) added.push(offer);
  try {
    const ls = doc.defaultView && doc.defaultView.localStorage;
    if (ls) ls.setItem('b4u_hero_line', (line || offer) ? '1' : '0');
  } catch (e) {}
  if (!entitled) {
    // An ended pass or trial is never offered a trial: swap the box's trial link for keep / renew
    // (an App Store link, when there is one, stays as it is).
    const ended = lockedLinkFor(st, cfg);
    const box = (f) => placeholderBox(doc, f, cta, cfg, ended);
    for (const f of PREMIUM_PREVIEWS) { const b = box(f); host.appendChild(b); added.push(b); }
    if (cfg.PAYWALL_HIDES_FREE_FEATURES) {
      for (const sel of FREE_FEATURE_SELECTORS) {
        for (const el of doc.querySelectorAll(sel)) {
          const b = box({ title: 'Part of the web pass', text: '' });
          el.replaceWith(b); // the element is removed, not blurred
          added.push(b);
        }
      }
    }
  }
  // "Who's going" chips on the home lake cards (SOCIAL.md phase 1). Only with PAID_CONFIG.SOCIAL_PLANS
  // (off by default) and only for pass / trial holders; async, never blocks or breaks the page.
  if (entitled && plansOn(cfg)) addGoingChips(doc).catch(() => {});
  return { inert: false, entitled, cta, added: added.length };
}

/** Arizona calendar date (UTC-7, no DST). */
export const phxToday = (nowMs = Date.now()) => new Date(nowMs - 7 * 3600e3).toISOString().slice(0, 10);

/** Adds "N going" / "A few going" (today) next to each lake card name. Returns the number added. */
export async function addGoingChips(doc = document, load = fetchCounts, nowMs = Date.now()) {
  const r = await load(phxToday(nowMs));
  if (!r || !r.ok) return 0;
  const lakes = (r.body && r.body.lakes) || {};
  let n = 0;
  for (const card of doc.querySelectorAll('details.lake-card[data-lake]')) {
    const text = shortChip(lakes[card.getAttribute('data-lake')]);
    const name = card.querySelector('.lk-name');
    if (!text || !name || name.querySelector('.b4u-going')) continue;
    const chip = doc.createElement('span');
    chip.className = 'b4u-going';
    chip.title = 'Web pass members planning this lake today (counts only, never who)';
    chip.textContent = text + ' today';
    chip.style.cssText = 'display:inline-block;margin-left:6px;padding:0 7px;border-radius:999px;border:1px solid rgba(245,180,76,.4);color:#ffc56b;font:600 11px/1.6 system-ui,sans-serif';
    name.appendChild(chip);
    n++;
  }
  return n;
}

if (typeof document !== 'undefined' && !globalThis.__B4U_GATE_NO_AUTORUN) {
  const run = () => { try { applyGate(); } catch (e) { /* never break the free page */ } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
}
