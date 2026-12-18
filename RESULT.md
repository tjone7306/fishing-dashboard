# f1218-web-docktalk-main: Dock Talk social "what's working" reports, brought up to current main

Branch `web/docktalk-social-main-1218` (from `origin/web/docktalk-social-1215-agy`, merged with `origin/main` at `579179a`, the Dec 18 6:00 AM daily refresh). Nothing was deployed, published or merged to `main`. No live or paid API was called (fixtures and fakes only). No Xcode.

## Merge readiness: READY (still OFF by default)

- The branch is 0 commits behind `origin/main` (checked again after the last commit) and merges into it with no conflicts.
- Both flags are off: `SHOW_SOCIAL_REPORTS: false` in `paid/js/paid-config.js`, and the workflow step only runs when the repo variable `SOCIAL_REPORTS_ENABLED` is exactly `true` (it is not set anywhere in the repo).
- With the flags off the published site is main's site (see "Flag-off identical check").
- Schema v1 is unchanged, so the iOS reader on `ios/docktalk-social-simverify-1215` (`Shared/Feed/SocialReportsFeed.swift`) still fits. I read that file to confirm; nothing on the iOS side was touched.
- Two things to know before merging, neither caused by this branch:
  - 2 Python tests and 2 paid JS tests fail, and the same 4 fail on `origin/main` itself (details under "Test counts"). They come from the Copperstate sale bar on the home page, not from social reports.
  - Main moves several times a day (daily refresh). If it has moved by merge time, the merge should still be clean: this branch touches no file the refresh writes.

## Conflicts resolved

None. Merging `origin/main` (52 commits, mostly daily-refresh data, plus the `pages.yml` deploy-retry change and the sale bar) was a clean merge commit (`12c193f`). I re-ran the merge in memory to confirm the committed result is exactly the automatic one. The files this branch changes (`daily-refresh.yml`, `paid-config.js`, `build_site.sh`) merged without overlap.

## Test counts (after the merge and the review fixes)

| Suite | Result |
|---|---|
| `python3 -m unittest tests/test_social_reports.py` | 62 passed (47 before, 15 new) |
| `python3 -m unittest discover -s tests` (the repo uses unittest; pytest is not installed) | 145 run, 143 passed, 2 failed |
| `cd worker && npm ci && npx vitest run` | 197 passed, 0 failed (13 files) |
| `node --test paid/test/*.test.mjs` (after `npm ci` in `paid/test`) | 167 run, 165 passed, 2 failed |
| `python3 scripts/sync_copperstate_sale.py --check` | in sync (`active=True`) |
| Workflow YAML parse | OK |
| `scripts/social_reports.py` with no keys | exit 0, writes nothing |

The 4 failures also fail on a clean copy of `origin/main` (`579179a`), so the merge did not cause them and I left them alone (fixing them means editing `index.html`, which would break "identical to main"):

- Python `test_site_meta.test_indexable_pages_have_required_meta` and `test_refresh_offline.test_refreshed_pages_pass_the_audits`: both report the same thing, `index.html`: `<img>` without width/height for `cst-logo.png` (the sale bar logo).
- Paid JS `index-r3.test.mjs` tests 105 and 106 (sale bar dismissal is keyed by the sale end date; bar hidden after the sale ends).

## Flag-off identical check

- Built the site with `bash scripts/build_site.sh` on this branch and on a scratch copy of `origin/main`, then compared the two `_site` folders file by file. Only two files differ:
  - `paid/js/paid-config.js`: the added `SHOW_SOCIAL_REPORTS: false,` line and its comment.
  - `deployed-hash.txt`: the content hash, which changes because of that one line.
- Every lake page, `index.html`, every JSON data file and everything else is byte-identical. No `data/` folder exists in the repo or the built site.
- New tests keep it that way (`FlagOffIdenticalToMain` in `tests/test_social_reports.py`):
  - the page hook, run with the shipped flag on a copy of the site that even contains a valid data file, changes no file at all;
  - no `data/` folder is committed, the flag is `false`, and the workflow never sets the variable itself;
  - a git check that the branch changes no published file other than `paid/js/paid-config.js`, and only by adding the off flag (skipped where there is no git checkout with `origin/main`).

## Pipeline review: what I checked and what I fixed

Checked and found correct: the 14-day cutoff (applied at search, video parsing, tip selection, carry-over and page display, with boundary tests), lake matching (shared-name lakes need an Arizona marker; another lake in the title blocks description footers), the no-copy rule (no 8-word run shared with any post sent for that lake), workflow gating (repo variable only, no secrets in `if:`), and commit handling (the data file is only staged if it exists).

Fixed, each with tests (commit `f5f0749`):

1. **A slow API could throw away a whole run.** Worst case was 7 lakes x 3 calls x 25 s, about 9 minutes, but the workflow step is killed at 5 minutes and then nothing is written. Now no new lake is started after 200 s; the remaining lakes keep their previous fresh tips and the file is still written (worst case 260 s).
2. **Odd confidence values slipped through.** `NaN` passed the "at least 0.7" check, and so did 95 or 7. Now only high/medium or a number from 0 to 1 counts.
3. **Non-text fields were turned into text.** A species sent as a list became the tip's species as `['bass']`. Now text, species, technique and ref must be plain strings or the tip is dropped.
4. **Water temperature could be stated without the word.** "Cold water" or "as the water warms up" passed. These are now dropped like "temperature", in the pipeline and in the schema check. "Cold front" (air) and "clear water" still pass.
5. **Malformed YouTube replies** (a snippet that is not an object, items that are not a list) failed the whole lake; they are now skipped.
6. **Never failing the caller.** The script now exits 0 on any unexpected error, including a failed write, and leaves no half-written temp file. The page hook also always exits 0, because `build_site.sh` runs with `set -e` and an error there would have blocked a site deploy.
7. **Schema check** now requires `schema` to be the integer 1 (1.0 was accepted) and is tested against junk in every position without raising.
8. Unexpected per-lake errors are now scrubbed of keys in the log like the HTTP errors already were.

Not changed, worth knowing:

- If every lake fails, nothing is written, so the next refresh slot tries again. Each try costs up to 707 YouTube quota units; with 9 slots a day that stays under the free 10,000.
- If the commit step hits a rebase conflict it resets to main and re-runs the refresh only, so that slot's social file is dropped and rebuilt at the next slot.
- Tip wording comes from an AI summarizer reading public video descriptions. The checks stop copying, links, handles, temperature and off-lake posts, but they cannot judge whether a tip is good advice.

## What Tim needs to do to turn it on

1. Merge this branch into `main` (nothing changes on the live site or in the app).
2. Create a **YouTube Data API v3 key** in Google Cloud Console (enable "YouTube Data API v3", restrict the key to it). Free: about 707 of the 10,000 daily units.
3. In GitHub: Settings, Secrets and variables, Actions, **Secrets**, add:
   - `YOUTUBE_API_KEY`
   - `OPENAI_API_KEY` (the summarizer needs it too; without it the step writes nothing. Any OpenAI-compatible provider works via the optional variables `OPENAI_API_BASE` and `SOCIAL_LLM_MODEL`; default `gpt-4o-mini`, roughly 10 to 15 cents a month.)
4. Same page, **Variables**, add `SOCIAL_REPORTS_ENABLED` = `true`.
5. Run `daily-refresh` once by hand (or wait for the next slot) and look at the committed `data/social_reports.json`. It refreshes at most once every 20 hours. This is what the iOS app reads at `https://b4u.fish/data/social_reports.json` once its own flag is on.
6. Optional, separate: to show the "What's working (from local anglers)" card on the website lake pages, set `SHOW_SOCIAL_REPORTS: true` in `paid/js/paid-config.js` and push to `main`.

To turn it off again: delete the variable (the file stops updating and tips age out after 14 days) and set the site flag back to `false`.

Full reference: `docs/SOCIAL-REPORTS.md`.

## Commits on this branch (on top of the 4 from Dec 15)

- `12c193f` Merge origin/main into web/docktalk-social-main-1218
- `f5f0749` Social reports review: time budget, stricter summarizer checks, never-fail guards, flag-off identical-to-main tests
- this RESULT.md
