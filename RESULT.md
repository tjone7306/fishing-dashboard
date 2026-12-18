# f1218-web-unmerged-audit: the unmerged b4u.fish web branches (Dec 18 2026)

Branch `web/unmerged-audit-1218`, from `origin/main` 579179a. Not merged to main, nothing deployed or
published, no force-push, no Xcode. Tests used fakes only.

## Short version

- **Only one of the 14 branches is safe to merge without a decision from Tim:** `web/scripts-tests-1215-agy`.
  It is merged here. I also picked four test-only commits out of two stacked branches, and fixed two
  stale tests.
- **Every other branch changes something a customer can see, changes billing, or changes Worker deploy
  settings.** Those are listed for Tim below and are not merged here. Most are named "tests" but carry
  features or fixes too.
- **Merging this branch changes nothing on the live site.** I built the published site from main and
  from this branch: all 185 files are byte-for-byte the same. I also ran the offline refresh with main's
  scripts and with this branch's scripts: the pages and data they write are identical when every source
  is up. The script fixes only act when a source is down or on rare inputs.
- **Found on main, not fixed here:**
  - The 7 lake guides and `guides.json` still say "Cooling water", "warm water" and "warming pockets".
    That reads as water temperature, which the product rules forbid. `web/lake-seo-tests-1215` rewords
    them; the copy lint test does not catch these wordings.
  - The Copperstate sale bar's logo image has no width and height, which fails 2 Python tests on main.

## What is on this branch

| Commit | What | Type |
|---|---|---|
| `8833220` | Merge of `web/scripts-tests-1215-agy` (clean; main's RESULT.md kept) | normal merge |
| `3774e75` | Test fix: the Dec 13 "top window can differ" check reads the saved sample (it failed on main on days when all lakes share one best window) | cherry-pick of `eac7c6d` |
| `b84a35f` | New copy lint test: fails if a served file mentions water temperature or a layout-maker credit (5 tests; main passes it today) | cherry-pick of `2a403ae` |
| `48f1a61` | `tests/lib/headless-chrome.mjs`: one headless Chrome launcher that does not leave a 2.2 GB clone behind (14 tests) | cherry-pick of `fb0612a` |
| `f81f087` | The Chrome tests and `browser_audit.mjs` use that launcher | cherry-pick of `92c2d7e`, without `tests/perf_audit.mjs` (that file only exists on the perf branch) |
| `8df7482` | Sale-bar page tests read the sale end date from the page. Two were failing on main since the sale moved to Dec 20 | new, tests only |

The four cherry-picks are a departure from "normal merges only". Their branches
(`web/agy-review-followups-1215`, `web/chrome-clone-cleanup-1215`) also contain Dock Talk and the perf
work, so they cannot be merged whole. The picked commits touch only `tests/` and `paid/test/`. When
those branches merge later, git sees the same changes and they merge cleanly.

## Test counts

| Suite | main 579179a | this branch |
|---|---|---|
| Python (`python3 -m unittest discover -s tests`) | 83 run, 2 fail | 152 run, **2 fail (the same 2)** |
| Worker (`cd worker && npm test`) | 197 pass | 197 pass |
| Page tests (`node --test paid/test/*.test.mjs`) | 167 run, 2 fail | **167 pass, 0 fail** |
| Chrome launcher (`node --test tests/headless_chrome.test.mjs`) | not on main | 14 pass |

- The 2 Python failures are on main too: `test_site_meta` and `test_refresh_offline` both report
  `<img> without width/height: cst-logo.png` in the sale bar. The fix is a `width` and `height` on that
  image in `index.html`. I left it because it edits the live sale bar.
- `sync_copperstate_sale.py --check`: in sync. `emit_guides_json.py --check`: up to date.
- No Chrome clone was left behind by any run, and no run left the checkout dirty.

## Every branch

"Trial" means a local merge onto this branch that was tested and then thrown away; nothing from it was pushed.

| Branch | Class | Why | Result here |
|---|---|---|---|
| `web/scripts-tests-1215-agy` | **Safe** | 64 offline tests for the refresh scripts, plus small fixes that act only when a source is down or on rare inputs. The Dec 15 review called it ready. | **Merged**, no conflicts. Python 83 → 147, same 2 failures as main. |
| `web/worker-tests-1215` | Needs Tim | 218 new Worker tests, but also two billing fixes in `worker/src/stripe.js`: a refunded, disputed or cancelled pass can no longer be claimed back, and events for a spare subscription no longer end the live pass. They go live at the next Worker deploy. | Not merged. Trial: no conflicts, Worker 415/415, others unchanged. |
| `web/a11y-perf-audit-1215` | Superseded | Fully contained in `web/perf-1215-agy`. Changes how the pass pages look (button links, 44 px targets, 12 px text). | Not merged. Trial: RESULT.md conflict only; 2 of its own new tests fail on today's main (sale bar logo size; a commented-out link that perf-agy already handles), and 1 page test failed (`index-hook-chrome`, known to be flaky under load; not re-run). |
| `web/perf-1215-agy` | Needs Tim | Homepage loading order, new service worker caching, later visit counter, paid page layout. The Dec 15 review said the raw branch is not ready: use the reviewed copy inside `web/agy-review-followups-1215`. Visit counts may dip slightly. | Not merged. Trial: conflicts in `index.html`. |
| `web/lake-seo-tests-1215` | Needs Tim | New page titles, descriptions, homepage heading, 404 page, structured data, and reworded guide copy (removes "cooling water" and similar). | Not merged. Trial: conflicts in `index.html`, all 7 lake pages, the lake index and `sitemap.xml` (pages the refresh rewrites daily). Needs its generator re-run on today's main. |
| `web/airnow-lake-1215` | Needs Tim | New "Air now" row on 7 lake pages; the homepage box follows the selected lake; tapping a lake card now changes the address. | Not merged. Trial: conflicts in all 7 lake pages. |
| `web/walkthrough-1214` | Needs Tim | First-run tour, help button and guide page, off by default. Each published page still gains one small inline script (preview switch). Four open questions for Tim in its RESULT.md. | Not merged. Trial: RESULT.md conflict only; Python 164 (same 2 failures), its 17 data tests pass. |
| `web/social-alerts-tests-1215` | Needs Tim | Social feature ("Your lake turned on" alerts), flag off. Adds scripts to pass and bite pages, a migration and `wrangler.toml` settings. | Not merged. Trial: no conflicts, Worker 323/323, page tests 187/187 (its Chrome test not run). |
| `web/social-derby-tests-1215` | Needs Tim, needs a look | Social feature (weekly derby), flag off. Same kinds of changes. | Not merged. Trial: no conflicts, Worker 294/294, page tests 200 of 201: "bite page: Make your pick only for a featured lake" failed (it passed on Dec 15; cause not investigated). Its Chrome test not run. |
| `web/social-photos-tests-1215` | **Blocked** | Social feature (catch photos), flag off. `worker/wrangler.toml` binds the R2 bucket `b4ufish-media`, which does not exist, so any Worker deploy after merging fails. Create the bucket or comment the binding out first. | Not merged. Trial: no conflicts, Worker 380/380, page tests 194/194. |
| `web/social-market-tests-1215` | Needs Tim | Social feature (gear marketplace), flag off. New `paid/market.html`, a build hook, chat changes, a migration and `wrangler.toml` settings. | Not merged. Trial: no conflicts, Python 157 (same 2 failures), Worker 428/428, page tests 200/200. |
| `web/agy-review-followups-1215` | Needs Tim | Stack of scripts-tests + perf (reviewed copy) + the old Dock Talk branch + review fixes. It is not blocked by the photos bucket itself: that note in its RESULT.md is about the photos branch. It cannot merge before Dock Talk is decided. | Test-only commits `eac7c6d` and `2a403ae` picked. Rest not merged. Trial: RESULT.md conflict only. |
| `web/chrome-clone-cleanup-1215` | Mostly superseded | Same stack as above plus the Chrome launcher. | Launcher commits `fb0612a` and `92c2d7e` picked. Left on the branch: the `tests/perf_audit.mjs` change and five patches in `docs/chrome-clone-followups/` for the social and walkthrough Chrome tests. |
| `web/gated-lake-data-1215` | Superseded | Replaced by `web/gated-lake-data-review-1215`, then by `web/gated-data-main-1218`. | Not merged. |
| `web/gated-lake-data-review-1215` | Other job | Handled by f1218-web-gated-data-main (`web/gated-data-main-1218`, 0265fa3, reported ready with flags off). | Listed only. |
| `web/docktalk-social-1215-agy` | Other job | Handled by f1218-web-docktalk-main (`web/docktalk-social-main-1218`, 59e521b, reported ready with flags off). | Listed only. |

## Recommended merge order

1. **This branch** (`web/unmerged-audit-1218`). No decision needed; the site stays the same.
2. **`web/worker-tests-1215`**, if Tim agrees with the two billing fixes. It merges cleanly and nothing
   changes for customers until the Worker is next deployed.
3. **`web/gated-data-main-1218`** and **`web/docktalk-social-main-1218`**, per their own RESULT.md files.
   Both add a flag to `paid/js/paid-config.js`, so expect a small conflict there; keep both lines.
4. **Perf**, once Dock Talk is in: merge `web/agy-review-followups-1215`, not the raw perf or a11y
   branches. It will need main merged into it first (`index.html` has moved since Dec 15).
5. **`web/lake-seo-tests-1215`**, then **`web/airnow-lake-1215`**. Each needs main merged in and the
   lake pages regenerated. Do them one at a time: both rewrite the same 7 lake pages. Lake SEO first,
   because it removes the "cooling water" wording.
6. **`web/walkthrough-1214`**, after Tim answers its four questions.
7. **Social branches, one at a time**: alerts, derby (after its failing test is looked at), market, and
   photos last, only after the R2 bucket exists. They conflict with each other in `paid-config.js`,
   `pass.html`, `worker/src/index.js` and `wrangler.toml`; keep both sides each time. Apply the matching
   patch from `docs/chrome-clone-followups/` (on `web/chrome-clone-cleanup-1215`) so their Chrome tests
   stop leaking clones.
8. Delete after the above: `web/a11y-perf-audit-1215`, `web/perf-1215-agy`, `web/gated-lake-data-1215`,
   `web/gated-lake-data-review-1215`, `web/docktalk-social-1215-agy`, `web/chrome-clone-cleanup-1215`.

## Notes

- Free disk fell from 7.7 GB to as low as 4.6 GB during this job, from other jobs. This job used about
  0.35 GB (`worker/node_modules` and `paid/test/node_modules` inside the worktree, both untracked).
- For the social trials I skipped `alerts-chrome` and `derby-chrome` tests, because without the patches
  above they can leave a 2.2 GB Chrome clone on a nearly full disk.
