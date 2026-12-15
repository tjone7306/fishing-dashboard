# w-b4u-web-audit-1215-0210: b4u.fish static audit (Dec 15 2026)

Branch `max/b4u-web-audit-1215-0210`, from `main` at f4298be. Branch only: nothing merged, deployed or
force-pushed. `paid/`, `worker/`, `netlify/`, `CNAME`, `premium*.json`, `scripts/` and
`.github/workflows/` were not touched.

The full findings are in **`AUDIT.md`**. The previous round's `RESULT.md` is kept as
`docs/RESULT-k-b4u-web-1214.md`.

## Headline

1. **The five key facts were not on the first screen of any lake page.** The live card (water level,
   percent full, storage, bite rating, forecast high / low) sat below the map, 860 to 1,291 px down on
   a phone. It is now above the map with larger values: 5 of 5 rows on the first screen on six of the
   seven pages at 375 x 780 and on all seven at 1280 x 800. Canyon on a phone still shows 0 of 5,
   because its closure notice comes first.
2. **Two contrast failures fixed:** the green "Buy AZ Fishing License" button (2.25:1 to 8.4:1) and the
   map attribution link on the satellite page (3.3:1 to 5.2:1).
3. Labels, accessible names and keyboard focus: no failures found.
4. Links: one broken internal link, already known, in `paid/` (not fixed). No broken external links;
   three returned 403 to a script and need a look in a browser.
5. Page weight: lake pages are 12 to 18 KB. The satellite page loads 2.4 MB of images up front; not
   fixed.

## What changed

| Commit | Change |
|---|---|
| f311700 | Homepage: dark text on the license button. On phones 360 px wide or less the hero no longer draws the sun disc, because the date lines wrapped onto it. |
| 8429929 | Seven lake pages: live card moved above the map, list before the sentence, larger values, the list has an accessible name. `tests/site_audit.py` now fails if the card drops below the map. |
| fd1d501 | Links inside sentences are underlined on the lake pages, lake index, privacy page and homepage lake notes (link blue vs body text is 2:1). Satellite attribution link darkened. |
| 2d86588 | `AUDIT.md`; `tests/browser_a11y_audit.mjs` (the headless Chrome measurements); old `RESULT.md` moved to `docs/`. |

Tests: `python3 -m unittest discover -s tests` runs 67 tests, all pass, including the offline run of
the daily refresh against the reordered lake pages. `sync_copperstate_sale.py --check` is in sync (no
sale bar change in this branch). `emit_guides_json.py --check` says up to date.

## For CoS / Tim to verify

1. **My reading of "five key facts".** It is not defined in the repo, and the shared context file on
   iCloud could not be read (the read hung and was stopped). I used the five live rows on each lake
   page. If Tim means something else, section 1 of the audit and commit 8429929 need another look.
2. **Look at one lake page on a phone before merging.** Moving the live card above the map is a visible
   layout change, checked by measurement only. I took no screenshots. Commit 8429929 can be dropped on
   its own if Tim prefers the map first.
3. **Hero contrast is calculated, not measured.** The homepage hero passes by arithmetic from the CSS
   (lowest 5.5:1). Details and limits are in `AUDIT.md` section 2.
4. **Merge conflicts are likely on the lake pages.** `main` rewrites the values in the live card several
   times a day and this branch moves that card. Keep the branch side; the next refresh re-stamps the
   values. Untested, since no refresh landed while I worked.
5. **A future level notice on another lake may land below the live card.** I could not read the part of
   `scripts/refresh.py` that inserts it: the privacy hook blocks shell reads of that file, and I stopped
   paging through it with the file viewer. Canyon's existing notice stays above the card.
6. Three external links returned 403 to a script (two `azgfd.com`, one `westernbass.com`).

## Not done, for Tim to decide

- Reword "Data as of" (`data 12/14 · 1d old · Dec 15, 2026`) and add °F and "air temp" to the forecast row.
- Show percent full on the lake index.
- Load satellite images only when their lake is on screen.
- Remove published files no page requests: `lake/az/_maps/geo/*.json` (1.4 MB), `icon-192.png`,
  `og-b4u.png`. Left alone in case the app or old links use them.
- `paid/3d.html` links to `pass.html#signin`, which does not exist.
