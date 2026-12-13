// b4u.fish free-page hook for the paid tier. OFF BY DEFAULT and not included in any live page.
// To try it locally, add to a page:  <script type="module" src="/paid/js/gate.js"></script>
//
// What it does:
//  1. Adds locked PLACEHOLDER previews of the premium features (3D cross-section, statewide 8 bite
//     scores, hourly best times). They are grey boxes with a lock, never blurred real values:
//     no premium value is ever in the page.
//  2. Shows a device-aware call to action: iPhone/iPad -> the B4UFish app (App Store);
//     Android/desktop -> the web pass trial. (iPadOS reports "Macintosh"; maxTouchPoints catches it.)
//  3. Only when PAID_CONFIG.PAYWALL_HIDES_FREE_FEATURES is true (default FALSE, Tim decides later),
//     replaces today's free sections (bite gauge, ramps, wind, flows) with placeholder boxes for
//     non-pass users. Honest note: those values are public in lakes.json and the page's #bs-data,
//     which app build 43 reads, so this is on-screen gating only (see docs/PAID-TIER.md).
import { PAID_CONFIG } from './paid-config.js';
import { getToken, passState } from './pass.js';
import { isMobileish } from './topo-core.js';

export const PREMIUM_PREVIEWS = [
  { id: '3d', title: '3D lake cross-sections', text: 'Lake bed in 3D at today\'s level; draw a line for a depth profile.' },
  { id: 'statewide8', title: 'Statewide 8 bite scores', text: 'Bite score for all 8 lakes side by side.' },
  { id: 'besttime', title: 'Best time to fish, hour by hour', text: 'Hourly bite windows for the next 7 days.' },
];

// Candidate selectors for today's FREE features (only used when the flag is true). Confirm with Tim.
export const FREE_FEATURE_SELECTORS = ['.hx-gauge', '#hero-wind', '.fcst-wind', '.lk-cons'];

export function ctaTarget(nav) {
  const ua = (nav && nav.userAgent) || '';
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
  return ios ? 'app' : 'web-pass';
}

export function placeholderBox(doc, { title, text }, cta) {
  const box = doc.createElement('div');
  box.className = 'b4u-locked';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', title + ' (locked)');
  box.style.cssText = 'border:1px dashed #9fb0c0;border-radius:12px;padding:14px;margin:10px 0;background:repeating-linear-gradient(45deg,#eef2f6,#eef2f6 10px,#e6ebf0 10px,#e6ebf0 20px);color:#33414e';
  const h = doc.createElement('b'); h.textContent = '\u{1F512} ' + title;
  const p = doc.createElement('div'); p.textContent = text; p.style.fontSize = '13px';
  const a = doc.createElement('a');
  a.href = cta === 'app' ? 'https://apps.apple.com/app/id0000000000' /* placeholder: B4UFish App Store URL */ : '/paid/pass.html';
  a.textContent = cta === 'app' ? 'Get it in the B4UFish app' : `Try free for ${PAID_CONFIG.TRIAL_DAYS} days, then ${PAID_CONFIG.PRICE_TEXT}`;
  a.style.cssText = 'display:inline-block;margin-top:8px;font-weight:600';
  box.append(h, p, a);
  return box;
}

export function applyGate(doc = document, nav = navigator, cfg = PAID_CONFIG, token = getToken()) {
  const st = passState(token);
  const entitled = st.state === 'paid' || st.state === 'trial';
  const cta = ctaTarget(nav);
  const added = [];
  if (!entitled) {
    const host = doc.getElementById('b4u-premium-previews') || doc.body;
    for (const f of PREMIUM_PREVIEWS) { const b = placeholderBox(doc, f, cta); host.appendChild(b); added.push(b); }
    if (cfg.PAYWALL_HIDES_FREE_FEATURES) {
      for (const sel of FREE_FEATURE_SELECTORS) {
        for (const el of doc.querySelectorAll(sel)) {
          const b = placeholderBox(doc, { title: 'Part of the web pass', text: '' }, cta);
          el.replaceWith(b); // the element is removed, not blurred
          added.push(b);
        }
      }
    }
  }
  return { entitled, cta, added: added.length, mobile: isMobileish(nav) };
}

if (typeof document !== 'undefined' && !globalThis.__B4U_GATE_NO_AUTORUN) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => applyGate());
  else applyGate();
}
