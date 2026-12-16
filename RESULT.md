# z-web-review-followups (Dec 15 2026): AGY web review follow-ups

Branch `web/agy-review-followups-1215`, from `origin/web/agy-review-1215` (633f4a2). Not merged, nothing
deployed or published, no force-push. Every suite ran with outbound network blocked (macOS sandbox) and fakes only.

## What was fixed

| Finding | Commit | Fix | New tests |
|---|---|---|---|
| 5: big blank gap on phones when no forecast loads | `09107fe` | When every forecast source fails and only the one-line NWS link shows, the 7-day grid gets the `fcst-none` class, and `#fcst-7day.fcst-none{min-height:0}` drops the 634 / 433 / 215 px reservation. When tiles render, the class comes off and the reservation stays, so the normal path has no new layout shift. | 4 (`tests/test_review_followups_1215.py`; two run the page's own 7-day script in node against a fake DOM: all sources down releases the space, seeded tiles keep it) |
| 8: `/satellite/` tap targets and contrast | `04ab626` | Leaflet zoom +/- buttons are now 44 x 44 px (they were 30 x 30). The attribution text is 12 px, on a .92 white panel, and the link colour is `#00506f` (the link was 3.31:1). Headless audit before: tap<44 = 2, contrast = 1. After, at 320, 375 and 430 px: 0 overflow, 0 tap, 0 small text, 0 contrast. | 2 (same file) |
| 3: the daily-refresh conflict path threw away the new social report | `6430fe8` | New `scripts/keep_social_report.py`. On a rebase conflict the workflow saves this run's `data/social_reports.json` (only if it is a valid schema-v1 report), resets, re-runs refresh, then puts the report back only if it is strictly newer (by `generated`) than main's copy. It never fails the job. With `SOCIAL_REPORTS_ENABLED` off there is no file, so nothing changes. | 13 (`tests/test_keep_social_report.py` 11; `tests/test_daily_refresh_conflict_git.py` 2: runs the workflow's real "Commit if changed" bash in throwaway local git repos with a conflicting push, then checks that main ends up with the visitor change, the refresh and this run's report) |
| Copy lint (new) | `2a403ae` | New `tests/test_site_copy_lint.py`. It fails if any served site file (HTML, JS, JSON, manifest, SVG, XML, TXT, GPX; the same scope as `build_site.sh`) mentions water temperature in any wording, or carries a layout-maker or tool credit ("by Claude", "AntiGravity", "by B4U.FISH", "made/built/designed with ..."). Comments are ignored; script strings are checked. The site passes it today. | 5 |

## Test counts (network blocked)
- **Python:** 244 tests OK (220 on 633f4a2 + 24 new).
- **Worker:** 197/197 (vitest, using node_modules borrowed through a temporary symlink, which was removed afterwards).
- **paid JS:** 161 pass, 0 fail, 3 skipped. I left out the two `*chrome*` files to keep headless Chrome runs few, and none of
  my changes touch `paid/`. `gate.test.mjs` failed only while the borrowed node_modules symlink was in place (its
  repo walk read the symlink as a file); with the symlink gone it passes 14/14.
- **Headless Chrome:** 2 runs in all, both `/satellite/` only (before at 375 px, after at 320/375/430). They used the clone-safe launcher from
  `web/chrome-clone-cleanup-1215` (fb0612a), copied read-only into my scratch, so no code_sign_clone was left behind and no Chrome process was left running.

## Left for Tim (not changed here)
1. **Photos R2 bucket (finding 1): still blocks merge.** `worker/wrangler.toml` binds `MEDIA` to `b4ufish-media`, which
   does not exist yet. Before merging, either create the bucket or comment the binding out.
2. **Social JSON is public by design (finding 2).** `data/social_reports.json` is published once `SOCIAL_REPORTS_ENABLED` is on.
3. **First-visit counts may dip slightly (finding 4)**, because the Firebase beacon now waits for load plus idle.
4. **The stand-alone `emit_lakes_json.py` judges staleness by the page's own time (finding 6).** Live output is unchanged.
5. **The satellite tests ran on stand-in modules (finding 7).** The real numpy/rasterio path only runs in GitHub.
6. Minor, seen while fixing finding 8: the satellite viewer's date-tick buttons (`.ticks button`, shown only after you
   open a lake) are 32 px tall. They sit edge to edge under the slider, which is the main control (44 px), so I left them.
7. Behaviour note on finding 5: if the page has no embedded `by_day` seed and the live forecast is slow, the space
   stays reserved until every fallback has failed. It then collapses once, to the one-line NWS link. That is the only shift,
   and it happens only on that failure path.

---

# Previous: y-web-agy-review RESULT (633f4a2)

# y-web-agy-review: review of the AGY web branches and the social test branches (Dec 15 2026)

Branch `web/agy-review-1215` (from `origin/main` c6f8c72). Nothing merged to main, nothing deployed, no
force-push. All the test runs below used fakes only. Python and Worker suites were also run inside a macOS
sandbox that blocks every outbound connection except localhost, so "no live calls" is checked, not assumed.
The paid JS suite was run outside that sandbox, because headless Chrome cannot start inside it.

## Verdicts

| Branch | Head | Verdict | Conflicts vs main |
|---|---|---|---|
| `web/scripts-tests-1215-agy` | 7f8831c | **Ready** | none (it does replace main's RESULT.md) |
| `web/docktalk-social-1215-agy` | bd53bd2 | **Ready with my fixes** (raw branch: needs work, filter gaps) | none (RESULT.md only) |
| `web/perf-1215-agy` | dcb4298 | **Ready with my fixes** (raw branch: conflicts with every daily refresh) | `index.html` (the `#bs-data` line) |
| `web/social-alerts-tests-1215` | 924b8d9 | **Ready** for merge with flags off | none |
| `web/social-derby-tests-1215` | b5daf46 | **Ready** for merge with flags off | none |
| `web/social-photos-tests-1215` | 85d13fe | **Needs a Tim step before merge**: the R2 bucket (see below) | none |
| `web/social-market-tests-1215` | e94e4d2 | **Ready** for merge with flags off | none |

**This branch = the three AGY branches combined, with the review fixes on top.** scripts-tests and docktalk
merged cleanly; perf needed the one `index.html` line resolved. Main's RESULT.md was kept each time, and each
AGY RESULT.md is still on its own branch. If Tim wants the AGY work, merge this branch rather than the three
raw branches.

## Combined-branch commits

- `eac7c6d` tests: the Dec 13 "top window can differ" check now reads the saved Dec 13 sample. **It was failing
  on main.** It read the live `bite-statewide.json`, which is regenerated every day, and some days all lakes
  really do share one best window.
- Merges: scripts-tests-agy, then docktalk-agy.
- `99c87e6` social reports fixes (6 new tests in the new file `tests/test_social_reports_review.py`):
  - **Lakes in other states were getting through.** Sponsor and town words such as "Phoenix Boats", "Mesa
    Tackle" and "Peoria" made Lake Roosevelt WA, Canyon Lake TX and Lake Pleasant NY videos count as Arizona.
    Now, when a post names the other lake's area, its title must say Arizona/AZ (or name an Arizona place) to
    count.
  - Titles like "Texas rig at Saguaro" are no longer thrown out as being from another state.
  - **More water-temperature wordings are now dropped** (product rule): "low 60s", "mid-50s water", "the water
    is 61", "water's 58", "water warming/cooling", "cold water". Plain technique tips still pass.
  - The per-lake failure log now removes API keys from what it prints.
  - Comment in the hook: never add a YouTube embed, thumbnail or player to the card (catch media is photos
    only). The card is text plus a link out, so it does not break that rule today.
- `b60c759` merge of perf-agy:
  - **index.html conflict resolved:** kept main's regenerated `#bs-data` line. The early `b4u:data` dispatch now
    sits as the first statement of the next script, one line away from `#bs-data`. I simulated a future daily
    refresh: it merges cleanly with this branch, while the raw perf branch still conflicts.
  - `tests/test_web_perf.py` updated to match.
  - The early `weather.json` fetch can no longer log "Uncaught (in promise)" when offline.
  - `sw.js`: a failed cache write (`waitUntil` throwing) can no longer turn a good network response into the
    offline fallback.

## Checks on the combined branch (HEAD b60c759, before this RESULT commit)

- **Python:** 220 tests OK, with network blocked. Main is 83 tests, 1 failing; that failure is fixed above.
- **Worker:** 197/197 with network blocked.
- **paid JS:** 164 pass, 0 fail, 3 skipped (same as main).
- **Other checks:**
  - `sync_copperstate_sale.py --check`: in sync.
  - `emit_guides_json.py --check`: up to date.
- **Headless Chrome** (`tests/browser_audit.mjs`, 15 pages at 320/390/1280: home, lake index, 5 lake guides,
  privacy, add-to-home, widgets, satellite, pass, bite, 3d, terms):
  - No sideways scroll anywhere.
  - Tap targets under 44 px: **72 on main, 11 on this branch.** The 11 left are 5 on `/paid/3d.html` at desktop
    width with a mouse, and 2 per width on `/satellite/`. Both were there before this work and no branch touches
    them.
  - Text under 12 px and contrast are unchanged from main.
  - Key facts are still in large type.
- **Dock Talk card turned on** (`--force-on` with the fixture data): 0 issues at 320/390/1280 on Saguaro and
  Alamo (overflow, tap, small text, contrast).

## Test counts per branch (each run in its own scratch checkout)

| Branch | Python | Worker | paid JS (pass/fail/skip) |
|---|---|---|---|
| main c6f8c72 | 83 (1 fail, fixed here) | 197/197 | 164/0/3 |
| docktalk-agy | 130 OK | 197/197 | 164/0/3 |
| perf-agy | 103 OK | 197/197 | 164/0/3 |
| scripts-tests-agy | 147 OK | 197/197 | 164/0/3 (one Chrome flake on the first run, clean on rerun) |
| social-alerts | 83 OK | 323/323 | 194/0/3 |
| social-derby | 83 OK | 294/294 | 198/0/3 + 1 Chrome flake, clean on rerun |
| social-photos | 83 OK | 380/380 | 190/0/3 + 1 Chrome flake, clean on rerun |
| social-market | 88 OK | 428/428 | 197/0/3 |

**Flaky tests** (fail only when the Mac is heavily loaded; clean on rerun):
- `paid/test/index-hook-chrome.test.mjs` "page renders the same with no hook, a failed gate.js…" (timing).
- On the alerts branch: `alerts: routes > caps subscriptions per account, also under a parallel burst` returned
  `rate_limited` once under load. It passed 3 of 3 times on rerun with network blocked.

No test on any branch left the checkout dirty.

## Trial merges

- **Each branch into main:** only perf-agy conflicts (`index.html`, the `#bs-data` line that is regenerated
  several times a day). Fixed on this branch.
- **The three AGY branches together:** only RESULT.md (all three replace it) plus that same `index.html` line.
- **Social branches with each other:** they conflict in the shared hook points, so merge them one at a time and
  resolve by keeping both sides.
  - Every pair conflicts in: `RESULT.md`, `paid/js/paid-config.js` (each adds its own flag), `paid/pass.html`
    and `worker/src/index.js` (each adds its route, import and cron line).
  - Also `worker/wrangler.toml` for alerts with derby and alerts with market, `paid/bite.html` for alerts with
    derby, and `worker/package.json` for derby with photos (e2e script lines).
- **docktalk-agy with each social branch:** `paid/js/paid-config.js` and RESULT.md only.
- **Migrations do not collide:** 0100 alerts, 0200 derby, 0300 photos, 0400 market.

## Flags, secrets, live calls, product rules

- **Flags still off in every branch:**
  - Web side: `SHOW_SOCIAL_REPORTS`, `SOCIAL_ALERTS`, `SOCIAL_DERBY`, `SOCIAL_MEDIA` and `SOCIAL_MARKET` are all
    false.
  - Worker side: the matching variables are all "off". `SOCIAL_PLANS` on is from main.
  - Docktalk's workflow step only runs when the repo variable `SOCIAL_REPORTS_ENABLED == 'true'`, and it cannot
    fail the refresh.
  - The cron work is gated on its flag in each Worker (`alertsCron`, `derbyCron`, `mediaCron`, `marketCron`). No
    new cron triggers are switched on; each branch leaves them commented out for Tim.
  - The alerts push service worker is scoped to `/paid/alerts-push/`, so it never takes over `/sw.js`.
- **Secrets:** the added lines in all 7 branches were scanned for key patterns and secret files. The only hit is
  the public Firebase web apiKey, which is already on main and was just moved.
- **Live calls:** none. Every Python and Worker suite passed with outbound network blocked.
- **Product rules:**
  - No mention of water temperature anywhere a user would see it. The only matches are filter code and the
    instruction to the summarizer.
  - No layout-maker credits.
  - Photos and marketplace both refuse video in code, with tests.
  - Key facts are not shrunk: perf only makes `#status`/`#foot` larger, 11 to 12 px.

## Findings left for Tim (not fixed here)

1. **Photos: blocks merge.** `worker/wrangler.toml` adds an active `[[r2_buckets]] MEDIA` binding to
   `b4ufish-media`, which does not exist yet. Any Worker deploy after merging fails, even with `SOCIAL_MEDIA`
   off. That branch's RESULT says so too. Before merging, either create the bucket or comment the binding out.
2. **Docktalk: the raw JSON is public by design.** Once `SOCIAL_REPORTS_ENABLED` is on, `data/social_reports.json`
   is published by Pages whatever `SHOW_SOCIAL_REPORTS` says. The iPhone app needs it there, so I left it.
   - Tips in that JSON can contain app-only words (inflow, solunar). The web card filters them out.
3. **Docktalk: a rebase conflict in the daily-refresh workflow throws away that run's new social report.** The
   conflict path resets to origin/main. The next slot rebuilds the report, costing one extra round of YouTube
   and LLM calls (pennies).
4. **Perf: first-visit counts may dip slightly.** The Firebase visit beacon now waits for load plus idle, so
   visitors who leave within about 2 s are no longer counted. `pv.js` pageviews are unaffected.
5. **Perf: a large blank space on phones when no forecast loads.** `#fcst-7day` reserves 634 px at ≤420 px,
   which stays empty when only the one-line NWS fallback shows.
6. **Scripts-tests: the stand-alone emitter judges staleness by the page's own time.** When
   `emit_lakes_json.py` runs on its own, it now judges `flows.stale` by the page's `generated` time rather than
   the current time. `refresh.py` overwrites it, so live output is unchanged.
7. **Scripts-tests: the satellite tests ran on stand-in modules.** This Mac has no numpy, rasterio or PIL; the
   real-library path only runs in the GitHub satellite workflow.
8. **Pre-existing, not from any branch:** `/satellite/` has 2 tap targets under 44 px and 1 contrast miss.
