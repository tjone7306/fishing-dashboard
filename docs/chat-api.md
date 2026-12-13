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
- **App (phase A2, Sign in with Apple / email code + App Store transaction link):** an app session token
  issued by `/app/auth/*`. A2 adds its verifier to `chatPrincipal`; the chat routes, payloads and
  errors do not change. The app sends its own stable device id in `X-B4U-Device` too.

Both kinds resolve to the same account record in `ACCOUNTS` KV (`acct:<id>`), so an App Store member and
a web member are the same kind of member: same handle format, same threads, same safety rules.

Auth errors (any route): `401 {"error":"signin"}` (missing/expired/bad token, deleted account) and
`401 {"error":"device_removed"}` (the device was bumped by the two-device limit). Clients sign in again.

### 2.1 Who may chat (checked on every request, in this order)

| Check | Answer when it fails |
|---|---|
| token + device | `401 signin` / `401 device_removed` |
| active membership: paid web pass, App Store subscription (A2), or trial when `SOCIAL_CHAT_TRIAL="true"` | `402 {"error":"pass_required"}` (`403 {"error":"paid_only"}` for a trial while trials are off) |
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
`listing_id` is always `null` tonight; it is reserved for later marketplace buyer-seller threads (the same
two people can then have one plain thread plus one thread per listing). `can_send` is false when either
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
| `POST /chat/blocks` | `{"thread_id":"…"}` or `{"handle":"…"}` | `{"ok":true}`; the other side is not told. Open sockets of the thread are told `{"type":"thread","thread":…}` with `can_send:false`. |
| `POST /chat/blocks/remove` | `{"handle":"…"}` | `{"ok":true}` |
| `POST /chat/reports` | `{"thread_id":"…","message_id"?:1042,"reason":"spam"\|"harassment"\|"hate"\|"sexual"\|"scam"\|"underage"\|"other","note"?:"≤500 chars","block"?:true}` | `{"ok":true,"report_id":"rp_…"}`. Saves a copy of the reported message(s) (up to the last 20 in the thread) for review. `block:true` also blocks. |

Thread ids are checked: you can only read or write a thread you are one of the two people in;
anything else is `404 {"error":"not_found"}` (no difference between "doesn't exist" and "not yours").

## 6. WebSocket (live messages)

1. `POST /chat/threads/:id/ws-ticket` (normal auth). The ticket is single-thread, single-account,
   signed, valid for 60 seconds. (Browsers can't set an `Authorization` header on a WebSocket, so the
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
6. Close codes: `4001` signed out / ticket problem, `4003` banned or no longer a member, `4004` thread not
   yours, `1011` server error. On any other close, reconnect with backoff: 1 s, 2 s, 4 s … max 30 s,
   plus jitter, and a fresh ticket each time; after reconnecting, catch up with `?after=`.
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

`429` carries `retry_after` in seconds. Values are constants in `worker/src/chat/limits.js`.

## 11. Storage (D1 `CHAT_DB`, migrations in `worker/migrations/`)

`chat_handles`, `chat_settings`, `chat_threads` (two members `a_id < b_id`, `pair_key`, `listing_key`
for the later marketplace, read marks per side), `chat_messages`, `chat_blocks`, `chat_reports`,
`chat_bans`. Account ids are the existing opaque HMAC ids; no emails are stored in D1.
The Durable Object stores nothing itself: it holds sockets (hibernation) and fans messages out; D1 is the
single source of truth, so any Worker instance can serve history.

## 12. Testing

- `cd worker && npx vitest run test/chat.test.js`: every route, gate, limit, block/report/ban, moderation (faked
  OpenAI), and the real `ChatThread` class with fake sockets. D1 runs on Node's built-in SQLite with the real
  migration (`test/chat-fakes.js`).
- `cd worker && npm run e2e:chat`: local `wrangler dev` with the real Durable Object (WebSocket hibernation)
  and a real local D1 in a temp folder. Nothing remote.
- `node --test paid/test/chat.test.mjs`: the web client (logic + UI in jsdom).
- The iOS client should run its own contract tests against the JSON shapes above.

## 13. Versioning

Additive changes (new fields, new frame types) don't bump the version: clients ignore unknown fields
and frame types. A breaking change would move to `/chat/v2/*`.
