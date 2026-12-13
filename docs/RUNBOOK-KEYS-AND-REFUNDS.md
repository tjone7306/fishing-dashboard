# Runbook: keys, refunds, disputes, restores, data deletion, incidents (b4u.fish web pass)

For Tim, once the Worker is live. There are no secrets in this file or in the repo. Values live in Cloudflare (`wrangler secret put`) and in your password manager.
Commands run from `worker/` after `npx wrangler login`. `<id>` is an account id (32 hex characters).
KV commands carry `--remote` on purpose: without it, wrangler can act on a local test copy instead of production.
Every `wrangler secret put` or `wrangler secret delete` goes live within seconds, with no redeploy.

## Where the Worker lives (launch target, decided Dec 13 2026)
- **workers.dev, no DNS change at GoDaddy:** `https://b4ufish-pass.<account>.workers.dev` (the exact host is printed by
  the first `npx wrangler deploy`). The same URL goes in `worker/wrangler.toml` `WORKER_ORIGIN` and
  `paid/js/paid-config.js` `WORKER_BASE`; the Stripe webhook endpoint is `https://b4ufish-pass.<account>.workers.dev/stripe/webhook`.
- CORS: `ALLOWED_ORIGINS = "https://b4u.fish,https://www.b4u.fish"` lets the site call the Worker from either host.
- Check after any deploy: `curl https://b4ufish-pass.<account>.workers.dev/health` should print
  `{"ok":true,"setup_placeholders":[]}`. A name in that list (e.g. `WORKER_ORIGIN`) is still a placeholder; while
  `WORKER_ORIGIN` is a placeholder the hourly reminder job sends nothing (so it never emails a broken opt-out link).
- Moving to `pass.b4u.fish` later needs the DNS move in `docs/DNS-RECOMMENDATION.md` (option C) first.

## 0. Secrets at a glance
| Secret | Used for | If it leaks | Rotation |
|---|---|---|---|
| `STRIPE_SECRET_KEY` (restricted `rk_…`) | Checkout, portal, charge lookups | Someone can act on your Stripe account within the key's permissions | §1, roll at once |
| `STRIPE_WEBHOOK_SECRET` (`whsec_…`) | Checking that webhooks really come from Stripe | Someone can forge "paid" events | §2, roll at once (no overlap) |
| `HMAC_SECRET` | Signing pass tokens and reminder opt-out links | Someone can forge tokens for accounts whose id they can work out | §3, rotate with **no** window |
| `HMAC_SECRET_PREVIOUS` | Only during an HMAC rotation window | Same as above until it's deleted | Delete when the window ends |
| `ACCOUNT_ID_SECRET` | Turning an email into its account id (KV key) | Someone can check whether an email has an account. It gives no access | **Never rotate** (§3) |
| `RESEND_API_KEY` | Sending magic-link and reminder emails | Someone can send email as b4u.fish | §4 |
| `TURNSTILE_SECRET_KEY` | Checking the bot challenge | Bots get past Turnstile (rate limits still apply) | §5 |

`STRIPE_WEBHOOK_SECRET_PREVIOUS` and `HMAC_SECRET_PREVIOUS` are optional overlap secrets. The Worker accepts them as well as the current value (tested in `worker/test/rotation.test.js`).
Never set `E2E_TEST_CLOCK`, `STRIPE_API_BASE`, `RESEND_API_BASE` or `TURNSTILE_API_BASE` on the deployed Worker. They exist only for local tests: the API bases accept only `127.0.0.1` / `localhost`, and the clock needs a test key.

**At first deploy**, set both `HMAC_SECRET` and `ACCOUNT_ID_SECRET` (two different `openssl rand -hex 32` values) and keep them in the password manager. Wrangler can't show a secret's value later.

## 1. Rotating the Stripe secret / restricted key
1. Stripe Dashboard → Developers → API keys → your restricted key → **Roll key**. Pick an expiry for the old key: "now" if it leaked, otherwise 1 hour. (Or create a new restricted key with the same permissions as `docs/STRIPE-SETUP.md` step 6.)
2. `npx wrangler secret put STRIPE_SECRET_KEY` and paste the new `rk_…`.
3. Check: on the pass page, start a checkout and back out of it. Stripe → Developers → Logs should show a `200 POST /v1/checkout/sessions` from the new key.
4. If you made a new key rather than rolling, delete the old one.

## 2. Rotating the webhook signing secret (roll with overlap)
1. Stripe → Developers → Webhooks → the endpoint → **Roll secret**, with an overlap such as 24 hours (no overlap if it leaked). During the overlap Stripe signs every event with **both** secrets, so the header carries two `v1=` signatures.
2. `npx wrangler secret put STRIPE_WEBHOOK_SECRET` and paste the new `whsec_…`. Either secret verifies during the overlap, so the order doesn't matter.
   Belt and braces, so the order really doesn't matter: `npx wrangler secret put STRIPE_WEBHOOK_SECRET_PREVIOUS` with the old value.
3. Check: the endpoint's recent deliveries are all `200`. Run `stripe trigger invoice.payment_failed` in test mode, or wait for real traffic.
4. When the overlap ends: `npx wrangler secret delete STRIPE_WEBHOOK_SECRET_PREVIOUS`.
5. Failed deliveries (`400 bad signature`) are retried by Stripe for up to 3 days. Fix the secret, then use **Resend** on the failed events. The Worker skips events it has already processed (`evt:` keys, 30 days).

## 3. Rotating the token secret `HMAC_SECRET` (dual-key window)
Tokens last at most 7 days, and reminder opt-out links go out about 2 days before a 7-day trial ends. So a window of **8 days** keeps every live token and link working.
1. **Only if `ACCOUNT_ID_SECRET` was never set:** first `npx wrangler secret put ACCOUNT_ID_SECRET` with the **current** `HMAC_SECRET` value from your password manager. Otherwise every account id changes and everyone loses their pass. (The test `account ids stay the same…` shows both cases.) If you no longer have the value, don't rotate unless it leaked. After a leak, accept that people re-link: they sign in, then use the restore steps in §8.
2. `npx wrangler secret put HMAC_SECRET_PREVIOUS` with the current value.
3. `npx wrangler secret put HMAC_SECRET` with a new `openssl rand -hex 32`. New tokens are signed with it. Old tokens still verify, and the next `/pass/refresh` swaps them for new ones.
4. After 8 days: `npx wrangler secret delete HMAC_SECRET_PREVIOUS`.
5. **If it leaked:** skip steps 2 and 4 (no window). Every device must sign in again with an emailed link. Access itself is safe: gated requests re-read the KV record, so a forged token can't grant a pass the account doesn't have. But it could act *as* an account (portal, delete), so rotate at once.
6. Never rotate `ACCOUNT_ID_SECRET`. It only turns emails into ids.

## 4. Rotating the Resend key
1. Resend → API Keys → create a key with sending access, limited to the `b4u.fish` domain.
2. `npx wrangler secret put RESEND_API_KEY`.
3. Check: send yourself a sign-in link from the pass page.
4. Delete the old key in Resend (at once if it leaked).

## 5. Rotating the Turnstile secret
1. Cloudflare → Turnstile → the b4u.fish widget → **Rotate secret key**.
2. `npx wrangler secret put TURNSTILE_SECRET_KEY` straight away, then send yourself a sign-in link. The public site key in `paid/js/paid-config.js` doesn't change.

## 6. Refunds
How it works: Stripe sends `charge.refunded`. The Worker finds the account through `cus:<customer id>` in KV.
- **Full refund** (`amount_refunded >= amount`): the record gets `revoked: true` and `paid_until: null`. Access ends **at once**, because every gated request re-reads KV and old tokens are refused.
- **Partial refund:** no change. The pass continues (the webhook answers `partial refund`).

Steps:
1. Stripe → Payments → the payment → **Refund**: full, or a partial amount. Add a reason.
2. **A full refund does not stop the subscription.** Also go to Subscriptions → the subscription → **Cancel immediately**. That sends `customer.subscription.deleted`, which ends paid access too. Otherwise Stripe would charge again next year.
3. If you meant to keep access after a partial refund, there's nothing else to do. To end access after a partial refund, cancel immediately as in step 2.
4. Check: Developers → Webhooks → recent deliveries show `charge.refunded` → `200`, with the note `refunded` (or `partial refund`). Use the KV check in §8 if needed.
5. Policy (decided Dec 13 2026; `paid/terms.html`, still a draft): **refunds on request**, no fixed window. A customer
   asks by email (the support address); refund by hand as above, after finding the payment by their email in Stripe →
   Customers. The customer can cancel the renewal themselves in the Stripe customer portal ("Manage or cancel"),
   but the portal has no refund button, so every refund is a step 1–2 action here. The terms promise to cancel the
   renewal along with a refund unless they ask otherwise.
6. **Self-serve refund (POST /refund, `worker/src/refund.js`, terms §5):** within 7 days of the latest paid charge the
   buyer taps "Request a refund" on the pass page and the Worker refunds in full (Idempotency-Key `refund-<charge id>`),
   revokes, then cancels the subscription at once. Outside 7 days, a partially refunded charge, or a second self-serve
   refund on the same account: no refund, an email with the account email, charge id, date and amount comes to the
   support address, and you handle it by hand as in steps 1–2. If a self-serve refund succeeded but the cancel failed,
   you get an email "cancel subscription sub_… by hand" (the pass is already revoked; the record shows
   `self_refund.cancel_pending: true`): cancel it in Stripe. One decided request per account per day (`rf:<id>`, 24 h).
   Needs the restricted key to have: Charges **write** (refunds), Invoices **read**, Subscriptions **write** (cancel).

## 7. Disputes (chargebacks)
`charge.dispute.created` makes the Worker look up the charge in Stripe, find the customer, and set `revoked: true`, `flagged: true`. Access ends at once.
1. Stripe → Disputes: respond before the deadline. Useful evidence:
   - the Terms of Sale with the auto-renew and refund wording;
   - the customer's email;
   - the purchase time;
   - that they used the service. The account record has `created`, `trial_start` and `updated`; no access logs are kept.
2. Stripe charges a $15 dispute fee, refunded if you win.
3. If you win and want to restore access, follow §8. If you lose, leave it revoked and make sure the subscription is cancelled.

## 8. Restoring a customer
- **Normal case** (new phone, cleared browser): they enter their email on the pass page ("sign in"). The magic link restores the pass. You don't need to do anything.
- **Find the account:** Stripe → the customer → the subscription's metadata `account_id`. Or:
  `npx wrangler kv key get --binding ACCOUNTS --remote "cus:<customer id>"` gives `<id>`.
- **Look at it:** `npx wrangler kv key get --binding ACCOUNTS --remote "acct:<id>"` (JSON).
- **Restore after a mistaken refund or a won dispute:** save that JSON to a file, set `"revoked": false`, `"flagged": false` and `"paid_until": <ms>`. Use the end of the paid period plus 7 days of grace, for example `node -e "console.log(Date.parse('2027-12-20T00:00:00Z'))"`. Then:
  `npx wrangler kv key put --binding ACCOUNTS --remote "acct:<id>" --path acct.json`. Their next page load picks it up.
- **Customer changed email:**
  1. They sign in with the new email, which creates a new account `<new>`.
  2. Copy `customer_id`, `subscription_id` and `paid_until` from the old record into the new one (`kv key put` as above).
  3. Point `sub:<subscription id>` and `cus:<customer id>` at `<new>`.
  4. Delete `acct:<old>`.
  5. Update the email on the Stripe customer too.

## 9. Deleting a customer's data
- **Self-service:** pass page → "Delete my data" (`/account/delete`). It refuses while a subscription is active and not set to cancel; they cancel in the portal first. It deletes `acct:`, `sub:`, `cus:` and the reminder `due:` key.
- **By hand**, if someone emails you:
  1. Find `<id>` (§8).
  2. Run `npx wrangler kv key delete --binding ACCOUNTS --remote` for `acct:<id>`, `sub:<subscription id>` and `cus:<customer id>`.
  3. Run `npx wrangler kv key list --binding ACCOUNTS --remote --prefix "due:"`, then delete any key ending in `:<id>`.
- **Stripe:** Customers → the customer → Delete. Cancel the subscription first. Stripe keeps payment records it must keep by law. Say so in the reply.
- **Resend:** sent-email logs expire under Resend's retention policy. Delete them by hand in the Resend dashboard if asked.
- **Analytics:** Firebase and PostHog hold only anonymous session ids (the server `paid` event carries no account id or email), so there's nothing per person to delete.
- Reply within 30 days and keep a note of the date.

## 10. Incident checklist
- **A key leaked** (it ended up in a commit, chat or screenshot):
  1. Roll it at once with no overlap (§1–§5).
  2. Check Stripe → Developers → Logs for requests you don't recognise.
  3. Remove it from git history only if the repo is public. Rolling the key is what actually protects you.
- **Webhooks failing** (Stripe emails "webhook failures"):
  1. Look at the endpoint's error. `400 bad signature` means a wrong secret (§2). `5xx` means a Worker error: `npx wrangler tail`.
  2. Fix it, then resend the failed events. Processing is idempotent.
  3. Anyone who paid while webhooks were failing still gets access from `/claim` (it asks Stripe directly) or after the resend.
- **Customer paid but shows "free":**
  1. Check the webhook deliveries.
  2. Run `kv key get "acct:<id>"`.
  3. Ask them to open the pass page link from their receipt, or to sign in. `/claim` re-checks Stripe. Fix by hand if needed (§8).
- **Trial abuse spike:**
  1. Check Turnstile analytics.
  2. Add or tighten the Cloudflare WAF rate-limit rule on `/auth/start` and `/restore` (no code; the Worker stores no IPs).
  3. Disposable domains are already blocked. Add new ones in `worker/src/email.js`.
- **Worker down or erroring:**
  1. The free site keeps working (gate.js is inert by default, and the paid pages just show an error).
  2. `npx wrangler deployments list`, then `npx wrangler rollback` to the last good version.
- **KV data lost or corrupted:**
  1. Rebuild paid records from Stripe: list active subscriptions (Dashboard export, or `GET /v1/subscriptions?status=active`). Each carries `metadata.account_id`.
  2. Rewrite `acct:<id>` with `paid_until` = current period end + 7 days, and the `sub:` and `cus:` keys.
  3. Trials can't be rebuilt; affected people start a new one. That's acceptable.
- **Emails not arriving:** check that Resend shows the domain as verified (SPF/DKIM at GoDaddy), then Resend → Emails for bounces. The magic link works for 15 minutes; people can ask for a new one.
- **Wrong amount charged / price change:**
  1. Fix the price in Stripe. Make a new price; Stripe prices can't be edited.
  2. Update `STRIPE_PRICE_ID` in `wrangler.toml` and `premium.config.json`, then deploy.
  3. Refund anyone affected (§6).
- **After any incident:** write two lines in the ops log, covering what happened and what changed.
