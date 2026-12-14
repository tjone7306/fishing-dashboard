// Marketplace entry on the web pass page (docs/SOCIAL-MARKET.md section 8): one "Gear for sale" button on the
// status card, next to 3D and bite scores. ONLY when PAID_CONFIG.SOCIAL_MARKET is true and someone is signed
// in with a trial or pass; flag false (the shipped default) = no DOM change and no request.
import { PAID_CONFIG } from './paid-config.js';
import { marketOn, marketSignedIn } from './market-core.js';

export function addPassLink(doc = document, cfg = PAID_CONFIG, signedIn = marketSignedIn()) {
  if (!marketOn(cfg) || !signedIn) return null;
  const card = doc.getElementById('status-card');
  if (!card || doc.getElementById('mk-pass-link')) return null;
  const a = doc.createElement('a');
  a.id = 'mk-pass-link'; a.className = 'mk-pass-link'; a.href = './market.html';
  const b = doc.createElement('button');
  b.type = 'button'; b.textContent = 'Gear for sale';
  a.append(b);
  const bite = card.querySelector('a[href="./bite.html"]');
  if (bite) bite.after(' ', a); else card.prepend(a);
  return a;
}
if (!globalThis.__B4U_MARKET_NO_AUTORUN && typeof document !== 'undefined') {
  setTimeout(() => { try { addPassLink(document); } catch (e) {} }, 0);
}
