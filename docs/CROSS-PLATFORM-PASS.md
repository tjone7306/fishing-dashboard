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
| `worker/wrangler.toml` `[vars]` | `APP_APPLE_ID` | unset | optional: also check `data.appAppleId` in Server Notifications (section 8) |

`APP_STORE_NOTIFICATIONS` (the earlier stub's second switch) is gone: per DECISIONS 3 the Server Notifications
route `POST /app-store/notifications` is behind `CROSS_PLATFORM_PASS` alone. Apple sends nothing to it until Tim
sets the URL in App Store Connect.

**Flag off = byte-for-byte today's behaviour** (tests in `worker/test/cross.test.js` "flag off" and
`paid/test/cross-pass.test.mjs`): the new routes answer exactly what an unknown route answers today, the
web pass ignores `app_paid_until`, link-transaction keeps today's grace and error answers, the pass page
and terms page render unchanged.

The app half also needs `SOCIAL_APP_ACCOUNTS = "on"` (app sessions only exist then). With
`CROSS_PLATFORM_PASS` on and `SOCIAL_APP_ACCOUNTS` off, the web half still works (an account can only have
`app_paid_until` from an earlier app link) and every `/app/*` path stays 404.

Decisions Tim delegated to CoS, Dec 13 9:44 PM (`b4u-social-overnight/DECISIONS.md`), built in `e983bfc`:
1. An active **App Store 7-day trial** unlocks BOTH the app and the website for the same signed-in account. Still
   no web trial for the app.
2. **Web checkout refused** while the account has an active App Store subscription (trial included), message
   "You already have B4UFish through the App Store, so you're all set." The app shows "already active via web
   pass" instead of the IAP buy button when the web pass covers it (`purchase` in 3.1).
3. **App Store Server Notifications v2**: the real route (section 8), behind `CROSS_PLATFORM_PASS`.
4. One-account terms/privacy/FAQ stay drafts until Tim approves (`docs/drafts/cross-platform-terms-draft.md`).

## 2. Entitlement rule (flag on)

- **Web pass active** (`entitlement()` in `store.js`): Stripe `paid_until` (includes the 7-day grace) or the
  web trial, and the account not `revoked` (Stripe refund/dispute).
- **App active**: `acct.app_store` linked, not revoked, and `app_store.expires` (the VERIFIED StoreKit
  `expiresDate`) is in the future. With the flag on there is **no grace on the app side**: the app
  subscription ends on Apple's expiry date (`app_paid_until` is set to exactly `expires`; older records with
  the flag-off grace are clamped to `app_store.expires` when read). Only exception: Apple's own **billing grace
  period**, when a verified `DID_FAIL_TO_RENEW` / `GRACE_PERIOD` notification carries `gracePeriodExpiresDate`
  (only happens if Tim turns Billing Grace Period on in App Store Connect): access runs to that date.
- **App Store trial** (DECISIONS 1): a StoreKit transaction with `offerType` 1 (the 7-day introductory offer)
  is a real verified transaction whose `expiresDate` is the trial end; it unlocks the app AND the website until
  then (`app.trial: true` in 3.1). Converting to paid (`DID_RENEW`) clears the marker.
- **Combined** (`passEntitlement` in `worker/src/cross/pass.js`): paid when either source is paid;
  `paid_until = max(web paid_until, app expires)`; `source = "web" | "app" | "both" | "none"`.
  A web trial stays a trial (`state: "trial"`) and does **not** unlock the app (see Needs Tim).
- A Stripe refund/dispute (`revoked`) cancels only the web purchase; a live App Store subscription still
  counts (it is a separate payment).
- The web token's `st` is `paid` while either source is active, so 3D, bite scores, best times, plans and
  every gated web feature work for App Store subscribers. Chat already counted `app_paid_until`
  (`chat/auth.js memberBlock`), unchanged.
- **Checkout** (web buy button) while an App Store subscription is active, trial included (DECISIONS 2):
  `409 {error:"already_paid", source:"app", message:"You already have B4UFish through the App Store, so you're
  all set."}`; the pass page shows that sentence (`paid/js/cross-pass.js checkoutRefusal`). Nobody pays twice.
  (Today: 409 only for an active Stripe subscription; unchanged and checked first.) Once the App Store
  subscription ends or is refunded, checkout opens again.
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
  "app": { "active": false, "until": null, "linked": false, "revoked": false, "environment": null,
           "trial": false, "will_renew": null, "grace_until": null },
  "trial": { "active": false, "until": null },
  "purchase": { "iap_allowed": false, "iap_message": "Already active via your b4u.fish web pass.",
                "web_checkout_allowed": true, "web_checkout_message": null },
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
- `app.trial`: the active App Store period is the 7-day intro trial (it unlocks the website too).
  `app.will_renew`: last auto-renew status from Server Notifications (`null` = not known yet; `false` = the
  person turned auto-renew off, access continues to `until`). `app.grace_until`: Apple billing grace end while
  in grace, else `null`.
- `purchase` (DECISIONS 2), what each store may sell this account now:
  - `iap_allowed: false` exactly when the web pass is paid and there is no active App Store subscription. The
    app then shows `iap_message` ("Already active via your b4u.fish web pass.") **instead of the IAP buy
    button**, keeps **Restore Purchases**, and offers IAP normally to everyone else (Apple 3.1.3(b)); outside
    the US storefront still no web purchase links.
  - `web_checkout_allowed: false` while an App Store subscription or trial is active; `web_checkout_message` is
    the sentence the website shows. Informational for the app.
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
  Always trust the `entitlement` in the body, not the status: during Apple's billing grace period (section 8)
  or with an active web pass, a 402 for the lapsed transaction still comes with `entitlement.active: true`.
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
- App Store Server Notifications v2: section 8 (built behind the flag; not registered with Apple yet).

## 6. Data model

KV `asn:<notificationUUID>` (30-day TTL) for Server Notification idempotency; otherwise no new keys. Record fields used: `devices` (existing), `app_sessions` (existing), `app_paid_until`
(existing; flag on: = `app_store.expires`, no grace), `app_store` (existing) + new optional
`app_store.revoked {at, reason, transaction_id}`, `app_store.revoked_tx [transaction ids]`, `app_store.trial`
(intro offer), `app_store.auto_renew`, `app_store.grace_until`, `app_store.billing_retry`,
`app_store.expired {at, subtype}`, written only with the flag on.

## 7. Decisions (defaults chosen by X1)

- Web trial does not unlock the app; an App Store intro-offer trial (a real verified transaction) does
  unlock the web pass while active.
- No b4u.fish grace on the App Store side: it ends on Apple's `expiresDate`, or on Apple's
  `gracePeriodExpiresDate` when a verified notification reports billing grace.
- Web checkout refused while an App Store subscription or trial is active (DECISIONS 2).
- A Stripe refund/dispute does not cancel a separate App Store subscription.
- Device handles are HMACs, never raw device ids; removing the device you are on is refused (use sign out).

## 8. App Store Server Notifications v2 (built, flag off, tested with fixtures only)

Route: **`POST /app-store/notifications`** (`worker/src/cross/asn.js`, `ASN_PATH`), body `{signedPayload}`, live
only when `CROSS_PLATFORM_PASS="on"` (otherwise the same 404 as an unknown route). Written to Apple's documented
v2 format and tested with fixture payloads signed by a FAKE Apple-shaped chain (`worker/test/cross-helpers.js
notify()`); never tested against Apple. Nothing is registered with Apple (launch step 5).

Verification (fully offline, no call to Apple):
- `signedPayload`: compact JWS, `alg` ES256, `x5c` = [leaf, WWDR intermediate, root]; the root must be
  byte-for-byte **Apple Root CA - G3** (`app/apple-root.js`); intermediate signed by the root, leaf by the
  intermediate, intermediate is a CA, issuer/subject chain, every certificate valid at `signedDate`, Apple's
  marker extensions (leaf `1.2.840.113635.100.6.11.1`, intermediate `1.2.840.113635.100.6.2.1`), then the JWS
  signature (`storekit.js verifySignedJws`). Tests inject the fake root via `env.__appleRootsDer`.
- `data.bundleId` = `APP_BUNDLE_ID`; `data.appAppleId` = `APP_APPLE_ID` when set; `data.environment`
  Production (Sandbox only with `APP_STORE_ALLOW_SANDBOX="true"`). Mismatch = 200, ignored.
- Nested `data.signedTransactionInfo` and `data.signedRenewalInfo`: each verified the same way; the transaction
  also passes bundle / product / auto-renewable type checks; the renewal info must name the same
  `originalTransactionId`.

Account: found by `originalTransactionId` (KV `ast:<id>`, written by link-transaction). Not linked -> 200
`not_linked`, nothing stored or logged about it (the person links when they sign in to the app).

| Type | Effect on the linked account |
|---|---|
| `DID_RENEW`, `SUBSCRIBED`, `OFFER_REDEEMED`, `DID_CHANGE_RENEWAL_PREF`, `RENEWAL_EXTENDED` | new verified `expiresDate` (`applyRenewal`): never shorter; clears grace / billing retry / expired; an older period arriving late = `no_change`; an expired or revoked transaction never extends |
| `DID_CHANGE_RENEWAL_STATUS` | `app_store.auto_renew` from `autoRenewStatus` (`app.will_renew` in 3.1); access unchanged. Every type updates it, but only from renewal info signed no earlier than the last one used (`app_store.renewal_signed`), so a late retry can't flip it back |
| `DID_FAIL_TO_RENEW` | subtype `GRACE_PERIOD` with a verified `gracePeriodExpiresDate` later than the expiry: access runs to it (`app.grace_until`). Otherwise billing retry noted; access still ends on `expiresDate` |
| `GRACE_PERIOD_EXPIRED` | grace dropped; access back to `expiresDate` (past) |
| `EXPIRED` | current period over: `app_paid_until = min(expiresDate, now)`, `app_store.expired {at, subtype}`; a late EXPIRED for an older period after a resubscribe = `no_change` |
| `REFUND`, `REVOKE` | membership ends now (`applyLapse`, same as a refunded link): app and website both lose it; the transaction id is remembered so the pre-refund JWS can't restore it; a refund of an OLDER period doesn't cancel a current paid renewal |
| `REFUND_REVERSED` | the id is forgotten as revoked and the period restored |
| anything else (`TEST`, `PRICE_INCREASE`, `CONSUMPTION_REQUEST`, `RENEWAL_EXTENSION` (Apple's mass-extension summary; each account's own `RENEWAL_EXTENDED` follows), ...) | 200 `ignored_type` |

Idempotent per `notificationUUID` (KV `asn:<uuid>`, 30-day TTL, case-insensitive; written after the change is
saved, and every handler is safe to run twice). A duplicate gets `200 {ok:true, duplicate:true}`. Answers: 200
`{ok, result}` (`applied`, `no_change`, `not_linked`, `ignored_*`) for anything handled or ignored (Apple
retries other statuses); 400 for a bad signature or body (not remembered, so a good retry is handled).
Known limits (independent review, Dec 13): (a) KV has no compare-and-swap, so a notification racing another write
of the same account (e.g. a link-transaction at the same moment) can lose one update while Apple got its 200; the
app re-sends its transaction on every launch, which re-verifies and repairs refunds and renewals, so the window
closes on the next launch. A D1-backed record would fix it for good (not in this phase). (b) A wrong
`APP_BUNDLE_ID` / `APP_APPLE_ID` answers 200 `ignored_other_app`, so Apple won't resend those; check them before
setting the URL (launch step 5). (c) `app.trial` uses `offerDiscountType: "FREE_TRIAL"` (any intro offer when the
field is absent); a paid intro price would unlock both but not be marked as a trial.
Not done: no App Store Server API calls (Get Transaction History, Get Subscription Status); no rate limit on the
route (it does three ECDSA checks before touching any account).

## 9. Launch checklist (Tim to approve)

1. Decide the Needs Tim items below.
2. Merge `web/cross-pass` and `ios/cross-pass` (CoS).
3. Deploy the Worker with `CROSS_PLATFORM_PASS="off"`, smoke, then flip to `"on"` together with
   `SOCIAL_APP_ACCOUNTS="on"` (needs the chat release gate / B4 sign-in screen) and `paid-config`
   `CROSS_PLATFORM_PASS: true`; ship the app build with `SocialFlags.crossPlatformPass = true`.
4. Publish the one-account terms/privacy/FAQ wording (`docs/drafts/cross-platform-terms-draft.md`) the same day.
5. App Store Server Notifications (Tim's step, after the flag is on): set the Production and Sandbox URLs
   `https://b4ufish-pass.b4ufish.workers.dev/app-store/notifications` (Version 2) in App Store Connect, App
   Information; optionally set `APP_APPLE_ID` in wrangler vars; send Apple's "Request a Test Notification"
   (expect 200 `ignored_type`). For a Sandbox test, `APP_STORE_ALLOW_SANDBOX="true"` temporarily.
   Optional: turn on Billing Grace Period in App Store Connect (the route honours it).
6. Cost: no new Cloudflare resources (KV + existing D1); a few extra KV reads per device-list view.

## 10. Needs Tim

- Pricing parity: both are $1.99/yr today; keep them equal (Apple takes 15-30%).
- Should a web 7-day trial also unlock the app's paid features? (Default: no.)
- Web checkout refused while an App Store subscription/trial is active: DECIDED (CoS, DECISIONS 2), built.
- App Store trial unlocks both: DECIDED (DECISIONS 1), built.
- Billing Grace Period in App Store Connect: on or off? (The route honours Apple's grace date either way.)
- Approve the one-account terms/privacy/FAQ wording before the flag goes on.
- App Store Server Notifications v2: built (section 8, behind the flag); setting the URL in App Store Connect
  and a test notification are Tim's step (launch step 5).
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

Follow-on round (DECISIONS, Dec 13 9:47 PM): `e983bfc` real Server Notifications route, trial unlocks both,
checkout refusal message, `purchase` hints; tests `worker/test/cross-decisions.test.js` (37) with fixture
notifications. Suites: worker 266/266, paid 122 pass / 1 fail (pre-existing), python 41/45 (pre-existing).
