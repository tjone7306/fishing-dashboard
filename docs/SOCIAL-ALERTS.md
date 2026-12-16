# "Your lake turned on" alerts (phase C1)

Branch `web/social-alerts-tests-1215` (from `web/social-alerts`, with `main` merged in on Dec 15 2026). Nothing
merged to main, nothing deployed.
**Every switch ships OFF.** With the flags off the site and the Worker behave exactly as before
(tested: every `/alerts/*` path is the same 404 as an unknown route, the cron skips alerts, the pages
load one 12-line boot file that imports nothing and changes nothing).

## What a member gets

A signed-in member (web pass holder or B4UFish app subscriber, the same account system as chat) picks a
lake and a bite-score line, e.g. "tell me when Saguaro reaches 70". When that lake's score for the day
crosses the line, they get **one** heads-up by email and/or browser notification:

> **Saguaro turned on: 82**
> Bite score 82/100 today, Mon, Dec 14 (Solid bite). Best: 5:00 PM – 7:00 PM. You asked for 70+.
> [See the hours] (opens `paid/bite.html#lake=saguaro&day=2026-12-14`, on that lake and that day)

The date is always spelled out (mail is often read the next day), and "Best" names the next window that is not over.

- **Today**, and from 3 PM Arizona, **tomorrow** (a heads-up the evening before).
- One alert per lake per crossing (hysteresis: after an alert the score has to fall to line − 8
  before the lake can alert again), never twice about the same lake and day, at most 3 alerts a day in total
  (highest scores first; the others stay ready for the next day).
- Quiet hours (default 9 PM–6 AM Arizona, adjustable or off): an alert found during quiet hours waits
  until they end; if the day it was about is over by then, it is dropped, not sent late. The score is checked
  again before sending: the message carries the score as it is now, and if the lake has fallen back under the
  line nothing is sent and the alert is ready again. Quiet hours must leave at least an hour a day (the cron is hourly).
- Every message says who sent it and why, and has one-tap "stop this lake" and "stop all" links.

## Where it shows (flag on, signed in, allowed)

| Place | What |
|---|---|
| `paid/bite.html`, the lake card ("Best time to fish: <lake>") | A pill button under the heading: **Alert me when it turns on** (bell icon), or **Alert on: 70+** when set. Opens a small inline panel: line (40–95, with the site's tier words), Email me / Notify this browser, Turn on / Save, Remove, Cancel. Follows whichever lake is picked in the table. `#lake=<key>` (the link in every alert) selects that lake. |
| `paid/pass.html`, right after the pass status | **Lake alerts** card: each alert (line, pause/resume, remove), add a lake, how you hear about it (email address note, browser notifications on/off, send a test), quiet hours, pause all, stop all, the privacy line. `#alerts` scrolls to it. |

Signed out, trial accounts (while `SOCIAL_ALERTS_TRIAL` is false), banned accounts or any Worker
error: nothing appears. Accessibility: real `<button>`/`<select>`/`<label>` controls, `aria-expanded`
/`aria-controls` on the bell, focus moves into the panel and back to the bell, a polite live region for
results, visible focus rings, reduced-motion respected. Every Worker string goes in with `textContent`.

## Flags and env (names only; no values in the repo)

| Name | Where | Default | Meaning |
|---|---|---|---|
| `SOCIAL_ALERTS` | wrangler.toml var | `"off"` | master switch: routes 404 and cron skips while off |
| `SOCIAL_ALERTS` | paid/js/paid-config.js | `false` | pages: no bell, no card, no service worker, no request |
| `SOCIAL_ALERTS_TRIAL` | var | `"false"` | `"true"` = trial accounts may set alerts |
| `SOCIAL_ALERTS_EMAIL` | var | `"on"` | email channel (only once SOCIAL_ALERTS is on) |
| `SOCIAL_ALERTS_PUSH` | var | `"off"` | browser push; also needs both VAPID keys |
| `SOCIAL_ALERTS_APNS` | var | `"off"` | iPhone push: stub only (see iOS proposal) |
| `VAPID_PUBLIC_KEY` | var | `""` | public half of the VAPID pair (not secret) |
| `VAPID_PRIVATE_KEY` | **secret** | unset | private half; `npx web-push generate-vapid-keys` once, offline |
| `VAPID_SUBJECT` | var, optional | support mailto | contact the push services see |
| `ALERTS_CRON_SECRET` | **secret**, optional | unset | enables `POST /alerts/run`; unset = that route is 404 |
| `ALERTS_SCORES_URL` | var, optional | `<SITE_ORIGIN>/lake/az/bite-statewide.json` | score file (https only, or localhost for dev) |
| `ALERTS_MAX_PER_DAY` / `ALERTS_EMAIL_DAILY_CAP` / `ALERTS_PUSH_DAILY_CAP` / `ALERTS_PER_RUN` / `ALERTS_D1_BUDGET` / `ALERTS_FETCH_BUDGET` | var, optional | 3 / 50 / 5000 / 120 / 40 / 40 | limit overrides |
| `ALERTS_DB` | D1 binding, optional | falls back to `CHAT_DB` | alerts tables live in the chat database |
| `RESEND_API_KEY`, `EMAIL_FROM`, `HMAC_SECRET` | existing | — | reused (email helper, unsubscribe signatures) |

## Where the score comes from

The bite score is **not** recomputed in the Worker. The site already computes it server-side
(`scripts/refresh.py` `score_day()`, fed per lake by `scripts/bite_statewide.py`) and publishes
`lake/az/bite-statewide.json`, the same file `paid/bite.html` renders. `worker/src/alerts/scores.js`
fetches that file, so an alert can never disagree with what the member sees. Safety: a file older than
30 hours, a lake marked `weather_stale`/not ok, or a missing day gives no score (no alert from stale data).
The score provider is injectable (`opts.scores`), so tests use fixtures.

## Routes (all 404 while `SOCIAL_ALERTS` is off)

Signed in (web pass token or app session token, via chat's `chatPrincipal`, including the 2-device check):

| Route | Body | Notes |
|---|---|---|
| `GET /alerts/me` | — | subscriptions, prefs, channels, push key + device count, lakes, threshold range, limits, `can_subscribe` |
| `POST /alerts/subscriptions` | `{lake, threshold?, channels?, quiet?}` | one per lake; max 10 per account |
| `POST /alerts/subscriptions/<id>` | `{threshold?, channels?, quiet?, paused?}` | changing the line re-arms it |
| `POST /alerts/subscriptions/<id>/delete` | — | |
| `POST /alerts/prefs` | `{quiet?: {start,end} \| null, paused?}` | minutes after Arizona midnight |
| `POST /alerts/push/subscribe` | `{subscription}` | PushSubscription JSON; endpoint must be a known push service host; max 5 browsers |
| `POST /alerts/push/unsubscribe` | `{endpoint}` | |
| `POST /alerts/unsubscribe-all` | — | deletes every subscription |
| `POST /alerts/test` | `{channel}` | sample now; 3 per hour |

No sign-in:

| Route | Notes |
|---|---|
| `GET /alerts/unsubscribe?t=<token>` | small page with a Confirm button (link scanners in mail apps can't unsubscribe anyone by fetching) |
| `POST /alerts/unsubscribe?t=<token>` | does it; RFC 8058 one-click target for `List-Unsubscribe-Post` |

Internal: `POST /alerts/run` with `Authorization: Bearer <ALERTS_CRON_SECRET>` runs the evaluator (404 when the secret is unset).

Write routes share a per-account limit (30 per hour). Only GET and POST are used, matching the Worker's CORS.

## Data model (D1, `worker/migrations/0100_alerts.sql`, in the chat database)

- `alert_subs`: id, account_id, lake, threshold, channels, optional per-alert quiet hours, paused,
  **armed** (hysteresis), last_score, last_fired_day, timestamps. `UNIQUE(account_id, lake)`.
- `alert_prefs`: account-wide quiet hours and pause-all.
- `alert_push`: browser push endpoints + keys (random per browser). Deleted when the push service answers 404/410.
- `alert_deliveries`: the queue and the log. `UNIQUE(sub_id, day, channel)` is the dedupe key
  (lake + day + subscription), so overlapping runs can't double-send. Status queued → sent / failed /
  expired / skipped; short machine reason only, never message text. Pruned after 30 days.
- `alert_rl`: write-route rate-limit events, per account, pruned after a day.

Only the opaque account id is stored: no email, name or IP. The email address is read from the account
at send time. Unsubscribe tokens are **stateless**: `au1.<scope>.<account id>.<HMAC>` with its own prefix
(scope = one subscription or `all`), accepted with the previous HMAC secret during a rotation, never
expiring (links in old emails must keep working), harmless once used.

## The evaluator

`runAlerts(env, nowMs, opts)` (`worker/src/alerts/evaluate.js`). Clock, score provider, fetch, email,
push and APNs senders are all injectable.

1. **Crossing.** Target day = today (from 3 PM Arizona: tomorrow). For each subscribed lake with a fresh
   score: an armed, unpaused subscription with score ≥ line queues one delivery per channel and disarms, in one
   transaction; a disarmed one re-arms when the score falls to line − 8. Members who can't get it right now
   (paused, lapsed, over the daily limit, push-only with no browser on) stay armed.
2. **Delivery.** Queued rows due now are claimed and sent, re-checking: still a member, not paused, channel still
   on, not in quiet hours, the score still at or over the line, under the global daily email/push caps. Failures
   retry up to 3 times; push endpoints that are gone are deleted. An alert that ends without reaching anyone
   (mail outage, day over, paused) re-arms, so it isn't used up.

**D1 budget.** Cloudflare allows 50 D1 calls per Worker invocation on the Free plan and 1,000 on Paid (a batch is
one call; checked in their docs Dec 15 2026). A run makes 5 calls, plus 1 per email and 3 per push, and stops at
`ALERTS_D1_BUDGET` (40): about 35 emails or 11 pushes an hour on Free. The rest go out in the next runs. On
Workers Paid set it to about 900.

**Outbound budget.** Workers Free also allows only 50 outbound requests (subrequests) per invocation, shared with the other cron jobs: the score file, one per
email, one per browser for a push. A run stops sending at `ALERTS_FETCH_BUDGET` (40). An alert that does not fit
stays claimed under its 10-minute lease and goes out in the next run, without using a retry; the score re-check,
quiet hours and the end of its day still apply. On Workers Paid set both budgets to about 900.

**Schedule.** It runs from the Worker's existing hourly cron (`scheduled()`), only while
`SOCIAL_ALERTS = "on"`: no new paid resource, no queue. The 15-minute cron for fishing hours is
written in `wrangler.toml` as a commented-out proposal. The score file refreshes a few times a day,
so hourly is enough to start.

## Channels

- **Email** through the existing Resend helper (`src/email.js`, now passing optional `headers`). From
  `Before You Fish <pass@b4u.fish>`, reply-to the support address. Subject names only the lake and score.
  Body: the score, verdict and best window, why you got it, link to the lake, "stop alerts for <lake>", "stop all alerts",
  "manage alerts". Headers `List-Unsubscribe: <https://…/alerts/unsubscribe?t=…>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Tests use the fake fetch; Resend is never reached.
- **Web push** (`worker/src/alerts/webpush.js`): VAPID (ES256 JWT) + RFC 8291 `aes128gcm` payload
  encryption, WebCrypto only, no dependency. The payload is `{title, body, url, lake, day, score, tag}`.
  Browser side: `paid/alerts-sw.js`, a **push-only** service worker registered with scope
  `/paid/alerts-push/` (a path no page uses), so it never controls a page or touches the site's own
  `/sw.js`; it has no fetch handler, shows the notification and opens only b4u.fish URLs on tap.
  Registration happens only when the member taps "Notify this browser" (permission prompt from a tap).
  iPhone Safari supports web push only for Home Screen web apps (iOS 16.4+); the UI says so.
- **APNs**: `worker/src/alerts/apns.js` is a stub with the final interface; it always answers
  "unavailable" and the delivery is logged as skipped. See the proposal below.

## Safety and privacy

- Per account: max 10 alerts (subscriptions), 5 push browsers, **3 alerts a day**, 30 settings changes
  an hour, 3 test sends an hour. Global: 50 emails and 5000 pushes a day (Resend's free tier is 100/day and
  is shared with sign-in links; raise `ALERTS_EMAIL_DAILY_CAP` only with a paid Resend plan).
- Quiet hours (default on, 9 PM–6 AM), pause one, pause all, stop all.
- Unsubscribe in every message; one-click for mail apps; no login needed.
- **Account deletion** (`/account/delete`) purges subscriptions, prefs, push browsers, the delivery log and
  rate-limit rows, even while alerts are off.
- Turning anything **off** (pause, remove, stop all, this browser) always works: for lapsed members and when the
  hourly limit for changes is used up. Signing out on the pass page also stops that browser's notifications.
- Test sends count toward the global email/push caps, never toward a member's 3 a day, and carry only the
  "stop all" link (they belong to no single alert).
- Nothing is sold or shared; the pass card says so. Nothing goes to analytics.

## iOS proposal (docs only; no app code)

Goal: the B4UFish app gets the same alerts as a native notification.

1. **Entitlement**: add the *Push Notifications* capability (`aps-environment`) to the
   `com.tim.lakeglance` App ID and the shipping target. This needs a new provisioning profile (the
   pipeline already moved to automatic signing for SIWA). Background modes are **not** needed (alert
   pushes only).
2. **APNs key**: Tim creates one APNs Auth Key (.p8) in the developer account; the Worker gets
   `APNS_KEY_ID`, `APNS_TEAM_ID` (YQSW5M45FS) and the secret `APNS_PRIVATE_KEY`. Token-based, no yearly
   certificate renewals.
3. **App**: after social sign-in, ask for notification permission from a clear "Alert me" tap (never at
   launch), call `registerForRemoteNotifications`, and POST the device token to a new
   `POST /alerts/apns/register {token, env}` (and `.../unregister` on sign-out and account deletion).
   A small `alert_apns` table (0101 migration) mirrors `alert_push`. The same `/alerts/*` routes back an
   "Alerts" screen in the app; the lake screen gets the same bell.
4. **Worker**: replace the `sendApns` stub with an ES256 provider token (cached ~50 min) and an HTTP/2
   POST to `api.push.apple.com/3/device/<token>` with `apns-topic: com.tim.lakeglance`,
   `apns-push-type: alert`; delete tokens that answer 410. Tapping opens the lake (`url` in the payload).
5. **Review notes**: notifications are opt-in and not required for the app to work (4.5.4); no marketing
   pushes. Privacy manifest / App Privacy: "Device ID" (push token) linked to the account, for app
   functionality only.

## Monthly cost

| Item | 1k members with alerts | 10k |
|---|---|---|
| Worker requests + hourly cron | $0 (free tier) | $0–5 (Workers Paid $5 already needed for Durable Objects / chat) |
| D1 (a few rows per alert, 30-day log) | $0 (free tier: 5 GB, 5M reads/day) | $0 |
| Web push | $0 (push services are free) | $0 |
| Email via Resend | $0 at ≤ 50/day (shared free 100/day) | Resend Pro $20/mo (50k emails) if email is the main channel |
| APNs | $0 | $0 |

Expected: **$0** to start; **about $20/month** only if email volume outgrows the free tier.

## Launch checklist (Tim to approve; nothing created yet)

1. Apply `worker/migrations/0100_alerts.sql` to the `b4ufish-chat` D1 (it exists and has 0001–0003; its real id is now in `wrangler.toml`).
2. Generate a VAPID pair offline; set `VAPID_PUBLIC_KEY` var and `VAPID_PRIVATE_KEY` secret; `SOCIAL_ALERTS_PUSH = "on"`.
3. Optional: `ALERTS_CRON_SECRET` secret for manual runs. Optional: enable the commented 15-minute cron (free).
4. Check Resend volume; decide whether to keep email capped at 50/day.
5. Turn on `SOCIAL_ALERTS = "on"` (Worker) **and** `SOCIAL_ALERTS: true` (paid-config.js) together.
6. Smoke: create an alert, `POST /alerts/test` email + push, one-click unsubscribe from a real email, account deletion purges.
7. No queue, no R2, no new D1 database, no paid cron needed.

## Tests

Everything runs on this machine with fakes. The alert suites replace `fetch` with one that throws, and Chrome is
started with every host but 127.0.0.1 blocked, so no test can send an email or a push.

Worker (`cd worker && npx vitest run`):

| File (`worker/test/`) | What |
|---|---|
| `alerts.test.js` | routes, flags off, limits, email content, unsubscribe tokens, web push crypto, account deletion |
| `alerts-trigger.test.js` | the line, hysteresis, de-duplication, daily limit, D1 budget, who is held, overlapping runs |
| `alerts-time.test.js` | Arizona time against the time zone database for two years, quiet hours minute by minute, dates in messages |
| `alerts-delivery.test.js` | score re-check, lost and failed sends, caps, push browsers, test sends, clean-up |
| `alerts-off.test.js` | unsubscribe links, "off sticks" while an alert waits, off always allowed |
| `alerts-season.test.js` | 90 days of hourly runs with jumpy scores and random failures; every promise checked on every send |
| `alerts-fetch-budget.test.js` | outbound request budget: under the limit every run, every browser once, no retry used |
| `alerts-d1.test.js` | the same SQL on Cloudflare's own local D1 engine |

Paid pages (`cd paid/test && npm install`, then from the root `node --test paid/test/alerts*.test.mjs`):

| File (`paid/test/`) | What |
|---|---|
| `alerts.test.mjs` | flags off, helpers, bell, pass card, XSS, service worker |
| `alerts-client.test.mjs` | which channels an edit keeps, push key change, sign-in and sign-out on the pass page |
| `alerts-chrome.test.mjs` | real pages + real Worker code in headless Chrome at 320, 390 and 1280 px (`ALERTS_SHOTS=<folder>` saves screenshots) |

## Open decisions (defaults chosen)

1. **Who can subscribe**: paid web pass + App Store subscribers; trials off (`SOCIAL_ALERTS_TRIAL`). Let trials try it?
2. **Default line** 70 ("Solid bite"); range 40–95; hysteresis 8 points.
3. **Evening heads-up**: from 3 PM the evaluator looks at tomorrow. Keep, or today only?
4. **3 alerts a day** per account; 10 lakes max.
5. **Email cap 50/day** while on Resend's free tier.
6. **Placement**: bell on the paid bite page's lake card + card on the pass page. The public lake pages
   (`lake/az/<lake>/`) get nothing yet; a quiet "Get an alert when it turns on" link to
   `paid/bite.html#lake=<key>` is easy to add once launched.
7. **Push default**: email is pre-checked; browser notifications are opt-in per browser.
8. **iOS**: approve the Push Notifications entitlement + APNs key plan above?
