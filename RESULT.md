# x-web-social-market: marketplace tests and fixes (Dec 15 2026)

Branch `web/social-market-tests-1215` (from `origin/web/social-market`, with origin/main merged in). Pushed, **not merged**.
**The flag stays OFF**: `SOCIAL_MARKET = "off"` in worker/wrangler.toml, `SOCIAL_MARKET: false` in paid/js/paid-config.js
(a test checks both). No deploy, no live or paid calls; every test uses fakes.

## Commits
| commit | what |
|---|---|
| 2a4ae2a | Worker + web fixes: text rules rewritten (contact info, street addresses, prohibited items; "455 kHz" sonar no longer read as a phone number), photos are all-or-nothing and photos only, duplicate listings refused, fewer D1 queries per page, price parsing, stale views, confirm before Mark sold / Remove; `worker/test/market-rules.test.js` (140) |
| a44ddbf | new `worker/test/market-listings.test.js` (25), `market-safety.test.js` (19), `market-helpers.js` |
| 52f1781 | web: client-side photos-only filter (`photoSrc`: no video, javascript:, data:, http or SVG links shown, even if the server sent one); `priceText(0.4)` showed "$0", now "Free"; new `paid/test/market-web.test.mjs` (10) |
| 3aab8f4 | headless Chrome layout test `paid/test/market-chrome.test.mjs` at 320/390/1280; "Back to all listings" link was 18px tall, now a 44px tap target |

## What the tests cover
- **Create / edit / delete**: stored fields only, refused listing leaves nothing behind, bad bodies get a 400 (never a 500), duplicates, edits re-run every check, seller-only, final states, edit races, delete in every state, reports keep their copy.
- **Validation and prices**: Worker rules (140 cases, including prices like `$1,250`, `1250.00`, refusing `12,50`, `1.250`, `1e3` and over-max values); client `parsePrice`, `priceText` and form checks.
- **Contact-seller privacy**: no reply another member can get holds the seller's email, billing name, account id or device. The UI shows only screen name, handle and listing count, even if a reply leaked more. Reporters are never named. Signed-out users get a 401. No mailto/tel links in listings.
- **Spam and abuse limits**: 15 new listings a day, 30 edits an hour, 20 reports a day, one report per listing per member, no self-report or self-block, moderator decisions not undone by the same reporters.
- **Photos only**: video claims refused, video/odd URLs dropped on the server *and* on the client, all-or-nothing claims, shared photos, a provider outage doesn't break browsing.
- **Moderation (fake OpenAI)**: only listing text is sent, our own rules run first (no paid call), violations refused on create and edit, bait-and-switch edits, moderation on with no key means everything waits in review.
- **Product rules**: no water temperature, no layout-maker credits, no video inputs in marketplace files.

## Test counts (Dec 15, ~6 PM)
- Worker (vitest): **428 pass / 0 fail** (17 files; marketplace: 231)
- Web (node --test, paid/test): marketplace files 32/32 pass. Full paid suite **196 pass / 1 fail / 3 skipped**. The one failure is `index-hook-chrome.test.mjs` ("gate.js with the shipped defaults changed the page", homepage, not marketplace code). It was already failing before this job.
- Python (unittest, tests/): **88 OK**
- Headless Chrome, browse / detail / owner detail / sell form / my listings at 320, 390 and 1280: no sideways scroll, nothing off screen, no tap target under 24px, price at 19.2px.

## What remains
- The homepage `index-hook-chrome` gate.js failure needs a look by whoever owns the paid-UI hook (not touched here).
- Photos stay text-only until the catch-photos provider (C3) registers with `registerListingPhotoProvider`; then `SOCIAL_MARKET_PHOTOS` can be turned on.
- Before launch: Tim decides on the flag, the moderation key (`SOCIAL_MARKET_MODERATION`), and the terms/privacy draft in docs.
