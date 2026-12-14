# b4u.fish chat API (1:1 member messages): the one contract for web and iOS

Status: **draft v1, Dec 13 2026, NOT live.** Branch `web/social-overnight`. Nothing is deployed.
Owner of the server side: `worker/src/chat/*` in this repo. Clients: the web pass pages
(`paid/js/chat*.js`) and the B4UFish SwiftUI app (`ios/social-overnight`). Both talk to the same Worker,
the same Durable Objects and the same D1 database. There is no second chat system.

> ## CHAT RELEASE GATE (Tim, Dec 13 2026, 4:06 PM)
> ONE shared chat backend (Worker + Durable Objects + D1) serves both the website and the iPhone app.
> **Neither the web chat flag nor the iOS chat flag may be turned on until BOTH clients work against
> this API**, so web members and App Store members get chat on the same day and can always reach each
> other. The flags are:
> - Worker var `SOCIAL_CHAT` in `worker/wrangler.toml` (default `"off"`)
> - `PAID_CONFIG.SOCIAL_CHAT` in `paid/js/paid-config.js` (default `false`)
> - `SocialFlags.chat` in the iOS app (default `false`)
>
> The same note sits next to each of those flags.

---

## 1. Flags and what "off" means

| Flag | Where | Default | Effect |
|---|---|---|---|
| `SOCIAL_CHAT` | Worker var | `"off"` | Only the exact value `"on"` enables chat. Off: **every** `/chat/*` route answers `404 {"error":"not_found"}` exactly like an unknown path (no auth check, no D1 or Durable Object touched). |
| `SOCIAL_CHAT_MODERATION` | Worker var | `"off"` | `"on"`: every message is checked with OpenAI `omni-moderation-latest` before delivery (secret `OPENAI_API_KEY`, never in the repo). Unclear results and failed checks are **held**, never delivered unchecked. |
| `SOCIAL_CHAT_TRIAL` | Worker var | `"false"` | `"true"`: trial accounts may chat too. Default: paid members only (web pass or App Store). |
| `SOCIAL_CHAT_PAUSED` | Worker var | `"false"` | Global kill switch. `"true"`: reading still works, every send / new thread answers `503 {"error":"chat_paused"}`. |
| `PAID_CONFIG.SOCIAL_CHAT` | web client | `false` | `false`: no chat UI, no chat request from any page. |
| `SocialFlags.chat` | iOS | `false` | Same for the app. |

Bindings (in `wrangler.toml`, harmless while the flag is off): Durable Object class `ChatThread`
(binding `CHAT_THREAD`, SQLite-backed, migration tag `chat-v1`) and D1 database binding `CHAT_DB`
(`database_id` is a placeholder: **create the database before enabling**). With the flag on but a
binding missing, chat routes answer `503 {"error":"chat_unavailable"}`.

## 2. Auth (one header, two token kinds)

Every `/chat/*` HTTP request sends

```
Authorization: Bearer <session token>
X-B4U-Device: <device id>        (web: required, the same random id the pass pages already send)
```

The token is **opaque to clients**. The Worker resolves it to an account id with one function,
`chatPrincipal(env, req)` (`worker/src/chat/auth.js`):

- **Web:** the existing web pass token (`v1.…`, `worker/src/token.js`) + the `X-B4U-Device` two-device
  check, exactly like every other pass route.
- **App:** an app session token (`as1.…`) issued by `/app/auth/*` (section 14, flag
  `SOCIAL_APP_ACCOUNTS`). Its verifier is registered in `chatPrincipal`; the chat routes, payloads and
  errors are the same. The app sends its own stable device id in `X-B4U-Device` too (required: an app
  session is pinned to the device it was issued to).

Both kinds resolve to the same account record in `ACCOUNTS` KV (`acct:<id>`), so an App Store member and
a web member are the same kind of member: same handle format, same threads, same safety rules.

Auth errors (any route): `401 {"error":"signin"}` (missing/expired/bad token, deleted account) and
`401 {"error":"device_removed"}` (the device was bumped by the two-device limit). Clients sign in again.

### 2.1 Who may chat (checked on every request, in this order)

| Check | Answer when it fails |
|---|---|
| token + device | `401 signin` / `401 device_removed` |
| active membership: paid web pass, App Store subscription (linked with `POST /app/link-transaction`, section 14.4), or trial when `SOCIAL_CHAT_TRIAL="true"` | `402 {"error":"pass_required"}` (`403 {"error":"paid_only"}` for a trial while trials are off) |
| not banned | `403 {"error":"banned"}` |
| age confirmed (13+, self-attested once, `POST /chat/settings {"age_confirmed":true}`) | `403 {"error":"age_required"}` |
| has a handle (needs a screen name first) | `409 {"error":"handle_required"}` |

`GET /chat/me` and `POST /chat/settings` and `POST /chat/handle` run only the first three checks, so a
client can walk a member through the age question and the handle before anything else.

## 3. Handles

A handle is the member's screen name plus a 4-digit discriminator: `Tim#4821`. Shown identically on web
and iOS. Unique, case-insensitive on the name part (`tim#4821` finds `Tim#4821`). The screen name rules
are the existing ones (`worker/src/profile.js`: 2-24 characters, no links/emails/phone numbers, family
friendly, reserved words refused). Any `#` in a screen name is dropped from the handle's name part, so the
split at the last `#` is unambiguous.

- `POST /chat/handle` (no body) claims a handle for the current screen name, or refreshes it after the
  screen name changed. The discriminator is kept when the new name + old number is free, otherwise a new
  random one is drawn. `409 {"error":"screen_name_required"}` when the account has no screen name.
  Answer: `{"handle":"Tim#4821","name":"Tim","discriminator":"4821"}`.
- Saving a screen name on the pass page (`POST /account/profile`) refreshes the handle automatically
  while chat is on.
- `GET /chat/handles/lookup?handle=Tim%234821` → `{"member":{"handle":"Tim#4821","display_name":"Tim"}}`
  or `404 {"error":"no_such_member"}`. Also 404 when that member blocked you, is banned, or doesn't
  accept new messages from you, so lookups leak nothing. Rate limited (60 per hour).

Handles never expose an email or an account id.

## 4. Data shapes

### Thread
```json
{
  "id": "th_8fK2nQ0xLw7pR4sT1vYb",
  "other": {"handle": "Tim#4821", "display_name": "Tim", "gone": false},
  "listing_id": null,
  "last_message": { ...Message... } | null,
  "unread": 2,
  "blocked_by_me": false,
  "can_send": true,
  "created_at": 1765641600000,
  "updated_at": 1765645200000
}
```
`other.gone` is true when the other account was deleted or banned (handle then reads "Former member").
`listing_id` is `null` for plain threads. Marketplace buyer-seller threads (branch web/social-market, flag
`SOCIAL_MARKET`, docs/SOCIAL-MARKET.md section 5) carry the listing id `ml_…`: `POST /chat/threads
{"handle","listing_id"}` opens one only while the marketplace is on, the listing is live and the handle is its
seller (otherwise the old `400 bad_request`); the same two people have one plain thread plus one thread per
listing. `can_send` is false when either
side blocked the other or the other person doesn't accept messages from you; clients disable the composer
and show the reason from `send_block` (`"you_blocked"` or `"cannot_message"`).

### Message
```json
{
  "id": 1042,
  "thread_id": "th_8fK2nQ0xLw7pR4sT1vYb",
  "mine": true,
  "sender": "Tim#4821",
  "body": "Fish were stacked off the point at 6am",
  "created_at": 1765645200000,
  "client_id": "c_01HZX…",
  "state": "sent"
}
```
- `id` is an integer, strictly increasing **within a thread** (use it for paging and read marks).
- `mine` is computed per viewer.
- `client_id` (optional, 8-64 chars `[A-Za-z0-9_-]`) makes sends idempotent: the same sender + thread +
  client_id returns the first message again instead of a duplicate (safe retries after a lost answer).
- `state`: `sent` (delivered), `held` (moderation is holding it; **only the sender** ever sees a held
  message, shown as "Held for review"), `removed` (a moderator removed it; `body` is `""`).
- Text only: up to **1000 characters**. Control and invisible formatting characters are removed, up to
  2 blank lines in a row are kept, leading/trailing whitespace is trimmed. Clients must render `body` as
  plain text (never HTML) and must not turn links into tappable links.

## 5. HTTP endpoints

All JSON, `Content-Type: application/json`, `Cache-Control: no-store`. CORS: the site origins only.
Only `GET` and `POST` are used (the existing CORS policy).

| Method + path | Body / query | Answer |
|---|---|---|
| `GET /chat/me` | | `{"handle":…\|null,"screen_name":…\|null,"settings":{"who_can_message":"anyone","age_confirmed":true},"can_chat":true,"blocked_reason":null,"unread":3,"paused":false,"limits":{"max_length":1000}}` (`blocked_reason` is the error code from 2.1 when `can_chat` is false) |
| `POST /chat/settings` | `{"who_can_message"?: "anyone"\|"replied"\|"nobody", "age_confirmed"?: true}` | `{"settings":{…}}`. `age_confirmed` can only be set to `true` (to withdraw, delete the account). |
| `POST /chat/handle` | | see 3 |
| `GET /chat/handles/lookup` | `?handle=` | see 3 |
| `GET /chat/threads` | `?before=<updated_at ms>&limit=` (default 30, max 50) | `{"threads":[Thread…],"has_more":false,"next_before":<ms>\|null}`, newest activity first |
| `POST /chat/threads` | `{"handle":"Tim#4821","listing_id"?:null}` | `200 {"thread":Thread,"created":true\|false}`: opens the existing thread with that member or starts one. Starting one sends nothing. |
| `GET /chat/threads/:id` | | `{"thread":Thread}` |
| `GET /chat/threads/:id/messages` | `?before=<id>` (older page) or `?after=<id>` (catch up), `&limit=` (default 50, max 100) | `{"messages":[Message…],"has_more":bool}`, always oldest → newest. No cursor = the newest page. `has_more` with `before` means older pages exist; with `after` it means call again. |
| `POST /chat/threads/:id/messages` | `{"body":"…","client_id":"…"}` | `200 {"message":Message}` (HTTP fallback for the WebSocket send) |
| `POST /chat/threads/:id/read` | `{"up_to": <message id>}` | `{"ok":true,"unread":0}` |
| `POST /chat/threads/:id/ws-ticket` | | `{"ticket":"…","url":"wss://…/chat/ws?ticket=…","expires_in":60}` |
| `GET /chat/unread` | | `{"unread":3,"threads":1}` (cheap; poll it for the badge, see 7) |
| `GET /chat/blocks` | | `{"blocked":[{"handle":"…","display_name":"…","since":<ms>}]}` |
| `POST /chat/blocks` | `{"thread_id":"…"}` or `{"handle":"…"}` | `{"ok":true}`; the other side is not told. Open sockets of the thread are told `{"type":"thread","thread":…}` with `can_send:false`. By handle: counts as a lookup (limit) and answers `{"ok":true}` even for a handle that doesn't exist, so it can't be used to find members. |
| `POST /chat/blocks/remove` | `{"handle":"…"}` | `{"ok":true}` (same answer for unknown handles; counts as a lookup) |
| `POST /chat/reports` | `{"thread_id":"…","message_id"?:1042,"reason":"spam"\|"harassment"\|"hate"\|"sexual"\|"scam"\|"underage"\|"other","note"?:"≤500 chars","block"?:true}` | `{"ok":true,"report_id":"rp_…"}`. Saves a copy of the reported message(s) (up to the last 20 in the thread) for review. `block:true` also blocks. |

Thread ids are checked: you can only read or write a thread you are one of the two people in;
anything else is `404 {"error":"not_found"}` (no difference between "doesn't exist" and "not yours").

## 6. WebSocket (live messages)

1. `POST /chat/threads/:id/ws-ticket` (normal auth). The ticket is single-thread, single-account,
   signed, valid for 60 seconds and **single use** (it travels in the URL, so a replay is refused: get a
   fresh ticket for every connect), and tied to the sign-in that asked for it: the device id (`X-B4U-Device`),
   the app session (app tokens) and the token's own expiry. (Browsers can't set an `Authorization` header on a WebSocket, so the
   socket uses this short ticket instead of the session token, for web and iOS alike.)
2. Open `wss://<worker>/chat/ws?ticket=<ticket>`. A bad or expired ticket is refused with HTTP
   `401` before the upgrade. The Worker hands the socket to the thread's Durable Object
   (`ChatThread`, one per thread, WebSocket Hibernation API: an idle socket costs nothing).
3. Server → client frames (JSON text):
   - `{"type":"hello","thread_id":"…","last_id":1042}`: newest message id; if it is above the client's
     newest, fetch `GET …/messages?after=<newest>` (resume).
   - `{"type":"message","message":Message}`: a new message (`mine` is set per socket), including your
     own messages sent from another device or over HTTP.
   - `{"type":"ack","client_id":"…","message":Message}`: your `send` was stored (`state` may be `held`).
   - `{"type":"error","client_id":"…"?,"error":"rate_limited","status":429,"retry_after":30,"message"?:"…"}`: same codes
     and statuses as HTTP.
   - `{"type":"read","up_to":1042}`: the other person read up to that id.
   - `{"type":"thread","thread":Thread}`: block / ban / settings changed `can_send`.
   - `{"type":"pong"}`.
4. Client → server frames: `{"type":"send","body":"…","client_id":"…"}`,
   `{"type":"read","up_to":1042}`, and the exact text `{"type":"ping"}` (send it every 30 s while the page is visible;
   the server answers without waking the object thanks to the auto-response pair `ping`/`pong`).
5. Every `send` runs exactly the same checks as the HTTP route (membership, ban, block, age, rate limit,
   moderation), re-read from storage at send time: an old socket never bypasses a new block or ban.
   The sign-in behind the socket is re-checked too, on every frame the socket sends AND every frame
   about to be pushed to it: a device that was signed out or bumped off the two-device list, an expired
   token, an ended app session, a deleted account or a lapsed pass gets the socket closed instead of
   the frame (a lost phone stops receiving at the next message, not when it next reconnects).
6. Close codes:
   - `4001` final: signed out, device removed from the two-device list (`device_removed`) or account
     deleted. Show the sign-in state; don't reconnect.
   - `4002` `reauth`: the token behind the ticket expired, or the app session ended (e.g. it was
     refreshed). Reconnect right away with a fresh ticket using the token you hold now; if that
     answers `401`, you really are signed out.
   - `4003` final: banned, no longer a member (pass or App Store subscription ended), or chat switched
     off (`chat_off`).
   - `4004` final: thread not yours. `1011` server error.
   On any other close (and on `4002`), reconnect with backoff: 1 s, 2 s, 4 s … max 30 s, plus jitter,
   and a fresh ticket each time; after reconnecting, catch up with `?after=`.
7. Sends while disconnected: keep the text in the composer with a pending state and retry over
   `POST …/messages` with the same `client_id` (idempotent).

## 7. Unread badge

`GET /chat/unread` is one indexed D1 query. Clients poll it every 60 s while visible (web: only while
the tab is visible; iOS: on foreground and on a 60 s timer while a social screen is open), and right
after a thread is read. A per-member live inbox socket is a later step (same contract, one more DO).

## 8. Safety

- **Block** (`/chat/blocks`): both directions stop at once. The blocked person sees only
  `cannot_message`, the same answer as "doesn't accept messages", so a block isn't announced. Lookups of
  the blocker answer 404 to the blocked person.
- **Who can message me** (`/chat/settings`): `anyone` (default: any member who knows your handle),
  `replied` (only people you already wrote to in that thread), `nobody` (no one; your own threads are
  read-only for them).
- **Report** (`/chat/reports`): stored in D1 with a snapshot; reviewed by Tim (see the runbook in
  `docs/SOCIAL-OVERNIGHT.md`). Reporting never tells the other person.
- **Bans** (global ban switch): a row in `chat_bans` stops an account everywhere in chat at once (all
  routes `403 banned`, sockets closed with 4003, the handle disappears from lookups). Set by Tim with
  `wrangler d1 execute` (SQL in `docs/SOCIAL-OVERNIGHT.md`) or the admin route below.
- **Pause** (`SOCIAL_CHAT_PAUSED="true"`): instant global stop for sending without a deploy of code.
- **Moderation** (`SOCIAL_CHAT_MODERATION="on"`): OpenAI omni-moderation on every message before it is
  delivered. Clear violations (any category score ≥ 0.85, or any `sexual/minors` flag) are refused with
  `422 {"error":"message_rejected","message":"…"}` and not stored. Flagged-but-unclear results and
  failed or timed-out checks are stored as `held`, visible only to the sender, until reviewed.
- **Age**: 13+ (self-attested, asked once before first use).
- **Text only**: no photos, files, voice or links previews.
- **Contact**: every chat screen links to the support address (`PAID_CONFIG.SUPPORT_EMAIL`) and the
  safety notice ("Never share your address, money or passwords; report anything that feels wrong").
- **Account deletion** (`POST /account/delete`, and the app's in-app deletion): removes the handle,
  settings, blocks made by the account, and replaces the body of every message the account sent with
  `""` (state `removed`); the other person's thread shows "Former member". Reports keep their snapshot
  for 90 days (abuse review), then a cleanup removes them.

### Admin routes (Tim only)
`POST /chat/admin/ban {"handle"|"account_id", "reason", "days"?}`, `POST /chat/admin/unban {…}`,
`POST /chat/admin/release {"message_id"}` (deliver a held message), `POST /chat/admin/remove
{"message_id"}`, `GET /chat/admin/reports?status=open`. Auth: `Authorization: Bearer <CHAT_ADMIN_TOKEN>`
(a Worker secret, never in the repo). With `CHAT_ADMIN_TOKEN` unset every admin route is a 404.

## 9. Errors

Every error is `{"error":"<code>","message"?:"plain words for a person","retry_after"?:<seconds>}`.
Clients show `message` when present, else their own text for the code.

| Status | `error` | Meaning |
|---|---|---|
| 400 | `bad_request`, `bad_body` (empty/too long), `bad_handle`, `bad_setting`, `bad_reason`, `bad_cursor` | input problem |
| 401 | `signin`, `device_removed` | sign in again |
| 402 | `pass_required` | needs an active membership |
| 403 | `paid_only`, `banned`, `age_required`, `cannot_message`, `you_blocked` | not allowed |
| 404 | `not_found`, `no_such_member` | unknown route (or chat off), unknown/foreign thread, unknown handle |
| 409 | `handle_required`, `screen_name_required` | set up first |
| 422 | `message_rejected` | moderation refused the text |
| 429 | `rate_limited` (+ `retry_after`, and a `Retry-After` header) | slow down |
| 503 | `chat_paused`, `chat_unavailable` | try later |
| 500 | `server` | never echoes internals |

## 10. Rate limits (per account, counted in D1, never per IP)

| What | Limit |
|---|---|
| messages | 20 per minute, 300 per day |
| new threads | 10 per hour, 30 per day |
| handle lookups | 60 per hour |
| reports | 20 per day |
| ws tickets | 60 per hour |
| "who can message me" changes | 10 per hour |
| block / unblock by handle | count as handle lookups |

`429` carries `retry_after` in seconds. Values are constants in `worker/src/chat/limits.js`.
Limits hold under parallel bursts: each write is re-counted after it lands and undone when the window
is over (requests racing at the edge may both be refused; none get past the limit).

## 11. Storage (D1 `CHAT_DB`, migrations in `worker/migrations/`)

`chat_handles`, `chat_settings`, `chat_threads` (two members `a_id < b_id`, `pair_key`, `listing_key`
for the later marketplace, read marks per side), `chat_messages`, `chat_blocks`, `chat_reports`,
`chat_bans`, `chat_ticket_uses` (single-use WebSocket tickets, `0003_chat_tickets.sql`). Account ids are
the existing opaque HMAC ids; no emails are stored in D1.

Account deletion: the handle, settings, the blocks the member made and their rate counters are deleted;
their messages are blanked (`removed`). Account ids come from the email (or Apple id), so a person who
deletes and signs up again gets the same id; therefore blocks OTHER members placed on them are kept (an
opaque id only), and in their old threads and messages the id is replaced by a one-off `gone_…` tombstone,
so the new account starts fresh conversations and can't reopen or read the old ones.
The Durable Object stores nothing itself: it holds sockets (hibernation) and fans messages out; D1 is the
single source of truth, so any Worker instance can serve history.

## 12. Testing

- `cd worker && npx vitest run test/chat.test.js`: every route, gate, limit, block/report/ban, moderation (faked
  OpenAI), and the real `ChatThread` class with fake sockets. D1 runs on Node's built-in SQLite with the real
  migration (`test/chat-fakes.js`).
- `cd worker && npm run e2e:chat`: local `wrangler dev` with the real Durable Object (WebSocket hibernation)
  and a real local D1 in a temp folder. Nothing remote. 23 checks, including: a third member gets 404 on
  every thread route, block works both ways, the ban switch closes the open socket, a removed device's
  open socket is closed and gets nothing, a parallel burst stays inside the limit, deletion closes the
  socket and blanks the messages.
- `node --test paid/test/chat.test.mjs`: the web client (logic + UI in jsdom).
- The iOS client should run its own contract tests against the JSON shapes above.

## 13. Versioning

Additive changes (new fields, new frame types) don't bump the version: clients ignore unknown fields
and frame types. A breaking change would move to `/chat/v2/*`.

## 14. App accounts (B4UFish iPhone app): sign-in, sessions, App Store link

Status: draft v1, Dec 13 2026 (phase A2), NOT live. Code: `worker/src/app/*`. Tests: `worker/test/app.test.js`.
This is how App Store subscribers become members **of the same account system** as the website: the same
`acct:<id>` record in `ACCOUNTS` KV, the same handle format, the same chat. Sign-in is needed **only for
social features**; the rest of the app keeps working signed out, exactly as today.

### 14.1 Flag

| Flag | Where | Default | Effect |
|---|---|---|---|
| `SOCIAL_APP_ACCOUNTS` | Worker var | `"off"` | Only `"on"` enables. Off: **every** `/app/*` route answers `404 {"error":"not_found"}` like an unknown path, and **no app token verifies anywhere** (chat, `/account/*`). |
| `APP_BUNDLE_ID` | Worker var | `"com.tim.lakeglance"` | Checked as the transaction `bundleId`. |
| `APPLE_SIWA_AUDIENCES` | Worker var | `"com.tim.lakeglance"` | Accepted identity-token `aud` values (comma list; add a web Services ID here if web Sign in with Apple comes later). |
| `APP_STORE_PRODUCT_IDS` | Worker var | `"com.tim.lakeglance.yearly"` | Products that make a member. |
| `APP_STORE_ALLOW_SANDBOX` | Worker var | `"false"` | `"true"` accepts `Sandbox`/`Xcode` transactions (TestFlight testing only: they cost nothing). |
| `APPLE_SIWA_REVOKE` | Worker var | `"off"` | Token revocation on deletion (a stub tonight, see 14.6). |

It is part of the **CHAT RELEASE GATE**: `SOCIAL_APP_ACCOUNTS` goes on together with `SOCIAL_CHAT`, only when
both the web and the iOS chat clients work.

### 14.2 Common rules
- Every `/app/*` request sends `X-B4U-Device: <device id>`: a random id the app makes once and keeps in the
  Keychain (16-64 chars `[A-Za-z0-9_-]`, never derived from hardware). Missing on a sign-in route:
  `400 {"error":"device_required"}`; missing or different on a signed-in route: `401 {"error":"device_removed"}`.
- JSON in and out, `Cache-Control: no-store`. Errors are `{"error":"<code>", ...}` like section 9.
- `429 {"error":"rate_limited","retry_after":3600}` + `Retry-After` header when a limit is hit (14.7).

### 14.3 Sign in

**Sign in with Apple.** In the app: make a random raw nonce (32+ chars from `[A-Za-z0-9._~-]`, max 128), set
`request.nonce = SHA256(rawNonce)` as lowercase hex, request scopes `.email` only (not `.fullName`: screen
names are picked by the member, real names are never needed), then

```
POST /app/auth/apple
{"identity_token": "<ASAuthorizationAppleIDCredential.identityToken as UTF-8>", "nonce": "<rawNonce>"}
```

The Worker verifies the RS256 signature against Apple's keys (`https://appleid.apple.com/auth/keys`, cached a
day, refetched at most once a minute for an unknown `kid`), `iss = https://appleid.apple.com`, `aud` in
`APPLE_SIWA_AUDIENCES`, `exp` in the future, `iat` not in the future, `nonce` claim = SHA-256 hex of the raw
nonce, and that the nonce was never used before (replays are refused).

Which account: (1) the account already linked to this Apple user (`sub`); else (2) when Apple says the email
is verified, the account of that email, **the same one the website uses** (an angler who signs in with the
address they use on b4u.fish gets their web account, web pass and screen name included); else (3) a new
account. A private relay address (`@privaterelay.appleid.com`, `@private.icloud.com`) is its own address:
it only matches a web account made with that relay address. Apple sends the email only on the first
sign-in; later sign-ins are found by `sub`.

**Email code** (for people who prefer email, and to reach a web account on a different address):

```
POST /app/auth/email/start   {"email":"angler@example.com"}       -> {"ok":true,"expires_in":600}
POST /app/auth/email/verify  {"email":"angler@example.com","code":"042917"}
```

`start` emails a 6-digit code (valid 10 minutes; the code is in the email body, never the subject) to the
normalized address (lower case, `+tag` removed, Gmail dots removed: the address the account is keyed on). Same
answer whether or not an account exists. `verify` answers `400 wrong_code` + `attempts_left` (5 tries per
code), then `400 code_expired` (burned, expired or already used: ask for a new code), `400 bad_code` (not 6
digits), `400 bad_email`, `400 disposable_email`. The account is the website's account for that email
(created when new; the app never starts a web trial).

**Sign-in answer** (both methods):

```json
{
  "token": "as1.…",                       // the app session token: Authorization: Bearer <token>
  "expires_at": 1768233600000,            // ms; 30 days; refresh before then (14.5)
  "created": false,
  "linked": "apple" | "email" | "new",    // how the account was found
  "account": {
    "profile": {"screen_name": "Tim" | null, "display_name": "…", "name_source": "screen"|"checkout"|"email", "friendly": true},
    "handle": "Tim#4821" | null,          // null until claimed (POST /chat/handle), or while chat is off
    "membership": {"state": "paid"|"trial"|"free", "source": "app_store"|"web"|"app_store+web"|"web_trial"|null, "until": <ms>|null},
    "app_account_token": "3f1c…-uuid",    // pass to Product.purchase(options: [.appAccountToken(uuid)])
    "sign_in": {"apple": true, "email": true}
  }
}
```

Sign-in errors: `401 bad_token` (signature, issuer, unknown key, malformed), `401 wrong_audience`,
`401 token_expired`, `400 bad_nonce`, `401 token_replayed`, `503 apple_unavailable` (Apple's keys couldn't be
fetched: try again shortly). The account `id` and the full email are never returned.

### 14.4 Link the App Store subscription

```
POST /app/link-transaction      Authorization: Bearer <app session token>
{"signed_transaction": "<VerificationResult<Transaction>.jwsRepresentation>"}
```

Send it after every purchase, after Restore Purchases (`AppStore.sync()`), at launch when
`Transaction.currentEntitlements` has the subscription, and from `Transaction.updates` (renewals). The
Worker verifies, offline: ES256 signature by the leaf certificate of the `x5c` chain; the chain is exactly
leaf → Apple WWDR intermediate → **Apple Root CA - G3** (the public root is embedded in the Worker and
compared byte for byte), every signature, CA flag, Apple's marker extensions, and validity at the
transaction's `signedDate`; then `bundleId`, `productId`, auto-renewable type, environment (Production only
unless `APP_STORE_ALLOW_SANDBOX`), not revoked, not expired.

Answer: `{"ok":true,"app_account_token":"…","original_transaction_id":"2000000111111111","expires_at":<ms>,"account":{…as 14.3…}}`.
The account becomes a **paid social member, source App Store** (`acct.app_paid_until` = `expiresDate` + 7 days
grace, never shortened by an older transaction). It does **not** unlock web-pass features (3D lake files
etc.): that rule from the terms stays.

Errors: `400 bad_transaction` (not a JWS / no original id), `400 bad_signature` (signature or chain),
`400 wrong_app`, `400 wrong_product`, `400 sandbox_not_allowed`, `402 subscription_expired`,
`402 subscription_revoked`, `409 linked_to_other_account` (this subscription, or its `appAccountToken`,
already belongs to another b4u.fish account; it can move only after that account is deleted), `401 signin`.

**appAccountToken:** a UUID per account, returned at sign-in and here. Pass it to every future purchase
(`.appAccountToken(uuid)`) so the App Store transaction itself names the account; a transaction carrying
another account's token is refused with `409`.

**Later step (not built, REQUIRED before App Store members get chat): App Store Server Notifications v2.** Renewals, refunds, revocations and
billing-retry results would arrive at a new `POST /app/store/notifications` (signed JWS, the same x5c
verification as above), keyed by `originalTransactionId` → account (`ast:<id>` in KV, already written by
this route). Until then the membership follows what the app sends; a refund is only seen when the app sends
a revoked transaction or the subscription lapses.

### 14.5 Session routes

| Method + path | Answer |
|---|---|
| `GET /app/me` | `{"account":{…as 14.3…}}` |
| `POST /app/session/refresh` | `{"token":"as1.…","expires_at":…,"account":{…}}`; the old token stops working at once |

One session per device: signing in again on the same device ends that device's previous session. A token
also names the account record it was issued for, so a token from before an account deletion never works on
an account made again later with the same email.
| `POST /app/auth/signout` | `{"ok":true}`; this session ends |

The same app token works on: all `/chat/*` routes (sections 2-10), `POST /account/profile`
(`{"screen_name":"…"}` to pick or change the screen name, rules as on the web; the handle follows), and
`POST /account/delete`. It is refused (`401 signin`) on web pass routes (`/pass/refresh`, `/checkout`,
`/portal`, `/refund`, `/claim`, `/topo/*`).

**Picking a name and a handle in the app** (exactly what the web does): `POST /account/profile
{"screen_name":"Tim"}` → `POST /chat/settings {"age_confirmed":true}` → `POST /chat/handle` → `Tim#4821`.

**Two-device limit:** the app and the website share the same two slots (newest two sign-ins win). A third
sign-in anywhere bumps the oldest device, app or browser; the bumped app gets `401 device_removed` and shows
"You were signed out because you signed in on another device".

### 14.6 Account deletion (App Review 5.1.1(v))
`POST /account/delete` with the app token deletes the account exactly like the web (chat data included, even
while chat is switched off: the purge runs whenever the chat database is bound), ends
every app session, and removes the Sign in with Apple and App Store links. Answer:
`{"deleted":true, "app_store_subscription_active"?:true, "apple_revoke"?:"stub"}`. When
`app_store_subscription_active` is true the app tells the person that **Apple keeps billing until they cancel
in Settings → Apple ID → Subscriptions** (show a button to `showManageSubscriptions`). Sign in with Apple
token revocation (`POST https://appleid.apple.com/auth/revoke`) is a **stub** tonight: no call to Apple. It
will need `APPLE_TEAM_ID`, `APPLE_SIWA_KEY_ID`, `APPLE_SIWA_CLIENT_ID` and the secret `APPLE_SIWA_PRIVATE_KEY`,
plus storing the refresh token from exchanging the `authorization_code` at sign-in.

### 14.7 Limits (no Turnstile in the app)
The website protects `/auth/start` with Cloudflare Turnstile. The app has no Turnstile, so the app routes use
strict counters instead: per email (HMAC'd) and per network (the IP is HMAC'd with a key that changes every
UTC day and kept only as a counter, deleted after 2 days; the IP itself is never stored). Counters, pending
codes (attempt spent before the comparison) and used Sign in with Apple nonces are single atomic statements in
D1 (`migrations/0002_app.sql`, the chat database), so parallel requests from many networks can't slip past
them, which KV counters could not guarantee. With the flag on but no `CHAT_DB` binding, `/app/*` answers
`503 {"error":"app_unavailable"}`.

| What | Limit |
|---|---|
| code emails to one address | 5 per hour |
| code requests from one network | 10 per hour |
| code guesses for one address | 10 per hour (and 5 per code) |
| code checks from one network | 30 per hour |
| Sign in with Apple from one network | 30 per hour |
| transaction links per account | 20 per hour |

Trade-off: without Turnstile, someone could make the Worker send up to 5 code emails an hour to an address
they don't own (annoying, never a sign-in), and carrier-grade NAT can make many people share one network
counter. Guessing a code is 10 tries an hour out of a million. App Attest / DeviceCheck could replace the
per-network counters later.
