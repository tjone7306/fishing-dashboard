// Loads the Weekly Conditions Derby UI (paid/js/derby.js) on a paid page, only when PAID_CONFIG.SOCIAL_DERBY
// is true. Flag false (the shipped default): this file does nothing else: no import, no DOM change, no request.
import { PAID_CONFIG } from './paid-config.js';

export function shouldLoad(cfg = PAID_CONFIG) {
  return !!(cfg && cfg.SOCIAL_DERBY && cfg.WORKER_BASE);
}
if (shouldLoad() && !globalThis.__B4U_DERBY_NO_AUTORUN) {
  // After the page's own script had its turn (refreshPass, screen-name card, bite table).
  setTimeout(() => { import('./derby.js').then((m) => m.mountDerby(document)).catch(() => {}); }, 0);
}
