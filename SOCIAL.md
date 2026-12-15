# b4u.fish social layer: recommendation and phase-1 starter

Branch `web/social-layer` (from `main` b88752a), Dec 13 2026. Nothing here is live. The phase-1 code
ships **off** on both sides (Worker var `SOCIAL_PLANS = "off"`, client `PAID_CONFIG.SOCIAL_PLANS = false`).
With those defaults every new route is a 404, no page shows anything new, and no browser makes a new request.

**Short version.** Build anonymous "who's going" counts first. The code is on this branch. Turn it on
only after there are enough paid web members (see Cold start) and the privacy page says what it does. Add
mutual-opt-in friends once screen names (`web/signed-in-name`) are merged. Skip chat, live presence and an
open activity feed: high cost and high stalking or spot-burning risk for a small audience.

---

## 1. "Who's going"

### 1.1 What a member does
- On the bite page (`paid/bite.html`), pick a day and a lake, then tap **Planning to go**. Tap again
  (or **Cancel**) to remove it. If you pick another lake for the same day, the plan moves there: one plan
  per account per day.
- Days: today through today+6, in Arizona time (UTC-7, no DST). Same window as the bite forecast.
- Lakes: the 15 bite-score lakes (`PLAN_LAKES` in `worker/src/plans.js`, from `lake/az/bite-statewide.json`).
- The app stores no time of day, ramp, party size, note or name. It only records that this account plans
  lake L on day D.

### 1.2 What everyone sees
Members see counts per lake per day, banded on the server (`band()` in `plans.js`):

| Raw count | API returns | Shown as |
|---|---|---|
| 0 | nothing | nothing |
| below `SOCIAL_PLANS_MIN_SHOW` | nothing | nothing (cold-start threshold) |
| 1–2 | `{few: true}` | "A few members planning Bartlett tomorrow" |
| 3+ | `{count: n}` | "30 members planning Saguaro tomorrow" |

The client also refuses to print an exact count below 3, even if the server sent one by mistake.
Summary wording for a lake list: "30 members planning Saguaro Lake tomorrow, 10 at Bartlett, a few at
Pleasant" (`summaryLine()` in `paid/js/plans.js`).

### 1.3 Data model and storage (KV, as built)
KV binding `ACCOUNTS`, like everything else. Every key has an absolute `expiration` set to Arizona
midnight after the planned day, plus one day. Plans delete themselves; there is no cleanup job.

| Key | Value | Purpose |
|---|---|---|
| `pa:<account id>:<date>` | lake key | your own plan (edit, cancel, `/plans/mine`) |
| `pd:<date>:<lake>:<h>` | `"1"` | count index; `h` = first 16 hex of HMAC(HMAC_SECRET, `plan:<id>:<date>`). Contains no account id and differs every day, so the index can't be joined across days or to an account without the secret |
| `pagg:<date>` | `{"saguaro": 30, ...}` | aggregate that `/plans/counts` reads (one KV read per view) |

**Counting without races.** KV has no atomic increment, so the code never does read-modify-write on a
counter. Each set or cancel lists `pd:<date>:` again, patches in the caller's own change by hand (KV
list is eventually consistent, ~60 s), and writes `pagg:<date>`. The hourly cron (already there for
trial reminders) rebuilds each date in the window from the index, and writes only when the count
changed. A lost race or a hand-edited count fixes itself within an hour.

**Cost per action.** A set costs about 3 writes, 1 list and 2–3 reads. A count view costs 1 read. The
cron costs 7 lists an hour, plus a write only when something changed. On the Workers **free** plan
(1,000 writes/day, 1,000 lists/day), that allows roughly 250–300 plan changes a day. Workers Paid
($5/month) removes the limit in practice.

**When KV stops being enough:**
- **D1 (SQLite)** fits the friends layer, which needs relational queries: "plans of my friends on day
  D", invites, blocks. Plans can move to D1 at the same time (`plans(account_id, date, lake)` with
  UNIQUE(account_id, date)), and counts become `GROUP BY`. Note: a migration against production needs
  Tim's go-ahead.
- **Durable Objects** are only needed for exact, strongly consistent live counters or for chat
  (WebSockets). Phase 1 needs neither.

**Retention.** At most 8 days per plan. Account deletion (`POST /account/delete`) also removes the
account's plans and lowers the counts (`purgePlans`). This is harmless with the flag off: it does up to 7
KV reads and finds nothing.

### 1.4 Routes (worker/src/index.js → plansRoute)
All four answer `404 {error:'not_found'}` unless `SOCIAL_PLANS === "on"` (any other value, "ON", "true" or
"1", counts as off). All go through `authAccount`: token, KV re-check, and the two-device
`X-B4U-Device` check, so a bumped device gets `401 device_removed`.

| Route | Who | Notes |
|---|---|---|
| `POST /plans/set {lake, date}` | paid (trial only if `SOCIAL_PLANS_TRIAL="true"`) | 400 bad_lake / bad_date; 402 pass_required; 403 paid_only / not_allowed (flagged); 429 after 30 changes |
| `POST /plans/cancel {date}` | same | `{cancelled:false}` when there was none |
| `GET /plans/mine` | paid or trial | your own plans in the window |
| `GET /plans/counts?date=` | paid or trial | banded counts; date defaults to today (Arizona) |
| `GET /plans/public` | anyone, no token | anonymous exact counts, 3+ only, all 7 days, cached 5 min (`docs/SOCIAL-COUNTS.md`) |

Worker vars (wrangler.toml): `SOCIAL_PLANS="off"`, `SOCIAL_PLANS_TRIAL="true"` (trials count, Tim Dec 13; was "false"),
`SOCIAL_PLANS_MIN_SHOW="3"`. There is also a new rate-limit binding `RL_PLANS` (30 per 60 s per account;
the KV fallback is 30 per hour). The binding is unused while the flag is off.

### 1.5 Privacy
- **Counts only.** No list of who, ever. No times, no ramps, no "on the water now".
- **Small numbers.** 1–2 show as "a few", never as "1". With `MIN_SHOW=3` (the shipped value), 1–2 show
  nothing at all. Recommended for launch.
- **Differencing.** Toggling your own plan can only change what you see from "a few" to "3". You learn
  that two other members are going, not who they are. That's acceptable.
- **Opt-out is the default.** Nobody counts unless they tap. Cancel removes the plan, and account
  deletion removes everything.
- **Unlinkable index.** The count keys can't be traced to an account or across days without
  `HMAC_SECRET`.
- **Tournament secrecy.** A tournament angler's plan only adds to a count, so the plan itself stays
  hidden. One open question: should counts at a lake be hidden on its tournament days
  (`tournaments.json`), so a spike doesn't hint at a pre-fish? This is not built.
- **Spot-burning.** The lake level is coarse. The feature should never go finer: no coves, ramps or
  coordinates.
- **Privacy page.** `/privacy/` is written for the iPhone app ("No accounts or sign-in"). Before this is
  switched on, the web-pass privacy text (`docs/drafts/privacy-draft.md`) needs a section like this:

  > **"Planning to go" (web pass, optional).** If you tap "Planning to go", we store that your account
  > plans to visit a lake on a date. We keep no time, ramp or location. Other members see only how many
  > members plan each lake each day; small numbers show as "a few" or not at all, and nobody sees who.
  > Plans delete themselves the day after the date, when you cancel, or when you delete your account.
  > Plans are never sold or shared, and they're not used for ads.

### 1.6 Spam and abuse
- Only **paid** accounts count by default. Trials can see counts but not add to them, unless
  `SOCIAL_PLANS_TRIAL="true"`. A trial costs an email plus Turnstile, so trials are cheap to fake.
- One plan per account per day, enforced by the key. Marking the same lake twice is idempotent.
- Rate limit: 30 changes per account per window.
- Two-device check on every call. One paid pass can't be spread across many devices to multiply counts,
  because counts are per account anyway.
- Fake inflation: a paid account costs $1.99/year, so 30 fake members cost about $60 plus 30 real
  inboxes. Mitigations:
  - accounts with `flagged` set are refused (403);
  - the cron rebuild means a hand-edited aggregate can't persist;
  - future option: show a capped display such as "20+";
  - future option: count an account only after it is N days old or has a settled payment.
- Not built: report button (counts have no author, so there is nothing to report in phase 1).

### 1.7 Cold start: how many members are there?
Nothing in the code, docs or tests gives a member count. I did not query Stripe or production KV.
Here is what the code does tell us:
- The Worker was deployed **today** (`paid-config.js`: "deployed Dec 13 2026"). Paid **web** members
  today are therefore about **0**.
- iPhone app subscribers pay through Apple and have **no account** (the privacy page says "No accounts or
  sign-in"). The Worker can't see them, so they can't take part without an app change. They are probably
  most of the paying base. The real number is in App Store Connect (open question).

Rough maths: assume 5–10% of members mark a plan for a given weekend day, and plans bunch on about 4
popular Phoenix lakes. Then:
- About **150–300** paid web members are needed before the busiest lake regularly shows 3+ on a Saturday.
- About **1,000+** are needed before most of the 7 home lakes show something on weekdays.

**Recommendation:**
- Launch with `SOCIAL_PLANS_MIN_SHOW = 3`: below 3, show nothing.
- Keep the button visible (it collects plans) while the counts fill in.
- Turn the feature on only after about 200 paid web members.
- Lower `MIN_SHOW` to 1 (enabling "a few") only after about 1,000 members.
- Until then, the lighter "viewed today" signal (1.9) fills the gap.

### 1.8 UI (built, behind the flag)
- **Bite page:** a "Planning to go" pill sits under the selected lake's best times, followed by a line
  like "12 members planning Saguaro tomorrow". Each lake row in the comparison table gets a small chip
  ("12 going" / "A few going"). Fine print: "Members only see counts per lake and day, never who."
- **Home lake cards (index.html, through gate.js):** signed-in pass or trial holders see a chip next to the
  lake name ("30 going today"). gate.js only adds it when `SOCIAL_PLANS` is true. The existing
  byte-identical flag-off test still passes.
- Any failure (Worker off, offline, 404) shows nothing.
- Wording to avoid: "people", "anglers near you", "X is going". Say "members", always as a count.

### 1.9 Lighter alternative: "X members checked this lake today"
- No planning step. Count unique paid accounts that opened a lake on the bite page today, using the same
  banded, threshold-gated output and the same hashed index (`pv:<date>:<lake>:<h>`).
- About 4–6 h on top of this branch.
- Pros: it fills up 5–20× faster than plans, and it asks nothing of the member.
- Cons: it measures interest, not intent. "40 checked Saguaro" doesn't mean 40 boats. A big tournament
  also makes it spike.
- An even cheaper public version: the cookieless `pv.js` page counter already counts lake-page views
  without accounts. "1,200 anglers checked conditions today" on the home page is social proof with zero
  new personal data (about 2–3 h).
- **Recommendation:** ship the public `pv.js` social proof first, and plans for members when the
  numbers are there.

---

## 2. The broader social layer

| Feature | How it ties to pass / account / devices | Notes |
|---|---|---|
| **Friends (mutual opt-in)** | Needs a public handle: `screen_name` from `worker/src/profile.js` on `web/signed-in-name` (not on main yet). Edge `friend:<a>:<b>` in D1. Invite = signed single-use link, like the devices sign-out link (`devices.js`). Both sides must accept. Paid or trial to send; any signed-in account to accept. | Per-plan visibility: "count me only" (default) or "count me + show my friends". Unfriend and block take effect immediately; blocked users never learn it. |
| **Friends' plans (who's-going tier 2)** | `/plans/friends?date=` returns `[{screen_name, lake}]` for mutual friends who chose "show friends". Same auth and device check. | Never show a friend's plan to a non-friend. No times or ramps. |
| **Shared trip plans** | A plan with invited friends, plus optional free-text notes (moderation!). D1 table `trips` and `trip_members`. | Useful for groups; the notes field is where abuse starts. |
| **Activity feed** | Friends-only stream of "X plans Saguaro Sat" and catch reports. | Catch photos leak spots (EXIF, backgrounds). Needs moderation and reporting. |
| **Messaging / group chat per lake** | Durable Objects and WebSockets; an account and screen name on every message. | Heavy moderation, legal reporting duties, harassment. Not worth it at this size. |
| **Presence ("on the water now")** | Needs live check-in or location. | Highest stalking risk (where a person is right now). Not recommended. |
| **Social proof on the site** | Public aggregates only: pv.js views, total member count bands ("hundreds of members"). | Cheap and safe. |

## 3. Risk by feature

| Feature | Privacy (stalking / spot-burning / tournaments) | Moderation | Abuse |
|---|---|---|---|
| Who's-going counts | Low (banded, lake-day only) | None (no user content) | Fake inflation: paid-only, flagged, cap |
| "Viewed today" | Very low | None | Inflation by refreshing: unique per account per day |
| Public social proof | None | None | None |
| Friends' plans | Medium: an ex or stalker who is a "friend" learns where you'll be. Mutual opt-in, per-plan visibility and instant unfriend are required | Low | Invite spam: rate limit, paid to send |
| Shared trips | Medium | Notes field | Spam invites |
| Activity feed | High: photos and catch spots | High | High |
| Chat | Medium | Very high | Very high |
| Presence | Very high (real-time location) | Low | Stalking |

## 4. Ranking and rollout

Impact and cost are rough. Hours are for Claude-style build + tests + Tim review, not counting design back-and-forth.

| Rank | Feature | Impact (1–5) | Build hours | Status |
|---|---|---|---|---|
| 1 | Public social proof from pv.js ("1,200 anglers checked conditions today") | 2 | 2–3 | idea |
| 2 | **Who's-going tier 1** (anonymous counts) | 4 (once members exist) | 14–18 total; **~10 done here**, 4–8 left (privacy text, tuning, deploy) | **starter built, flag off** |
| 3 | "Members checked this lake today" | 3 | 4–6 | idea |
| 4 | **Who's-going tier 2** (friends' plans, mutual opt-in) | 4 for groups | 30–45 (D1, invites, blocks, UI, tests); needs screen names merged | later |
| 5 | Shared trip plans | 3 | 20–30 on top of tier 2 | later |
| 6 | Activity feed (friends only) | 2 | 40–60 + ongoing moderation | not now |
| 7 | Lake chat / group chat | 2 | 60–100 + ongoing moderation | no |
| 8 | Presence indicators | 1 | 15–25 | no (risk) |

**Phase plan**
1. **Phase 0 (this branch).** Who's-going code with the flag off. Review and merge whenever; nothing changes.
2. **Phase 1a (cheap, now).** Public pv.js social proof on the home page.
3. **Phase 1b (at about 200 paid web members).** Before turning it on: privacy text on the site, a line in the
   terms, and Workers Paid if plan volume nears the free-tier limits. Then set `SOCIAL_PLANS="on"`
   (MIN_SHOW 3) together with `PAID_CONFIG.SOCIAL_PLANS = true`. Optionally add "checked today" if the
   counts stay thin.
4. **Phase 2 (after screen names ship).** Friends with mutual opt-in and friends' plans, on D1.
5. **Phase 3 (if phase 2 gets used).** Shared trip plans.
6. **Not planned:** chat, presence, open feed.

## 5. Starter code on this branch

| File | What |
|---|---|
| `worker/src/plans.js` | dates, banding, validation, KV storage, cancel/move, purge, cron reconcile |
| `worker/src/index.js` | `/plans/*` routes (404 unless on), purge on account delete, cron reconcile when on |
| `worker/wrangler.toml` | `SOCIAL_PLANS="off"`, `SOCIAL_PLANS_TRIAL="false"`, `SOCIAL_PLANS_MIN_SHOW="3"`, `RL_PLANS` |
| `worker/test/plans.test.js` | 15 tests: flag off = 404 with no writes; banding; move, cancel, idempotent; window; trial, free, flagged; device/token; rate limit; expiry and unlinkable index; delete purge; cron |
| `paid/js/plans.js` | client calls (device header and token through `authedFetch`), wording helpers |
| `paid/js/paid-config.js` | `SOCIAL_PLANS: false` |
| `paid/js/bite-page.js`, `paid/bite.html` | "Planning to go" button and table chips (hidden `#going` div when off) |
| `paid/js/gate.js` | home lake-card chips, only when the flag is on and the user is entitled |
| `paid/test/plans.test.mjs` | 8 tests: shipped off; wording never shows 1–2; home chips; flag-off makes no /plans calls; bite page off / on / Worker-off in jsdom |

Turning it on later takes only config: set `SOCIAL_PLANS = "on"` in wrangler.toml, set
`SOCIAL_PLANS: true` in paid-config.js, then deploy (Tim).

## 6. Open questions for Tim
1. How many **app** subscribers are there (App Store Connect), and should the app ever get accounts so they
   can count? Today they can't take part.
2. Should trial accounts count toward plans (`SOCIAL_PLANS_TRIAL`), or only see the counts?
3. What launch threshold: hide below 3 (`MIN_SHOW=3`, shipped), or show "a few" for 1–2 from day one?
4. Should counts be hidden at a lake on its tournament days?
5. Should large counts be capped ("20+") to blunt fake inflation?
6. Are you OK moving to Workers Paid ($5/month) if plan volume nears the KV free-tier write and list limits?
7. Should the public pv.js "anglers checked conditions today" proof go first?
8. Friends layer: wait for `web/signed-in-name` (screen names) to merge, then build on D1?
