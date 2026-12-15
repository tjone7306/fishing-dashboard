// Loads the "Your lake turned on" alerts UI (paid/js/alerts.js, docs/SOCIAL-ALERTS.md) on a paid page,
// only when PAID_CONFIG.SOCIAL_ALERTS is true. Flag false (the shipped default): this file does nothing
// else: no import, no DOM change, no request, no service worker.
import { PAID_CONFIG } from './paid-config.js';

export function shouldLoad(cfg = PAID_CONFIG) {
  return !!(cfg && cfg.SOCIAL_ALERTS && cfg.WORKER_BASE);
}
if (shouldLoad() && !globalThis.__B4U_ALERTS_NO_AUTORUN) {
  // After the page's own script had its turn (pass state, lake table).
  setTimeout(() => { import('./alerts.js').then((m) => m.startAlerts(document)).catch(() => {}); }, 0);
}
