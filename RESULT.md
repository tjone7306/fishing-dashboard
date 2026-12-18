# Gated lake data, brought up to date with main (f1218-web-gated-data-main, Dec 18 2026)

Branch `web/gated-data-main-1218`: the reviewed branch `web/gated-lake-data-review-1215` (437e851) with
`origin/main` (579179a, the 6:00 AM refresh of Dec 18) merged in, plus one commit that tightens the leak audit.
Nothing was merged to main, deployed, published or switched on.

## Merge readiness: READY, with the flags off

- All four gate switches are still off, and a test checks that.
- The built site is the same as main's, apart from the three expected files (below).
- Every test that passes on main passes here. Four tests fail, and the same four fail on main (see Tests).
- **Still not ready to switch on as a real lock**, for the same reason as on Dec 15: the page flag only hides
  the numbers on screen. They stay public in 18 files until cutover step 7, which isn't built.

## Conflicts

None. The 51 commits from main merged cleanly as a normal merge commit (4d50db4). Main's changes were daily
refresh data, satellite images, the Copperstate sale bar in `index.html`, and the Pages deploy retries in
`pages.yml`. Main did not touch `worker/`, `paid/`, `scripts/`, `tests/`, `docs/` or `sw.js`.

- The gate still finds its place in all 8 pages (home and 7 lakes) with main's new home page.
- The gated copy still carries every `lakes.json` lake field, except `bite_score` and `bite_rating`, which are
  left out on purpose.
- `copperstate-sale.json` is in sync with the sale bar (`sync_copperstate_sale.py --check` passes).

## Flags off: identical to main

I built both sites with `scripts/build_site.sh` and compared all 186 files. Three differ, the same three as on
Dec 15:

- `paid/js/paid-config.js`: the new flag, set to `false`, and its comment
- `paid/js/gated-data.js`: new file that no page loads
- `deployed-hash.txt`: the site fingerprint, which follows from the other two

Every page, data file, map and image is byte-for-byte the same. Merging triggers one normal site deploy.

## Leak audit

`scripts/gated_leak_audit.py` on the built site, flag off and with the gate forced on:

| Place | Result |
| --- | --- |
| `lakes.json`, `watershed.json`, `lake/az/bite-statewide.json` | **Public.** Known, step 7 |
| Home page and 7 lake pages (HTML source), 7 `map.svg` | **Public in the source, hidden on screen with the gate on.** Known, step 7 |
| `guides.json`, `tournaments.json`, `copperstate-sale.json`, `premium.json`, `sat/status.json`, map outline files | Clean |
| Sitemap, robots, share tags, structured data, `sw.js`, `pv.js`, `gated-data.js` | Clean |
| Service worker cache | Never stores Worker answers (other origin). It keeps old pages for offline use, so step 7 must raise its cache name (already in the doc) |
| Turning the gate on | Adds no new copy of the numbers. The sign-in card holds no lake numbers |

Total: 18 files with gated numbers, all on the known step 7 list, none new. With `--strict` the audit fails,
as it should until step 7 is built. Not covered: the public `weather.json` in the `b4ufish-data` repository.

### Gaps found in the audit and closed (d9ff416)

The site had no new leak, but the audit would have missed some future ones:

| Gap | Fix |
| --- | --- |
| It knew `temp_f`, `hi_f` and `score`, but not the other names the feeds use for locked numbers (`high_f`, `low_f`, `flows`, `pct_full_year_ago`, `pressure_inhg`, `wind_dir`, `ranking_today` and others). A new file copying only those would have passed. | 21 names added |
| In a `.json` file it checked field names only. Today's level written into a text field, for example in `guides.json`, would have passed. | Level and storage values are now matched inside JSON too |
| It read only a fixed list of file types. A new `.csv`, `.geojson` or file with no ending was skipped. | It now reads everything except images, fonts and other binary files |
| A level right after a comma (a CSV column) was not matched. | Fixed |

Three new tests cover these, the other public data files by name, and the gate-on build.

## Tests (fakes only, no live services)

| Suite | main (579179a) | This branch |
| --- | --- | --- |
| Python | 83 run, 2 fail | 109 run, the same 2 fail |
| Worker | 197 pass | 222 pass |
| Page tests | 164 run, 2 fail | 179 run: 177 pass, the same 2 fail |

All four failures come from main's Copperstate sale bar, not from this branch, so I left them alone:

- Python, both tests: the sale bar's `cst-logo.png` image has no width and height. Fixing it changes
  `index.html`, which would break "identical to main".
- Page tests, both in `index-r3.test.mjs`: they expect the old sale end date (Dec 13). The bar now ends Dec 20.

Not run: the two page test files that open Chrome. Not tested: the real Worker, real storage, the workflow
on GitHub, or a phone.

## Web pass Worker sign-in

Main brought no Worker or paid-page changes, so nothing here moved since Dec 15:

- With `GATED_LAKE_DATA = "0"` (shipped), sign-in is exactly as on main. The one change to sign-in, an App
  Store member's web sign-in lasting up to 7 days instead of 1, applies only when that flag is `"1"`.
- **Still open, fix before switching on:** an App Store member signed in on the web can see "Your web pass
  trial has ended" in the home page's pass bar (`paid/js/gate.js`), because the web token only knows about
  web passes.
- Cutover step 4 still needs `SOCIAL_APP_ACCOUNTS = "on"`, which is tied to the chat release.

## For whoever merges

- `RESULT.md` on main will be replaced by this file.
- `web/agy-review-1215` touches `RESULT.md` and `scripts/build_site.sh` too. If it merges second, check that
  the `gated_hook.py` line is still in `build_site.sh`.
- The seven decisions for Tim in the Dec 15 review (when the public files stop, Apple refunds, satellite page
  staying free, search traffic and so on) are unchanged and still open.
