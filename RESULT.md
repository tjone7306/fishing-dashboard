# x-web-perf AGY: b4u.fish page performance, SW caching & tap targets (Dec 15 2026)

Branch `web/perf-1215-agy` (from `web/perf-1215` `c55f4da`, 3 commits ahead of `origin/main` `41b8aaf`, which includes `web/a11y-perf-audit-1215`). Local verification only: nothing was merged to `main`, deployed, published, or force-pushed; no generated data files were hand-edited; no live/paid APIs or secrets were touched.

## Before / After Numbers (Headless Chrome, Local Static Server)

Measured with `tests/perf_audit.mjs` on a local gzip server serving `Cache-Control: public, max-age=600` (matching GitHub Pages) with zero external network requests. Mobile profile: 390×844 viewport, 1.6 Mbps down / 750 Kbps up, 150 ms RTT, 4× CPU throttle, 5-run medians (`/` re-verified after the final `.pick` idempotency fix).

| Page | Metric | Before (`c55f4da`) | After (`web/perf-1215-agy`) | Delta |
|---|---|---:|---:|---:|
| `/` (homepage) | **CLS** | **0.1441** | **0** | **-0.1441** |
| `/` | **heroReady** | **997 ms** | **382 ms** | **-615 ms (-62%)** |
| `/` | **fcstReady** (7 badges) | **997 ms** | **450 ms** | **-547 ms (-55%)** |
| `/` | `weather.json` fetch window | 438–740 ms | 181–484 ms | **-257 ms earlier** |
| `/` | 3rd-party requests pre-`load` | **6** | **2** | **-4** (Firebase + geojs moved post-`load` idle) |
| `/` | DCL / `load` | 967 / 977 ms | 925 / 928 ms | -42 / -49 ms |
| `/` | FCP / LCP (`div.hx-hl`) | 300 / 300 ms | 304 / 304 ms | ~flat |
| `/lake/az/` | 3rd-party requests pre-`load` | 1 | **0** | -1 (`geojs.io` deferred post-`load` idle) |
| `/lake/az/roosevelt/` | LCP `map.svg` priority / 3p pre-load | `Low` / 1 | **`High` / 0** | Promoted LCP image + 0 pre-load 3p |
| `/lake/az/lake-pleasant/` | LCP `map.svg` priority / 3p pre-load | `Low` / 1 | **`High` / 0** | Promoted LCP image + 0 pre-load 3p |
| `/lake/az/alamo/` | LCP `map.svg` priority / 3p pre-load | `Low` / 1 | **`High` / 0** | Promoted LCP image + 0 pre-load 3p |
| `/paid/pass.html` | **CLS** | **0.0892** | **0** | **-0.0892** |
| `/paid/pass.html` | **DCL / `load`** | **815 / 821 ms** | **522 / 597 ms** | **-293 / -224 ms (-36% / -27%)** |
| `/paid/bite.html` | DCL / `load` | 653 / 653 ms | 593 / 649 ms | -60 / -4 ms |
| `/paid/3d.html` (locked) | **LCP** (`p`) | **1504 ms** | **696 ms** | **-808 ms (-54%)** |
| `/paid/3d.html` (locked) | **DCL / `load`** | **1486 / 1495 ms** | **675 / 709 ms** | **-811 / -786 ms (-55% / -53%)** |
| `/paid/3d.html` (locked) | **Own transfer weight** | **188.4 KB (15 req)** | **49.1 KB (14 req)** | **-139.3 KB (-74%)** (`three-lite.min.js` deferred) |

Desktop 1280×800 sanity check (3-run medians after): `/` CLS `0.0006` (hero `399 ms`, fcst `460 ms`, 7 badges), `/lake/az/roosevelt/` CLS `0`, `/paid/pass.html` CLS `0`, `/paid/3d.html` CLS `0` (`49.1 KB`).

### Service Worker (`sw.js`) Correctness (Live Chrome Check)

| Check | Before (`b4u-fish-v5`) | After (`b4u-fish-v6`) |
|---|---|---|
| Daily lake `map.svg` fresh online (under `max-age=600`) | `false` (`V1 (STALE!)`) | **`true` (`V2 (fresh)`)** |
| Daily `*.json` fresh online (under `max-age=600`) | `false` | **`true`** |
| Daily lake `map.svg` available offline | `true` | **`true`** |
| Daily `*.json` available offline | `false` | **`true`** |
| Cache-busted `?t=` skipped | `true` | **`true`** |
| Missing `404` not cached | `true` | **`true`** |

### Remaining Small Tap Targets (`browser_audit.mjs`, 13 Pages × 3 Widths: 320 / 375 / 430 px)

| Audit Counter (39 page×width checks) | Before (`c55f4da`) | After (`web/perf-1215-agy`) |
|---|---:|---:|
| Tap targets under 44 px (`tap`) | **21** (7 per width: 6 on `/paid/3d.html`, 1 on `/paid/terms.html`) | **0** |
| Tap targets under 24 px (`tapUnder24`) | **12** | **0** |
| Horizontal overflow (`overflow`) | 0 | **0** |
| Contrast failures (`contrast`) | 0 | **0** |

## What Landed

1. **Homepage (`index.html`) — CLS 0.144 → 0, faster hydration, zero pre-load Firebase bloat**
   - **Preload weather without double-fetching**: added `<link rel="preconnect" href="https://tjone7306.github.io" crossorigin/>` and started `window.__b4uWxP = fetch(weather.json, {cache:'no-cache'})` in `<head>` (reused by the 7-day script; avoided `<link rel="preload" as="fetch">` which double-fetches when cache modes differ).
   - **CLS reservations**: breakpoint `min-height` on `#fcst-7day` (`215px` / `<=760px: 433px` / `<=420px: 634px`), `.hx-now-d { min-height: 2.6em }`, `.sort-bar { min-height: 44px }`, and `.hx-line-space .hx-copy::after` repeat-visit space reservation (cleared via `:has(> .hx-hl + *)`).
   - **Early hydration**: dispatched `b4u:data` right after `#bs-data` so hero bite score and hourly chart hydrate ~615 ms earlier instead of waiting on `DOMContentLoaded`; ran lake-shapes and tournament-badges scripts inline; seeded `#fcst-7day` synchronously from `#bs-data` with live `weather.json` upgrade.
   - **Forecast upgrade correctness**: reordered `showLive(d)` to call `renderDaily(d.daily)` before dispatching `fcst7day-ready`, kept the `MutationObserver` attached, and made `decorateOutlookTiles()` idempotent so `.fcst-bs` badges and `.pick` stay intact on repeat runs.
   - **Honest initial markup**: replaced stale hardcoded summer placeholder values in the hero with `&mdash;` / `Moon` / empty SVG frame.
   - **Lazy Firebase visit beacon**: replaced static top-level Firebase ESM imports (~135 KB gzip on gstatic) with dynamic `import()` inside `load` + `requestIdleCallback`, gated on `!localStorage.getItem(_vk)` (0 KB on repeat daily visits).
   - **Parallel gate module preload**: added `<!--b4u-perf-preload-->` (`<link rel="modulepreload">` for `/paid/js/gate.js` + its 5 static imports) ahead of `pv.js` so all 6 gate modules download in one parallel wave on HTTP/1.1.
   - **Tap target**: `.fcst-detail-close` widened to 44×44 px with `type="button"` on all branches.

2. **Lake Pages & Site-Wide Beacon (`lake/az/*/index.html`, `pv.js`, `scripts/refresh.py`, hub/help/embed pages)**
   - Promoted each lake guide's LCP `<img src="map.svg">` with `fetchpriority="high"` (and removed `decoding="async"` on that LCP image).
   - Updated `/pv.js` script tags across all pages and `scripts/refresh.py` (`PAGEVIEWS_BEACON`) to `defer fetchpriority="low"`.
   - Deferred `geojs.io` lookup in `pv.js` until `window.load` + `requestIdleCallback` with `priority: "low"` on both `fetch()` calls (while registering `pagehide` immediately).
   - Added `loading="lazy" decoding="async"` to the hidden `#installed-note` image in `add-to-home/index.html`, and explicit `width`/`height` attributes in `cst-sale-bubble.js` (`36×36`, `decoding="async"`) and `satellite/index.html` (`52×52`).

3. **Service Worker Caching (`sw.js` `b4u-fish-v6`) & Cache Headers Note**
   - **Why `_headers` / `netlify.toml` were not changed**: the live site deploys to GitHub Pages (`.github/workflows/pages.yml`; `scripts/build_site.sh` excludes `netlify.toml`), which ignores `_headers` and `netlify.toml` and serves `Cache-Control: max-age=600` on every asset.
   - **Fix in `sw.js` (`b4u-fish-v6`)**: routed daily lake maps (`/\/map\.svg$/`) and daily data (`json|gpx|webmanifest|txt|xml`) through `networkFirst(e, req, null, true)` with `fetch(req.url, { cache: 'no-cache' })` so browsers revalidate via conditional HTTP requests online (never serving stale levels/maps from the 10-minute browser cache or SW cache) while still serving cached copies offline.
   - Wrapped cache writes in `e.waitUntil(...)`, bypassed `/sw.js` and `/deployed-hash.txt`, and added a bounded cache-first store (`b4u-fish-sat-v1`, max 24 entries) for immutable date-named `sat/<lake>/<YYYY-MM-DD>.jpg` files.

4. **Paid Pages & Tap Targets (`paid/js/viewer.js`, `paid/3d.html`, `paid/pass.html`, `paid/bite.html`, `paid/terms.html`, `paid/js/gate.js`, `paid/js/anglers.js`)**
   - **Lazy 3D engine**: `paid/js/viewer.js` now dynamically imports `../vendor/three-lite.min.js` only after `refreshPass()` confirms entitlement, in parallel with `loadManifest()` and `loadLevels()` — cutting locked `/paid/3d.html` payload by 139.3 KB (-74%) and LCP by 808 ms (-54%).
   - **Module preloads & CLS fix**: added `<link rel="modulepreload">` for static ES import graphs in `paid/3d.html`, `paid/pass.html`, and `paid/bite.html`; reserved `#features` `min-height` in `paid/pass.html` (CLS `0.0892` → `0`).
   - **Remaining tap targets (21 → 0)**: expanded `paid/3d.html` 44 px touch-target rules to `@media (pointer:coarse), (max-width:768px)` (including `.pbar` controls `min-width:44px`, disclosure `<summary>` blocks, and `#lock .card a:not(.btn)`); added `navlinks` class to the privacy link in `paid/terms.html`; set 44 px height on `.b4u-pass-bar a` (`paid/js/gate.js`) and `BTN_CSS` (`paid/js/anglers.js`); persisted repeat-visit hero line hint (`b4u_hero_line`) in `paid/js/gate.js`.

5. **Tests & Measurement Tooling**
   - **`tests/test_web_perf.py` (new, 11 static guard tests)**: protects Firebase lazy import, `b4u:data` early hydration, CLS CSS reservations, forecast upgrade & idempotency, weather preload + `gate.js` modulepreloads, lake `map.svg` `fetchpriority="high"`, `pv.js` deferral, no render-blocking `<head>` scripts, image sizing/lazy attributes, lazy `three-lite.min.js` + paid modulepreloads, `sw.js` v6 freshness/safety, and 44 px tap targets.
   - **`tests/perf_audit.mjs` (new)**: local-only headless Chrome CDP performance and live SW freshness/offline verifier.
   - **`tests/test_a11y_perf.py`**: stripped HTML comments in `strip_scripts()` to fix the pre-existing false positive in `test_no_nested_interactive_elements` on a commented-out link in `widgets/index.html`.

## Verification

- `python3 -m unittest discover -s tests -v`: **103/103 pass** (was 91 pass, 1 pre-existing fail).
- `node --test paid/test/*.test.mjs`: **117 pass, 0 fail** (50 skipped because `jsdom` is not installed offline; includes headless Chrome tests `index-hook-chrome.test.mjs` and `index-hook-r4-chrome.test.mjs`).
- `python3 scripts/sync_copperstate_sale.py --check`: `in sync (active=False)`.
- `bash scripts/build_site.sh && python3 tests/site_audit.py _site`: builds cleanly (`_site` removed after check), 0 meta issues, 0 lake issues, only the 1 pre-existing known link entry (`paid/3d.html` `./pass.html#signin`).
- `node tests/browser_audit.mjs` (13 pages × 320 / 375 / 430 px): `overflow=0, tap=0, tapUnder24=0, contrast=0`.

## Remaining Follow-Ups (Not Changed Here)

1. **Tree-shaking `paid/vendor/three-lite.min.js` (564 KB raw / 143 KB gzip)**: locked visitors no longer download it, but entitled 3D users still load the full bundle; tree-shaking requires a bundler build step.
2. **Homepage lake `<details>` cards**: still use JS click interception on `<summary>` to navigate to guide pages (already flagged for Tim in `v-b4uweb-a11y-perf`).
3. **`cst-logo.png` (60 KB PNG)**: referenced under a fixed filename by the external partner embed (`cst-sale-bubble.js`), not loaded on `index.html`.

## Commits

- `f8ebf1a` Improve b4u.fish page performance, sw.js freshness, and remaining 44px tap targets
- (this commit) `RESULT.md` with before/after Chrome perf, SW, and tap-target audit numbers
