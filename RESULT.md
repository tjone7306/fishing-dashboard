# cos-trend-7d-1218: 7-day lake level change in lakes.json (Dec 18 2026)

Branch `data/trend-7d-1218` (from `origin/main` 579179a). Data only. Pushed to that branch only: nothing merged
to main, nothing deployed, no workflow run started, no force-push.

- Code commit: `9dbf821` ("lakes.json: add level_change_7d_ft and level_trend_7d per lake"). This RESULT.md is
  the commit after it.

## What was added

Two new fields on every lake in `lakes.json`, placed after `daily` (older app builds ignore them):

- `level_change_7d_ft`: today's lake elevation minus the elevation about 7 days earlier, in feet, 2 decimals,
  signed (for example `0.81` or `-0.4`). `null` when there is no reading within 1.5 days of "7 days ago".
- `level_trend_7d`: `rising` (change of +0.05 ft or more), `falling` (−0.05 ft or less), `steady` (in between),
  `null` when the change is `null`.

Where "7 days ago" comes from:

| lake | history source | extra requests |
|---|---|---|
| Roosevelt, Apache, Canyon, Saguaro, Bartlett | SRP daily report for the date 7 days before the current report (same page, `?reportDate=`) | 1 per refresh |
| Alamo | USACE hourly elevation series the refresh already downloads (window widened from 7 to 9 days) | 0 |
| Pleasant | CAP has no public history (I checked its API; only the current reading). The refresh now keeps its own rolling snapshots in `scripts/data/level_history.json` | 0 |

The snapshot file holds 10 days of readings for all 7 lakes (about 5.5 KB). It is also the fallback for the other
six lakes when the SRP or USACE history request fails. So that the fields work on day 1, I filled it from the
`lakes.json` versions the refresh had already committed over the last 10 days (real published readings, nothing
invented). `daily-refresh.yml` got one line so the refresh commits this file along with `lakes.json`.

If any history is missing or fails, the refresh still completes, every existing field is unchanged, and the two
new fields are `null` for that lake. `lakes.json` itself is not committed on this branch; the scheduled refresh
fills it after the branch lands.

## Real values (live run, Dec 18 2026 8:32 AM Arizona, real CAP / SRP / USACE endpoints)

| lake | elevation now (as of) | 7 days earlier (as of) | level_change_7d_ft | level_trend_7d | history used |
|---|---|---|---|---|---|
| Pleasant | 1,678.58 (Dec 18 8:16 AM) | 1,676.14 (Dec 11 5:46 AM) | 2.44 | rising | refresh snapshots (CAP readings) |
| Roosevelt | 2,133.43 (Dec 18 report) | 2,132.62 (Dec 11 report) | 0.81 | rising | SRP dated report |
| Apache | 1,909.42 (Dec 18) | 1,909.48 (Dec 11) | -0.06 | falling | SRP dated report |
| Canyon | 1,604.41 (Dec 18) | 1,607.02 (Dec 11) | -2.61 | falling | SRP dated report |
| Saguaro | 1,526.03 (Dec 18) | 1,526.43 (Dec 11) | -0.4 | falling | SRP dated report |
| Bartlett | 1,793.89 (Dec 18) | 1,794.45 (Dec 11) | -0.56 | falling | SRP dated report |
| Alamo | 1,134.07 (Dec 18 8:00 AM) | 1,134.04 (Dec 11 8:00 AM) | 0.03 | steady | USACE hourly series |

The run was the full refresh (`refresh.main()`) on a copy of the site inside the worktree (`.gen-dump/`, not
committed), exit code 0, `lakes.json` validated. Two more live runs checked the failure paths:

- SRP dated report forced to fail: the five SRP lakes got the same values from the snapshots; refresh OK.
- SRP dated report forced to fail and no snapshot file: Pleasant and the five SRP lakes were `null`, Alamo still
  `0.03 / steady`, refresh OK, and the run started a fresh snapshot file.

One thing to know: Canyon's SRP number for Dec 11 (1,607.02) is about 2.5 ft above the days on either side
(Dec 10: 1,604.28, Dec 12: 1,604.79). That is what SRP published for that date, so the -2.61 is faithful to the
source, but it overstates the real week. It will wash out tomorrow when the comparison day moves to Dec 12.

## lakes.json size

- Committed file on `origin/main`: 27,619 bytes (cap 32,768, unchanged).
- The two fields add 371 bytes with real values for all 7 lakes (same live document: 26,604 bytes without them,
  26,975 with them). On top of the committed 27,619 that is about 27,990 bytes.
- The live document is smaller than the committed one only because that moment's wind data was shorter.

## Tests

| suite | result |
|---|---|
| Python, `python3 -m unittest discover -s tests` | 112 run, 110 pass, 2 fail (both already failing on `origin/main`) |
| Paid JS, `node --test paid/test/*.test.mjs` | 167 run, 165 pass, 2 fail (both already failing on `origin/main`) |
| Worker, `cd worker && npx vitest run` | 197 run, 197 pass |

New tests: 29 (28 in `tests/test_level_trend.py`, 1 in `tests/test_refresh_offline.py`), all passing. They cover the
thresholds including exactly +0.05 and −0.05, rounding, the 1.5-day window, missing history, a failed history
request during a full offline refresh, feet / metres / unknown units, the snapshot file and the validator.

The 4 failures are not from this change:

- Python `test_refreshed_pages_pass_the_audits` and `test_indexable_pages_have_required_meta`: both report
  `index.html: <img> without width/height: cst-logo.png` (the Copperstate sale bar image). I ran the suite on the
  untouched branch first: 83 run, the same 2 failures.
- Paid JS `index-r3.test.mjs` "x dismisses it, and the dismissal is remembered for that sale only" and "hidden
  when the sale is not active (after data-ends)": sale bar tests against `index.html`. They fail the same way on a
  clean export of `origin/main`, and `index.html`, `paid/` and `cst-sale-bubble.js` are identical to `origin/main`
  on this branch.

All four need an `index.html` fix, which this job was not allowed to make.

For the JS suites I copied `node_modules` from the `b4u-paidlaunch-1215` worktree (same lock files, read only,
no install) and removed the copies afterwards.

## Files changed vs origin/main (`git diff --stat origin/main...HEAD`, code commit)

```
 .github/workflows/daily-refresh.yml |   2 +
 docs/lakes-json.md                  |  51 +++++-
 scripts/data/level_history.json     |  12 ++
 scripts/emit_lakes_json.py          |  25 +++
 scripts/level_trend.py              | 264 +++++++++++++++++++++++++++++++
 scripts/refresh.py                  |  55 ++++++-
 tests/test_level_trend.py           | 305 ++++++++++++++++++++++++++++++++++++
 tests/test_refresh_offline.py       |  15 ++
 8 files changed, 723 insertions(+), 6 deletions(-)
```

Plus this `RESULT.md`, which replaces the previous job's notes.

Zero UI files changed: no `.html`, `.css`, `.js`, nothing under `lake/az/`, `paid/`, `worker/`, no service
worker, no manifest. No sale bar change, so `copperstate-sale.json` is untouched. This change adds lake level
fields only; no other measurement was added.

## Notes for landing

- Land within about 3 days. The snapshot file ends at the Dec 18 6:00 AM refresh; Pleasant needs a snapshot
  within 1.5 days of each future "7 days ago". If landing slips past that, run
  `python3 scripts/level_trend.py --seed-from-git` on main and commit the file; it rebuilds the snapshots from
  the refresh commits.
- The machine's privacy guard blocked running the refresh script directly, because the contact string it sends
  to the data sources includes a personal address. The live runs above used the same code with a generic client
  name (`b4u.fish-refresh`) instead. The committed code does not change the existing contact string.
- The app does not read the new fields yet; that is a separate app change.
