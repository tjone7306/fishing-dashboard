# Weekly Conditions Derby (phase C2) — design

Status: built on branch `web/social-derby`, **flag `SOCIAL_DERBY` OFF**. Nothing deployed, no Cloudflare
resource created. Everything below is a proposal Tim can change; the "Defaults" and "Open decisions"
sections list every choice made without him.

## 1. The game in one paragraph

Every week (Monday 00:00 to Sunday 23:59, Arizona time) the site features 4 lakes. A member calls how the
**weekend bite** will come in at each one — **Hot, Fair, Tough or Slow**, the same score bands the site's
bite gauge already uses — plus one tiebreak number (the weekend score at the first featured lake). Picks
can be changed until **Thursday 11:59 PM**, then they lock. After the weekend the Worker scores every
entry from the very same bite scores the site published for Saturday and Sunday. Points: **3 for the right
band, 1 for a neighbouring band**, and a small **streak bonus** for playing weeks in a row. The board shows
handles only (`Tim#4821`). It is free, there is no money and there are no prizes: bragging rights only.

## 2. Rules (exact)

### 2.1 Week and lock
- Week id = the Monday's Arizona date, e.g. `2026-12-14`. A week runs Monday 00:00 to Sunday 23:59:59 in
  the derby time zone (`DERBY_TZ_OFFSET_HOURS`, default `-7`, Arizona: no daylight saving, so a fixed
  offset is exact; a DST zone is not supported and would need a real time-zone table).
- Picks lock at `DERBY_LOCK_HOURS` after the week starts (default `96` = Friday 00:00, i.e. the end of
  Thursday night). Before the lock a member can change picks as often as the rate limit allows; at and
  after the lock the Worker refuses every write for that week (`409 locked`). The lock time is stored on
  the week row when the week is first opened, so changing the variable mid-week never moves a live lock.
- The "weekend" scored is Saturday + Sunday of that week.

### 2.2 Featured lakes (deterministic)
- The pool is the 15 lakes that have bite scores (`PLAN_LAKES` in `worker/src/plans.js`, the same keys as
  `lake/az/bite-statewide.json`).
- `DERBY_LAKES_PER_WEEK` lakes (default 4, allowed 3 to 5) are chosen by a seeded shuffle: the seed is
  SHA-256 of `"derby:" + week id`, the shuffle is Fisher-Yates driven by successive SHA-256 blocks. At
  least one lake from the Phoenix group is always included (it is swapped in for the last pick if the
  shuffle drew none), so most members have a "home" lake on the card.
- The chosen keys are frozen on the week row the first time anyone opens that week (so a later change to
  the pool or the count never alters a running week).
- The first featured lake is the **tiebreak lake**.

### 2.3 Bands (the site's own tiers)
The site's bite score is 0-100 and `scripts/refresh.py` maps it to tiers. The derby folds the two top
tiers together because "peak" (85+) almost never happens:

| Band  | Score    | Site verdict(s)                     |
|-------|----------|-------------------------------------|
| Hot   | 70-100   | "Solid bite", "Drop everything"     |
| Fair  | 55-69    | "Workable"                          |
| Tough | 35-54    | "Tough day"                         |
| Slow  | 0-34     | "Save the gas"                      |

Bands are ordered Slow < Tough < Fair < Hot; "neighbouring" means one step apart.

### 2.4 What gets scored: the weekend result
- The **result score** of a lake = round-half-up of the mean of its Saturday and Sunday scores. If only
  one day is known, that day alone. If neither is known the lake is **void** for the week (0 points for
  everyone, it does not count as a miss).
- Which number counts for a day: the score from the site's `bite-statewide.json` **on that day** (the
  file's `today` entry, computed from that morning's NWS weather), latest refresh of the day wins. If no
  same-day value was ever captured, the latest forecast captured for that date is used instead.
- Capture: the Worker's existing hourly cron (only while `SOCIAL_DERBY="on"`) reads the public file
  (`DERBY_CONDITIONS_URL`, default `${SITE_ORIGIN}/lake/az/bite-statewide.json`; a static file, free)
  and stores the scores for the featured lakes' weekend dates. The provider is injectable
  (`env.__derbyConditions` in tests, or the `provider` argument of `derbyTick`).
- The **forecast at lock** (the weekend score the file showed at the last capture before the lock) is
  stored too and shown next to the result ("forecast said Tough 52, it came in Fair 57"). It is not used
  for points.

### 2.5 Points
- Per lake: right band **3**, neighbouring band **1**, otherwise **0**. A lake not picked scores 0.
- **Streak**: weeks in a row with an entry (at least one pick), counted over scored weeks only (a void
  week or a week with no derby at all neither extends nor breaks a streak). Bonus = `min(streak - 1, 2)`:
  +1 the second week in a row, +2 from the third week on. The bonus is only paid in weeks where the entry
  scored at least 1 lake point (no bonus for just clicking through).
- Max per week with 4 lakes: 12 + 2 = 14.

### 2.6 Ranking and ties (deterministic)
Boards sort by, in order:
1. points (high first)
2. exact bands (more first)
3. tiebreak distance |guess - result score of the tiebreak lake| (smaller first; no guess = 101)
4. time the entry was last changed (earlier first: rewards committing early)
5. account id (stable last resort, never shown)

Displayed rank is **competition rank on (1, 2, 3)**: two members level on points, exacts and tiebreak
distance share the rank ("T-3") and the next rank skips. Season and all-time boards use (1) total points,
(2) total exacts, (3) weeks played (fewer first: better average), (4) earliest first entry, (5) id.

### 2.7 Boards
- **Weekly**: the scored week (default: the most recent scored week).
- **Season**: calendar quarter in Arizona time (`2026-Q4`); a week belongs to the season of its Monday.
  Quarters keep the board fresh and give newcomers a real chance.
- **All-time**.
- Paged (`limit` 1-50, default 25, `offset`), always with **my rank** (if I am on that board).
- Boards are rebuilt by the scoring run (materialised in `derby_board`), so reading a page is one
  indexed query.
- "Resets weekly": the weekly board is per week by definition; the current week shows only "picks in"
  counts until it is scored (no live board while the weekend is still running).

### 2.8 Who can play (decision)
**Any signed-in account in good standing can play: free (expired trial), trial, paid web pass and App
Store members.** Reasons: "no purchase necessary" is the clean rule for any contest, even one without
prizes; it is a reason to sign in and come back weekly; nothing paid is revealed (the card shows bands,
not the paid hour-by-hour data). The bite score for Saturday/Sunday is already on the free site. The
switch `SOCIAL_DERBY_WHO` = `members` (default) or `paid` (paid web pass or App Store only) changes this.
Not allowed: revoked or flagged accounts, members banned from chat (`chat_bans`), accounts without a
screen name (a handle is needed for the board).

Joining needs: a screen name (the site's existing rules: 2-24 characters, no links, emails, phone numbers
or profanity), the same 13+ confirmation chat uses (stored in `chat_settings.age_confirmed_at`, so one
confirmation covers both), and the handle is claimed with the existing handles code (`Tim#4821`, the
same handle chat shows).

### 2.9 Anti-cheat basics
- One entry per account per week (primary key `(week, account_id)`).
- Picks immutable after the lock (checked in the Worker against the stored `lock_at`, and the write is
  conditional in SQL: `... WHERE lock_at > now`, so a request that raced the lock still fails).
- Rate limits per account in D1 (never per IP): 30 pick saves per hour, 10 joins/settings per hour, 10
  name reports per day, 120 board reads per hour.
- Multi-accounting: one account per email (existing), Turnstile on sign-up (existing). With no prizes
  the incentive is low; a launch with prizes would need more (see open decisions).
- Banned or deleted members are removed from every board at once (boards hide `chat_bans` and the
  member's own `hidden` flag; deletion purges all derby rows, then boards are rebuilt for the seasons
  they were on).
- Scores come only from the site's published file, read by the Worker, never from the client.

### 2.10 Privacy and safety
- Boards show the handle only (`Tim#4821`). Never email, account id, lake history or picks of others
  (others' picks are never shown, not even after the week; only counts of picks per band per lake after
  the lock, "62% picked Tough").
- **Hide me from the boards**: a switch on the derby card. Hidden members still play and see their own
  rank ("you'd be #12; you're hidden"), but never appear on any board.
  Hiding writes one row (the player's flag), never the boards: stored ranks ignore hiding, and each board
  page leaves hidden members out and subtracts the hidden members ranked above every row (a small read via
  the `derby_players_hidden` partial index). Until Dec 15 a hide re-ranked every row below the member on
  three boards, about 45,000 billed D1 writes per tap at 5,000 players. Bans still re-rank (admin-only,
  rare) at the next hourly tick.
- **Friendly toggle** (the existing "Friendly messages" switch on the profile): on = the card greets by
  name ("Tim, your picks are in"); off = neutral copy ("Your picks are in"). No other effect.
- **Report a name**: every board row has a "Report" button (screen-reader name "Report the name X"). It reuses the chat report path: a row in
  `chat_reports` with `thread_id = 'derby'` and reason `name` (shown in the existing
  `/chat/admin/reports` list). Tim's existing `/chat/admin/ban` then removes the member from every board.
  Hidden members can't be reported (they're not shown).
- Account deletion (`POST /account/delete`) purges every derby row of the account and rebuilds the
  affected boards, also while `SOCIAL_DERBY` is off (the same rule chat follows).
- Share line: after scoring, the card offers a "Copy" button with plain text, e.g.
  `I called 3 of 4 lakes in this week's b4u.fish Conditions Derby (11 pts, #4 of 212). https://b4u.fish/`.
  No auto-posting, no share SDKs, no tracking.

## 3. Worker routes (all `404 not_found` while `SOCIAL_DERBY` is not `"on"`)

Auth: same as chat (web pass token or app session token, `X-B4U-Device` check), via `chatPrincipal()`.
All answers JSON, `Cache-Control: no-store`.

| Route | What |
|---|---|
| `GET /derby/week` | Current week: `{week, starts_at, lock_at, ends_at, locked, lakes:[{key,name,group}], bands, me:{joined, handle, hidden, can_play, blocked_reason, picks, tiebreak}, last_week:{week, my_result}}`. Signed out works too (no `me`). |
| `POST /derby/join` | `{age_confirmed:true, hidden?}` -> claims the handle, creates the player row. `409 screen_name_required` without a screen name. |
| `POST /derby/settings` | `{hidden: bool}` |
| `POST /derby/picks` | `{week, picks:{lake: band}, tiebreak?}`; whole entry replaced; `409 locked` after the lock; `400 bad_week` if `week` isn't the current week. |
| `GET /derby/me?week=` | My entry and, once scored, per-lake result, points, rank. |
| `GET /derby/leaderboard?board=week\|season\|all&week=&season=&limit=&offset=` | `{board, id, total, rows:[{rank, tied, handle, points, exact, weeks?}], me:{rank, points, hidden}}` |
| `POST /derby/report` | `{handle, note?}` -> report a board name (chat_reports, `thread_id='derby'`). |

Errors use the chat codes and statuses (`signin 401`, `device_removed 401`, `not_allowed 403`, `banned 403`,
`age_required 403`, `paid_only 403`, `join_required 409`, `screen_name_required 409`, `locked 409`,
`bad_pick 400`, `bad_week 400`, `rate_limited 429` with `Retry-After`, `derby_unavailable 503` when the
flag is on but the D1 binding is missing).

### Scoring and rollover
`derbyTick(env, now, provider?)` in `worker/src/derby/engine.js` does, idempotently:
1. opens the current week (lakes, lock time) if nobody has yet;
2. captures conditions for every open week whose weekend is not over + 1 day;
3. stores the forecast-at-lock baseline once the lock has passed;
4. scores every open week that ended at least `DERBY_SCORE_DELAY_HOURS` (default 6) ago, in week order;
   a week whose result data is entirely missing waits up to 48 h after the end, then is marked `void`;
5. rebuilds the week, season and all-time boards it touched;
6. trims rate-limit rows older than a day.

It runs from the existing hourly cron (`17 * * * *`, already in wrangler.toml) **only while
`SOCIAL_DERBY="on"`**, so no new trigger is needed. A dedicated trigger is documented commented out in
wrangler.toml (`# crons = ["5 * * * 1"]`) in case Tim wants Monday scoring separate. Scoring can also be
triggered by Tim with `POST /derby/admin/tick` (admin token, same as chat admin).

## 4. Data model (D1, the social database `CHAT_DB`, migration `worker/migrations/0200_derby.sql`)

- `derby_weeks(week PK, lakes JSON, lock_at, ends_at, status open|scored|void, baseline JSON, results JSON, scored_at)`
- `derby_obs(week, lake, date, score, same_day 0|1, gen_at, PK(week, lake, date))` captured scores
- `derby_players(account_id PK, hidden, joined_at, streak, last_week, updated_at)`
- `derby_entries(week, account_id, picks JSON, tiebreak, created_at, updated_at, points, exact, near, bonus, tb_diff, PK(week, account_id))`
- `derby_board(board, account_id, points, exact, weeks, tb_diff, first_at, PK(board, account_id))`
  with an index on the sort order. `board` = `w:2026-12-14`, `s:2026-Q4`, `all`.
- `derby_rl(account_id, kind, at)` rate-limit rows.

No emails, IPs or device ids are stored. Handles come from `chat_handles` (joined at read time, so a
renamed member shows the new name everywhere).

Same database as chat on purpose: boards join `chat_handles` and `chat_bans` directly. Migration number
0200 keeps it apart from the parallel features (0100 alerts, 0300 media, 0400 market).

## 5. Flags and variables (worker/wrangler.toml, all in one commented block)

| Var | Default | Meaning |
|---|---|---|
| `SOCIAL_DERBY` | `off` | Master switch. Off: every `/derby/*` is 404, the cron step does nothing. |
| `SOCIAL_DERBY_WHO` | `members` | `members` = any signed-in account in good standing; `paid` = paid web pass or App Store. |
| `DERBY_LAKES_PER_WEEK` | `4` | 3-5. |
| `DERBY_LOCK_HOURS` | `96` | Lock time after Monday 00:00 (96 = end of Thursday). |
| `DERBY_TZ_OFFSET_HOURS` | `-7` | Arizona. |
| `DERBY_SCORE_DELAY_HOURS` | `6` | Score Monday 06:00. |
| `DERBY_CONDITIONS_URL` | (empty) | Empty = `${SITE_ORIGIN}/lake/az/bite-statewide.json`. |

Web: `paid/js/paid-config.js` `SOCIAL_DERBY: false` (no card, no hook, no request). Turn on together with
the Worker var. The derby does NOT use chat sockets or messages, so the chat release gate does not apply;
it does need the `CHAT_DB` database and migrations 0001 + 0200 applied.

## 6. Web UI (flag off = nothing appears, no request)
- **Pass page (account area)**: a "This week's derby" card under the screen-name card: the 4 lakes with a
  4-way band selector each (radio groups, keyboard and screen-reader friendly), the tiebreak number, a
  countdown to the lock, Save; after the lock, "Picks locked" + the forecast; after scoring, results per
  lake, points, rank, Copy share line. Join step inline (screen name link, 13+ checkbox, hide-me switch).
- **Bite page (the per-lake page)**: a one-line hook under the featured lake's score: "This lake is in
  this week's derby — Make your pick" linking to the card. Only for featured lakes, only before the lock.
- **Leaderboard**: a section on the pass page with tabs Last week / Season / All-time (the weekly board is
  the last scored week, never the running one, hence "Last week"), my row highlighted and pinned,
  "Report" per row, paging. Tabs only show to members who can play; everyone else sees the reason.
  Bite scores in the results are key facts and use large type; every control is at least 44 px high.

### Web files (all new; the only shared-file edits are one script tag per page and one config line)
- `paid/js/derby-boot.js`: loaded by `pass.html` and `bite.html`; with `SOCIAL_DERBY: false` it imports
  nothing, changes nothing and makes no request (tested: the page HTML is byte-for-byte unchanged).
- `paid/js/derby-core.js`: DOM-free logic (API calls with injectable fetch, copy, lock countdown, result
  and share lines, error texts).
- `paid/js/derby.js`: the card, leaderboard and bite-page hook. Every Worker string goes in with
  `textContent`. Band choices are real radio groups in a `fieldset`/`legend` per lake (arrow keys work,
  44 px+ targets, visible focus ring); the board tabs follow the ARIA tab pattern (arrows, Home, End);
  status messages are `aria-live="polite"`; motion only with `prefers-reduced-motion: no-preference`.
- `paid/css/derby.css`: loaded by derby.js only when the flag is on; every selector is derby-only (tested).
- Signed-out visitors on the pass page see nothing; the board is members only. The bite-page hook reads
  the public `GET /derby/week` (lakes + lock, no account data) and appears only for a featured lake
  before the lock.

## 6b. Tests
- Worker `worker/test/derby.test.js` (40): rules (bands, points, streak, results incl. void and
  same-day vs forecast, week/lock maths, deterministic lake draw, seasons, ties, pick cleaning,
  conditions file parsing, share line), flag off (every route 404 with no D1 access, cron idle, defaults,
  deletion purge with the flag off), routes (signed-out week, frozen lakes, join, who may play, locks and
  the lock race, rate limits, device/token, admin tick), scoring + boards (capture, forecast at lock,
  Monday scoring, ties, paging, streaks, partial/void weeks, provider failure, cron gating), privacy
  (hide me, bans, report a name, deletion, renames, Friendly).
- Web `paid/test/derby.test.mjs` (18): flag off on both pages (no DOM change, no request), Worker
  off/unreachable, helpers, API paths, card layout + a11y, save/validation/Friendly copy, lock race,
  join flow, blocked members, hide-me revert, results + share/copy (no HTML injection), leaderboard tabs
  (keyboard), ties, report a name, paging, hidden rank, empty first week, bite-page hook, CSS scope.
- Totals at the end of C2: worker 249 passed, paid 167 passed / 0 failed, python 40 OK.
- Dec 15 2026 test round (branch web/social-derby-tests-1215), all new files:
  - `worker/test/derby-weeks.test.js`: weeks in Arizona time (Monday 00:00 rollover, DST elsewhere,
    month/year/leap ends, every hour of three years, machine time zone), lake draw, pick cleaning, the
    Thursday 11:59:59.999 PM lock and Sunday/Monday rollover through the routes, forecast at lock.
  - `worker/test/derby-scoring.test.js`: scoring rules, ranking order and ties (incl. 60 random entries
    against the rules), seasons, duplicate entries/joins/week opens under races, empty/void/late weeks,
    a 3-week cron catch-up, crash and race recovery.
  - `worker/test/derby-safety.test.js`: moderation while chat is off, bans and ranks, hide-me, leaks.
  - `paid/test/derby-ui.test.mjs`: new web helpers and card behaviour (board races, gate, lock under an
    open page, double taps, focus).
  - `paid/test/derby-chrome.test.mjs`: the real Worker code (on node:sqlite fakes) behind a local server
    and the real pages in headless Chrome at 320/390/1280 px: join, picks, lock, results, boards, report,
    bite hook, with a layout/contrast/target-size/keyboard audit at each width. `DERBY_SHOTS=dir` saves
    screenshots. Skips if Chrome is missing.
  - `worker/e2e/run-derby-d1.mjs` (`npm run e2e:derby-d1`): the engine SQL on the local D1 runtime
    (wrangler's in-memory proxy, no account, no network) with 1200 entries.

## 7. Defaults chosen (Tim can change any)
1. Free members can play (`SOCIAL_DERBY_WHO=members`).
2. 4 lakes/week, at least one Phoenix-area lake, tiebreak on the first.
3. Bands Hot 70+ / Fair 55-69 / Tough 35-54 / Slow <35 (site tiers, peak folded into Hot).
4. Points 3 / 1 / 0, streak bonus +1 / +2 (capped), only in weeks with at least 1 point.
5. Lock Thursday 11:59 PM Arizona; scoring Monday ~6 AM.
6. Seasons = calendar quarters.
7. Boards visible to signed-in members only (not public on the web).
8. 13+ confirmation shared with chat.
9. Others' picks never shown; band percentages shown only after the lock.

## 8. Launch checklist (Tim to approve; nothing created)
- D1: the social database `b4ufish-chat` (already planned for chat). Apply `0001_chat.sql` and
  `0200_derby.sql` (`npx wrangler d1 migrations apply CHAT_DB --remote`, Tim's go-ahead only).
- No new binding, no Durable Object, no R2, no queue. Cron: the existing hourly trigger.
- Set `SOCIAL_DERBY="on"` in wrangler.toml and `SOCIAL_DERBY: true` in paid-config.js, deploy.
- Cost: D1 free tier is 5 M rows read/day, 100 k rows written/day (index rows count as rows written),
  5 GB. **Measured** on the local D1 runtime (`npm run e2e:derby-d1`, 1200 players): the Monday scoring
  run writes about 14 rows per entry in the first week and about 16 in later weeks (entry + player row,
  then the week, season and all-time board rows with their indexes; the all-time board covers everyone
  who ever played, so that part grows with lifetime players). Until Dec 15 it was 23 / ~31, because ranks
  were written in a second pass; the boards are now ranked as they are inserted.
  So on Workers Free the derby fits about **5,000-6,000 weekly players** on scoring day, minus whatever
  chat writes that day (same database). Above that, the scoring run hits the daily write cap: the week
  simply stays "open" (nothing half-shown; the boards land in one transaction) and the hourly tick
  finishes it after the cap resets at 00:00 UTC (5 PM Arizona). Workers Paid ($5/month, 50 M writes/month
  included) removes the limit. Entry saves during the week are 1-3 writes each; the hourly capture is one
  fetch of a static file + ~8 row writes. Reads: board pages are indexed pages of 25.

## 9. Open decisions for Tim
1. Free members playing (default yes) — or paid only?
2. Prizes ever? If yes: official rules, eligibility (AZ, 18+), no-purchase entry, stronger anti-multi-
   account (phone or payment check), tax. Today: none, and the copy says "bragging rights only".
3. Weekly email or push "picks lock tonight"? (Not built; would use the alerts work, C1.)
4. Show the derby in the iPhone app (proposal: a Derby row in the More card using these same routes)?
5. Should a "higher/lower than Thursday's forecast" side pick be added for a bonus point? (Designed out
   to keep it simple: with December scores clustered in Tough, it would add skill.)
6. Public (signed-out) leaderboard on the web, or members only (default)?
