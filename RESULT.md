# Review of the gated lake data branch (z-web-gated-data-review, Dec 15 2026)

Branch `web/gated-lake-data-review-1215`: the gated branch (597a320), `origin/main` (c6f8c72) merged in with no
conflicts, plus five fix commits. Nothing was merged to main, deployed, published or switched on.

## Verdict

- **Ready to merge with the flags off.** Pages and data files come out identical to main's.
- **Not ready to switch on as a real lock.** The page flag only hides numbers on screen. The same numbers stay
  public in 18 files until cutover step 7, which isn't built because app build 53 and its widget read them.

## Flags off: compared with main

I built both sites and compared every file. All pages, data files, maps and images are byte-for-byte the same.
Three files differ, so the merge will trigger one normal site deploy:

- `paid/js/paid-config.js`: the new flag, set to `false`, and its comment
- `paid/js/gated-data.js`: new file that no page loads
- `deployed-hash.txt`: the site fingerprint, which follows from the other two

The new Worker routes answer 404, and the refresh step is skipped.

## Leak review, with the page flag on

| Place | Result |
| --- | --- |
| `lakes.json`, `watershed.json`, `lake/az/bite-statewide.json` | **Public.** Known, step 7 |
| Home page and 7 lake pages (HTML source), 7 `map.svg` | **Public in the source, hidden on screen.** Known, step 7 |
| Public `weather.json` (`b4ufish-data` repository) | **Public.** Known; the app needs it |
| Home page, on screen | Leak found and fixed: the fish-structure panel printed today's level |
| Share tags, sitemap, structured data, `sw.js`, other site JSON | Clean |
| Service worker cache | Never stores Worker answers. It does keep old pages for offline use, so step 7 must raise its cache name (added to the doc) |
| Worker refusals | Lake names and the bite word only, never a number |

`scripts/gated_leak_audit.py` now produces this list for any built site and fails if a new file leaks. With
`--strict` it is the finish check for step 7. It doesn't cover the `b4ufish-data` repository.

## Access, caching and the app

- **No bypass found.** Tested: edited, unsigned and mixed-up tokens, false claims inside a token, tokens in the
  address or a cookie, bad device ids, odd paths and methods, and renewing an expired sign-in.
- **Caching and cross-site rules are right:** data answers are `private, no-store`, and only `https://b4u.fish`
  may read them from a browser.
- **The app agrees with the site.** I compared the answer codes and document shape with the app's sign-in
  branches (read only).

## Fixed

| Commit | Problem |
| --- | --- |
| c67ac36 | If the upload secret was saved with a line break, the refresh step printed it in the log. It is now trimmed and never printed. |
| c67ac36 | A hung upload could use up the refresh job's time and block the site deploy. The step now stops after 3 minutes, and errors end in a warning. |
| 637d663 | The fish-structure panel showed today's level to signed-out visitors. Lake page numbers also stayed visible in browsers without `:has()`. |
| aced946 | On the first visit after the switch, a cached settings file could leave a paying member on the locked card. |
| b90c3bd | An App Store member's web sign-in lasted 1 day, so the daily renewal came too late. It is now up to 7 days, only while the Worker flag is on. |
| b90c3bd | One upload dated in the future would have blocked every later one. It is now refused. |
| 576bdbb | Leak audit, its tests and doc updates. |

## Tests (outbound network blocked, fakes only)

| Suite | main | This branch |
| --- | --- | --- |
| Python | 83 run, 1 fails | 106 run, the same 1 fails |
| Worker | 197 pass | 222 pass |
| Page tests | 164 run: 161 pass, 3 skipped | 179 run: 176 pass, 3 skipped |

- The failing Python test (`test_statewide_sun_and_moon_spread_is_not_just_minutes`) depends on the day's data.
  It is already fixed on `web/agy-review-1215` (eac7c6d), so I left it alone.
- Not run: the two page test files that open Chrome (`index-hook-chrome`, `index-hook-r4-chrome`), to save disk.
- Not tested: the real Worker, real storage, the workflow step on GitHub, or a phone.

## Merging

`web/agy-review-1215` conflicts with this branch in `RESULT.md` and `scripts/build_site.sh`. I didn't resolve
it; whoever merges second should check that the `gated_hook.py` line is still in `build_site.sh`.

## Decisions for Tim

1. **When do the public files stop?** Until step 7, anyone can open `lakes.json`. It depends on how many people
   are still on build 53 or older.
2. **Can app sign-in go live before chat?** If not, app members can't read the gated data until chat launches.
3. **Apple refunds:** the Worker isn't told about them, so a refunded App Store member keeps access until the
   paid period ends. Accept that, or add Apple's server notices?
4. **Satellite page:** it stays free, including water clarity. Is that right?
5. **Search traffic:** "water level today" searches may drop once the numbers are hidden. Is that OK?
6. **Is the free part right?** Free: lake names, bite word, weather alerts, closure notes, tournaments,
   directions, moon calendar, guides. Locked: every lake and weather number, and both structure maps.
7. **Is a 7-day web sign-in long enough?** A member who stays away longer needs a new email link.

**Known, not fixed:** an App Store member signed in on the web can still see "Your web pass trial has ended" in
the home page's pass bar (`paid/js/gate.js`), because the web token only knows about web passes. Fix it before
switching on.
