# RESULT: l-b4u-walkthrough-web (b4u.fish website walkthrough)

Branch `web/walkthrough-1214` (from origin/main 1d38d70). Not merged, not deployed.
Dec 14 2026, Arizona time.

## Summary

The website now has a first-run tour, a "?" help button and a "How to use b4u.fish" guide page.
All of it is **OFF for visitors** (`WALKTHROUGH: false`). No page in the repo was edited.
Headless Chrome checks pass (112 of 112) and the existing suites show only the failures that are
already on main.

**To preview after a merge:** open `https://b4u.fish/?walkthrough=1` (stays on in that browser;
`?walkthrough=0` turns it off). **To turn it on for everyone:** set `WALKTHROUGH: true` in
`walkthrough/walkthrough-config.js` and merge.

## For Tim to decide

1. **Preview loader on the live pages.** With the shipped settings, each published page gets one
   small inline script that does nothing unless the address has `?walkthrough=1`. It makes no
   request and changes nothing on screen (tested). If you want the published pages byte-identical
   until launch, set `PREVIEW_PARAM: false`; the catch is you can then only preview locally.
2. **Light mode.** The site itself is dark only. The tour card and the guide page follow the
   visitor's light / dark setting; the dashboard behind them stays dark. Say so if you want the
   walkthrough dark only, to match.
3. **Two tours.** The dashboard tour and a shorter lake-page tour each show once. If a visitor skips
   either one, the other never shows. Say so if you want only the dashboard tour.
4. **RESULT.md** on this branch replaces the previous round's RESULT.md (expect a merge conflict in
   this one file).

## Found while taking inventory (not changed; outside this job)

- **Dashboard lake cards cannot be opened.** A tap goes to the lake guide, so "Show fish-structure
  map", "Fish here today" (Focus mode), Storage, Local hi/lo and Directions inside the cards cannot
  be reached. The guide leaves them out; they come back with `SITE_FLAGS.LAKE_CARD_DETAILS: true`.
- **The Weather Alert bar never shows**: its script looks for headings that are not on the page.
- **On iPhone, the locked web pass boxes link to a placeholder App Store address**
  (`apps.apple.com/app/id0000000000`, `paid/js/placeholders.js`).
- At 320 px the dashboard header date overlaps the moon graphic (already on main).

## 1. Inventory of user-facing features

"Live" = everyone sees it. Features that are only in the iPhone app are listed at the end.

| Feature | Where | What it is for (where / when to fish) | Status | In tour / guide |
|---|---|---|---|---|
| Bite score dial and headline | Dashboard top (`#hero`) | 0 to 100 score and a plain verdict for today: go or wait | Live | Tour step 1, guide |
| Weather chips (high, low, wind, sky, moon) | Beside the dial | Quick read of the day | Live | Tour step 1, guide |
| "Today's hourly" temperature graph | Dashboard top (`#hero-hourly`) | Pick the hours | Live | Tour step 2, guide |
| 7-Day Outlook with a bite score per day | `#fcst-7day` | Pick the day | Live | Tour step 3, guide |
| Tap a day: hourly temperature, wind, rain chance | `#fcst-detail` | Pick calm, dry hours | Live (needs the live forecast) | Guide |
| "Pick" line (best day this week) | `#fcst-pick-line` | Names the best day | Live | Tour tip, guide |
| Lake cards: % full, elevation, below-full, status, freshness badge, level notes | `#snap-list` | How full each lake is; boat-graph offset; closures | Live | Tour step 4, guide |
| Sort lakes by distance | Line above the cards | Nearest lakes first | Live | Guide |
| Tournament badges and lists | Lake cards, lake guides | Avoid crowded ramps | Live | Tour, guide |
| Lake guide pages (7 lakes): map, today's conditions, tournaments, species, seasonal patterns, directions, FAQ | `/lake/az/<lake>/` | Plan the trip to one lake | Live | Lake tour, guide |
| Lake hub | `/lake/az/` | List of guides | Live | Help button; guide links to it |
| "N anglers heading here" line | Lake guides, under today's conditions | Crowd signal; shows at 3 or more | Live (`SOCIAL_PLANS` on) | Lake tour step, guide |
| "I'm going" / "Planning to go" | Lake guides and bite page | Add your own plan | Live, web pass members only | Guide |
| "N going today" chip on lake cards | Dashboard | Crowd signal | Live, web pass members only | Tour step when on screen, guide |
| Moon Calendar | Dashboard, collapsed card | Plan around full and new moons | Live | Guide |
| Salt, Verde & CAP Watersheds | Dashboard, collapsed card | System storage trend | Live | Guide |
| Web pass (free trial, then yearly) | `/paid/pass.html`, 3 boxes on the dashboard | Unlocks the three extras below | Live | Tour step, guide |
| Bite scores for all 15 lakes | `/paid/bite.html` | Which lake this weekend | Live, paid / trial | Guide |
| Best time to fish, hour by hour | `/paid/bite.html` | Best two-hour windows | Live, paid / trial | Guide |
| 3D lake cross-sections | `/paid/3d.html` | Lake bed at today's level | Live, paid / trial | Guide |
| Fishing & boat toolkit, AZ license button, local partner | Dashboard bottom | Companion apps, license | Live | Guide |
| "Last updated" and data sources | Dashboard top and footer | How fresh the numbers are | Live | Guide |
| Offline copy (service worker) | Dashboard | Last loaded numbers with no signal | Live | Guide |
| Privacy page | `/privacy/` | — | Live | Guide |
| Fish-structure map; "Fish here today" / Focus mode | Inside dashboard lake cards | Depth over brush piles; hourly reminders | In code, **not reachable** | Hidden (`LAKE_CARD_DETAILS` false) |
| Weather Alert bar | Dashboard top | Wind / heat / storm warning | In code, **never shows** | Left out |
| Member chat | Web pass pages | 1:1 messages | **OFF** (`SOCIAL_CHAT` false) | Hidden until the flag is on |
| App accounts | Worker only | — | **OFF** (`SOCIAL_APP_ACCOUNTS` off) | No web screen |
| Copperstate sale bar | Dashboard | Promo | **Removed** Dec 13; `copperstate-sale.json` inactive | Left out |
| Satellite test page | `/satellite/` | Internal test, unlinked, noindex | Not a public feature | Left out |
| Lake-turned-on alerts, weekly derby, catch photos, gear / boat marketplace | — | — | **Not built on the web** (no code, no flag) | Left out |
| Captain's audio "Listen", wind-blown banks, satellite views, water clarity, ramp status, flows, water temp | iPhone app only | — | Not on the website | Left out |
| Layout / widget customizing | — | — | Does not exist on the website | Left out |

## 2. What was built

- **Tour.** Spotlight on the real element plus a card with title, text, "2 of 6" progress and dots,
  Skip, Back, Next / Done. Dashboard: bite score, hourly graph, 7-Day Outlook, lake cards, members'
  "going" chip (only when on screen), web pass extras, help button. Lake guide: map, today's
  conditions, anglers heading here (only when the line is showing), tournaments, help button.
- **Never blocks.** Escape, a tap outside, or Skip closes it. The page still scrolls. Missing or
  hidden targets are skipped and the step count adjusts.
- **Help button.** "? Help" pinned bottom right (a round "?" on phones) on the dashboard, the lake
  hub and the lake guides. Opens `/guide/`.
- **Guide page** `/guide/`: a 30-second version, then When to go / Where to go / Web pass extras /
  Good to know, each tool with Where, What it shows, How to use it. "Replay the tour" button.
- **Flag-aware.** Steps and sections are data with an optional `requires` flag, read live from
  `paid/js/paid-config.js`. Tested: turning `SOCIAL_CHAT` on makes the chat section appear; turning
  `SOCIAL_PLANS` off removes the angler items.
- **Remembers.** One localStorage key, `b4u_walkthrough_v1` (version in the name). No tracking.
- **Accessibility.** Dialog with label and description, focus moved into the card and kept there,
  spoken names on every control, 44 px or larger buttons, AA contrast, reduced motion respected,
  rem sizes for text zoom (checked at 200%).
- **Wording** follows the app's existing 3D tour ("Skip", "Back", "Next", "Done", "2 of 6"). The iOS
  walkthrough branch had no new work yet to match against.

## 3. Generated vs hand-edited

`index.html` and the lake pages are patched by the daily refresh, so none of them were touched.
The hook is added to the published copy at each deploy by `scripts/walkthrough_hook.py`, called from
`scripts/build_site.sh` (same pattern as the anglers hook). The daily refresh cannot remove it.
Details: `docs/WALKTHROUGH.md`.

## 4. Files

New: `walkthrough/walkthrough-config.js`, `walkthrough-data.js`, `walkthrough.js`,
`walkthrough.css`, `guide.js`, `guide.css`; `guide/index.html`; `scripts/walkthrough_hook.py`;
`docs/WALKTHROUGH.md`; tests `tests/test_walkthrough_hook.py`, `tests/test_walkthrough_data.py`,
`tests/walkthrough_data.test.mjs`, `tests/walkthrough_e2e.mjs`, `tests/walkthrough_shots.mjs`,
`tests/walkthrough_harness.mjs`.
Changed: `scripts/build_site.sh` (one added line that runs the hook), `RESULT.md`.
Not touched: `paid/`, `worker/`, `netlify/`, `CNAME`, `premium*.json`, `.github/workflows/`,
`index.html`, `lake/`, sale bar, prices, data.

## 5. Tests

| Suite | Result |
|---|---|
| `python3 -m unittest discover -s tests` | 79 run: 77 pass, 1 skipped (opt-in browser test), **1 fail, already on main** (`test_bite_statewide` ... `sun_and_moon_spread`). origin/main: 67 run, same 1 fail. |
| New in that suite | 12 tests: 8 hook tests (flag off = byte-identical pages and nothing published; preview loader inert; on / off round trip) and 4 data / guide-shell tests |
| `node --test tests/walkthrough_data.test.mjs` | 17 of 17 pass (flag filtering, seen-state, copy rules, no tracking) |
| `node tests/walkthrough_e2e.mjs` (headless Chrome) | 112 of 112 pass: flag off = no request, no element, same page; tour starts on first visit; Skip / Next / Back / arrows / Escape / tap outside; seen-state; help button opens the guide; replay; missing targets; flags; 320 / 375 / 1280 px in dark and light; reduced motion; 200% text |
| `node --test paid/test/*.test.mjs` | 157: 105 pass, 49 skipped (jsdom not installed; installing needs network), **3 fail, all three also fail on origin/main 1d38d70** (#29 shared best window; #93 and #97 expect the Copperstate bar that was removed Dec 13) |

Proof of "already on main": both suites were run on a clean export of 1d38d70. (A fourth paid test
failed only in that export because it needs a git checkout; it passes on the branch.)

## 6. Screenshots

`/Users/tim/dev/b4u-walkthrough-web-1214-shots/` (90 files, 32 MB), named
`<home|lake>-tour-<width>-<theme>-<n>-<step>.png`, `<home|lake>-help-button-<width>-<theme>.png`,
`guide-top-...` and `guide-full-...`, for 320, 375 and 1280 px in dark and light. All were checked by
script (card on screen, spotlight not covered, no sideways scroll) and reviewed by eye. Fixed along
the way: the card covering tall targets, a stray focus ring, heading spacing from the page's own
styles, and the help pill covering footer links on phones. The angler line in the lake screenshots
uses a canned count; no live service was called.

## 7. Not done

- Not viewed on a real phone; headless Chrome only.
- No help button on the web pass pages (`/paid/*`), since `paid/` was off limits. The guide links to them.
