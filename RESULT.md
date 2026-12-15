# b4u-web-add-to-home-1215: /add-to-home/ and /widgets/ pages (Dec 15 2026)

Branch `web/add-to-home-1215` (from `origin/main` e6898eb). PREVIEW ONLY: nothing merged, nothing
deployed, no force-push. `paid/`, `worker/`, `netlify/`, `manifest.webmanifest`, `sw.js` and the
icons were not touched.

## What landed

1. **`/add-to-home/` "Use b4u.fish like an app"** (`add-to-home/index.html`)
   - Four tabs: iPhone Safari, iPhone Chrome (iOS 16.4 or later), Android Chrome, Samsung Internet.
     4 steps each, with simple inline SVG line icons (no screenshots).
   - Detects the phone and browser and opens the matching tab first. A `#android-chrome` style
     hash also opens a tab. On a computer it shows a "open b4u.fish on your phone" note.
   - Android: a one-tap "Install b4u.fish" button appears only when the browser fires
     `beforeinstallprompt`. It is never shown on iPhone.
   - Already installed (`display-mode: standalone` or `navigator.standalone`): the guide is hidden
     and a "You're all set" note shows instead.
   - Without JavaScript all four guides show stacked, so nothing is lost.
   - The page carries the same manifest and apple-mobile-web-app tags as the dashboard, so adding
     from this page still installs the dashboard (manifest `start_url` is the site root).
2. **Footer link "Add to Home Screen"** to `/add-to-home/`: homepage `#lake-links` footer (next
   to Privacy), plus the footers of the lake index, the 7 lake guides and the privacy page. No
   pop-up, no banner. The homepage has no header nav, so the footer was the fit.
3. **`/widgets/` "B4UFish iPhone widgets"** (`widgets/index.html`): Lake Card (small, medium,
   large, Lock Screen circle / rectangle / one line), Dusk (small, medium), Dock Brief (small,
   medium, large), each described from the WidgetKit code only; iOS 26 add-widget steps; App Store
   placeholder (see below). Size outlines are plain shapes, not screenshots.
4. Both pages are in `sitemap.xml`. No sale bar or sale bubble on either page. No mention of
   water temperature ("temperature" is called air temperature). Body type is 17px, step titles
   larger.

## Files changed

- New: `add-to-home/index.html`, `widgets/index.html`
- `index.html`: one footer link added
- `lake/az/index.html`, `lake/az/*/index.html` (7), `privacy/index.html`: one footer link each
- `sitemap.xml`: two URLs added
- `scripts/refresh.py`: `SITEMAP_URLS` (+2) and `guide_footer_nav_html()` (+ link). Needed because
  the daily refresh rewrites the sitemap and the lake guide footers; without this the next refresh
  would drop the new pages and the link.
- `tests/site_audit.py` (INDEXABLE +2), `tests/test_lake_pages.py`, `tests/test_refresh_offline.py`,
  `tests/browser_audit.mjs` (default page list +2)

## Checks run

| Check | Result |
|---|---|
| `python3 -m unittest discover -s tests` | 67 tests, OK |
| `python3 tests/site_audit.py` | meta 0 issues, lakes 0 issues, links 1 issue: `paid/3d.html` links to `./pass.html#signin`, which has no such id. In `paid/`, not touched by this job. |
| `python3 scripts/sync_copperstate_sale.py --check` | in sync (active=False) |
| `node tests/browser_audit.mjs` on both new pages at 320, 390, 412 px | overflow 0, tap targets under 44px 0, small text 0, contrast 0 |
| Headless Chrome, 23 screenshots at 390 and 412 px | no horizontal overflow, 0 console errors, 0 JS exceptions, 0 failed local requests on both pages |

In the headless runs the only failed requests were the pageview beacon's outside calls
(`pv.js` to geojs and Firestore), which the test blocks on purpose so no fake pageviews are
recorded. `pv.js` is the same beacon every other page has.

Not run: nothing was deployed, so the pages were not tested on a real iPhone or Android phone.
The step wording for iPhone Chrome and Samsung Internet menus is from general knowledge of those
browsers, not checked on a device.

## PWA check findings (nothing was broken, nothing changed)

- `manifest.webmanifest`: `display: standalone`, `start_url: ./?src=pwa`, `scope: ./`, icons
  `icon-b4u-192.png` (192x192) and `icon-b4u-512.png` (512x512). Both files exist with the right
  sizes. Good.
- `apple-touch-icon-b4u.png`: 180x180, no transparency, is the B4U sunset icon. Good.
- `index.html` has the manifest link, `apple-mobile-web-app-capable`, `mobile-web-app-capable`,
  status bar style and title `B4U.FISH`, and registers `sw.js`. Good.
- Live site: manifest, `sw.js` and all three icons return 200 with correct content types
  (`application/manifest+json` for the manifest).
- Headless Chrome fired a real `beforeinstallprompt` on the local copy, which means Chrome
  considers the site installable.
- Two things worth knowing, left alone because they are not broken:
  - The lake guide pages and the privacy page have the apple-touch-icon but no manifest link or
    web-app tags. Someone who adds a lake guide page to their Home Screen (instead of the main
    page) gets that page as a bookmark-style icon. The guide steps say "open the main page".
  - The manifest icons have no `maskable` variant, so some Android launchers put the square icon
    inside a white circle. Cosmetic only.

## App Store link finding

There is **no B4UFish App Store URL anywhere**: not in this repo, not in the app repo, and not
on the live site. https://b4u.fish (checked Dec 15) has only the LimitLock and Live BMS store
links and says "Coming soon to the App Store" for B4UFish; the refresh script enforces that text.

So `/widgets/` shows a "Coming soon to the App Store" badge that is **not a link**, marked in the
HTML with `<!-- TODO(APP-STORE-LINK) PLACEHOLDER ... -->` and
`id="app-store-placeholder" data-app-store-link="PLACEHOLDER"`. No id was guessed. When the app is
live, replace that span with the real link.

## Decisions for Tim

- `/widgets/` is linked only from `/add-to-home/` and the two new pages' footers (the task asked
  for one new site link). Say if you want it in the homepage footer or the app toolkit card.
- `/widgets/` says widgets need an active B4UFish subscription and otherwise show a "Subscribe in
  B4UFish" card. That is what the widget code does; remove the line if you'd rather not say it.
- The page describes the Lake Card large size with wind-blown banks, satellite view and best
  times. The refresh script keeps those app-only items off the free dashboard pages; here they are
  only described as app features, no data is shown.

## Screenshots

In `/Users/tim/dev/b4u-web-add-to-home-1215-shots/` (each at `-390.png` iPhone width and
`-412.png` Android width):

- `add-to-home-detected-iphone-safari`, `-iphone-chrome`, `-android-chrome`, `-samsung`: the tab
  each browser gets first
- `add-to-home-android-install-button`: the one-tap Install button
- `add-to-home-already-installed`, `add-to-home-already-installed-android`: the installed note
- `add-to-home-tab-click-samsung`, `add-to-home-hash-android`: switching tabs by tap and by link
- `widgets`: the full widgets page
- `home-footer-link`: the new link in the homepage footer
- `add-to-home-desktop-1280.png`: the page on a computer
