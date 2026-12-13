// b4u.fish free-page hook for the paid tier. OFF BY DEFAULT and not included in any live page.
// To try it locally, add to a page:  <script type="module" src="/paid/js/gate.js"></script>
//
// What it does:
//  1. Adds locked PLACEHOLDER previews of the premium features (3D cross-section, statewide bite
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
import { PREMIUM_PREVIEWS, ctaTarget, placeholderBox } from './placeholders.js';

export { PREMIUM_PREVIEWS, ctaTarget, placeholderBox };

// Candidate selectors for today's FREE features (only used when the flag is true). Confirm with Tim.
export const FREE_FEATURE_SELECTORS = ['.hx-gauge', '#hero-wind', '.fcst-wind', '.lk-cons'];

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
