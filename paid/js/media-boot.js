// Loads the catch-photos UI (paid/js/media.js) only when PAID_CONFIG.SOCIAL_MEDIA is true
// (docs/SOCIAL-MEDIA.md). Flag false (the shipped default): this file does nothing else: no import,
// no DOM change, no request. Loaded by the home page hook (paid/js/gate.js) and paid/pass.html.
import { PAID_CONFIG } from './paid-config.js';

export function shouldLoad(cfg = PAID_CONFIG) {
  return !!(cfg && cfg.SOCIAL_MEDIA && cfg.WORKER_BASE);
}
if (shouldLoad() && typeof document !== 'undefined' && !globalThis.__B4U_MEDIA_NO_AUTORUN) {
  const run = () => { import('./media.js').then((m) => m.mountMedia(document)).catch(() => {}); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else setTimeout(run, 0);
}
