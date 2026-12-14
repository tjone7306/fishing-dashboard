# Cross-platform pass: one B4UFish subscription for the website AND the app

Status: **built on branch `web/cross-pass`, flag OFF, not deployed.** Phase X1 (web/Worker). Phase X2 (iOS,
`ios/cross-pass`) codes against the API contract in section 3; this file is the source of truth for it.

Tim, Dec 13 2026 9:10 PM Arizona: "I want to be able to use both." One subscription, bought on the web
(Stripe, $1.99/yr) or in the app (App Store `com.tim.lakeglance.yearly`, $1.99/yr, 1-week trial), unlocks
BOTH the b4u.fish pass features and the app's paid features for the same signed-in account.
Tim, 9:11 PM: the iOS app counts as ONE of the account's 2 devices, the same list as web browsers.

## 1. Flags

| Where | Name | Default | Effect when on |
|---|---|---|---|
| `worker/wrangler.toml` `[vars]` | `CROSS_PLATFORM_PASS` | `"off"` | entitlement merge, device list/remove routes, refund handling on link |
| `paid/js/paid-config.js` | `CROSS_PLATFORM_PASS` | `false` | pass page shows the device list (with app installs) and "via App Store" |
| iOS `SocialFlags` | `crossPlatformPass` | `false` | X2: app reads `/app/entitlement`, shows web devices |
| `worker/wrangler.toml` `[vars]` | `APP_STORE_NOTIFICATIONS` | `"off"` | Server Notifications v2 stub (section 8); needs `CROSS_PLATFORM_PASS` too |

**Flag off = byte-for-byte today's behaviour** (tests in `worker/test/cross.test.js` "flag off" and
`paid/test/cross-pass.test.mjs`): the new routes answer exactly what an unknown route answers today, the
web pass ignores `app_paid_until`, link-transaction keeps today's grace and error answers, the pass page
and terms page render unchanged.

The app half also needs `SOCIAL_APP_ACCOUNTS = "on"` (app sessions only exist then). With
`CROSS_PLATFORM_PASS` on and `SOCIAL_APP_ACCOUNTS` off, the web half still works (an account can only have
`app_paid_until` from an earlier app link) and every `/app/*` path stays 404.

## 2. Entitlement rule (flag on)

- **Web pass active** (`entitlement()` in `store.js`): Stripe `paid_until` (includes the 7-day grace) or the
  web trial, and the account not `revoked` (Stripe refund/dispute).
- **App active**: `acct.app_store` linked, not revoked, and `app_store.expires` (the VERIFIED StoreKit
  `expiresDate`) is in the future. With the flag on there is **no grace on the app side**: the app
  subscription ends on Apple's expiry date (`app_paid_until` is set to exactly `expires`; older records with
  the flag-off grace are clamped to `app_store.expires` when read).
- **Combined** (`passEntitlement` in `worker/src/cross/pass.js`): paid when either source is paid;
  `paid_until = max(web paid_until, app expires)`; `source = "web" | "app" | "both" | "none"`.
  A web trial stays a trial (`state: "trial"`) and does **not** unlock the app (see Needs Tim).
- A Stripe refund/dispute (`revoked`) cancels only the web purchase; a live App Store subscription still
  counts (it is a separate payment).
- The web token's `st` is `paid` while either source is active, so 3D, bite scores, best times, plans and
  every gated web feature work for App Store subscribers. Chat already counted `app_paid_until`
  (`chat/auth.js memberBlock`), unchanged.
- **Checkout** (web buy button) while an App Store subscription is active: `409 {error:"already_paid",
  source:"app"}`, so nobody pays twice. (Today: 409 only for an active Stripe subscription.)
- Trial reminder emails are not sent to an account whose App Store subscription is active.

## 3. API contract (for X2, the iOS app)

All app routes: `Authorization: Bearer <app session token "as1.…">`, header `X-B4U-Device: <app's random id>`.
Errors as today: `401 {error:"signin"}` (no/bad/expired session) and `401 {error:"device_removed"}` (this
install was signed out by the device limit or removed from another device: sign out locally and say why).
Flag off (or `SOCIAL_APP_ACCOUNTS` off): `404 {error:"not_found"}` for a signed-in request; the app must treat
404 as "feature off" and keep today's StoreKit-only behaviour.

### 3.1 `GET /app/entitlement`

```json
{
  "active": true,
  "paid_until": 1797206400000,
  "source": "web",
  "web": { "active": true, "state": "paid", "until": 1797206400000, "cancel_at_period_end": false },
  "app": { "active": false, "until": null, "linked": false, "revoked": false, "environment": null },
  "trial": { "active": false, "until": null },
  "devices": { "max": 2, "used": 2 },
  "checked_at": 1765641600000
}
```

- `active`: the app should unlock its paid features (either source paid). Times are ms since epoch, `null`
  when none.
- `source`: `"web"` (Stripe only), `"app"` (App Store only), `"both"`, `"none"`.
- `web.state`: `"paid" | "trial" | "free"`. `trial` = the web 7-day trial; NOT counted in `active`.
- `app.linked`: an App Store subscription is linked to this account (even if expired/revoked).
  `app.revoked`: Apple refunded/revoked it (the app should stop offering "Restore" as a fix and point to
  "Buy").
- Cache: the app may cache the answer until `min(paid_until, now + 24 h)` and should re-ask on launch and
  on foreground; offline, it keeps the last answer until `paid_until`.

### 3.2 `GET /app/devices`

```json
{
  "max": 2,
  "devices": [
    { "handle": "k3J9…", "kind": "app", "label": "iPhone app", "last_sign_in": 1765641600000, "this_device": true },
    { "handle": "Qp0x…", "kind": "web", "label": "Web browser", "last_sign_in": 1765555200000, "this_device": false }
  ]
}
```

- Each device also carries `id`, `last_seen` and `current`: exact aliases of `handle`, `last_sign_in` and
  `this_device` (X2's iOS client, commit 098c9da, decodes those names; both sets are kept, tested).
  `kind` is `"app"` or `"web"` (X2 documents `"ios"`; it only displays `label`, so either works).
- Newest sign-in first, at most `max` (2). `handle` is an opaque 22-char id (HMAC of the device id; the
  raw device id is never shown to another device). `kind` is `"app"` when an app session lives on that
  device, else `"web"`. Labels: `"iPhone app"`, `"Web browser"`.

### 3.3 `POST /app/devices/remove` `{ "handle": "<handle>" }` (or `{ "device_id": "<id>" }`, alias)

- `200 { "ok": true, "max": 2, "devices": [ … ] }`: the device is off the list; its web token gets
  `401 device_removed` on its next request, its app session gets `401 device_removed`.
- `400 {error:"this_device"}`: use `POST /app/auth/signout` to sign this install out.
- `404 {error:"unknown_device"}`: already gone (e.g. bumped meanwhile); refresh the list.
- `400 {error:"bad_handle"}`: missing/malformed handle.

### 3.4 `POST /app/link-transaction` (existing, refund handling added when the flag is on)

Body `{ "signed_transaction": "<StoreKit 2 JWS>" }` (re-send it on every launch / `Transaction.updates`).
Flag-on answers:

- `200 {ok, app_account_token, original_transaction_id, expires_at, account, entitlement}`:
  `entitlement` is the 3.1 object. `expires_at` is Apple's verified `expiresDate` (no grace).
- `402 {error:"subscription_revoked", entitlement}`: Apple refunded/revoked it (`revocationDate` set). If
  this subscription was linked to this account, the App Store membership is cleared at once.
- `402 {error:"subscription_expired", entitlement}`: verified but past `expiresDate`. The record keeps the
  link (so a later renewal relinks) and the membership ends on the expiry date.
- `409 {error:"linked_to_other_account"}`: this `originalTransactionId` already belongs to another
  live b4u.fish account (unchanged).
- Other `400` errors unchanged (`bad_transaction`, `bad_signature`, `wrong_app`, `wrong_product`,
  `sandbox_not_allowed`).

### 3.5 Web routes (pass page, web token)

- `GET /devices` -> same body as 3.2 (`this_device` = this browser) plus `source` (as in 3.1) for the
  status line ("active through your App Store subscription").
- `POST /devices/remove {handle}` -> same answers as 3.3 (`this_device` -> use "Sign out").
- `POST /pass/refresh`, `/auth/confirm`, `/claim`: add `"source": "web"|"app"|"both"|"none"` to the
  answer when the flag is on (nothing added when off).

## 4. Device limit (Tim's decision)

Shared list `acct.devices` (`worker/src/devices.js`, newest 2 sign-ins). Already true since A2: an app
sign-in (`/app/auth/apple`, `/app/auth/email/verify`) registers the install's `X-B4U-Device` on the same
list; a third sign-in anywhere (web or app) drops the oldest, and the dropped device's web token and app
session both get `401 device_removed` (app sessions become tombstones, `app/session.js`). New with the flag:
the list can be **seen and edited** from both sides (3.2, 3.3, 3.5). Removing a device:
drops it from `acct.devices`, then `pruneAppSessions` ends any app session on it (tombstone => the app
sees `device_removed`, not just `signin`). The "Not you? Sign out other devices" email link already
covers app installs. No data-model change: `kind` is derived from `acct.app_sessions`.

## 5. Refunds and revocations (flag on)

- Every `/app/link-transaction` re-verifies the JWS fully offline (Apple Root CA G3 chain, ES256) as today.
- `revocationDate` set (refund, Family Sharing removal, `revocationReason` 0/1): if the
  `originalTransactionId` is linked to this account, `app_paid_until` is cleared, `app_store.revoked =
  {at, reason, transaction_id}` is saved, and that transaction id is remembered
  (`app_store.revoked_tx`, last 10) so an older copy of the same JWS signed before the refund can never
  restore it. A NEW renewal transaction (new transactionId, later expiry, not revoked) relinks normally.
- `expiresDate` past: `402 subscription_expired`; nothing extends it. `app_paid_until` is never later than
  the verified `expiresDate` (no grace).
- Idempotent per `originalTransactionId`: re-sending the same JWS gives the same record and answer; an older
  transaction of the same subscription never shortens a newer verified expiry.
- One `originalTransactionId` can't be linked to two accounts: `ast:<orig>` -> account id; a second live
  account gets `409 linked_to_other_account`. It can move only after the owner account is deleted
  (deletion frees `ast:`). Also checked by `appAccountToken` (unchanged).
- App Store Server Notifications v2: see section 8 (documented stub, flag-off, not wired to Apple).

## 6. Data model

No new KV keys. Record fields used: `devices` (existing), `app_sessions` (existing), `app_paid_until`
(existing; flag on: = `app_store.expires`, no grace), `app_store` (existing) + new optional
`app_store.revoked {at, reason, transaction_id}` and `app_store.revoked_tx [transaction ids]`, written only
with the flag on.

## 7. Decisions (defaults chosen by X1)

- Web trial does not unlock the app; an App Store intro-offer trial (a real verified transaction) does
  unlock the web pass while active.
- No App Store grace: the app side ends on Apple's `expiresDate` (Apple's own billing grace period, if Tim
  enables it in App Store Connect, extends `expiresDate` itself).
- Web checkout refused while an App Store subscription is active (no double billing).
- A Stripe refund/dispute does not cancel a separate App Store subscription.
- Device handles are HMACs, never raw device ids; removing the device you are on is refused (use sign out).

## 8. App Store Server Notifications v2 (STUB, flag off, untested against Apple)

`worker/src/cross/asn.js`, route `POST /app-store/notifications {signedPayload}`, live only when
`APP_STORE_NOTIFICATIONS="on"` AND `CROSS_PLATFORM_PASS="on"` (both default off; otherwise the same 404 as an
unknown route). Written to Apple's documented v2 format and tested with a fake certificate chain only.
- Verifies `signedPayload` with the same offline chain check as StoreKit transactions (`verifySignedJws`), then
  the inner `data.signedTransactionInfo` (`verifyTransaction`, lenient: bundle, product, environment checked).
- Finds the account by `ast:<originalTransactionId>`; nothing happens for a subscription not linked to an account.
- `REFUND`, `REVOKE` -> `applyLapse` (same as a refunded link). `REFUND_REVERSED` -> forget the revoked id and
  restore. `DID_RENEW`, `SUBSCRIBED`, `OFFER_REDEEMED`, `DID_CHANGE_RENEWAL_PREF` -> `applyRenewal` (new verified
  expiry, never shorter). Everything else (`EXPIRED`, `DID_FAIL_TO_RENEW`, `GRACE_PERIOD_EXPIRED`, `TEST`, ...)
  is acknowledged with no change: expiry already ends the membership on Apple's date.
- Idempotent per `notificationUUID` (KV `asn:<uuid>`, 30-day TTL). 200 when handled or ignored (Apple retries
  anything else), 400 for a bad signature or body.
- Not done: nothing registered with Apple; no App Store Server API calls (Get Transaction History etc.).

## 9. Launch checklist (Tim to approve)

1. Decide the Needs Tim items below.
2. Merge `web/cross-pass` and `ios/cross-pass` (CoS).
3. Deploy the Worker with `CROSS_PLATFORM_PASS="off"`, smoke, then flip to `"on"` together with
   `SOCIAL_APP_ACCOUNTS="on"` (needs the chat release gate / B4 sign-in screen) and `paid-config`
   `CROSS_PLATFORM_PASS: true`; ship the app build with `SocialFlags.crossPlatformPass = true`.
4. Publish the one-account terms/privacy/FAQ wording (`docs/drafts/cross-platform-terms-draft.md`) the same day.
5. App Store Server Notifications: set the Production (and Sandbox) URL
   `https://b4ufish-pass.b4ufish.workers.dev/app-store/notifications` (Version 2) in App Store Connect, App
   Information; test with Apple's "Request a Test Notification" (expect `ignored_type` for TEST) before
   `APP_STORE_NOTIFICATIONS="on"`.
6. Cost: no new Cloudflare resources (KV + existing D1); a few extra KV reads per device-list view.

## 10. Needs Tim

- Pricing parity: both are $1.99/yr today; keep them equal (Apple takes 15-30%).
- Should a web 7-day trial also unlock the app's paid features? (Default: no.)
- Approve web checkout being refused while an App Store subscription is active.
- Approve the one-account terms/privacy/FAQ wording before the flag goes on.
- App Store Server Notifications v2: the stub is built (section 8, flag off); approve testing it against Apple
  (set the URL in App Store Connect, send a test notification) before turning it on.
- Known edge left as is: "Planning to go" (`plans.js planBlock`) still refuses an account whose Stripe payment was
  refunded/disputed (`revoked`) even if an App Store subscription is active; chat and 3D follow the rule above.
- For X2 / CoS at merge: the iOS client reads `paid_until` as "already includes the Worker's billing grace". True
  for the web side (Stripe +7 days); with this flag on the App Store side has NO grace (ends on Apple's
  `expiresDate`), so the app's own 7-day offline grace is the only extra. Fine as built; just don't add more.

## 11. Status (X1, Dec 13 2026)

Branch `web/cross-pass`, all flags off. Tests: `worker/test/cross.test.js` (36: flag-off parity for 4 flag
values, entitlement, mixed web+app device limit, removal both ways, refunds/expiry/idempotency/ownership, ASN
stub) and `paid/test/cross-pass.test.mjs` (14, fake DOM; jsdom isn't installed in this worktree). Suites at the
last commit: worker 233/233, paid 121 pass / 1 fail (bite-model data test, pre-existing on main), python 41/45
(4 stale-daily-data failures, pre-existing on main). `paid/pass.html`, `paid/terms.html`, `privacy/` unchanged.
