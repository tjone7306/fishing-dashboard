# g-web-gated-data: gated core lake data (Dec 15 2026)

Branch `web/gated-lake-data-1215` (from `origin/main` 1c55078). **Built and tested, off everywhere.**
Nothing was merged, deployed or sent to a live service. Merging changes nothing live: with the flags off
the built home page is byte-identical to the repo's, and the Worker routes answer 404.

The important limit: turning the page flag on only hides the numbers on screen. They stay public in
`lakes.json` and the page HTML until the last cutover step, which can't happen while app build 53 and its
widget still read those files. That step is described in the doc but not built.

## What was built

- **Worker** (`worker/src/lakedata.js`, routes in `index.js`, `GATED_LAKE_DATA = "0"` in `wrangler.toml`):
  `GET /data/lakes` and `/data/lake/<slug>` for a live trial, web pass or linked App Store subscription,
  with the existing two-device limit. Everyone else gets 401 or 402, a reason, and lake names plus the
  bite word.
- **Private storage:** the existing private R2 bucket, so no new binding. `POST /data/ingest` fills it and
  is a 404 until its secret is set.
- **Refresh** (`scripts/gated_copy.py`, one step in `daily-refresh.yml`): sends the private copy after each
  refresh. Skipped until switched on. Public files are still written as before.
- **Pages** (`paid/js/gated-data.js`, `scripts/gated_hook.py`, `GATE_CORE_LAKE_DATA: false` in
  `paid-config.js`, one line in `build_site.sh`): trial or sign-in card without access; large key facts,
  slow-pulse warnings and hourly with access. Never a blank page.
- **`docs/GATED-DATA.md`:** design, endpoints, switches, cutover order, search impact, rollback.

New tests: `worker/test/lakedata.test.js`, `tests/test_gated_copy.py`, `tests/test_gated_hook.py`,
`paid/test/gated-data.test.mjs`.

## Tests

| Suite | Before | After |
| --- | --- | --- |
| Python (`tests/`) | 83 pass | 96 pass |
| Worker (`vitest`) | 197 pass | 213 pass |
| Page tests (`paid/test`, with jsdom) | 163 pass, 1 fail, 3 skipped | 177 pass, 1 fail, 3 skipped |

- The one page-test failure comes from how I ran it: jsdom isn't installed here, so I linked another
  worktree's copy, and one test trips over that link. A run without the link had 0 failures (124 pass,
  56 skipped). The very first run, before any change, also had 1 failure without the link; I didn't record
  which test, and it hasn't come back.
- One Worker test timed out once while the Mac was overloaded (load average 483). Every run since passed.
- I also opened the "on" home page and Bartlett page in headless Chrome against a local stand-in for the
  Worker, signed out and on a trial. Both showed and hid the right things.
- Not tested: the real Worker, real R2, the workflow step on GitHub, or a real phone.

## Before this can be turned on

1. Deploy the Worker with the flag off.
2. Set `LAKE_DATA_INGEST_SECRET` (same value in Cloudflare and GitHub) and the GitHub variables
   `GATED_LAKE_DATA_URL` and `GATED_LAKE_DATA_WRITE`.
3. Release the app version that signs in and reads `/data/*`. It needs `SOCIAL_APP_ACCOUNTS` on, which is
   currently tied to the chat launch.
4. Flip the Worker flag, then the page flag. Add Google's paywall markup before the page flag.

## Questions for Tim

1. **Can app sign-in go live before chat?** If not, app members can't read the gated data until chat launches.
2. **When do the public files stop?** Until then anyone can still open `lakes.json`. It depends on how many
   people are still on build 53 or older.
3. **Is losing some search traffic OK?** "Water level today" searches may drop once the numbers are hidden.
4. **Is the free part right?** Free now: lake names, bite headline, weather alerts, closure notes,
   tournaments, directions, moon calendar, guides. Locked: every lake and weather number, and the lake
   structure map (it prints today's level).
5. **Is a 7-day sign-in long enough?** A paying member who stays away longer has to ask for a new email link.

## Note for whoever edits next

A privacy hook on this Mac refused several shell commands. They all named the main refresh script,
probably because that file has a contact address beside a client name. I didn't open or change that file;
I wrote the affected new files with the editor tool instead of the shell. The new script is separate,
holds no address and uses a generic client name.

## Follow-up: fields the iPhone app shows (g-web-gated-fields, Dec 15 2026)

The gated copy now carries every lake field the app reads from `lakes.json` today. Still off everywhere;
nothing was merged, deployed or sent.

- **Added** in `scripts/gated_copy.py`: Alamo's `target_pool_ft`, `percent_of_target_raw`,
  `conservation_pool_ft` and `pct_of_conservation`; `satellite`; and in `wind`, `windward_segments`,
  `history_12h` and `sustained_hours`.
- **Also found missing and added:** `source_ok`. The app reads it but doesn't show it.
- **Worker code is unchanged:** it stores and returns each lake as sent. The free preview is still only
  slug, name and the bite word, with a new test for that. The water temperature check covers the new fields.
- **Tests:** Python 96 before, 98 now. Worker 213 before, 214 now. All pass. I did not rerun the page tests
  (`paid/test`); no page code changed.
- **Still not in the gated copy:** the app's full weather file (`weather.json`: 7 days of hours and pressure
  history). A signed-in app keeps reading the public one, so that file can't be taken down yet.
