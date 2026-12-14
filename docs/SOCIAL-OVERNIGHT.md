# b4u.fish social layer: overnight build (Dec 13-14 2026), web side

Branch `web/social-overnight`. **Nothing merged, nothing deployed, every flag OFF.** With the flags off the
live site and the Worker behave exactly as today (tests prove it).

> **CHAT RELEASE GATE (Tim, Dec 13 2026, 4:06 PM).** ONE shared chat backend (Worker + Durable Objects + D1)
> serves the website and the B4UFish app. Neither the web chat flag nor the iOS chat flag is turned on until
> BOTH clients work against `docs/chat-api.md`, so web members and App Store members get chat on the same day.

Related: `SOCIAL.md` (overall recommendation), `docs/chat-api.md` (the chat contract for web + iOS),
`docs/SOCIAL-COUNTS.md` (angler counts, on branch `web/social-counts`).

## 1. What landed (phase A1: chat backend + web client)

| Piece | Where |
|---|---|
| Chat contract (HTTP + WebSocket, errors, limits, safety, release gate) | `docs/chat-api.md` |
| Worker routes `/chat/*` | `worker/src/chat/routes.js` (wired in `worker/src/index.js`) |
| D1 logic (one code path for HTTP and WebSocket sends) | `worker/src/chat/service.js` |
| Durable Object `ChatThread`, one per thread, WebSocket Hibernation | `worker/src/chat/thread-do.js` |
| Auth: one resolver `chatPrincipal()`, app-session verifier slot for phase A2, 60-second WS tickets | `worker/src/chat/auth.js` |
| Handles `Name#1234` | `worker/src/chat/handles.js` |
| Message text rules, limits, moderation hook | `text.js`, `limits.js`, `moderation.js` |
| D1 schema | `worker/migrations/0001_chat.sql` (+ `0003_chat_tickets.sql`, A3) |
| Web client: logic / UI / loader | `paid/js/chat-core.js`, `paid/js/chat.js`, `paid/js/chat-boot.js`, styles at the end of `paid/css/paid.css` |
| Tests | `worker/test/chat.test.js` (+ `chat-fakes.js`), `worker/e2e/run-chat-wrangler.mjs`, `paid/test/chat.test.mjs` |

### Where chat shows up on the site (only with the flag on, for members who may chat)
- **Messages** button with an unread badge in the top bar of the pass, bite and 3D pages, right after the
  signed-in name. Opens a side panel (full screen on phones): inbox, "Message a member by handle", threads.
- **Thread view:** live messages over a WebSocket (reconnects 1 s → 30 s with jitter, catches up over HTTP,
  sends fall back to HTTP with the same `client_id`), read receipt on your last message, "Load earlier",
  menu with **Block / Unblock / Report**, a per-message **Report** button, held messages shown only to the
  sender as "Held for review", a safety notice and a **Contact us** link on every screen.
- **First use:** "I am 13 or older" once, then "Create my handle" (screen name + 4 digits). No screen name →
  a link to pick one on the pass page.
- **Pass page:** a **Messages** section inside the screen-name card: your handle with a Copy button, "Who can
  message me" (anyone / only people I wrote to / nobody), the blocked list with Unblock.
- **"Message" next to member handles:** any element with `data-b4u-handle="Name#1234"` gets a Message button
  (ready for member lists, crews, the marketplace). `#chat=Name%231234` in a paid-page URL opens that thread.
- Accessibility: dialog with focus kept inside, Escape closes and returns focus, `role=log` for messages,
  live status for "report sent" / "blocked", labelled icon buttons, reduced-motion respected.

## 1b. What landed (phase A2: app accounts, Worker side)

The hard requirement (App Store subscribers by name, chatting with web members in ONE system) on the Worker:
the iPhone app signs in to **the same account records** as the website and gets the same handles and chat.
Contract for the SwiftUI client: `docs/chat-api.md` section 14.

| Piece | Where |
|---|---|
| `/app/*` routes (sign-in, sessions, transaction link), limits, account view | `worker/src/app/routes.js` |
| Sign in with Apple identity-token check (RS256, Apple keys cached, iss/aud/exp/nonce, replay guard), SIWA revoke stub | `worker/src/app/siwa.js` |
| StoreKit 2 JWS check: x5c chain to the embedded Apple Root CA - G3, bundle/product/environment/expiry | `worker/src/app/storekit.js`, `worker/src/app/apple-root.js` |
| Minimal JWS / DER / X.509 helpers (Web Crypto only, no dependencies) | `worker/src/app/jose.js` |
| App session tokens `as1.…` (KV-backed, pinned to a device, shared two-device limit), chat verifier | `worker/src/app/session.js` |
| Wiring: `/app/*` route, app tokens on `/account/profile` + `/account/delete`, cleanup on web sign-in | `worker/src/index.js` |
| Code email template | `worker/src/email.js` `appCodeEmail` |
| Tests: 41 (fake Apple keys, fake Apple-shaped cert chain, every route incl. bad signatures, wrong audience, expired, replay, limits, flag off, deletion, app↔web chat) | `worker/test/app.test.js`, `worker/test/app-fakes.js` |
| Real local wrangler: app email-code sign-in → same account/handle → chat | `worker/e2e/run-chat-wrangler.mjs` (14 checks) |

Routes: `POST /app/auth/apple`, `POST /app/auth/email/start`, `POST /app/auth/email/verify`,
`POST /app/link-transaction`, `GET /app/me`, `POST /app/session/refresh`, `POST /app/auth/signout`.

KV keys added (all in `ACCOUNTS`): `apple:<sub>` → account id, `ast:<originalTransactionId>` → account id,
`aat:<appAccountToken>` → account id, `aps:<session id>` (app session, 30-day TTL, one per device),
`apple:jwks` (Apple's public keys, 1 day). D1 (`CHAT_DB`, `migrations/0002_app.sql`): `app_codes` (pending
email code per account id, HMAC'd), `app_counters` (atomic sign-in limit windows, HMAC'd keys),
`app_nonces` (used Sign in with Apple nonces); the hourly cron cleans all three. Account record fields added: `apple_sub`, `email_private_relay`, `app_sessions`
(`[{sid, d, exp}]`), `app_account_token`, `app_store` (`{source, original_transaction_id, product_id,
environment, expires, linked_at, …}`), `app_paid_until` (ms, read by chat's membership check).

Decisions taken (defaults, Tim can change):
- **Account matching:** same id rule as the web (HMAC of the normalized email). A Sign in with Apple user whose
  Apple-verified email matches a web account IS that web member (pass, screen name, handle carry over). Private
  relay addresses only match a web account made with that relay address; with no email, an Apple-only account.
- **App Store subscribers are full social members** (source "app_store"), 7-day grace after `expiresDate` like
  the web pass. The App Store does **not** unlock web-pass features (3D files): the terms stay as they are.
- **One subscription, one account** (409 for a second account; it can move after the first is deleted).
- **Sandbox/TestFlight transactions refused** unless `APP_STORE_ALLOW_SANDBOX="true"` (they are free).
- **App sessions** last 30 days, refreshable, pinned to the device, and count toward the same two-device
  limit as browsers.
- **No Turnstile in the app:** strict per-email and per-network limits instead (docs/chat-api.md 14.7). This is
  the first per-IP counting in the Worker: the IP is HMAC'd with a daily-changing key, only as a counter
  (deleted after 2 days), never stored. Counters are atomic D1 statements (KV counters can be raced by
  parallel requests; an independent security review caught that and it was fixed before commit). Trade-off: up to 5 unwanted code emails an hour to an address; shared
  networks (carrier NAT) share a counter. App Attest could replace it later.
- **Full name from Apple is never requested**: members pick a screen name, real names are never needed.

## 1c. Hardening (phase A3: security/abuse review, e2e, web UI polish)

Reviewed every chat and app-account route for authz, blocking, limits, bans, deletion and token expiry.
Findings fixed (each with tests):

| Finding | Fix |
|---|---|
| An open WebSocket outlived its sign-in: a phone that was signed out, bumped off the two-device list, or whose token / app session ended kept receiving new messages until it disconnected on its own. | Tickets carry the device, app session id and token expiry; the Durable Object re-checks them (plus the pass) on every frame in or out and closes the socket instead: `4001` device removed / deleted, `4002` reauth (reconnect with the current token), `4003` pass ended / chat off. `chat/auth.js socketCheck()`. |
| Rate limits were check-then-write, so a parallel burst got past them (29 of 30 parallel sends through the 20/minute limit in the jitter test). | Messages, new threads, reports, lookups and ws tickets re-count after the write and undo it when over. |
| (A2, found by the main local wrangler e2e) With every flag off and migration 0002 not applied, `POST /account/delete` answered 500 (`no such table: app_codes` in the app purge): deletion broke on the live configuration. | The app purge skips a missing table, like the chat purge; tested in vitest and `npm run e2e:wrangler` (25/25 again). |
| Account deletion skipped the chat purge whenever `SOCIAL_CHAT` was off, so a pause left a deleted member's handle, settings, blocks and message bodies behind. | The purge runs whenever `CHAT_DB` is bound; a database without the chat tables never blocks a deletion. |

An independent review (fresh reader, same code) then found seven more; all fixed with tests (`864d410`):

| Finding | Fix |
|---|---|
| Delete + sign up again (same email, so same account id) wiped every block other members had placed and reopened the old conversation, history included. | Purge keeps blocks made by others; in old threads/messages the id becomes a one-off `gone_…` tombstone, so the new account starts fresh. |
| Block / unblock by handle had no limit and answered differently for real handles, enumerating members (even those lookups hide). | They count as lookups and answer the same for unknown handles. |
| Each "who can message me" change notified every thread (subrequest flood). | 10 changes/hour; at most the 30 most recent threads notified; deletion notify is best effort. |
| WebSocket tickets travel in the URL and could be replayed within 60 s. | Single use (`chat_ticket_uses`). |
| Read receipts crossed a block (told a blocked member when the blocker was active). | Not sent when either side blocked. |
| Admin release of a held message ignored a block or setting made meanwhile. | Release re-checks reachability; the message stays held. |
| A chat write racing the deletion could survive it. | A second purge runs after the account record is gone. |

Checked and sound: every thread route answers 404 to non-members (HTTP and WebSocket); blocks stop both
directions on HTTP and WebSocket sends, new threads and lookups; the ban switch answers 403 and closes open
sockets; held messages are only ever shown to their sender; admin routes are 404 without the 24+ character
`CHAT_ADMIN_TOKEN`; member text is only ever inserted with `textContent`; SQL is parameterised throughout.

Local end-to-end (`cd worker && npm run e2e:chat`, real workerd + Durable Object + local D1, nothing remote)
grew from 14 to 24 checks covering the above (plus ticket replay).

Web UI polish (`paid/js/chat.js`, `paid/css/paid.css`): day separators; the conversation is no longer a live
region that a screen reader re-reads on every update, each new incoming message is announced once; thread rows
read name, unread, preview and time; arrow keys in the thread menu; focus returns after a report; empty inbox
shows your handle with Copy; a failed load offers Try again; on phones 16 px inputs (no iOS focus zoom),
safe-area insets, 44 px touch targets, a composer that grows to six lines, and scrolling that stays in the panel.

## 2. Flags (all default OFF)

| Flag | Where | Default |
|---|---|---|
| `SOCIAL_CHAT` | `worker/wrangler.toml` [vars] | `"off"`: every `/chat/*` route is a 404, no D1/DO touched |
| `SOCIAL_CHAT_TRIAL` | wrangler vars | `"false"`: paid members only (web pass or App Store) |
| `SOCIAL_CHAT_MODERATION` | wrangler vars | `"off"`; `"on"` needs the secret `OPENAI_API_KEY` |
| `SOCIAL_CHAT_PAUSED` | wrangler vars | `"false"`; `"true"` stops all sending at once |
| `PAID_CONFIG.SOCIAL_CHAT` | `paid/js/paid-config.js` | `false`: chat-boot.js imports nothing, no UI, no request |
| `SocialFlags.chat` | iOS (`ios/social-overnight`) | `false` |
| `SOCIAL_APP_ACCOUNTS` | wrangler vars | `"off"`: every `/app/*` route is a 404 and no app token verifies anywhere. Part of the release gate: on together with `SOCIAL_CHAT`. |
| `APP_STORE_ALLOW_SANDBOX` | wrangler vars | `"false"`: only Production transactions make a member |
| `APPLE_SIWA_REVOKE` | wrangler vars | `"off"`: Sign in with Apple token revocation on deletion (stub tonight) |
| `APP_BUNDLE_ID`, `APP_STORE_PRODUCT_IDS`, `APPLE_SIWA_AUDIENCES` | wrangler vars | `com.tim.lakeglance`, `com.tim.lakeglance.yearly`, `com.tim.lakeglance` |

Secrets used only when on (never in the repo): `OPENAI_API_KEY`, `CHAT_ADMIN_TOKEN`; later for SIWA
revocation: `APPLE_SIWA_PRIVATE_KEY` (with vars `APPLE_TEAM_ID`, `APPLE_SIWA_KEY_ID`, `APPLE_SIWA_CLIENT_ID`).

## 3. Data model (D1 `CHAT_DB`)
`chat_handles` (account → name, discriminator; unique on lower-case name + number), `chat_settings` (who can
message, age confirmed at), `chat_threads` (two members `a_id < b_id`, `listing_key` reserved for marketplace
threads, read marks per side), `chat_messages` (state sent / held / removed, optional `client_id` unique per
sender + thread), `chat_blocks`, `chat_reports` (with a JSON snapshot of up to 20 recent messages),
`chat_bans` (permanent or timed), `chat_rl` (lookup and ticket counters). Account ids are the existing opaque
HMAC ids; **no emails in D1**. The Durable Object stores nothing; D1 is the only history.

## 4. Defaults chosen tonight (Tim can change any)
- 1:1 messages only. Text only, 1000 characters, no photos, no link previews, links not clickable.
- Handles `ScreenName#1234`; renaming keeps the number when free.
- Paid members only (web pass or App Store); trials off for chat (`SOCIAL_CHAT_TRIAL`).
- Minimum age 13, self-attested once.
- Who can message me: **anyone who knows your handle** by default. No member directory or search.
- Blocks are silent (the blocked person sees "isn't taking messages", same as a closed inbox).
- Limits per account: 20 messages/min and 300/day, 10 new threads/hour and 30/day, 60 handle lookups/hour,
  20 reports/day, 60 socket tickets/hour.
- Moderation (when on): reject at any score ≥ 0.85 or any sexual/minors signal; hold when flagged, any
  score ≥ 0.5, or the check fails / times out / has no key.
- Account deletion blanks every message the account sent; the other side reads "Former member". Reports
  are kept 90 days.

## 5. Turning it on (later, with Tim's OK and only together with iOS)
1. `cd worker && npx wrangler d1 create b4ufish-chat`, paste the id into `wrangler.toml` (placeholder now).
2. `npx wrangler d1 migrations apply CHAT_DB --remote`.
3. `npx wrangler secret put CHAT_ADMIN_TOKEN` (32+ random characters); later `OPENAI_API_KEY`.
4. Set `SOCIAL_CHAT = "on"` (+ `SOCIAL_CHAT_MODERATION = "on"` once the key is in), deploy, and set
   `PAID_CONFIG.SOCIAL_CHAT = true` and the iOS `SocialFlags.chat = true` **in the same release window**.
   Set `SOCIAL_APP_ACCOUNTS = "on"` in the same deploy (App Store members sign in through it).
5. Before the app ships sign-in: add the Sign in with Apple capability to the app (see the iOS
   `docs/SOCIAL-ENTITLEMENTS-PROPOSED.md`), update the App Store privacy label (see
   `docs/drafts/app-accounts-privacy-terms-note.md`), and test with TestFlight + `APP_STORE_ALLOW_SANDBOX="true"`
   on a NON-production Worker only.
6. **Before App Store members get chat:** App Store Server Notifications v2 (`POST /app/store/notifications`,
   same x5c check) so refunds and revocations end the membership (today a refunded subscription keeps
   social access until its expiry + 7 days). Also real SIWA token revocation.
7. Apply `migrations/0002_app.sql` and `0003_chat_tickets.sql` with the chat migration (`wrangler d1 migrations apply CHAT_DB --remote`).

## 6. Moderation runbook (Tim)
- Open reports: `curl -H "Authorization: Bearer $CHAT_ADMIN_TOKEN" $WORKER/chat/admin/reports`
- Ban: `POST /chat/admin/ban {"handle":"Name#1234","reason":"spam","days":30}` (omit `days` = permanent);
  unban: `/chat/admin/unban`. Same via SQL:
  `npx wrangler d1 execute CHAT_DB --remote --command "INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES ('<id>', 'spam', NULL, strftime('%s','now')*1000)"`
- Held message: `POST /chat/admin/release {"message_id":123}` delivers it; `/chat/admin/remove` blanks it.
- Close a report: `POST /chat/admin/close-report {"report_id":"rp_…"}`.
- Emergency: set `SOCIAL_CHAT_PAUSED = "true"` (reading still works) or `SOCIAL_CHAT = "off"`.

## 7. Monthly cost (Cloudflare)
- **Durable Objects (SQLite-backed)** are available on the Workers Free plan; hibernated sockets cost
  nothing while idle. Workers Paid (**$5/month**) is recommended at launch for higher request/duration
  allowances and fewer surprises.
- **D1:** free tier is 5 M rows read and 100 k rows written per day; each message is ~3 writes. At 10 k
  members sending a few messages a day this stays inside the free tier or a few dollars on Paid.
- **OpenAI moderation** (`omni-moderation-latest`) is free of charge.
- **App accounts (A2):** KV only. Each app sign-in is ~4-6 KV writes, each limiter hit 1 write; the KV free tier
  is 1 k writes/day, so at real volume this needs Workers Paid ($5/month, 1 M writes/month included), which is
  already the recommendation above. Verifying Apple tokens and transactions is local CPU (no Apple API calls).
- Expected total: **$0-10/month** at 10 k members (about $5 if on Workers Paid).

## 8. Tests (Dec 13 2026, end of A1)
- Worker: `cd worker && npx vitest run`: 154 passed (31 chat).
- Chat in real local `wrangler dev`: `cd worker && npm run e2e:chat`: 11 passed.
- Web: `node --test paid/test/*.test.mjs` (needs `cd paid/test && npm install` for jsdom): 143 passed (16 chat).
  Two older jsdom page tests (index-hook) can time out when every file runs in parallel on a busy machine;
  they pass alone and with `--test-concurrency=1`.
- Python: `python3 -m unittest discover -s tests`: 40 OK.

### Tests at the end of A2 (Dec 13 2026)
- Worker: 195 passed (41 app accounts, 31 chat). Real local wrangler `npm run e2e:chat`: 14 passed (3 app).
- Web: 143 passed, 0 failed. Python: 40 OK.

### Tests at the end of A3 (Dec 13 2026)
- Worker: 209 passed (vitest). Chat in real local wrangler (`npm run e2e:chat`): 24 passed. Main local wrangler
  e2e (`npm run e2e:wrangler`): 25 passed (its two "delete my data" steps had been failing since A2; fixed).
- Web: 149 passed, 0 failed (22 chat). Python: 40 OK.

## 9. Open decisions for Tim
- Should trials be allowed to chat (`SOCIAL_CHAT_TRIAL`)? Default no (spam risk).
- Default "who can message me": anyone-with-handle (now) or "nobody until I share"?
- Keep messages forever, or auto-delete after e.g. 1 year?
- Where else should member handles appear (crew lists, catch posts, marketplace)? The "Message" hook is ready.
- A live inbox socket per member (instant badge) instead of the 60-second poll: one more DO, same contract.
- Turn moderation on at launch (needs an OpenAI key; free endpoint)? Recommended yes.
- Privacy/terms wording: drafts in `docs/drafts/chat-privacy-terms-note.md` and `docs/drafts/app-accounts-privacy-terms-note.md` (App Store privacy label changes from "Data Not Collected").
- (A2) Should an App Store subscriber also get web-pass features (3D files) on b4u.fish? Today's terms say no;
  the code keeps them separate (`app_paid_until` only feeds social). Apple's 3.1.3(b) allows it either way.
- (A2) Allow Sign in with Apple on the website too (needs a Services ID)? Then the same Apple user is one
  account on both; add the Services ID to `APPLE_SIWA_AUDIENCES`.
- (A2) Grace after an App Store expiry: 7 days like the web (now), or 0 until Server Notifications exist?
- (A2) Per-network limits on app sign-in (the first IP-based counting, HMAC'd, never stored) vs App Attest.
- (A3) Web pass tokens (`v1.`, up to 7 days) are not bound to the account's creation time the way app tokens
  are: after a delete + sign-up again with the same email, an old web token from a device on the new
  device list would work again until it expires. Low risk (same person, same email); binding it means a
  token format change on the live web pass, so left for Tim's call.
- (A3) Report snapshots keep the deleted member's message text for 90 days (safety review). Keep, or shorten?
