# x-web-social-derby: weekly Conditions Derby, tests and fixes (Dec 15 2026)

Branch `web/social-derby-tests-1215` (from `origin/web/social-derby`, origin/main merged in once at 98380b9).
Not merged, not deployed. **Both flags stay OFF**: `SOCIAL_DERBY = "off"` in `worker/wrangler.toml`,
`SOCIAL_DERBY: false` in `paid/js/paid-config.js`. With the flag off the pages are byte-for-byte
unchanged and every `/derby/*` route answers 404 (existing tests).
A trial merge with today's origin/main is clean (main is one data-refresh commit ahead).

## State: merge quality, pending Tim's decisions and the launch steps below

### Commits on this branch
| Commit | What |
|---|---|
| 44744d0 | Worker fixes + 52 tests in new files (weeks, scoring, safety) |
| 3563b65 | Web fixes, readable result lines, chunked scoring writes, headless Chrome test, D1-runtime check |
| 9ff9b92 | Scoring writes fewer D1 rows (boards ranked as inserted); docs with measured cost |
| ba1cb76 | "Hide me" no longer re-ranks the boards (cost bug), 4 new tests |
| (this) | RESULT.md, docs |

### Bugs found and fixed
Worker:
- A crash while building the boards could mark a week "scored" with half-built boards. The scored flag and the boards now land in one transaction; a failure leaves the week open and the next hourly tick does it again.
- The "forecast at lock" could take the Friday-morning refresh (after the lock) instead of the last number from before the lock.
- No way to review derby name reports, ban or unban while chat is off. There are derby admin routes now, and derby reports still expire after 90 days.
- A member whose pass ended could not hide themselves from the old boards.
- Tie order, and bans that ran over a scoring run, handled wrongly in edge cases.
- Scoring made 2 queries per entry, so it would hit D1's per-run query limit with enough players. It now makes 2 per 1,000 entries (27 queries in total for 1,200 players).
- **D1 write cost**: scoring wrote about 23 billed rows per entry in the first week and ~31 in later weeks, because ranks were written in a second pass. Boards are now ranked as they are inserted: **14 and 16 rows per entry**, measured on the local D1 runtime.
- **"Hide me" cost bug**: each hide or unhide re-ranked every row below the member on three boards, about 45,000 billed writes per tap at 5,000 players, and members get 10 an hour. A few taps by one member could use up the whole free daily D1 write quota (100k), which chat shares. Hiding now writes one row. Board pages leave hidden members out and close the ranks up when they are read, using a small partial index (`derby_players_hidden`, added to the unapplied migration 0200). A tie whose partner hides is now shown untied.

Web (`paid/js/derby.js`, `derby-core.js`, `derby.css`):
- Bite scores in the results are now large type (key-fact rule). Every control is at least 44 px high.
- The weekly tab said "This week" but showed last week's scored board. It now says "Last week" and names the week ("Week of Dec 7").
- Tapping tabs quickly could show one tab's rows under another; old answers are now dropped. A failed load clears the rows instead of leaving the wrong tab's.
- Board tabs showed for members who can't play, and the Worker refused them. They now see the reason instead.
- The bite-page "Make your pick" line and the card's picks stayed open after the lock passed under an open page. The card now refreshes at the lock and at the new week, and the line hides.
- Double-tapping Join or Save sent two requests.
- `pass.html#derby-card` (the bite page link) never scrolled to the card, because the card is built after load. It now scrolls to the card and focuses it.
- Focus: after Join the focus moves to the first pick; after "Show more" it moves to the first new row; the tiebreak gets `aria-invalid`. Leaderboard tab panel, list roles for Safari, and a status role for the board message.
- Result lines read "Forecast at lock: 51. 0", which looks like 51.0. They now say "... 51. 0 points." / "+3 points." / "+1 point."
- Notes for "last week not scored yet" and "last week didn't count (no bite data)".
- Screen names wrap without splitting the `#1234`.

## Tests (all fakes, no live or paid calls, no network)
| Suite | Result |
|---|---|
| Worker `cd worker && npx vitest run` | **294 / 294** (was 237 at the start of the job) |
| New Worker files | `derby-weeks.test.js`, `derby-scoring.test.js`, `derby-safety.test.js`, `derby-hide-ranks.test.js` |
| D1 runtime `npm run e2e:derby-d1` (wrangler's local in-memory D1, no account) | OK: 1,200 players over two weeks, ranks checked against the rules, 14.0 / 16.0 rows written per entry, 27 queries |
| Paid pages `node --test paid/test/*.test.mjs` | **199 pass, 0 fail, 3 skipped** at `--test-concurrency=2` (was 180) |
| New paid files | `derby-ui.test.mjs`, `derby-chrome.test.mjs` |
| Headless Chrome (`derby-chrome.test.mjs`) | the real Worker code on node:sqlite fakes and the real pages at **320 / 390 / 1280 px**: join, picks, lock, results, boards, report, bite hook. An audit at each width checks no sideways overflow, text contrast, 44 px targets and keyboard order. `DERBY_SHOTS=dir` saves the screenshots (I reviewed them). |
| Python `python3 -m unittest discover -s tests` | 83 OK |
| `scripts/sync_copperstate_sale.py --check` | in sync (no sale bar touched) |

Coverage the brief asked for: weekly windows in Arizona time (Monday 00:00 rollover; DST elsewhere; month, year and leap-day ends; every hour of three years; any machine time zone; lock at Thursday 11:59:59.999 PM vs Friday 12:00 AM; Sunday 11:59 PM vs Monday). Scoring and ranking (the rules; 60 random entries; 25 random boards with hidden and banned members). Ties (shared rank, tiebreak, earlier entry, re-saving the same picks keeps your place). Duplicate entries (many saves at once, double join, many week opens at once). Empty weeks (nobody played, no data at all, void week, one void lake, a cron that slept for three weeks). Crash and race recovery.

Flaky, and not mine: at `--test-concurrency=4` the older index-hook Chrome tests (`page renders the same with no hook…`, `flag served off…`) sometimes time out. They pass at concurrency 2 and when run alone. I made the derby Chrome test tolerate a busy machine (30 s waits, waits for layout after a resize).

## What remains before shipping (Tim)
1. Decisions in `docs/SOCIAL-DERBY.md` §9: free members or paid only (default free), public board or members only, a "picks lock tonight" push, iPhone app entry.
2. Apply migrations 0001 + 0200 to `b4ufish-chat` (`wrangler d1 migrations apply CHAT_DB --remote`; Tim only). 0200 now also creates `derby_players_hidden`.
3. Turn on both flags and deploy (Tim only).
4. **Cost ceiling on Workers Free**: scoring day fits about 5,000-6,000 weekly players, minus chat's writes that day (the all-time part grows with lifetime players). Above that, scoring waits for the daily cap to reset at 5 PM Arizona and then finishes. Nothing is half-shown. Workers Paid ($5) removes the limit.
5. Read cost, estimated and not measured: each board page counts the whole board for its "N on this board" total, about 1-3 rows read per player per page view. At 5,000 players that is roughly 1,000+ page views a day within the 5 M free reads. If the derby grows past that, store the totals when the boards are built.
6. After deploy: one real weekend with real bite scores, checking Monday 6 AM scoring and the hourly ticks (the tests cover these with fakes only).
7. Bans still re-rank at the next hourly tick. That is admin-only and rare, so it's fine, but it costs about 9 rows per member below on each board.

No deploy, no secrets, no live calls, no Xcode. Scratch deleted.
