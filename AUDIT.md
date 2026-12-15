# b4u.fish static audit (Dec 15 2026)

Branch `max/b4u-web-audit-1215-0210`, from `main` at f4298be. Nothing merged or deployed.

Covered: the homepage, the lake index, the seven lake pages, the privacy page and the satellite page
(not indexed, not linked from the site). The four `paid/` pages were scanned statically only and not
changed.

## Summary

| Area | Result |
|---|---|
| Five key facts on lake pages | **Failed, fixed.** None of the five were on the first screen on any lake page. Now all five are, except Canyon on a phone (closure notice comes first). |
| Contrast | 2 real failures and 1 narrow-phone overlap, all fixed. In-sentence links relied on colour alone; fixed. |
| Labels and names | No failures. |
| Keyboard focus | No failures. |
| Page weight | Lake pages are light (12 to 18 KB). Homepage is about 95 KB of its own files plus third-party scripts. Satellite page loads 2.4 MB up front; not fixed. |
| Broken links | 1 internal (in `paid/`, already known, not fixed). No broken external links. |

## 1. The five key facts on each lake page

"Five key facts" is not defined anywhere in the repo, so I took it to mean the five live rows in the
"Today's live conditions" card: water level, percent full, storage, bite rating, and forecast high / low
(air temperature). Alamo has a sixth row (vs USACE target). **If Tim means a different five, this
section needs redoing.**

**Before:** the card sat below the lake map, which is 345 to 523 px tall on a phone and up to 965 px on
desktop. The page title promises "Fishing Report & Water Level", but the water level was 860 to 1,291 px
down the page on a phone. The values were body-size text (16 px, semibold), the same weight as
everything around them.

**Changed:** the card now follows the intro paragraph, the list comes before the sentence about the
dashboard, and the values are larger and bolder (18 px, bold, white). The "Data as of" row is smaller
and muted so it reads as a footnote.

Rows fully on the first screen, measured in headless Chrome:

| Page | Phone 375 x 780, before | after | Desktop 1280 x 800, before | after |
|---|---|---|---|---|
| Roosevelt | 0 of 5 | 5 of 5 | 0 of 5 | 5 of 5 |
| Apache | 0 of 5 | 5 of 5 | 0 of 5 | 5 of 5 |
| Bartlett | 0 of 5 | 5 of 5 | 0 of 5 | 5 of 5 |
| Saguaro | 0 of 5 | 5 of 5 | 0 of 5 | 5 of 5 |
| Lake Pleasant | 0 of 5 | 5 of 5 | 0 of 5 | 5 of 5 |
| Alamo (6 rows) | 0 of 6 | 5 of 6 | 0 of 6 | 6 of 6 |
| Canyon | 0 of 5 | 0 of 5 | 0 of 5 | 5 of 5 |

- Canyon on a phone: the "Lowered for dam work / closed to the public" notice comes first and pushes the
  facts to 739 px. That order seems right while the lake is closed.
- 780 px is a tall phone viewport. On a shorter one (about 660 px visible) the fifth row ends at 661 to
  688 px, so expect four or five rows.
- The map is now below the first screen on phones and half visible on desktop.

Not changed, for Tim to decide:

- **"Data as of" reads oddly:** `data 12/14 · 1d old · Dec 15, 2026`. Something like
  `Dec 14 (1 day old)` would be clearer. The text comes from the refresh script.
- **Forecast row has no unit and does not say air temperature:** `59° / 37°` under "Local forecast
  hi / lo". Suggest "Air temp hi / lo" and `59°F / 37°F`. The label and value format are pinned by
  `tests/site_audit.py`, so both would change together.
- **The bite rating is the Phoenix-area rating on every page**, including Alamo (2.5 hours away). It is
  labelled "Phoenix-area bite", so it is honest, but it is the same word on all seven pages.
- **The lake index shows no live numbers**, only species and drive time. A percent-full figure beside
  each lake would let people compare lakes without opening seven pages.
- "Today's live conditions" and "Upcoming tournaments" are bold text, not headings, so screen-reader
  users cannot jump to them by heading. I gave the facts list an accessible name instead of changing the
  heading structure, which a test pins.

## 2. Accessibility

Measured in headless Chrome at 375 and 1280 px on 11 pages, plus a static scan of all 15 HTML pages.

### Contrast

| Finding | Before | After |
|---|---|---|
| Homepage "Buy AZ Fishing License" button: white text on green | 2.25:1 at the light end of the gradient (needs 4.5:1) | 8.4:1 (dark text, same green) |
| Satellite page: Leaflet attribution link | 3.3:1 | 5.2:1 |
| Homepage hero on phones 360 px wide or less: the date / "Last updated" lines wrap onto the sun disc | about 1.5:1 where they overlap | disc not drawn at that width |
| Links inside sentences (lake pages, lake index, privacy, homepage lake notes): no underline, link blue vs body text | 2.0:1 (needs 3:1 or an underline) | underlined |

Everything else passes: body text 7:1 or better on every solid background.

Limits:

- **Homepage hero text was estimated, not measured.** It sits on a sunset gradient under a dark scrim. I
  computed the background colour at each text position from the CSS (gradient + glow + scrim) at 320,
  340, 360, 366, 372, 375, 390, 430 and 1280 px. Lowest result is 5.5:1 (the small "Tough day" tier
  label). I did not take screenshots, so this is arithmetic, not pixels. A longer date string (for
  example a Wednesday in September) wraps differently and was not tested.
- Hover states, the fish-structure map popups and anything behind the paid pass were not checked.

### Labels and names
No link, button, input or image without an accessible name on any page, in the HTML or after the
homepage scripts run. No click handlers on elements that cannot be reached by keyboard.

### Focus
Tabbing through every page (42 stops on the homepage, 18 or 19 on lake pages): every stop shows a focus
ring, none is hidden or off-screen. No positive `tabindex`. Zoom is not disabled on any page.

Not fixed: lake pages have no skip link. There are only two breadcrumb links before the content, so it
costs a keyboard user two key presses.

## 3. Page weight

Sizes are the site's own files, gzip estimated (GitHub Pages compresses text).

| Page | Requests | Own files, raw | Own files, gzip | Third party |
|---|---|---|---|---|
| Homepage | 19 to 21 | 259 to 276 KB | 95 to 112 KB | Firebase SDK (2 scripts), Google Fonts, weather data (29 KB), IP lookup, analytics beacon; on desktop also the Copperstate logo and Live BMS icon |
| Lake page | 6 | 33 to 50 KB | 12 to 18 KB | IP lookup, analytics beacon |
| Lake index | 5 | 12 KB | 5 KB | same |
| Privacy | 5 | 14 KB | 6 KB | same |
| Satellite | 32 to 68 | 2.5 MB | 2.45 MB | Leaflet (47 KB), map tiles |

This branch adds about 0.2 KB gzip to each lake page and 0.1 KB to the homepage.

Findings, none fixed (each is a judgement call or touches files I was told to leave):

1. **Satellite page loads all 15 lake images when it opens**, 97 to 189 KB each, 2.4 MB in total, before
   the visitor picks a lake. Loading an image only when its lake is on screen would cut most of that.
   The page is not linked from the site, so few people hit it today.
2. **Homepage HTML is 194 KB (55 KB gzip)**, almost all inline CSS and JavaScript. It is one request,
   which is fine, but none of it is cached separately between visits.
3. **Six small `paid/js` scripts load on every homepage view** (37 KB raw, 15 KB gzip, six requests).
4. **Every page calls an IP-location service and a Firestore beacon** (`pv.js`). The homepage also loads
   the Firebase SDK. I could not measure the SDK size because third-party hosts were blocked in the test.
5. **The published site carries files no page requests:**
   - `lake/az/_maps/geo/*.json`: 1.4 MB of map-generator input.
   - `icon-192.png` (42 KB) and `og-b4u.png` (26 KB): no page references them.

   These cost nothing per visit. I did not remove them because the app or old shared links may still
   fetch them; Tim would know.
6. Whole published site: 166 files, 16.3 MB, of which 12.5 MB is satellite images.

## 4. Broken links

- **Internal** (links, images, scripts, anchors, manifest icons, sitemap, across 16 pages): 1 broken.
  `paid/3d.html` links to `./pass.html#signin` and no element has that id. Already reported in the last
  round; `paid/` is off limits.
- **Satellite image URLs in `lakes.json`:** all 39 files exist.
- **External:** 51 unique URLs from the pages, `tournaments.json`, `lakes.json` and
  `copperstate-sale.json`, one request each. 48 returned 200. Three returned 403 to a scripted request,
  which looks like bot blocking; I could not confirm them either way:
  - `https://www.azgfd.com/fishing/` (on every lake page)
  - `https://www.azgfd.com/fishing-2/where-to-fish/fishing-report-archive/`
  - `https://www.westernbass.com/forum/2027-tournament-schedule-swct-starts-end-2026-t156116.html`

  Worth opening those three in a browser once.

## 5. How to re-run

- `python3 tests/site_audit.py`: static links, meta and lake page checks (now also fails if the live
  facts drop below the map).
- `python3 -m unittest discover -s tests`: 67 tests, all pass.
- `node tests/browser_a11y_audit.mjs`: the headless Chrome measurements used here (contrast, names,
  focus walk, facts position, request list). New in this branch; needs Google Chrome.
