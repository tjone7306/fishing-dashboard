# DRAFT: one-account wording for the cross-platform pass (terms, privacy, FAQ, pass page, App Store)

Status: **DRAFT for Tim's approval. Not published.** Goes live only on the day `CROSS_PLATFORM_PASS` is turned
on (Worker, `paid/js/paid-config.js`, iOS `SocialFlags`). Until then `paid/terms.html`, `privacy/index.html` and
`paid/pass.html` stay exactly as they are (tests: `paid/test/cross-pass.test.mjs`). Design:
`docs/CROSS-PLATFORM-PASS.md`. Phase X1, Dec 13 2026; updated for the 9:44 PM DECISIONS (App Store trial unlocks
both; no second subscription while one is active; Apple's server notifications).

The sentence being replaced everywhere:

> The B4UFish iPhone app is a separate product with its own App Store subscription; the web pass doesn't
> unlock the app, and the app doesn't unlock the web pass.

---

## 1. Terms of Sale (`paid/terms.html`, from `docs/drafts/terms-draft.md`)

### Section 1, "What you get": replace the sentence above with

> **One subscription, web and app.** One B4UFish subscription unlocks both the b4u.fish web pass features and
> the B4UFish iPhone app's paid features, as long as you sign in to both with the same account (the same email,
> or Sign in with Apple using that email). You can buy it here on the web (billed by Stripe) or in the app
> (billed by Apple through the App Store); either one unlocks both while it is active. You don't need to buy
> both. One subscription is for one person: it works on up to 2 devices at a time, counting web browsers and
> the app together, and signing in on a third device signs out the one that signed in longest ago. You can see
> your devices and sign one out from the pass page or from the app.
>
> **Free trials.** The App Store 1-week free trial for new app subscribers unlocks the app and the website for
> the same account while it lasts. The website's own 7-day free trial covers the website only.
>
> **Already subscribed.** You only ever need one subscription. If you already have B4UFish through the App
> Store (including its free trial), the website won't sell you a second one and tells you so. If your web pass
> is active, the app shows that it's already active instead of a Subscribe button (Restore Purchases stays).

### New section, "Bought in the app" (after section 5, Refunds)

> **5a. Bought in the B4UFish app.** A subscription bought in the app is sold and billed by Apple under Apple's
> terms. Cancel it, and ask for refunds, through Apple (iPhone Settings, your name, Subscriptions; or
> reportaproblem.apple.com); we can't cancel or refund App Store purchases. If Apple refunds or revokes it, it
> stops unlocking the website and the app right away. One App Store subscription can be linked to one b4u.fish
> account; to move it, delete the account it's linked to first. If you already have an active App Store
> subscription, the website won't sell you a second one. Apple tells us when an App Store subscription renews,
> ends, is refunded, or has auto-renew turned off, so both the website and the app stay in step with it; if
> Apple gives you extra time to fix a payment problem (its billing grace period), both keep working until that
> time ends.

### Section 3, "Price and automatic renewal": add

> In the app, the same subscription costs **$1.99 per year** through the App Store, with a 1-week free trial
> for new subscribers, and renews under Apple's terms.

(Needs Tim: keep the two prices equal; Apple keeps 15-30%.)

## 2. Privacy policy (`privacy/index.html`, web pass section)

Add to "What the web pass keeps":

> - If you sign in to the B4UFish app with the same account: a random id for that app install (it counts as
>   one of your 2 devices), and, if you subscribe in the app, the App Store transaction id and expiry date
>   Apple gives the app, so the website knows your subscription is active. We never see your Apple ID, card or
>   billing details.
> - Messages Apple's servers send us about that App Store subscription (renewed, expired, refunded, auto-renew
>   on or off, billing grace period). We keep only the resulting dates and status on your account, plus each
>   message's id for 30 days so a repeated message isn't applied twice.
> - The pass page and the app show your signed-in devices as "Web browser" or "iPhone app" with the date each
>   one signed in. Nothing about the device itself (model, browser, location, IP address) is stored or shown.

Replace (in the app section, once app accounts are on) "it doesn't unlock web pass features" with:

> One subscription, bought on the web or in the app, unlocks both when you're signed in with the same account.

## 3. FAQ (pass page / help)

**Do I need to pay twice for the website and the app?**
No. One B4UFish subscription unlocks both. Buy it on b4u.fish or in the B4UFish iPhone app, then sign in to
the other one with the same account.

**I subscribed in the app. How do I use the website?**
Open the pass page on b4u.fish and sign in with the same email you use in the app (or the email your Sign in
with Apple account shares). Your App Store subscription unlocks the web pass while it's active.

**I bought the web pass. How do I use the app?**
In the B4UFish app, sign in with the same email. The app's paid features unlock; you don't need to subscribe
again in the App Store.

**Does the App Store free trial work on the website?**
Yes. While your 1-week App Store trial is active, sign in on b4u.fish with the same account and the web pass
features are unlocked too. The website's own 7-day trial covers the website only.

**Why won't the website let me subscribe?**
"You already have B4UFish through the App Store, so you're all set." Your App Store subscription (or its free
trial) already unlocks the website, so there's nothing more to buy. If it ends, you can subscribe on either.

**The app says my subscription is already active. Why no Subscribe button?**
Your b4u.fish web pass already unlocks the app ("Already active via your b4u.fish web pass"). Restore Purchases
is still there if you also have an App Store subscription.

**How many devices can I use?**
Two at a time, browsers and the app together. Signing in on a third device signs out the one that signed in
longest ago. To choose which one, sign it out from "Your devices" on the pass page or in the app.

**How do I cancel?**
Where you bought it: web pass from "Manage or cancel" on the pass page (Stripe); App Store from iPhone Settings,
your name, Subscriptions. Deleting your b4u.fish account does not cancel an App Store subscription.

**I got a refund. What happens?**
The subscription stops unlocking both the website and the app right away. If Apple reverses an App Store refund,
it starts working again.

## 4. Pass page small print (`paid/pass.html`, terms card)

Today: "On iPhone, the B4UFish app has its own App Store subscription; this web pass is separate."
With the flag on, `paid/js/cross-pass.js` swaps in (no HTML change):

> One B4UFish subscription, bought here or in the B4UFish iPhone app, unlocks both the web pass and the app when
> you sign in with the same account. The app counts as one of your 2 devices.

## 5. App Store listing / paywall (for X2 and App Store Connect, Tim to approve)

In-app lines (X2 shows them; the Worker sends them in `/app/entitlement` `purchase`):
- Instead of the IAP buy button when the web pass covers the app: "Already active via your b4u.fish web pass."
- Website, buy button refused: "You already have B4UFish through the App Store, so you're all set."

Subscription description: "B4UFish yearly: unlocks the app's paid features and the b4u.fish web pass when you
sign in with the same account. Works on up to 2 devices (iPhone app and web browsers together)."
App Review note: the subscription is also sold on b4u.fish (Stripe) for web use; outside the US storefront the
app does not link to or mention the web purchase (no steering); everywhere it honours an active pass after
sign-in and keeps IAP for anyone not already entitled (multiplatform service, App Review Guideline 3.1.3(b)).
