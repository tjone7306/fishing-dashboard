# DNS recommendation for the web pass Worker

No DNS lookups or account calls were made for this; it's based on the repo and on Cloudflare's
plan rules as I remember them (Tim should confirm on Cloudflare's docs before acting).

## Where things stand (from the repo)
- The live site is **GitHub Pages** (`.github/workflows/pages.yml` on main, `CNAME` = `b4u.fish`).
  `docs/pages-migration.md` says **DNS stays at GoDaddy**.
- `netlify.toml` and `netlify/edge-functions/geo.js` are leftovers from Netlify hosting. If any
  GoDaddy record still points at Netlify, clean that up separately; it doesn't affect the Worker.
- `~/dev/fishing-dashboard-pages` (Pages-migration worktree) has the same `CNAME` (`b4u.fish`).
- The Worker and site talk through a token in an `Authorization` header with CORS locked to
  `https://b4u.fish`, so the Worker does **not** need to be on a b4u.fish hostname to work.

## Options

### A. `*.workers.dev` (no DNS change) — **use this to launch**
`https://b4ufish-pass.<account>.workers.dev` (set `PAID_CONFIG.WORKER_BASE` and `WORKER_ORIGIN`).
- Pros: zero DNS risk to the live site; works today; free; nothing at GoDaddy changes.
- Cons: a non-b4u.fish URL appears in the browser's network tab and in the unsubscribe link
  (magic links still point at b4u.fish pages); some strict ad/privacy blockers block
  `workers.dev`; cookies would be third-party (irrelevant: we use the header token).

### B. `pass.b4u.fish` as a Worker custom domain, DNS left at GoDaddy
- Not possible on the free plan: Worker custom domains and routes need the zone (b4u.fish) on
  Cloudflare. A plain GoDaddy CNAME to `*.workers.dev` doesn't work (Cloudflare rejects
  unknown Host headers). Subdomain-only zones and CNAME ("partial") setup are Business /
  Enterprise features; Cloudflare for SaaS also needs a zone on Cloudflare.

### C. Move all of b4u.fish's DNS (nameservers) to Cloudflare, then add `pass.b4u.fish`
- Pros: first-party `pass.b4u.fish`; Resend SPF/DKIM, Turnstile and the Worker all managed in
  one place; free plan is enough; option to use a cookie later (not needed).
- Cons: a nameserver change at GoDaddy touches the live site. Records must be copied exactly
  first (GitHub Pages A/AAAA records for the apex and the `www` CNAME as **DNS only / grey
  cloud** so GitHub keeps issuing the HTTPS certificate, plus any MX/TXT records for email and
  the Google site verification). Propagation takes up to 24–48 h; a mistake takes the site
  down. GitHub Pages' "Enforce HTTPS" can lapse briefly if records are wrong.

## Recommendation
**Decided Dec 13 2026 (round 4): launch on workers.dev (A), no DNS change off GoDaddy.** `worker/wrangler.toml`
ships `WORKER_ORIGIN = "https://b4ufish-pass.ACCOUNT_SUBDOMAIN_PLACEHOLDER.workers.dev"`; replace it after the first deploy.

1. **Launch on workers.dev (A).** It needs no DNS change and the code already supports it.
2. **Later, at a quiet time, move nameservers to Cloudflare (C)** if a first-party
   `pass.b4u.fish` is wanted: import the GoDaddy zone, check every record against GoDaddy,
   keep the Pages records grey-cloud, lower TTLs a day before, switch nameservers, check
   `https://b4u.fish` and `deployed-hash.txt`, then add the Worker custom domain
   `pass.b4u.fish` and update `WORKER_BASE`/`WORKER_ORIGIN`.
3. Either way, Resend needs its SPF/DKIM TXT records added wherever DNS lives (GoDaddy now).
