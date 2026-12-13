// b4u.fish paid tier: client config. Placeholders only, no secrets (nothing here is secret:
// it all ships to browsers). Tim fills these in once the Worker is deployed.
export const PAID_CONFIG = {
  // Base URL of the Cloudflare Worker (pass.b4u.fish, or the workers.dev fallback).
  // Empty string = local demo mode: 3D files load from ./topo/ with no pass check.
  WORKER_BASE: '',            // e.g. 'https://pass.b4u.fish' or 'https://b4ufish-pass.<account>.workers.dev'
  LOCAL_TOPO_BASE: './topo/', // used only in local demo mode
  LAKES_JSON: '../lakes.json',
  // Per-lake bite scores + hour-by-hour best times (scripts/bite_statewide.py via refresh.py). Public file;
  // bite.html fetches it only for pass/trial holders or in local demo mode.
  BITE_JSON: '../lake/az/bite-statewide.json',
  TURNSTILE_SITE_KEY: '',     // public Turnstile site key (placeholder until Tim creates it)
  // Master switch for the hook on FREE pages (index.html loads paid/js/gate.js on the branch only).
  // false = gate.js changes nothing on free pages (no previews, no pass bar, nothing hidden).
  PAID_UI_ON_FREE_PAGES: false,
  // Keep today's free site features (bite gauge, ramps, wind, flows, ...) visible to free users
  // until Tim decides what free users lose. true = replace them with locked placeholder boxes.
  PAYWALL_HIDES_FREE_FEATURES: false,
  PRICE_TEXT: '$2/year',
  // Seller and support contact shown on the paid pages (same address as the site's privacy page).
  SELLER_NAME: 'Before You Fish',
  SUPPORT_EMAIL: 'timjones+b4ufish@mail.grokbot.com',
  TRIAL_DAYS: 7,
};
