# Catch photos with AI moderation (phase C3, flag SOCIAL_MEDIA, default OFF)

Status: design + implementation on branch `web/social-media` (from `web/social-overnight`). Nothing is
deployed, nothing is created on Cloudflare, no real OpenAI / xAI call is made anywhere (tests use fakes).

**Scope (Tim, Dec 13 2026, 8:57 PM Arizona): PHOTOS ONLY.** Video is out of scope: no video upload,
processing, moderation, player or Cloudflare Stream, and video files are refused explicitly (tested).

## 1. What members get

- **Add your catch** on a lake card (home page) and in the account area (pass page): pick a photo, the
  lake, and optionally species, length and the date caught.
- **Private by default.** Each photo has its own visibility, changeable at any time:
  | value     | label shown              | who can see it |
  |-----------|--------------------------|----------------|
  | `private` | Only me (default)        | the owner |
  | `friends` | People I've messaged     | the owner + chat contacts (see 2) |
  | `public`  | Everyone on b4u.fish     | anyone, in the lake's gallery, once approved |
- **Location stays private.** Photo metadata (EXIF incl. GPS, XMP, IPTC, comments, maker notes, embedded
  thumbnails/extra images) is stripped on the server before the file is stored. Keeping the location is a
  per-photo opt-in (`keep_location: true`, default off), with plain wording that others may see where it
  was taken. The JPEG orientation tag is kept (one tag, rebuilt), so phone photos don't come out sideways.
- **Nothing is shown to anyone else until it is approved** by moderation (section 5). The owner always
  sees their own photo and its state: *Checking*, *Shared* (approved), *Under review* (held), *Removed*.
- **Gallery** on each lake card: approved + public photos, newest first, with the handle (Tim#4821),
  species, length and date. Anyone can view it, signed in or not.
- Report any photo you can see; appeal a held or removed photo of yours; delete any photo (the stored file
  is deleted at once); deleting the account deletes every photo.

## 2. "Friends" = chat contacts

There is no follow graph. The only relationship that exists is the 1:1 chat (docs/chat-api.md). A viewer is
a **friend** of an owner when they share a plain chat thread (listing_key '') in which **both** sent at least
one delivered message, and **neither has blocked the other**. Anything else (no thread, one-sided thread,
a block either way, chat tables missing, any error) = not a friend: `friends` then behaves exactly like
`private` (fails closed). While the Worker's SOCIAL_CHAT is not "on", nobody counts as a friend (old
threads included), so `friends` is exactly private, and the web UI hides that option
(`PAID_CONFIG.SOCIAL_CHAT` false).

## 3. Who can post

Same membership as chat (worker/src/chat/auth.js `memberBlock` logic, own trial switch): paid web pass or
App Store subscriber (A2 `app_paid_until`); trial accounts only with `SOCIAL_MEDIA_TRIAL="true"`. Also:
13+ confirmed and a handle (shared with chat: `chat_settings.age_confirmed_at`, `chat_handles`; set up via
`POST /media/setup` so photos work even while chat is off), not banned (chat ban or photo ban), and
`SOCIAL_MEDIA_PAUSED` not "true". Sign-in uses the one account system: the web pass token or an app session
token (chatPrincipal), with the two-device check.

## 4. Upload path (two steps, through the Worker)

1. `POST /media/photos` `{lake, species?, length_in?, caught_on?, visibility?, keep_location?, content_type?}`
   validates the fields, checks quotas, and creates a row in state `awaiting_upload`. Returns the photo and
   `upload: {url: "/media/photos/<id>/upload", method: "POST", max_bytes}`. A `content_type` of `video/*`
   is refused here already (`video_not_supported`).
2. `POST /media/photos/<id>/upload` with the raw file bytes as the body (owner only, once; PUT also accepted; POST fits the existing CORS rule). The Worker:
   reads at most `MAX_BYTES` (10 MB; a larger Content-Length or body is refused with 413 before storing
   anything), **sniffs the magic bytes** (the declared type is ignored), accepts only JPEG, PNG, WebP or
   HEIC/HEIF, refuses video containers by name (MP4/MOV/3GP/M4V `ftyp` brands, WebM/MKV, AVI, MPEG-PS/TS,
   FLV, ASF, Ogg, RealMedia) and everything else, **strips metadata** (section 4a) unless `keep_location`, stores the result
   in R2 under `p/<photo id>` (no account id in the key), sets state `pending` and runs moderation
   (section 5) before answering. The answer is the photo with its new state. A picture over 64 megapixels or
   20,000 px on a side is refused (`too_many_pixels`, 413; worker/src/media/dimensions.js): a few KB of
   JPEG or PNG can claim billions of pixels and crash every phone that opens the gallery. 48/50 MP phone
   photos and full iPhone panoramas fit. A refused file leaves the record open, so the same record takes
   the next try (the web dialog does this, and it costs no extra upload from the day's limit).

Rows that never get their upload are deleted after 1 hour (cron). No thumbnails are generated (the web UI
uses CSS `object-fit` on the stored image; images are capped at 10 MB).

### 4a. Metadata stripper (worker/src/media/strip.js, plain JS, no dependencies)

- **JPEG**: walks the segments; keeps SOI, APP0 JFIF (rebuilt with a zero-size thumbnail), APP2
  `ICC_PROFILE`, APP14 (Adobe), DQT, DHT, DAC, DRI, SOFn, SOS + entropy-coded data, EOI. Drops APP1 (Exif,
  XMP), APP0 JFXX (thumbnail-only, itself a JPEG that can carry Exif), APP2 MPF (multi-picture), APP3-13,
  APP15, COM, the rare JPG/DNL/DHP/EXP/JPGn segments, and anything after EOI (some phones append a second
  JPEG with its own EXIF). Progressive JPEGs (many SOS) are handled. If the original Exif has an Orientation
  other than 1, a minimal new Exif segment with only that tag is written back.
- **PNG**: allow-list of chunks (IHDR, PLTE, IDAT, IEND, tRNS, cHRM, gAMA, iCCP, sBIT, sRGB, bKGD, pHYs);
  drops eXIf, tEXt, zTXt, iTXt, tIME and anything unknown; nothing after IEND. If the photo is turned, a new
  `eXIf` chunk with only the orientation tag is written back (browsers turn PNGs by it).
- **WebP**: RIFF chunks; drops EXIF and XMP (and unknown chunks), clears the EXIF/XMP bits in VP8X and
  rewrites the RIFF size. The orientation tag is written back the same way (Safari uses it, Chrome doesn't).
- **Animated PNG (APNG) and animated WebP are refused** (`animated_not_supported`, 415): moderation judges
  one still frame while browsers play the others. Photos only.
- **HEIC/HEIF**: the Exif and XMP *items* and every thumbnail item (`iref` type `thmb`), found through
  `meta`/`iinf`/`iloc`/`iref`, are overwritten with zeros in place, so no offsets change and the picture is
  untouched. The same goes for everything else the picture doesn't use: every `mime` and `uri ` item, unknown
  boxes at the top level and in `meta` (a HEIC **motion photo** keeps a whole video clip, with the clip's own
  location, in a top-level `mpvd` box), text and date properties (`udes`, `altt`, `crtt`, `mdft`), and any
  `mdat`/`idat` bytes no kept item points at. Checked on real Apple HEICs: the decoded pixels are identical. Rotation lives in the `irot` property, so it survives. Files with more than one `meta`, a
  duplicate `iinf`/`iloc`/`iref`, a top-level `moov` (movie track), iloc field sizes other than 0/4/8,
  more than 1,000 extents in total, or an open-ended (length 0) metadata extent are refused, so a crafted
  file can't exhaust the Worker's memory or CPU. HEIF image sequences (`msf1`) count as video.
- Any file the stripper can't parse is **refused** (`unreadable_image`), never stored unstripped.
- With `keep_location: true` the stored file is still the stripped one; for JPEG the rebuilt Exif segment
  also carries the GPS tags (GPS IFD only: at most 32 tags of at most 64 bytes, no thumbnail, no other
  metadata). PNG, WebP and HEIC never keep the location (Safari converts HEIC to JPEG before upload).
  Moderation always gets the fully stripped bytes, so what anyone can download is what moderation saw plus
  a few location numbers.

## 5. Moderation pipeline (worker/src/media/moderation.js)

State machine (column `state`):

```
awaiting_upload --upload--> pending --pipeline--> approved | held | rejected
held      --admin approve--> approved      held --admin reject--> rejected
approved  --reports >= threshold--> held   approved --admin reject--> rejected
```

- **First pass, OpenAI omni-moderation** (free; `POST /v1/moderations`, model `omni-moderation-latest`, the
  image as a base64 data URL). Secret name `OPENAI_API_KEY` (the same one chat uses). Result classes:
  `clean` (no flag, every score < 0.5), `flagged` (flagged or a score >= 0.5), `severe` (a score >= 0.85),
  `minors` (any sexual/minors signal), `error` (no key, HTTP error, timeout, unreadable answer, or a format
  OpenAI can't read: HEIC). An answer without a verdict or without numeric scores is an `error`, never
  `clean`. A dropped connection, timeout or 5xx gets one more try; a 4xx doesn't.
- **Second pass, Grok vision (xAI)**, `POST /v1/chat/completions`, secret name `XAI_API_KEY`, model from
  `MEDIA_XAI_MODEL`. Runs ONLY when the first pass is `flagged` or `severe` (Tim: OpenAI first, Grok only on
  flags). Clean photos and photos OpenAI couldn't check are never sent to xAI. It answers strict JSON
  `{"verdict":"ok"|"violation"|"unsure","categories":[...]}`.
- **Decision** (hide when unclear or when any check fails):
  | first pass | second pass        | result |
  |------------|--------------------|--------|
  | clean      | (not run)          | approved |
  | flagged    | violation          | rejected |
  | flagged    | ok / unsure / error| held |
  | severe     | violation          | rejected |
  | severe     | ok / unsure / error| held |
  | flagged / severe | names a possible minor | held, `urgent` (as below), not deleted |
  | error      | (not run)          | held (a check failed) |
  | minors     | (not run)          | held, `urgent`, file kept for Tim (see below) |
- OpenAI scores its sexual/minors category on text only, not on images (per its docs; re-check before launch),
  so for photos Grok's answer is the real signal for `minors`.
- A check that never finishes (the Worker was stopped after storing the file) is found by the hourly cron:
  after 15 minutes in `pending` the photo is held for Tim, or its record removed if the file never arrived.
- `SOCIAL_MEDIA_MODERATION="manual"` skips both AI passes: every photo is held for Tim.
- **Rejected**: the R2 object is deleted at once (if R2 is down, nobody is served the file and the hourly cron deletes it); the row keeps only metadata (no image) so the owner sees
  *Removed* with a generic reason ("This photo was removed because it doesn't meet the community rules.")
  and can appeal; one **strike** is recorded. 3 strikes in 90 days = no new photos for 30 days (photo ban,
  `media_bans`). The chat ban (chat_bans) also blocks posting.
- **Sexual content involving minors** is never auto-deleted: it is held with note `urgent`, hidden from
  everyone (also from the owner's image view), and waits for Tim, because US law (18 U.S.C. 2258A) expects
  providers to report apparent CSAM to NCMEC and preserve it, not silently delete it. Needs Tim (section 12).
- Fetch is injectable (`env.__fetch`); API bases go through `apiBase()` (only the real host or a local mock).
  Each call has a 6 s timeout. No real call is made in any test.
- **Reports** reuse the chat report mechanism: rows go into the same `chat_reports` table (same reasons
  list, same 20/day per-account limit, same 90-day retention, same admin queue `GET /chat/admin/reports`),
  with `thread_id` = the photo id and a snapshot of the photo's metadata. When `MEDIA_REPORT_HOLD` (default
  3) different members have reported an approved photo, it goes to `held` automatically. Only reports since
  the last decision count, so one more report can't undo Tim's approval.
- **Appeals**: `POST /media/photos/<id>/appeal {note}` once per photo, for held or rejected photos; lands in
  the admin queue. Appealing a rejected photo asks Tim to review the decision and the strike (the file is
  already gone).
- **Admin** (Tim only; Bearer `MEDIA_ADMIN_TOKEN`, falling back to `CHAT_ADMIN_TOKEN`; 404 otherwise):
  `GET /media/admin/queue`, `GET /media/admin/photos/<id>/image`, `POST /media/admin/decide
  {photo_id, action: approve|reject|clear_strike}`, `POST /media/admin/ban {account_id|handle, days?}`,
  `POST /media/admin/unban`.
- **Global switches**: `SOCIAL_MEDIA="off"` (everything 404), `SOCIAL_MEDIA_PAUSED="true"` (no new uploads,
  no visibility changes to friends/public; viewing and deleting still work).

## 6. Routes (all 404 `not_found` while SOCIAL_MEDIA is not "on")

| method + path | auth | what |
|---|---|---|
| GET `/media/me` | member | setup state (`can_post`, `blocked_reason`, handle, quotas left, strikes, paused) |
| POST `/media/setup` `{age_confirmed:true}` | member | confirm 13+ and claim the handle (shared with chat) |
| POST `/media/photos` | member | create the record, returns the upload URL |
| POST (or PUT) `/media/photos/<id>/upload` | owner | the file bytes (once) |
| GET `/media/photos?cursor=` | owner | my photos, newest first (every state) |
| GET `/media/photos/<id>` | optional | one photo, if the caller may see it (else 404) |
| GET `/media/photos/<id>/image` | optional | the image bytes, same rule |
| POST `/media/photos/<id>` `{visibility?, species?, length_in?, caught_on?}` | owner | change visibility / details |
| POST `/media/photos/<id>/delete` | owner | delete row + R2 object |
| POST `/media/photos/<id>/report` `{reason, note?}` | member who can see it | report |
| POST `/media/photos/<id>/appeal` `{note?}` | owner | appeal (held/rejected, once) |
| GET `/media/lakes/<lake>/photos?cursor=` | none | public gallery: approved + public only |
| `/media/admin/*` | admin token | see section 5 |

Visibility rule for "get one" and "image" (anything else is a 404, never 403, so ids don't leak):
owner -> always the record (image unless rejected or `urgent`); others -> only when `approved` AND
(`public`, or `friends` and a chat contact), and the owner is not banned from photos; a `public` photo
needs no sign-in. Public images are served with `Cache-Control: public, max-age=60` (so a photo that is hidden, made private or whose owner is banned leaves shared caches within a minute), others `private,
no-store`; always `X-Content-Type-Options: nosniff` and the sniffed type.

`/account/delete` deletes every photo row and R2 object of the account, its strikes and its upload
counters, whenever the bindings exist, even while SOCIAL_MEDIA is off (same rule as chat). Photo bans stay
(keyed on the opaque account id, like chat bans), so deleting and re-creating doesn't clear a ban.

## 7. Limits and quotas (worker/src/media/limits.js)

- 10 MB per photo (after upload, before stripping); `content_type` video refused at create.
- 10 new photos per day and 40 per week per account (counted in `media_rl`, so deleting doesn't refund).
- 300 stored photos and 1 GB per account.
- Reports: the chat report limit (20/day). Details: species 40 chars, length 1-120 in, date within the
  last 2 years and not in the future (Arizona date), lake from the 15 lake keys the site has.

## 8. Data model (D1 `CHAT_DB`, migration `worker/migrations/0300_media_photos.sql`)

The photos live in the same D1 database as chat (handles, blocks, bans and reports are shared).

- `media_photos(id 'ph_…', owner_id, lake, species, length_in, caught_on, visibility, keep_location,
  state, mod_note, urgent, r2_key, mime, bytes, report_count, appeal_note, appeal_at, appeal_done (an admin decided after the appeal; it leaves the queue),
  created_at, uploaded_at, decided_at)` with indexes (owner, created), (lake, state, visibility, decided).
- `media_strikes(account_id, photo_id, at)`; `media_bans(account_id, until, reason, created_at)`;
  `media_rl(account_id, kind, at)`.
- R2 bucket binding `MEDIA` (`b4ufish-media`, **create before enabling**). Keys `p/<photo id>`; nothing
  else is stored there.

## 9. Flags and settings (worker/wrangler.toml, own block)

| var | default | meaning |
|---|---|---|
| `SOCIAL_MEDIA` | `off` | master switch (off = every /media/* 404, nothing touched) |
| `SOCIAL_MEDIA_TRIAL` | `false` | trial accounts may post |
| `SOCIAL_MEDIA_PAUSED` | `false` | stop new uploads and sharing changes |
| `SOCIAL_MEDIA_MODERATION` | `auto` | `auto` = OpenAI, then Grok on flagged photos; `manual` = hold everything for Tim |
| `MEDIA_REPORT_HOLD` | `3` | distinct reporters that auto-hold a photo |
| `MEDIA_XAI_MODEL` | `grok-2-vision-latest` | xAI vision model (check the current name before enabling) |

Secrets (names only, never in the repo): `OPENAI_API_KEY`, `XAI_API_KEY`, `MEDIA_ADMIN_TOKEN` (optional).
Web: `PAID_CONFIG.SOCIAL_MEDIA` (false) in paid/js/paid-config.js; false = no button, no gallery, no request.

## 10. Web UI (paid/js/media*.js)

- Home page lake cards: when a card is opened, a quiet "Catches" strip appears at the end of its body: the
  approved public photos (lazy images, keyboard focusable, alt text built from species/length/lake) and an
  "Add your catch" button for members (others see "Members can share catches"). Nothing is loaded until a
  card opens.
- Add-your-catch dialog (native `<dialog>`, labelled fields, focus kept inside, Escape closes): photo,
  species, length, date, "Who can see this?" radio group (Only me / People I've messaged / Everyone on
  b4u.fish, with one plain sentence each), and "Keep the photo's location" (off; "People who can see the
  photo could find where it was taken."). After upload it says what happened in plain words.
- Pass page: "Your catches" card: your photos with their state chip, visibility select, Delete, Appeal.
- Flag off: the boot files return before importing anything (tested).
- Hooks (one line each in shared files): `paid/js/gate.js` imports `./media-boot.js` (the home page already
  loads gate.js), and `paid/pass.html` has one `<script type="module" src="./js/media-boot.js">`.
  index.html itself is unchanged. Code: `paid/js/media-core.js` (words, API, checks; no DOM),
  `paid/js/media.js` (UI), `paid/js/media-boot.js` (flag gate). Styles are injected by media.js only when
  the flag is on (no edit to paid.css).
- Uploads use `POST` (the Worker also accepts `PUT`) so the existing CORS rule (GET, POST) covers them.
- HEIC: Safari can decode it, so the browser re-encodes HEIC to JPEG before upload (also drops metadata);
  other browsers send the original and the Worker strips it (moderation then holds it for a person).
- The owner's own non-public images are fetched with the token and shown as blob URLs (an `<img>` can't
  send the token); public images are plain `<img loading="lazy">` from the Worker.
- "People I've messaged" is offered only while `PAID_CONFIG.SOCIAL_CHAT` is true.

## 11. iOS (proposal only, no app code)

A "Your catches" row in the Account screen (B4) and an "Add your catch" button on the lake screen, both
behind a new `SocialFlags.media` (off). PhotosPicker (no photo-library permission needed for picking),
convert to JPEG on device (`UIImage.jpegData`, which drops GPS unless the user opts in), then the same two
routes. The App Store privacy label would add **Photos or Videos** (User Content, linked to the user, used
for App Functionality), and **Precise Location** only if a member opts in to keeping location (linked, App
Functionality). Third-party processing (OpenAI, xAI) must be named in the privacy policy. Apple 1.2 (UGC)
needs the report/block/filter/contact pieces, which exist.

## 12. Cost, launch checklist (Tim to approve), open decisions

**Cost.** Moderation: $0 (OpenAI omni-moderation is free; Grok runs on flagged photos
only, cents per thousand photos). R2: 10 GB storage free, then $0.015/GB-month; class A (writes)
1M/month free; class B (reads) 10M/month free; **egress is free** on R2. Example: 1,000 members x 20
photos x 3 MB = 60 GB = about $0.75/month. Worker requests: within the existing plan (Workers Paid $5/month
is already likely for chat's Durable Objects; photos don't add a requirement). D1: a few rows per photo.

**Launch checklist (create nothing until Tim says so).**
1. `npx wrangler r2 bucket create b4ufish-media` (private bucket, no public access, no custom domain).
2. Apply `0300_media_photos.sql` with the chat migrations (`wrangler d1 migrations apply CHAT_DB --remote`).
3. `wrangler secret put XAI_API_KEY` (OPENAI_API_KEY is shared with chat), optionally `MEDIA_ADMIN_TOKEN`.
4. Check `MEDIA_XAI_MODEL` against xAI's current vision model name.
5. Update the privacy policy / terms (photos, metadata stripping, AI moderation by OpenAI and xAI).
6. Set `SOCIAL_MEDIA="on"` and `PAID_CONFIG.SOCIAL_MEDIA = true` together.
Note: the `MEDIA` R2 binding is in wrangler.toml with a placeholder bucket name; a deploy fails until the
bucket exists (same as chat's placeholder D1 id), so create it (step 1) before the next deploy of this branch.

**Open decisions (defaults chosen).**
1. Moderate private photos too? Default **yes** (everything stored is checked; consistent and catches
   illegal content). Alternative: check only when a photo is shared (more private, fewer AI calls).
2. CSAM handling (held + preserved, not deleted) needs a reporting procedure (NCMEC CyberTipline) before
   launch. Tim decides. Also to decide there: the owner can still delete such a photo, or their account, and
   the file goes with it; an admin "reject" deletes it too.
3. Trials post photos? Default **no** (`SOCIAL_MEDIA_TRIAL=false`).
4. Public gallery visible signed-out? Default **yes** (good for the site; only approved + public).
5. Quotas 10/day, 40/week, 300 photos / 1 GB per account; 3 strikes / 90 days -> 30-day photo ban.
6. HEIC: OpenAI can't read HEIC, so HEIC uploads are always held for Tim; the web
   UI converts HEIC to JPEG in the browser when it can (Safari). Accept HEIC at all? Default yes.
7. Report threshold 3 distinct members.
8. Approved photo + friends visibility uses chat contacts; revisit if a follow feature arrives.

## 13. Tests (all fakes; no real API call anywhere)

| suite | what | count |
|---|---|---|
| `worker/test/media-review.test.js` | regressions for the independent review: APNG / animated WebP refused, keep_location stores GPS tags only, crafted HEIC iloc refused in milliseconds, HEIF sequences / `moov` = video, JPEG JFIF thumbnail / JFXX / odd segments dropped, HEIC thumbnails zeroed | 11 |
| `worker/test/media-strip.test.js` | magic-byte sniffing (4 photo types, 12 video containers refused by name, others), JPEG / PNG / WebP / HEIC strippers with fixtures built in code (Exif+GPS, XMP, IPTC, MPF, comments, trailing images, progressive scans, orientation kept, CRCs, idempotence, broken files refused) | 20 |
| `worker/test/media.test.js` | flag off (every route 404, bindings untouched, deletion still works), who can post, create + upload, video refused at both steps, size cap, quotas incl. parallel creates, visibility matrix (owner / friend / other / signed out x private / friends / public x every state), friends = two-way chat thread without a block, gallery, moderation state machine (decision table, OpenAI + Grok fakes, errors, HEIC, minors, manual mode), strikes -> ban, owner changes, reports -> auto-hold, appeals, admin, deletion + housekeeping | 58 |
| `worker/test/media-upload.test.js` | real files in `worker/test/photos/` (Apple JPEG / PNG / HEIC, cwebp WebP, H.264 .mov / .mp4): metadata gone and pixels untouched, rotation kept, motion photo clips removed, 19 kinds of video refused, truncated files, pixel and byte limits | 42 |
| `worker/test/media-moderation.test.js` | OpenAI first, Grok only on flags; 14 ways OpenAI can fail and 12 ways Grok can: always held; possible minors kept; interrupted checks; R2 down; reports after an approval | 42 |
| `worker/test/media-display.test.js` | exact public fields, going private, held photos stay hidden, deletion from every state, R2 down, account deletion | 10 |
| `paid/test/media-flows.test.mjs` | retry uses the same record, strip refresh after sharing, double tap, chip after a change, delete messages and focus, video names refused | 7 |
| `worker/e2e/run-media-chrome.mjs` (`npm run e2e:media-chrome`) | headless Chrome on the real home and pass pages at 320 / 390 / 1280 px against the real Worker code with fakes: flag off = nothing loaded; add, share, view, refuse, go private, delete | 22 |
| `paid/test/media.test.mjs` | flag off (no import, no DOM change, no request), photos-only client, words, field checks, HEIC re-encode, API wire format, lake-card gallery, Add-your-catch dialog, report, pass-page card (jsdom) | 20 |
| `worker/e2e/run-media-wrangler.mjs` (`npm run e2e:media`) | local `wrangler dev`: real local D1 (all migrations) + local R2, OpenAI/xAI mock on 127.0.0.1: strip -> store -> moderate -> gallery, private 404s, reject deletes from R2, held -> admin approve, video + size refused, 3 reports auto-hold, account deletion removes every object | 19 |

Photo reports appear in the chat admin list (`GET /chat/admin/reports`) with `thread_id` = the photo id
(`ph_...`) and a snapshot of the photo's details; review the image itself with
`GET /media/admin/photos/<id>/image`.

## 14. Independent review (Dec 13 2026) and what changed

A separate reviewer found no access/visibility bypass and no XSS, and found these, all fixed with tests:
1. (high) Animated PNG/WebP: moderation sees one frame, browsers play the rest. Now refused.
2. (medium) keep_location stored the original file (trailing images, thumbnails, extra chunks went out
   unmoderated). Now the stripped file plus GPS tags only.
3. (medium) A ~12 KB crafted HEIC `iloc` could run the Worker out of memory. Now bounded and refused.
4. (medium) HEIF sequences (`msf1`) and HEIF with a `moov` track were accepted. Now refused as video.
5-6. (low) JPEG JFIF/JFXX thumbnails and odd segments, HEIC thumbnail items survived. Now removed.
7. (low) A moderation result could overwrite an admin decision or a delete made meanwhile (or 500). Now
   only a still-`pending` photo takes the result.
8. (low) "Your photos" paging could skip photos with the same timestamp. Now a `created_at_id` cursor.
9. (low) "Clear strike" left the photo in the admin queue. Now `appeal_done` takes decided appeals out.
10. (choice) Public image cache cut from 5 minutes to 60 s; `friends` counts only while chat is on.
