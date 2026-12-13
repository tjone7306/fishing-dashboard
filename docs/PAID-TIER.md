# b4u.fish paid web tier (branch web/paid-tier)

Nothing here is live. Main is untouched; the branch is never merged or deployed by Claude.

## Pieces
| Part | Where | Notes |
|---|---|---|
| Topo assets | `scripts/build_topo_web.py` → `paid/topo/` | heights: raw uint16 LE, gzipped, `ft = min_ft + v*scale_ft`; masks: 1-channel 8-bit PNG; aerials: WebP ≤2048 px; slim `meta.json` with `navd88_minus_srp_offset_ft`, `full_pool_ft`, `grid_datum`. 5.5 MB total, one lake at a time. `--check` verifies decode vs the source. |
| 3D viewer | `paid/3d.html`, `paid/js/viewer.js`, `paid/js/topo-core.js` | three r187 vendored (`tools/vendor-three`). Water plane = lakes.json `elevation_ft` in the grid datum (both are the reporting datum). Tap two points → depth profile. Orbit/drag, tilt (iOS permission from a tap; Android direct; desktop drag). Phones use every 2nd grid point and DPR ≤ 2. |
| Statewide bite + best times | `scripts/bite_statewide.py` (called by `scripts/refresh.py` `write_bite_statewide()`) → `lake/az/bite-statewide.json`; `paid/bite.html`, `paid/js/bite-model.js`, `paid/js/bite-page.js` | 15 lakes (round 5): the 7 in `lakes.json` plus the 8 statewide lakes in `bite_statewide.STATEWIDE_LAKES` (Horseshoe Lake, Lake Mead, Lake Powell, Lake Mohave, Lyman Lake, San Carlos, Lake Havasu, C.C. Cragin), whose weather is already in weather.json; `lakes.json` and the free lake cards stay 7 (app build 43). Jojoba is a 3D patch, not a lake. Each lake's score is `score_day()` fed with that lake's own weather.json block (pressure trend from its station, 06–18 h wind/cloud, forecast hi/lo), built the way the app's `BiteEngine.dayInput` builds it; sun/moon are computed for each lake's own weather.json lat/lon in Arizona time (UTC−7, no DST) by `scripts/sunmoon.py`, a port of the app's `SunMoon.swift`, so all 15 lakes (the 7 Phoenix lakes too) match the app's per-lake behaviour; across the state the times spread ~25 min. The refresh's USNO Phoenix rows are only a cross-check (`astro_check`; a WARN is logged above 3 min). A lake without coordinates, hourly forecast or a weather update in the last 48 h gets `unavailable: "Score unavailable: …"` and no score. Parity: `tests/test_bite_statewide.py` runs the app's 46-case `bite-score-fixture.json` through `score_day()` and reproduces the app engine's Phoenix case. Hour-by-hour index for 05–21 h (solunar overlap, sunrise/sunset, score_day's wind and cloud bands, heat/cold penalty) and the two best 2-hour windows. Public file like lakes.json (on-screen gating only); `lakes.json` is unchanged. Written under `lake/az/` because the daily-refresh workflow already commits that path. |
| Free-page hook | `paid/js/gate.js`, `paid/js/placeholders.js` | **On this branch `index.html` loads it** as one external module line at the end of `<body>` (`<!--b4u-paid-hook-->`); main and the live site are unchanged until Tim merges. **Inert by default:** `PAID_UI_ON_FREE_PAGES = false` → gate.js changes nothing; `PAYWALL_HIDES_FREE_FEATURES = false` → even with the UI on, no free feature is hidden or altered (only locked previews and the success/restore bar are appended). Locked placeholder boxes (no real values); device-aware CTA (iPhone/iPad → app, others → web pass). Success/restore bar: trial/pass holders get links to the paid pages, an ended pass gets "Renew or restore". Tests: `paid/test/index-hook.test.mjs` (jsdom: index.html = main + the hook line, byte-identical DOM with defaults, free sections untouched with the UI on) and `paid/test/index-hook-chrome.test.mjs` (headless Chrome, outside hosts blocked: same page with no hook, a 404 gate.js and the shipped gate.js). |
| Pass page | `paid/pass.html` | trial, sign-in, confirm, buy, claim, manage/cancel, sign out, delete data. |
| Worker | `worker/` | see `docs/STRIPE-SETUP.md`; not deployed. |
| premium.json | `premium.config.json` → `scripts/build_premium_json.py` | **Site only.** |
| Analytics | `paid/js/analytics.js`, `docs/ANALYTICS.md` | off by default. |
| Legal drafts | `docs/drafts/` | live privacy page not edited. |

## premium.json is site-only (the iOS app must never read it)
The B4UFish app must never fetch `premium.json` (or anything about the web pass): a remote
file holding an outside purchase link invites App Review rejection (3.1.1/3.1.3 anti-steering,
2.3.1 hidden features). Web-pass promos live only in `premium.config.json` → `premium.json`,
never in `#cst-sale-bar` or `copperstate-sale.json` (which the app reads).
`python3 scripts/build_premium_json.py --check` fails if web-pass wording shows up in either.
**Needs Tim's sign-off:** this is an exception to the Dec 12 rule that every site promo must
also show in the app; web-pass promos must not.

## Honest gating
Bite scores, flows, wind, ramps and clarity are public in `lakes.json` (app build 43 reads them)
and in `index.html` `#bs-data`. Hiding them on screen is honor-system only. Only the 3D files
(private R2 behind the Worker) are truly gated.

## Two-device limit (soft)
A pass (or trial) works on up to 2 browsers at a time. Code: `worker/src/devices.js`, `paid/js/pass.js`.
- Each browser makes a random id (`b4u_device_v1` in localStorage; random only, no fingerprinting) and
  sends it as `X-B4U-Device` on every Worker request (CORS allows the header).
- `/auth/confirm` puts the id at the front of the record's `devices` list (newest 2 sign-ins). The same
  device signing in again only moves to the front; a third device bumps the oldest.
- Refresh, checkout, claim, portal, delete and `/topo/*` refuse an unlisted id (or no header, once the
  record has a list) with 401 `{error:'device_removed'}`. The pages then say "You were signed out
  because your pass was used on another device" with "Sign in again".
- Records from before the limit (no `devices` field) are not limited until their next sign-in.
- Trial / paid status belongs to the email's account, so a new device gets the same status.
- Every magic-link email has "Not you? Sign out other devices": a signed (HMAC), single-use (KV
  `so:<nonce>`, deleted on use), 24-hour link to `paid/pass.html#signout=...`. Opening it only shows a
  Confirm button; the POST `/devices/signout` keeps the confirming browser only if it is listed AND has
  a valid token for that account, otherwise it signs out every device. Rate limited like `/auth/start`.

## Signed-in name, screen name and friendly lines
Code: `worker/src/profile.js`, `paid/js/pass.js` (cache), `paid/js/friendly.js`, `paid/js/pass-page.js`.
- **Name shown:** screen name, else the name typed at Stripe Checkout, else a masked email
  (`ba…@example.com`: at most 2 characters, never the whole local part). The full email is never in a
  Worker answer or in the cache. Every page sets the name with `textContent`.
- **Screen name:** picked on the pass page, saved with `POST /account/profile` (token + device check,
  20 changes an hour). Cleaned on the Worker: NFKC, control and HTML characters (`< > & " ' \ \``)
  removed, whitespace collapsed, 2 to 24 characters, at least one letter or number, no links / emails /
  phone numbers, a small profanity list (whole-word for words that sit inside fishing words), a few
  reserved names. Not unique (it is only ever shown to its owner today).
- **Checkout name:** `customer_details.name` on `checkout.session.completed` (webhook or `/claim`);
  accounts from before this fill in from `customer_name` on their next `invoice.paid`.
- **Answers:** confirm, refresh, claim and refund carry `profile {screen_name, display_name,
  name_source, friendly}`. `pass.js` caches it under `b4u_profile_v1` (separate from the token) so a
  cached token still has a name; the cache goes whenever the token goes (sign out, delete, any 401,
  `device_removed`) and is ignored for another account's token.
- **Where it shows:** pass page ("Signed in as"), the status note already in the bite and 3D top bars,
  and the pass bar on the home page. No new top-bar element (see REPORT, layout decision).
- **Friendly lines:** only for a signed-in person with a screen name and "Friendly messages" on (switch
  on the pass page, default on, stored on the account as `friendly_off` so it follows both devices).
  A named line on every kind of day. `classifyDay` names the bite tier (peak, good, fair, tough, skip)
  and, when one applies, the weather warning **together**, so neither hides the other: windy is a day
  wind of 15 mph or more or any hour of 20 or more; cold is a forecast high of 55 °F or less
  (refresh.py's own "cold" cut-off). Kinds: the five tiers; `<tier>_cold` and `<tier>_windy` for each
  tier (e.g. "bite's strong but it's cold out there"); `strong_cold_windy` (peak or good, cold and
  windy) and `cold_windy` (fair, tough or skip, cold and windy); plain `cold` / `windy` only when a day
  has weather but no tier or score. Weather kinds get the blue heads-up border (`paid.css` matches
  `data-kind` ending in `cold` or `windy`). One line per lake per day (hash of date + lake + kind).
  No line says "today", so `bite.html` shows one for whichever day is picked; the home page shows one
  under the bite headline on `index.html` (added by `gate.js`; the page's own markup is unchanged).
- **Name elsewhere:** see "Name in copy" below.
- Tests: `worker/test/profile.test.js`, `worker/test/name-copy.test.js`, `paid/test/screen-name.test.mjs`.

### Name in copy (greetings)
Greetings use the **screen name only**, and only while "Friendly messages" is on; without one the
copy simply has no name. A Checkout name is a full billing name (reads like a bank) and the masked
email would greet someone as "ba…@example.com". The "Signed in as" line keeps the full fallback.
- Sign-in link email and trial-reminder email: "Hi <name>," as the first body line
  (`profile.js greetingName`, escaped in HTML; cleaned of markup and line breaks in the text part).
  Never in a subject line.
- Pass page: "Welcome back, <name>." after a sign-in link, "Thanks, <name>. Your web pass is active."
  after Checkout, "Saved. <name> it is." after saving a screen name; first sign-in says "Pick a screen
  name below...". All set with `textContent`.

## Build pipeline (branch only)
`scripts/build_site.sh` now also writes `_site/premium.json` and excludes `worker/`, `tools/`,
`ops/`, `tests/`, `paid/test/`, `paid/topo/` (served from R2 in production), `node_modules`,
`package*.json`, `premium.config.json`. No GitHub Actions were added.

## Local demo
    python3 tools/serve_local.py --seconds 600
    open http://127.0.0.1:8765/paid/3d.html?lake=bartlett     # demo mode: no Worker, no pass check
    # QA: ?pick=c1,r1,c2,r2 draws a cross-section between grid cells

## Tests
    (cd paid/test && npm install)            # jsdom, dev only (paid/test is not published)
    node --test paid/test/*.test.mjs         # topo math, gate + index hook, pass token, analytics, bite model
    cd worker && npm install && npx vitest run   # Worker, Stripe, trial, reminder, paid event
    python3 -m unittest discover -s tests    # premium.json generator, analytics sanity check
    python3 scripts/build_topo_web.py --check
    python3 scripts/build_premium_json.py --check
    python3 ops/analytics_sanity.py --selftest

## Deploy order (Tim, later)
See `~/dev/b4ufish-webpaid-RESULT.md` checklist and `docs/PAID-TIER-SETUP.md`.
