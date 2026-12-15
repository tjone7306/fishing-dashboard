// b4u.fish paid tier: locked placeholder boxes and the device-aware CTA (no side effects on import).
// Shared by gate.js (free pages) and the paid pages. Placeholders are grey boxes with a lock, never
// blurred real values: no premium value is ever put in the page.
import { PAID_CONFIG } from './paid-config.js';

export const PREMIUM_PREVIEWS = [
  { id: '3d', title: '3D lake cross-sections', text: 'Lake bed in 3D at today\'s level; draw a line for a depth profile.' },
  { id: 'statewide', title: 'Bite scores for all 15 lakes', text: 'Each lake scored with its own forecast, side by side.' },
  { id: 'besttime', title: 'Best time to fish, hour by hour', text: 'Hourly bite windows for the next 7 days.' },
];

/** 'app' only for iPhone/iPad when cfg.APP_STORE_URL is set (B4UFish public on the App Store);
 * otherwise 'web-pass' (the 7-day trial), iPhone included. */
export function ctaTarget(nav, cfg = PAID_CONFIG) {
  const ua = (nav && nav.userAgent) || '';
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
  return ios && appStoreUrl(cfg) ? 'app' : 'web-pass';
}

function appStoreUrl(cfg) {
  const u = String((cfg && cfg.APP_STORE_URL) || '').trim();
  return /^https:\/\//.test(u) ? u : '';
}

/** `link` ({href, text}, optional) replaces the trial link, e.g. for an ended pass or trial (gate.js);
 * an App Store link, when there is one, is kept. */
export function placeholderBox(doc, { title, text }, cta, cfg = PAID_CONFIG, link = null) {
  const box = doc.createElement('div');
  box.className = 'b4u-locked';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', title + ' (locked)');
  // Site navy + gold (paid/css/paid.css .b4u-locked has the same values; inline so free pages need no extra CSS).
  box.style.cssText = 'border:1px dashed rgba(245,180,76,.55);border-radius:12px;padding:14px;margin:10px 0;background:repeating-linear-gradient(45deg,#13202e,#13202e 10px,#172838 10px,#172838 20px);color:#eaf1f8';
  const h = doc.createElement('b'); h.textContent = '\u{1F512} ' + title; h.style.color = '#f5e2b8';
  const p = doc.createElement('div'); p.textContent = text; p.style.fontSize = '13px';
  const a = doc.createElement('a');
  const app = cta === 'app' && appStoreUrl(cfg);
  a.href = app || (link && link.href) || '/paid/pass.html';
  a.textContent = app ? 'Get it in the B4UFish app' : link ? link.text : `Try free for ${PAID_CONFIG.TRIAL_DAYS} days, then ${PAID_CONFIG.PRICE_TEXT}`;
  a.style.cssText = 'display:inline-block;margin-top:0;padding:10px 0;min-height:44px;box-sizing:border-box;font-weight:600;color:#ffc56b'; // 44 px tap target
  box.append(h, p, a);
  return box;
}
