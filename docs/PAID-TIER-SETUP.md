# Setting up the web pass services (Tim)

Nothing here has been done; no accounts exist. Order matters.

1. **Cloudflare** (free plan; R2 needs a card on file):
   - `cd worker && npm install && npx wrangler login`
   - `npx wrangler kv namespace create ACCOUNTS` → put the id in `wrangler.toml`.
   - `npx wrangler r2 bucket create b4ufish-topo` (private) → `bash worker/scripts/upload-topo-r2.sh`.
   - Turnstile: add a widget for `b4u.fish` → site key into `paid/js/paid-config.js`
     `TURNSTILE_SITE_KEY`; `npx wrangler secret put TURNSTILE_SECRET_KEY`.
   - `npx wrangler secret put HMAC_SECRET` (64 random hex chars, e.g. `openssl rand -hex 32`).
   - `npx wrangler secret put ACCOUNT_ID_SECRET` (a **different** `openssl rand -hex 32`; never rotated).
     Keep both values in the password manager: see `docs/RUNBOOK-KEYS-AND-REFUNDS.md` §3.
   - Optional per-IP limit with no code: Security → WAF → Rate limiting rule on
     `/auth/start` and `/restore` (e.g. 20 requests / 10 min per IP). Cloudflare counts this
     itself; the Worker stores no IPs.
2. **Resend**: DONE (Dec 13, 2026). `b4u.fish` is verified (us-east-1, DNS at GoDaddy) in Resend team
   "tjones7306". Sending-only key "b4u.fish paid site", restricted to b4u.fish, is stored on the Mac mini at
   `~/.b4ufish-resend-key` (never committed); at deploy run `npx wrangler secret put RESEND_API_KEY`.
   `EMAIL_FROM` in `wrangler.toml` is `b4u.fish <pass@b4u.fish>`, on the verified domain.
3. **Stripe**: `docs/STRIPE-SETUP.md` (test mode first).
4. **Deploy the Worker**: `npx wrangler deploy` → note the workers.dev URL; set
   `PAID_CONFIG.WORKER_BASE` and `WORKER_ORIGIN` to it (see `docs/DNS-RECOMMENDATION.md`).
5. **Firebase**: in the existing project, add the `paid_events` rules from `docs/ANALYTICS.md`;
   put projectId/apiKey in `paid/js/analytics-config.js` (+ `wrangler.toml` vars for the server
   `paid` event). **PostHog**: create a project (US cloud), project key into the same file,
   personal API key (read) into `ops/analytics-sanity.env`. **Cloudflare Web Analytics**: add a
   site, token into `analytics-config.js`. Set `enabled: true` only after the privacy text is live.
6. **Legal**: approve `docs/drafts/privacy-draft.md` and `docs/drafts/terms-draft.md`; publish
   them (privacy page update + `paid/terms.html`).
7. **Decisions (settled Dec 13 2026, round 4):** price **$1.99/year** (matches the app);
   free users keep every free feature (`PAYWALL_HIDES_FREE_FEATURES` stays `false`; only 3D and
   the premium extras are locked); 7-day no-card trial, no demo lake; **US only**; refunds **on
   request**, through the Stripe customer portal or by hand; launch on **workers.dev** with no DNS
   change at GoDaddy. Still open: the premium.json/promo exception, and when to turn on
   `PAID_UI_ON_FREE_PAGES`.
8. **Go live**: merge via a reviewed PR (check the Netlify app isn't still linked, or a deploy
   preview may build). The `gate.js` hook is already in index.html on the branch and stays inert
   until `PAID_UI_ON_FREE_PAGES` is set to `true` in `paid/js/paid-config.js`.

## Production accounts (decided Dec 13 2026)

- **Cloudflare:** production uses the Gmail account **Tjones7306@gmail.com's Account**, id `238a18590070767cee7671635f98a9e3` (the one wrangler is logged into), not the Yahoo-verified account. The Worker, KV, R2 and the Turnstile widget "b4u.fish paid site" (b4u.fish, www.b4u.fish; site key in `paid/js/paid-config.js`) all live there.
- **Stripe:** the **Limit Lock live account** (`acct_1TQuWUKMvGuQXOHE`), live price `price_1UmITrKMvGuQXOHEvEo8HHJn` ($1.99/year). The customer portal login page is enabled; its URL is `portal_login_url` in `premium.config.json`.
- Secrets (live Stripe restricted key, Turnstile secret, Resend key) are never committed; they go in with `wrangler secret put`.


## Deployed (Dec 13 2026)

- Worker `b4ufish-pass` at https://b4ufish-pass.b4ufish.workers.dev (workers.dev subdomain `b4ufish`), KV `ACCOUNTS` ac4cc6de63674dc78f34d13aefaee935, R2 bucket `b4ufish-topo` (33 topo files).
- Worker secrets set: STRIPE_SECRET_KEY (live restricted key), STRIPE_WEBHOOK_SECRET, HMAC_SECRET, ACCOUNT_ID_SECRET, RESEND_API_KEY, TURNSTILE_SECRET_KEY. Copies are in mode-600 files on the Mac mini (~/.b4ufish-*), never committed.
- Live Stripe webhook endpoint we_1UmJ92KMvGuQXOHEXW8Zq3mt -> /stripe/webhook (7 handled events).

