// Loads the member chat UI (paid/js/chat.js) on a paid page, only when PAID_CONFIG.SOCIAL_CHAT is true.
// Flag false (the shipped default): this file does nothing else: no import, no DOM change, no request.
// CHAT RELEASE GATE (Tim, Dec 13 2026): keep SOCIAL_CHAT false until BOTH the web and the iOS chat clients
// work against docs/chat-api.md; they launch together.
import { PAID_CONFIG } from './paid-config.js';

export function shouldLoad(cfg = PAID_CONFIG) {
  return !!(cfg && cfg.SOCIAL_CHAT && cfg.WORKER_BASE);
}
if (shouldLoad() && !globalThis.__B4U_CHAT_NO_AUTORUN) {
  // After the page's own script had its turn (refreshPass, signed-in name in the top bar).
  setTimeout(() => { import('./chat.js').then((m) => m.mountChat(document)).catch(() => {}); }, 0);
}
