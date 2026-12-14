# b4u.fish gear and boat marketplace (phase C4): design

Status: **draft, Dec 13 2026, NOT live.** Branch `web/social-market` (from `web/social-overnight` 8f7fa4e).
Nothing is deployed, merged or created. Every switch below ships **off**.

**What it is.** Members list fishing gear, boats, motors, trailers and kayaks for sale to other members
nearby. Listings are **free**. Sales are **local pickup only**: no payments, no shipping, no escrow, no
fees. **b4u.fish is not a party to any sale**: it doesn't hold money, check items, verify sellers or
guarantee anything. Buyers and sellers meet and pay each other directly. This sentence is shown on every
marketplace screen (browse, detail, create form, "Message seller"), in the terms draft and in this doc.

Priority order for the build: this design -> Worker backend + tests -> chat linkage -> web UI.

---

## 1. Flags (all default OFF)

| Flag | Where | Default | Effect |
|---|---|---|---|
| `SOCIAL_MARKET` | Worker var | `"off"` | Only the exact value `"on"` enables it. Off: **every** `/market/*` route answers `404 {"error":"not_found"}` exactly like an unknown path (no auth, no D1). The cron sweep does nothing. Listing threads can't be opened in chat. |
| `SOCIAL_MARKET_TRIAL` | Worker var | `"false"` | `"true"`: trial accounts may **list** too. Browsing is open to trial and paid members either way. |
| `SOCIAL_MARKET_MODERATION` | Worker var | `"off"` | `"on"`: title + description go through the existing OpenAI moderation hook (`worker/src/chat/moderation.js`, `omni-moderation-latest`, secret `OPENAI_API_KEY`) before a listing goes live. Unclear results and failed checks put the listing **in review** (only the seller sees it), never live unchecked. |
| `SOCIAL_MARKET_PHOTOS` | Worker var | `"off"` | `"on"` + a registered photo provider (section 6): listings may carry up to 6 photos. Off or no provider: photo fields are refused with `409 photos_unavailable`; text-only listings work. |
| `SOCIAL_MARKET_PAUSED` | Worker var | `"false"` | Kill switch: `"true"` = browsing still works, every create / edit / renew answers `503 market_paused`. Mark sold, remove and delete always work (a seller can always take a listing down). |
| `SOCIAL_MARKET_MAX_ACTIVE` | Worker var | `"10"` | Cap on a seller's live + in-review listings. |
| `PAID_CONFIG.SOCIAL_MARKET` | web client | `false` | `false`: no Marketplace link, no lake-page strip, no `/market` request from any page. |
| (iOS) | app | n/a | Proposal only (section 11). |

**Messaging gate.** "Message seller" uses the 1:1 chat (section 5), so it also needs `SOCIAL_CHAT = "on"`,
which stays off under the **CHAT RELEASE GATE** (Tim, Dec 13 2026: neither chat flag goes on until BOTH the
web and iOS chat clients work against docs/chat-api.md). Until then a listing shows "Messaging opens soon"
instead of the button, and nothing else is offered: **no email, phone or off-site contact** is ever shown.
That means the marketplace is only useful once chat ships; it can be switched on with chat or after it.

Flags off = byte-for-byte today's behaviour (tested: section 10).

## 2. Who may do what

| Action | Who |
|---|---|
| Browse, search, view a listing | Signed-in member with an active trial, web pass or App Store subscription (same token + device checks as chat: `chatPrincipal`, web `v1.` tokens and app `as1.` sessions). Not banned. |
| List, edit, renew | Paid web pass or App Store member (trial too while `SOCIAL_MARKET_TRIAL="true"`), not banned, **accepted the marketplace rules and confirmed 18+** once (`POST /market/terms`), has a **screen name** passing the existing filters (`worker/src/profile.js`: no links/emails/phones, family friendly, reserved names refused) and therefore a **handle** (`Tim#4821`, claimed automatically from the screen name; the same handle chat uses). |
| Message seller | Whatever chat requires (docs/chat-api.md 2.1: member, 13+, handle) + the listing is live. |
| Report a listing | Any member who can view it. |
| Block a seller | Any member who can view the listing. It is **the same block list as chat**: one block hides that member's listings from you, stops chat both ways and hides your listings from them. |

**18+ for selling** is a default chosen here (meeting strangers and handling money); chat itself is 13+.
Buyers under 18 can browse but chat (13+) is how they'd contact a seller: see open decisions.

Bans: the chat ban list (`chat_bans`) is the one ban list. A banned member can't browse or list, and their
listings disappear from search at once.

## 3. Listings

### 3.1 Fields
| Field | Rule |
|---|---|
| `title` | 4-80 characters. Cleaned like screen names (NFKC, control chars removed, whitespace collapsed). No links, emails or phone numbers; family friendly; prohibited-item check. |
| `category` | `rods_reels`, `tackle`, `electronics`, `boats_motors_trailers`, `kayaks_paddle`, `apparel`, `other` |
| `condition` | `new`, `like_new`, `good`, `fair`, `for_parts` |
| `price` | Whole US dollars, 0-250000. `0` = **Free**. No "best offer" field (say it in the description). |
| `area` | City or area, free text 2-40 characters (e.g. "North Phoenix", "Payson"). **Never** a street address: anything that looks like a house number + street, a link, email or phone is refused. |
| `region` | One of `central` (Phoenix area and Salt/Verde lakes), `colorado_river`, `rim` (Mogollon Rim and White Mountains), `north` (Flagstaff, Prescott), `south` (Tucson and southeast), `west`. Required. |
| `lake` | Optional lake key (the 15 bite-score lakes, `PLAN_LAKES`). When set, `region` must match it (the server fills `region` in from the lake when omitted). Used by "Gear for sale near here" on the lake page. |
| `description` | 0-2000 characters, plain text, line breaks kept (same cleaning as chat messages). No links/emails/phone numbers, family friendly, prohibited-item check. |
| `photos` | Up to **6** photo ids from the photo provider (section 6). Stubbed until C3 lands. |

Everything member-written is shown with `textContent` only, never as HTML, and links are never made clickable.

### 3.2 Lifecycle and expiry
```
create ──► active ──(30 days)──► expired ──(renew, once)──► active
   │          │  ╲──mark sold──► sold
   │          │   ╲─remove────► removed   (seller hid it; can't come back, list again instead)
   │          └──moderator────► taken_down
   └─(moderation unclear / 3 reports)─► pending (in review) ──moderator──► active | taken_down
delete (seller, any state) = hard delete now
```
- **Auto-expire after 30 days.** `expires_at = listed_at + 30 days`.
- **Renew once**: allowed in the last 7 days before expiry or within the retention window after it; sets
  `listed_at = now` (back to the top of "Newest") and `expires_at = now + 30 days`. After one renewal the
  seller lists it again as a new listing (that counts against the create limits).
- **Lazy expiry on read** (works with no cron at all): every search/browse query only returns rows with
  `status = 'active' AND expires_at > now`; reading a listing (detail, my listings) flips any overdue
  `active` row to `expired` in the same request.
- **Sweep** (`marketSweep(env, now)`, injectable `now`): flips overdue rows to `expired`, hard-deletes
  ended listings (`expired`, `sold`, `removed`) **30 days** after they ended and `taken_down` ones after
  **90 days** (kept longer as evidence for reports), drops report snapshots after 90 days and old rate-limit
  rows. It runs from the **existing** hourly cron (`17 * * * *`) only while `SOCIAL_MARKET = "on"`; no new
  trigger is created. Proposed (commented out in `wrangler.toml`): a dedicated daily trigger if the hourly
  one is ever removed.
- `sold` listings stay viewable by link (marked **Sold**) until deleted, so buyers who saved the link see it
  is gone; they leave search immediately.

### 3.3 Prohibited items (refused at create/edit, and grounds for take-down)
- Firearms, gun parts, ammunition, explosives, fireworks.
- Alcohol, tobacco/vape, drugs, cannabis/CBD, prescription medicine.
- Live animals, including **live bait fish and other live bait** (Arizona restricts transporting live
  baitfish and crayfish between waters; dead/frozen bait and artificial lures are fine).
- Stolen goods; anything without a title or registration where one is required (boats, motors, trailers
  must be sold with the paperwork Arizona requires: the doc tells sellers, the server can't check it).
- **Recalled safety gear** (life jackets, kill switches, fire extinguishers, child seats under recall).
- Fishing licenses, tags, permits, tournament entries; services; real estate; "wanted" ads; giveaways
  that collect personal information.
- **Scams**: shipping offers, escrow, wire/Western Union/MoneyGram, gift cards, crypto, "my agent will
  pick up", overpayment. Local pickup and in-person payment only.

How it is checked (`worker/src/market/rules.js`):
1. **Refuse** (`422 prohibited_item`, with the rule in plain words): clear words and phrases for firearms,
   ammunition, alcohol, drugs, live bait/animals, shipping/escrow/wire/gift-card/crypto payment.
2. **In review** (`pending`, only the seller sees it, "In review" badge): softer scam signals (e.g.
   "Zelle only", "deposit to hold", "cashier's check") and the OpenAI hook's unclear results.
3. **Contact info refused**: links, emails and phone numbers in the title, description or area (all
   contact goes through "Message seller"; this is the main anti-scam rule).
4. **Profanity**: the existing screen-name filter on title, description and area.
5. **OpenAI moderation** (flag `SOCIAL_MARKET_MODERATION`): clear violations refused, unclear -> in review.
6. **Reports**: 3 different members reporting a live listing put it **in review** automatically.

Word lists are deliberately short and fishing-aware ("speargun", "Shad Rap", "crankbait", "magnum" and
"shotgun rig" style gear words are fine; whole words only).

### 3.4 Limits and caps (per account, counted in D1)
| What | Limit |
|---|---|
| Live + in-review listings | `SOCIAL_MARKET_MAX_ACTIVE` (10) |
| New listings | 5 per hour, 15 per day |
| Edits + renewals + status changes | 30 per hour |
| Reports | 20 per day |
| Blocks / unblocks by handle | the chat lookup limit (60 per hour) |
| Message seller | the chat new-thread limit (10/hour, 30/day) and message limits |

Same pattern as chat: cheap check first, re-check after the write, undo the write when over (no burst can
squeeze past the cap). Over a limit: `429 rate_limited` with `retry_after`.

## 4. Worker API (`/market/*`, `worker/src/market/`)
All JSON, `Cache-Control: no-store`, CORS like the rest. Auth: `Authorization: Bearer <web or app token>` +
`X-B4U-Device`. Only GET and POST (the existing CORS policy).

| Method + path | Body / query | Answer |
|---|---|---|
| `GET /market/meta` | | categories, conditions, regions, lakes (with region), limits, prohibited summary, `messaging` (true when chat is on) |
| `GET /market/me` | | `{"handle","screen_name","terms_accepted","can_sell","sell_block","active":n,"max_active":10,"messaging":bool}` |
| `POST /market/terms` | `{"accept":true,"adult":true}` | records acceptance + 18+ once, claims the handle from the screen name (`409 screen_name_required` without one) |
| `GET /market/listings` | `category, region, lake, min, max, free=1, q, sort=new\|price_asc\|price_desc, cursor, limit (≤50, default 24)` | `{"listings":[Card…],"next_cursor":…\|null}` live listings only; never your blocked/blocking members' or banned sellers' |
| `GET /market/listings/:id` | | `{"listing":Listing}`; 404 when not visible to you |
| `POST /market/listings` | Listing fields | `200 {"listing"}` (`status` active or pending) |
| `POST /market/listings/:id` | any fields to change | edit (seller only; active/pending/expired); re-runs every check; may move to pending |
| `POST /market/listings/:id/renew` | | renew once |
| `POST /market/listings/:id/sold` | | mark sold |
| `POST /market/listings/:id/remove` | | hide (removed) |
| `POST /market/listings/:id/delete` | | hard delete now |
| `POST /market/listings/:id/report` | `{"reason":"prohibited"\|"scam"\|"wrong_info"\|"offensive"\|"other","note"?,"block"?:true}` | `{"ok":true,"report_id"}` |
| `GET /market/mine` | | `{"listings":[Listing…]}` all of yours, any status |
| `GET /market/cards` | `ids=ml_a,ml_b` (≤50) | short cards for chat inbox labels (only listings you may see) |
| `POST /market/blocks` | `{"listing_id"}` | blocks the seller (chat block list) |
| `POST /market/blocks/remove` | `{"handle"}` | unblock (same as chat) |
| `GET /market/blocks` | | same as `GET /chat/blocks` |
| `/market/admin/*` | Bearer `CHAT_ADMIN_TOKEN` (404 without it) | `GET reports?status=open\|closed`, `GET pending` (listings in review), `POST takedown {listing_id, reason}`, `POST restore {listing_id}`, `POST close-report {report_id}` |

`Card` = `{id, title, price, category, condition, area, region, lake, photo (first, or null), listed_at, status}`.
`Listing` = Card + `{description, photos[], seller:{handle, display_name, active_listings}, mine, expires_at,
renewals, can_renew, can_message}` (+ `mod_reason` for the seller of a taken-down / in-review listing).
The seller's account id, email and exact location are never returned.

Errors: same shape and codes as chat (`not_found`, `signin`, `device_removed`, `pass_required`, `paid_only`,
`banned`, `screen_name_required`, `terms_required`, `rate_limited`, `market_paused`, `market_unavailable`
(flag on, no D1), plus `bad_field` (with `field` + message), `prohibited_item`, `contact_info`,
`listing_rejected`, `too_many_listings`, `photos_unavailable`, `cannot_renew`).

## 5. Buyer-seller messages reuse the 1:1 chat (no fork)

The chat thread model already has an optional `listing_id` (docs/chat-api.md section 4; D1
`chat_threads.listing_key`, `UNIQUE (a_id, b_id, listing_key)`): the same two members have one plain thread
plus one thread per listing. **"Message seller"** = the normal chat call

```
POST /chat/threads {"handle":"<seller handle>","listing_id":"ml_…"}
```

**Chat change (shared code, minimal, backward compatible):** `openThread` in `worker/src/chat/service.js`
used to refuse any `listing_id`. It now asks a **listing resolver** registered by the market module
(`registerListingResolver(fn)`, the same plug-in pattern as `registerAppSessionVerifier`):
- no resolver registered, or `SOCIAL_MARKET` off -> the old answer exactly (`400 bad_request`, "Listing
  threads are not available yet");
- the resolver says the listing must exist, be live, not be yours, and the handle must be its seller; an
  **existing** listing thread always reopens (to read it) even after the listing sold or expired;
- the thread row gets `listing_key = <listing id>`; everything else is unchanged chat: blocks, reports,
  bans, who-can-message, rate limits, moderation, sockets, deletion. The thread JSON already carries
  `listing_id`, and `GET /market/cards?ids=` gives the inbox a title for it.
- Plain threads (`listing_id` absent or null) take exactly the same path as before (tests prove it).

The web chat panel gets one small hook: a `b4u-chat:open-thread` DOM event (the market page fires it with
the thread it opened) and a "Listing: <title>" line on listing threads. iOS: proposal in section 11.

## 6. Photos: interface only (joins C3 later)

Catch photos (C3) are being built in parallel on `web/social-media`; the market **does not import its code**.
It defines a small provider interface (`worker/src/market/photos.js`) that C3's upload/moderation pipeline
can implement later with a one-line `registerListingPhotoProvider(provider)`:

```js
provider = {
  // Called at create/edit for each photo id the client sent (ids come from the C3 upload flow).
  // Must confirm the photo exists, belongs to accountId and passed moderation.
  async claim(env, { accountId, photoId, listingId }) -> { ok: true } | { error: 'not_found'|'not_yours'|'pending'|'rejected' },
  // Signed / public URLs for display (thumb + full); unknown ids are dropped.
  async urls(env, photoIds) -> Map(photoId -> { thumb, full, w, h }),
  // Listing deleted / photo removed from it: free the photos (C3 decides delete vs. keep).
  async release(env, { accountId, photoIds }) -> void,
}
```
- `SOCIAL_MARKET_PHOTOS` off or no provider registered: any `photos` value other than `[]` answers
  `409 photos_unavailable`; listings ship text-only and the UI shows a category icon instead.
- Tests use an in-memory fake provider (claim/urls/release recorded), so create/edit/delete with photos and
  account deletion releasing photos are covered now.
- Photo ids are stored on the listing as a JSON array (max 6). Photo moderation (OpenAI image moderation,
  private-by-default storage, EXIF/GPS stripping) is C3's job; the market only accepts ids C3 has approved.

## 7. Data model (D1, the same `CHAT_DB` database)
Migration `worker/migrations/0400_market_listings.sql` (feature prefix, so it never collides with the
other parallel phases). Handles, blocks and bans are the chat tables (one identity, one block list).

- `market_listings` (`id` `ml_<random>`, `seller_id`, `title`, `category`, `condition`, `price`, `area`,
  `region`, `lake`, `description`, `photos` JSON, `search` (lower-case title + description for text search),
  `status`, `mod_note`, `renewals`, `created_at`, `listed_at`, `updated_at`, `expires_at`, `ended_at`)
  with indexes for browse (`status, expires_at, listed_at`), filters (`category`, `region`, `lake`, `price`)
  and the seller (`seller_id, status`).
- `market_terms` (`account_id`, `accepted_at`, `adult`): rules accepted + 18+.
- `market_reports` (`id` `mr_…`, `reporter_id`, `listing_id`, `seller_id`, `reason`, `note`, `snapshot` JSON
  of the listing text at report time, `status`, `created_at`); unique per reporter + listing.
- `market_rl` (`account_id`, `kind`, `at`): rate-limit events for kinds without their own table.

Text search is by words: the query and the `search` column are both reduced to lower-case letters and digits
(accents folded, punctuation = space), up to 5 terms of 2+ characters, each a `LIKE '%term%'` (escaped anyway).
So `%` and `_` can never act as wildcards. Fine for thousands of listings; D1 FTS5 is the upgrade path.

**Account deletion** (`POST /account/delete`): every listing of the account is hard-deleted (photos released
to the provider), its terms row and rate-limit rows go, its reports **filed by** it are deleted, and reports
**about** its listings keep only the snapshot until the 90-day sweep (same policy as chat reports). Runs
whenever `CHAT_DB` is bound, **even with `SOCIAL_MARKET` off**, and never fails a deletion when the market
tables don't exist yet. Listing chat threads are handled by the chat purge (tombstoned, "Former member").

## 8. Web UI (paid pages; flag `PAID_CONFIG.SOCIAL_MARKET`)
- `paid/market.html` (`noindex`) + `paid/js/market.js` (DOM) + `paid/js/market-core.js` (no DOM, tested):
  browse with filters (category chips, region, lake, price range, Free, search box), listing cards, detail
  view, create/edit form, "My listings" (renew, mark sold, remove, delete), report + block, safety tips.
- Reachable from the pass page (a "Marketplace" button on the status card, inserted only while the flag is
  on, via `paid/js/market-boot.js`) and from the **lake page**: a quiet "Gear for sale near here" strip with
  up to 3 cards and "See all", for signed-in members only. The repo lake pages carry no hook: like the
  angler-counts line, `scripts/market_hook.py` adds the script tag to the published copy only when
  `PAID_CONFIG.SOCIAL_MARKET` is true.
- Safety tips (on detail, create form and Message seller): meet in a public place in daylight (many police
  stations have safe-exchange spots), bring a friend, inspect and test before paying, check the HIN/serial
  and title for boats, motors and trailers, never pay in advance or by wire/gift card/crypto, never ship.
- Accessibility: real buttons and labels, focus moves to the opened view's heading, Escape closes dialogs,
  44 px targets, `aria-live` status line, prices read as "Free" or "$120".

## 9. Cost and launch checklist (Tim to approve; nothing created)
- Uses the chat D1 database (`CHAT_DB`), no new binding. D1 free tier: 5 M rows read / 100 k rows written
  per day. A listing is ~3 writes; a browse page reads ~24-200 rows. 1 000 active listings and 2 000
  searches a day is well under 1 M reads/day: **$0**. Workers Paid ($5/month) already recommended for chat.
- No R2 until photos (C3's bucket and costs). No queues, no new cron trigger, no Durable Objects of its own.
- OpenAI moderation endpoint is free; it needs `OPENAI_API_KEY` (same secret as chat).
- **Launch checklist:** (1) chat live on web + iOS (release gate) or accept "Messaging opens soon";
  (2) `wrangler d1 migrations apply CHAT_DB --remote` (applies 0400 with the chat migrations; Tim only);
  (3) terms + privacy updates (marketplace section: not a party to sales, prohibited items, retention);
  (4) `SOCIAL_MARKET = "on"` + `PAID_CONFIG.SOCIAL_MARKET = true` in one deploy; (5) moderation flag on with
  the key; (6) watch `/market/admin/reports` daily for the first weeks.
- **Expected total: $0-5/month** at 10 k members (shared with chat's Workers Paid plan).

## 10. Tests
`worker/test/market.test.js` (vitest, D1 on node:sqlite with the real migrations): flag off = 404 with no
D1 touched; who may browse/sell; every field rule; prohibited items, contact info, profanity, scam signals;
moderation off/on/hold/reject/failed (fake fetch); lifecycle (create, edit, renew once, sold, remove,
delete); lazy expiry and the sweep (injectable clock); retention hard-delete; filters, text search, sorts
and paging; caps and rate limits (incl. parallel bursts); report + auto-review at 3; block both ways;
bans; chat linkage (listing threads open/reuse, seller only, own listing refused, plain threads unchanged,
chat off, listing gone); account deletion (with market off too); photo provider fake. Web:
`paid/test/market.test.mjs` (node --test + jsdom): flag off = nothing loads; core helpers; UI flows.

## 11. iOS (proposal only, nothing in the app repo)
A "Marketplace" row in the More card behind `SocialFlags.market` (off), SwiftUI browse/detail/create against
this API; "Message seller" opens the existing chat client on the listing thread. Ships after chat.

## 12. Open decisions for Tim
1. Sellers 18+ (self-attested) while chat is 13+: OK? Or 18+ for the whole marketplace?
2. Trials list? Default no (paid members only; trials can browse).
3. Max 10 live listings, 30 days, renew once, 30-day retention after ending: OK?
4. Public browsing (signed-out visitors and search engines see listings)? Default no: members only, which
   keeps scrapers and scammers out and keeps sellers' areas private.
5. Lake-page strip shown to signed-in members only (default) or a "Sign in to see N listings near here"
   teaser for everyone?
6. Should moderation be on at launch (needs `OPENAI_API_KEY`)? Recommended yes.
7. Auto-review after 3 reports: OK?
8. Launch the marketplace before chat with "Messaging opens soon"? Recommended no: launch with chat.

## 13. Build status (Dec 13 2026, branch `web/social-market`, not merged, not deployed)

| Commit | What |
|---|---|
| 73a4ffd | this design |
| 89b78a5 | Worker: `/market/*`, migration 0400, rules, lifecycle, lazy expiry + sweep, search, caps, reports, blocks, admin, moderation hook, photo interface, account deletion; chat listing threads |
| 69ec590, 6943499 | Web: `paid/market.html` + `market.js` / `market-core.js` / `market.css`, pass-page button (`market-boot.js`), lake strip (`market-lake.js` + `scripts/market_hook.py`), chat hand-off |

**Independent review (5 findings, all fixed with tests, each test fails on the old code):** (1) a listing
that expired while in review could be renewed straight to live: it now comes back in review, and an edit of an
expired listing keeps a review result for the renewal; (2) "Mark sold" on a held listing made it public: sold
is now only allowed from live (or expired with no review note) and sold rows with a review note stay hidden;
(3) an edit or sold/remove racing a takedown or 3rd report could undo it: the write now requires the status it
read; (4) rate-limited creates/edits still made the moderation call: the limit is checked first, and claimed
photos are released when refused; (5) parallel renewals could pass the live cap: re-checked after the write
and rolled back.

**Shared files touched (merge with C1/C2/C3 later; every change is a small hook):**
- `worker/src/chat/service.js` (**shared chat code**): `openThread` accepts `listing_id` only through
  `registerListingResolver()`; with no resolver or `SOCIAL_MARKET` off the answer is the old
  `400 bad_request` byte for byte; plain threads take the same SQL with `listing_key = ''` as a bound value.
  Tested both ways (worker/test/market.test.js "chat keeps refusing listing threads…", "Message seller…").
- `paid/js/chat.js` (**shared chat UI**): one `b4u-chat:open-thread` listener + a "Listing: <title>" part in the
  thread header sub-line (text only). Test in paid/test/chat.test.mjs.
- `worker/src/index.js`: one import, one route line, two deletion calls, one cron line.
- `worker/wrangler.toml`: the commented marketplace block of vars (all off). `paid/js/paid-config.js`: `SOCIAL_MARKET: false`.
- `paid/pass.html`: one `<script type="module" src="./js/market-boot.js">` (does nothing while the flag is off).
- `scripts/build_site.sh`: one `market_hook.py` line (changes nothing while the flag is off).
- `docs/chat-api.md`: the `listing_id` paragraph in section 4.

**Tests at the end of the phase:** worker vitest 256 passed (47 marketplace); paid node --test 171 pass / 0 fail
(21 marketplace + 1 chat hand-off); python 45 OK (5 market hook). Flags-off proofs: every `/market/*` is a 404
with the database never touched; the cron skips; chat refuses listing ids exactly as before; pass page, lake
pages and index unchanged with the flag off (no DOM change, no request; lake pages byte-identical because the
script tag is only added to `_site` when the flag is on).

**Not built (on purpose):** real photo storage (C3 provides it later through section 6), iOS (section 11),
email/push notifications for marketplace messages (chat's job), public browsing.

## 14. Terms and privacy text (draft for Tim; not published)
Terms, new "Marketplace" section:
> The b4u.fish marketplace lets members list fishing gear, boats and related items for local pickup. Listings
> are free. b4u.fish is not a party to any sale: we do not take payments, ship, hold money, inspect items or
> verify sellers, and we are not responsible for any item, payment or meeting. Buyers and sellers deal with each
> other directly and at their own risk. You must be 18 or older to list. Prohibited: firearms and ammunition,
> alcohol, tobacco and drugs, live animals including live bait, stolen goods, recalled safety gear, licenses and
> permits, services, and any shipping, escrow, wire, gift-card or crypto deal. We may remove any listing and end
> marketplace access. Listings expire after 30 days and are deleted 30 days after they end (90 days for listings we
> take down).

Privacy, addition: "If you use the marketplace we store your listings (title, description, price, category,
condition, city or area, region or lake, photos once available), when you accepted the marketplace rules and
confirmed you are 18+, and reports you file or that are filed about your listings. Other members see your
screen name and handle with your listings, never your email or exact location. Deleting your account deletes
your listings at once."
