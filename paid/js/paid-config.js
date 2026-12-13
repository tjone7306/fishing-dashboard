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
  // Keep today's free site features (bite gauge, ramps, wind, flows, ...) visible to free users
  // until Tim decides what free users lose. true = replace them with locked placeholder boxes.
  PAYWALL_HIDES_FREE_FEATURES: false,
  PRICE_TEXT: '$2/year',
  TRIAL_DAYS: 7,
};
