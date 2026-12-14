# DRAFT: app accounts, privacy / terms wording and the App Store privacy label (not published)

Status: draft from the overnight build (phase A2), Dec 13 2026, for Tim's review. Goes live only when app sign-in
ships (`SOCIAL_APP_ACCOUNTS` on, together with chat; see the release gate in `docs/chat-api.md`). Not legal
advice. Companion to `docs/drafts/chat-privacy-terms-note.md` (member messages).

**What changes:** today the B4UFish app collects no personal data and the privacy page says "No accounts or
sign-in". With social features the app gets an **optional** sign-in (Sign in with Apple or an emailed code),
used only for social features. Everything else in the app keeps working without signing in.

## Privacy policy: replace the app sentence in the intro
Current (`docs/drafts/privacy-draft.md`): "The app part is unchanged: the app collects no personal data, and
its purchases go through Apple."

Proposed: "Without signing in, the app collects no personal data, and its purchases go through Apple. Signing in
is optional and only needed for member features such as messages; it uses the same b4u.fish account as the
website (see *Signing in from the app*)."

## Privacy policy: new section "Signing in from the app"
- **What we store:** your email address (from Sign in with Apple, which may be a private relay address Apple
  makes for you, or the address you typed for a sign-in code), an identifier Apple gives us for your Apple
  sign-in, a random device id the app makes (not tied to your hardware), your screen name and handle if you
  pick one, and, if you subscribe in the app, your App Store subscription's transaction id, product, expiry date
  and a random purchase token. We never ask Apple for your name.
- **Why:** to sign you in, to know you're a member (App Store subscribers are full members), to keep your
  account to two devices, and to protect sign-in from abuse.
- **Same account as the website:** if you sign in with the same email you use on b4u.fish, it is the same
  account (your web pass status and screen name carry over).
- **Abuse protection:** to limit sign-in attempts, we count requests per network using a scrambled form of
  your IP address that changes every day; the counts are deleted after 2 days. The IP address itself is
  never stored.
- **Where:** Cloudflare (Workers KV and D1). Sign-in codes are sent by email through Resend.
- **How long:** until you delete your account. Sign-in codes expire after 10 minutes; app sessions after 30 days
  unless refreshed.
- **Deleting:** "Delete account" in the app (or "Delete my data" on the pass page) deletes the account, signs
  out every device, and removes the links to your Apple sign-in and App Store subscription. Deleting the
  account does not cancel an App Store subscription: cancel it in iPhone Settings, Apple ID, Subscriptions.
  (When Sign in with Apple token revocation is switched on, deleting also revokes the app's Sign in with
  Apple access with Apple.)
- **Not used for:** ads, tracking, or selling data.

Also change the website section "Not used for: … anything in the B4UFish app. The app doesn't read any web
pass data." to: "Not used for ads or selling data. If you sign in to the B4UFish app with the same email, the app
shows your member status and screen name; it doesn't unlock web pass features."

## Terms: change in section 1 ("What you get")
Keep "the web pass doesn't unlock the app, and the app doesn't unlock the web pass" (the code keeps them
separate) and add: "An active B4UFish App Store subscription makes you a b4u.fish member for member features
such as messages, on the app and the website, when you sign in with the same account. One App Store
subscription belongs to one b4u.fish account. Up to 2 devices at a time, counting the app and browsers
together."

## App Store Connect: privacy label ("App Privacy") changes
Currently "Data Not Collected". With app sign-in + messages, declare (all **Linked to the user**, **not used
for tracking**, purpose **App Functionality**; add **Other: abuse prevention** where asked):

| Data type | Why |
|---|---|
| Contact Info → Email Address | sign-in (Apple or email code) |
| Identifiers → User ID | Apple sign-in identifier, account id, handle |
| Identifiers → Device ID | the app's random device id (two-device limit) |
| Purchases → Purchase History | App Store transaction id / expiry to confirm membership |
| User Content → Other User Content | messages (see the chat note) |
| User Content → Customer Support | reports (if submitted) |

Also: the app's `PrivacyInfo.xcprivacy` (privacy manifest) must list the same collected data types when sign-in
ships; Review notes should say sign-in is optional and only for social features (Guideline 5.1.1), that
Sign in with Apple is offered next to email (4.8), and where in-app account deletion is (5.1.1(v)).
