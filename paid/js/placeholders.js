// b4u.fish paid tier: locked placeholder boxes and the device-aware CTA (no side effects on import).
// Shared by gate.js (free pages) and the paid pages. Placeholders are grey boxes with a lock, never
// blurred real values: no premium value is ever put in the page.
import { PAID_CONFIG } from './paid-config.js';

export const PREMIUM_PREVIEWS = [
  { id: '3d', title: '3D lake cross-sections', text: 'Lake bed in 3D at today\'s level; draw a line for a depth profile.' },
  { id: 'statewide', title: 'Bite scores for all 15 lakes', text: 'Each lake scored with its own forecast, side by side.' },
  { id: 'besttime', title: 'Best time to fish, hour by hour', text: 'Hourly bite windows for the next 7 days.' },
];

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
  // Site navy + gold (paid/css/paid.css .b4u-locked has the same values; inline so free pages need no extra CSS).
  box.style.cssText = 'border:1px dashed rgba(245,180,76,.55);border-radius:12px;padding:14px;margin:10px 0;background:repeating-linear-gradient(45deg,#13202e,#13202e 10px,#172838 10px,#172838 20px);color:#eaf1f8';
  const h = doc.createElement('b'); h.textContent = '\u{1F512} ' + title; h.style.color = '#f5e2b8';
  const p = doc.createElement('div'); p.textContent = text; p.style.fontSize = '13px';
  const a = doc.createElement('a');
  a.href = cta === 'app' ? 'https://apps.apple.com/app/id0000000000' /* placeholder: B4UFish App Store URL */ : '/paid/pass.html';
  a.textContent = cta === 'app' ? 'Get it in the B4UFish app' : `Try free for ${PAID_CONFIG.TRIAL_DAYS} days, then ${PAID_CONFIG.PRICE_TEXT}`;
  a.style.cssText = 'display:inline-block;margin-top:8px;font-weight:600;color:#ffc56b';
  box.append(h, p, a);
  return box;
}
