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
| D1 schema | `worker/migrations/0001_chat.sql` |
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

## 2. Flags (all default OFF)

| Flag | Where | Default |
|---|---|---|
| `SOCIAL_CHAT` | `worker/wrangler.toml` [vars] | `"off"`: every `/chat/*` route is a 404, no D1/DO touched |
| `SOCIAL_CHAT_TRIAL` | wrangler vars | `"false"`: paid members only (web pass or App Store) |
| `SOCIAL_CHAT_MODERATION` | wrangler vars | `"off"`; `"on"` needs the secret `OPENAI_API_KEY` |
| `SOCIAL_CHAT_PAUSED` | wrangler vars | `"false"`; `"true"` stops all sending at once |
| `PAID_CONFIG.SOCIAL_CHAT` | `paid/js/paid-config.js` | `false`: chat-boot.js imports nothing, no UI, no request |
| `SocialFlags.chat` | iOS (`ios/social-overnight`) | `false` |

Secrets used only when on (never in the repo): `OPENAI_API_KEY`, `CHAT_ADMIN_TOKEN`.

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
- Expected total: **$0-10/month** at 10 k members (about $5 if on Workers Paid).

## 8. Tests (Dec 13 2026, end of A1)
- Worker: `cd worker && npx vitest run`: 154 passed (31 chat).
- Chat in real local `wrangler dev`: `cd worker && npm run e2e:chat`: 11 passed.
- Web: `node --test paid/test/*.test.mjs` (needs `cd paid/test && npm install` for jsdom): 143 passed (16 chat).
  Two older jsdom page tests (index-hook) can time out when every file runs in parallel on a busy machine;
  they pass alone and with `--test-concurrency=1`.
- Python: `python3 -m unittest discover -s tests`: 40 OK.

## 9. Open decisions for Tim
- Should trials be allowed to chat (`SOCIAL_CHAT_TRIAL`)? Default no (spam risk).
- Default "who can message me": anyone-with-handle (now) or "nobody until I share"?
- Keep messages forever, or auto-delete after e.g. 1 year?
- Where else should member handles appear (crew lists, catch posts, marketplace)? The "Message" hook is ready.
- A live inbox socket per member (instant badge) instead of the 60-second poll: one more DO, same contract.
- Turn moderation on at launch (needs an OpenAI key; free endpoint)? Recommended yes.
- Privacy/terms wording: draft in `docs/drafts/chat-privacy-terms-note.md`.
