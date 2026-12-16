# x-web-social-alerts: "your lake turned on" alerts, tests and fixes (Dec 15 2026)

Branch `web/social-alerts-tests-1215` (from `origin/web/social-alerts`, with `origin/main` merged in once, no
rebase). Nothing merged to main, nothing deployed, no force-push. **Both flags are still OFF**:
`SOCIAL_ALERTS = "off"` in `worker/wrangler.toml` and `SOCIAL_ALERTS: false` in `paid/js/paid-config.js`. With
them off, every `/alerts/*` path is the same 404 as an unknown route, the cron skips alerts, and the pages load
one small boot file that does nothing. Full design: `docs/SOCIAL-ALERTS.md`.

## State of the feature

A signed-in paid member picks a lake and a bite-score line ("tell me when Saguaro reaches 70"). When the lake's
score for today (from 3 PM Arizona: tomorrow) crosses the line, they get one heads-up by email and/or browser
notification, with the date, the best hours and one-tap "stop this lake" / "stop all" links. Bell on the paid
bite page's lake card, management card on the pass page. Hourly cron, no new paid resources.

## Commits on this branch

| Commit | What |
|---|---|
| `3453c85` | merge `origin/main` (one `wrangler.toml` conflict: kept the SIWA ids and the alerts block, alerts off) |
| `5d0756a` | bug fixes, see below |
| `76bf995` | 78 new Worker tests: trigger, time, delivery, off, season suites |
| `8d536f7` | headless Chrome test of the real pages + real Worker code; client tests; phone layout fixes |
| `a7a4eaf` | each run stays inside Cloudflare's D1 call limit; push bookkeeping can never cause a resend; real-D1 test |
| `a9b04b6` | each run stays inside Cloudflare's outbound request limit; new fetch-budget suite |

## Bugs found and fixed

Worker:
- The 3-a-day limit could be beaten (one lake counted once across two days).
- An alert held by quiet hours went out with the old score, even if the lake had fallen below the line. Now the
  score is re-checked at send time: below the line, it is dropped and the alert re-arms.
- Queueing and disarming were separate writes: a crash between them could lose or double an alert. Now one
  transaction.
- Alerts that reached nobody (mail outage, paused, day over) were used up. Now they re-arm.
- Over the daily limit, the highest scores now win.
- The test email's "stop this lake" link stopped everything. Test sends now carry only "stop all", and count
  toward the global email cap (never toward a member's 3 a day).
- Turning alerts off could be refused by the hourly change limit or for lapsed members. Off always works now.
- Messages now spell out the date and open the bite page on that lake and day.
- **D1 call limit** (Workers Free: 50 per invocation). A busy hour could make hundreds of D1 calls; Cloudflare
  would stop the run between "sent" and "recorded as sent", and that alert would be sent again next hour. Now the
  crossing phase is 2 calls total, writes are batched, and a run stops at `ALERTS_D1_BUDGET` (40).
- **Outbound request limit** (Workers Free: 50 subrequests). A push to 5 browsers is 5 requests, so 11 pushes
  could hit the limit and fail. A run now stops at `ALERTS_FETCH_BUDGET` (40); what doesn't fit goes out next run,
  without using a retry, and still gets the score re-check, quiet hours and end-of-day check.

Web (paid pages):
- Editing an alert dropped notifications on your other browsers.
- Signing out left the card up and this browser's notifications on.
- Focus and the status line were lost on every re-render; refused changes weren't shown or undone.
- Tap targets raised to 44 px; phone layout fixes at 320 px.

## Tests (all local, all fakes)

No test can send a real email, push or SMS: the alert suites replace `fetch` with one that throws and fail if
anything tries it, the email and push senders are recorders, and Chrome is started with every host but
127.0.0.1 blocked.

| Suite | Result |
|---|---|
| Worker, `cd worker && npx vitest run` | **323 / 323 pass** (21 files; was 237 before this job) |
| Paid alerts, `node --test paid/test/alerts.test.mjs paid/test/alerts-client.test.mjs` | **20 / 20 pass** |
| Headless Chrome, `node --test paid/test/alerts-chrome.test.mjs` (320, 390, 1280 px) | **10 / 10 pass** |
| Python site tests, `python3 -m unittest discover -s tests` | **83 OK** |

New Worker test files: `alerts-trigger` (line, hysteresis, de-duplication, daily limit, D1 budget, who is held,
overlapping runs), `alerts-time` (Arizona time checked against the time zone database for two years, quiet
hours minute by minute, dates in messages), `alerts-delivery` (score re-check, failures, caps, push browsers,
test sends), `alerts-off` (unsubscribe links, off sticks while an alert waits), `alerts-season` (90 days of
hourly runs with jumpy scores and random failures, every promise checked on every send), `alerts-fetch-budget`,
and `alerts-d1` (the same SQL on Cloudflare's own local D1 engine, in memory, its own throwaway config).

Screenshots at 320/390/1280 px of the bite-page bell, the pass card, the unsubscribe page and the warning state
were checked by eye: no overflow, readable, large type kept. No water temperature anywhere; no layout credits.

## What is left before it could ship (Tim's call; nothing created yet)

1. Apply `worker/migrations/0100_alerts.sql` to the `b4ufish-chat` D1.
2. For browser push: make a VAPID key pair offline, set `VAPID_PUBLIC_KEY` (var) and `VAPID_PRIVATE_KEY`
   (secret), then `SOCIAL_ALERTS_PUSH = "on"`. Email works without this.
3. Decide the open questions in `docs/SOCIAL-ALERTS.md` (trials, default line 70, evening heads-up, 3 a day,
   email cap 50/day on Resend's free tier).
4. If the Worker is on Workers Paid, raise `ALERTS_D1_BUDGET` and `ALERTS_FETCH_BUDGET` to about 900.
5. Turn on `SOCIAL_ALERTS` in `wrangler.toml` and `paid/js/paid-config.js`, deploy, then send yourself a test
   email and notification from the pass page.
6. Not yet tested: a real Resend send, real push services (Chrome/Firefox/Safari), and the real Cloudflare
   cron. All of that has only been tested against fakes and the local D1 engine.
7. iPhone push (APNs) is a stub and a written proposal only; it needs an app change and Tim's approval.
