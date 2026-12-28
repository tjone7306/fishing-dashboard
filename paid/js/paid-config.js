// b4u.fish paid tier: client config. Placeholders only, no secrets (nothing here is secret:
// it all ships to browsers). Tim fills these in once the Worker is deployed.
export const PAID_CONFIG = {
  // Base URL of the Cloudflare Worker. Launch target (Dec 13 2026): workers.dev, no DNS change.
  // Set after the first deploy, the same value as WORKER_ORIGIN in worker/wrangler.toml.
  // Empty string = local demo mode: 3D files load from ./topo/ with no pass check.
  WORKER_BASE: 'https://b4ufish-pass.b4ufish.workers.dev',  // deployed Dec 13 2026 (Gmail Cloudflare acct)
  LOCAL_TOPO_BASE: './topo/', // used only in local demo mode
  LAKES_JSON: '../lakes.json',
  // Sentinel-2 photo list (scripts/satellite.py). The 3D page's "Water clarity" view shows the real photo
  // file from sat/<lake>/<date>.jpg as it is (COS-583: no drape, tint or filter).
  SAT_STATUS_JSON: '../sat/status.json',
  SAT_BASE: '../sat/',
  // Per-lake bite scores + hour-by-hour best times (scripts/bite_statewide.py via refresh.py). Public file;
  // bite.html fetches it only for pass/trial holders or in local demo mode.
  BITE_JSON: '../lake/az/bite-statewide.json',
  TURNSTILE_SITE_KEY: '0x4AAAAAAGt6ruU7rwRtWlMN',  // public site key, widget b4u.fish paid site (b4u.fish + www.b4u.fish); the secret is a Worker secret only
  // Master switch for the hook on FREE pages (index.html loads paid/js/gate.js on the branch only).
  // false = gate.js changes nothing on free pages (no previews, no pass bar, nothing hidden).
  // OFF since Dec 18 2026 (b4u.fish switched to a free, ad-supported model: no paid/trial upsell on
  // the public pages). The paid pass pages (/paid/*) still work for anyone who already has a link.
  PAID_UI_ON_FREE_PAGES: false,
  // Decided Dec 13 2026: free users keep every free feature they have today (bite gauge, ramps,
  // wind, flows, ...). Only 3D and the premium extras are locked. Keep this false.
  // (true would replace free features with locked placeholder boxes.)
  PAYWALL_HIDES_FREE_FEATURES: false,
  PRICE_TEXT: '$1.99/year',
  // Seller and support contact shown on the paid pages (same address as the site's privacy page).
  SELLER_NAME: 'Before You Fish',
  SUPPORT_EMAIL: 'timjones+b4ufish@mail.grokbot.com',
  TRIAL_DAYS: 7,
  // B4UFish App Store link for the iPhone/iPad call to action. Empty until B4UFish is public on the
  // App Store: while empty, every device (iPhone included) is offered the web pass trial.
  APP_STORE_URL: '',
  // "Who's going" plan counts (paid/js/plans.js, SOCIAL.md). false = no button, no chip, no Worker call.
  // Turn on only together with the Worker var SOCIAL_PLANS = "on".
  SOCIAL_PLANS: true,   // ON Dec 13 2026 (Tim OK 8:55 PM): angler counts live
  // 1:1 member chat (paid/js/chat.js, docs/chat-api.md). false = no inbox button, no "Message" links,
  // no chat request from any page. Turn on only together with the Worker var SOCIAL_CHAT = "on".
  // CHAT RELEASE GATE (Tim, Dec 13 2026): keep false until BOTH the web client and the iOS chat client
  // (SocialFlags.chat) work against docs/chat-api.md; web and app chat launch on the same day.
  SOCIAL_CHAT: false,
};
