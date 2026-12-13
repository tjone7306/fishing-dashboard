# Stripe setup for the b4u.fish web pass (TEST mode first)

Everything here is done by Tim in the Stripe dashboard. Claude created no account and ran nothing
against Stripe. All values in the repo are placeholders (`sk_test_...`, `price_...`, `whsec_...`).

## How the code uses Stripe

- **No Payment Link.** The Worker creates each Checkout Session itself (`POST /checkout`,
  `worker/src/stripe.js` `checkoutParams`):
  `mode=subscription`, the $1.99/year price, `customer_email` prefilled (the buyer can't change it),
  or `customer` when the account already has a Stripe customer, `client_reference_id` and
  `metadata.account_id`, and `subscription_data.metadata.account_id` so renewals and
  cancellations map back to the account. Promotion codes are allowed (or one is applied when
  `premium.config.json` has an active promo).
- **No Stripe trial.** The 7-day trial is run by the Worker (no card). Stripe only sees buyers.
- **Webhook** `POST /stripe/webhook` checks `Stripe-Signature` (HMAC-SHA256 over the raw body,
  5-minute timestamp tolerance, constant-time compare), ignores repeated event ids, and updates
  the account record in KV:

  | Event | Effect on the KV record |
  |---|---|
  | `checkout.session.completed` | paid (trial used up); save customer + subscription ids |
  | `invoice.paid` | `paid_until` = period end + 7 days' grace |
  | `invoice.payment_failed` | nothing (Smart Retries run) |
  | `customer.subscription.updated` | remember `cancel_at_period_end` |
  | `customer.subscription.deleted` | back to free |
  | `charge.refunded` (full) | revoked |
  | `charge.dispute.created` | revoked + flagged |

- `/claim`, `/pass/refresh` (alias `/refresh`) and `/restore` all read that KV record.
  `/claim` also looks the Checkout Session up at Stripe if the webhook hasn't arrived yet.
- **Cancelling:** Stripe customer portal (`POST /portal` makes a portal session).

## Steps (test mode)

1. Create the Stripe account; stay in **Test mode** (toggle top right).
2. Settings → Business: public business name "b4u.fish", support email, statement descriptor
   `B4U.FISH PASS` (shows on card statements).
3. Create the product and price, either:
   - run `STRIPE_SECRET_KEY=sk_test_... node worker/scripts/create-stripe-product.mjs`
     (refuses live keys; prints the price id), or
   - by hand: Product catalog → Add product "b4u.fish web pass", Recurring, $1.99 USD, Yearly,
     lookup key `b4ufish_web_pass_yearly`.
   Put the `price_...` id in `premium.config.json` (`stripe_price_id`) and
   `worker/wrangler.toml` (`STRIPE_PRICE_ID`).
4. Settings → Billing → **Customer portal**: enable it; allow cancelling **at end of period**;
   allow updating the payment method; turn off plan switching. Copy the portal "login link"
   into `premium.config.json` `portal_login_url` (fallback for people with no account record).
5. Settings → Billing → Subscriptions and emails: turn on **Smart Retries**, emails for failed
   payments, and **renewal reminder** emails (needed for the auto-renew notice).
6. Developers → API keys: create a **restricted key** with write access to Checkout Sessions,
   Customer portal and read access to Charges, Customers, Subscriptions. For the self-serve refund route
   (POST /refund) also: **write** on Charges (refunds) and Subscriptions (cancel now), **read** on Invoices. Then:
   `cd worker && npx wrangler secret put STRIPE_SECRET_KEY` (paste the `rk_test_...`).
7. Developers → Webhooks → Add endpoint `https://b4ufish-pass.<account>.workers.dev/stripe/webhook` (launch target: workers.dev, no DNS change) with the 7 events
   above. Copy the signing secret: `npx wrangler secret put STRIPE_WEBHOOK_SECRET`.
8. Radar → Rules: `Block if :card_country: != 'US'` (US-only sales, decided Dec 13 2026; avoids EU VAT registration).
9. Optional promos: Product catalog → Coupons → create a coupon and a promotion code; put the
   **promotion code id** (`promo_...`) in `premium.config.json` `promo.code` and set
   `promo.active` true. Web-pass promos stay site-only (never in `copperstate-sale.json`).
10. Test: start a trial on the site, buy with card `4242 4242 4242 4242`, check the KV record
    turns paid; use **Test clocks** (Billing → Test clocks) to advance a year and see
    `invoice.paid` extend it; cancel in the portal; refund in the dashboard and check access ends.
    Local webhook testing: `stripe listen --forward-to localhost:8787/stripe/webhook`.
11. Go live: repeat 3–8 in live mode, `wrangler secret put` the live values, one real $1.99
    purchase, then refund it.

## Local end-to-end tests (no accounts, no keys) — already passing

Everything runs on this Mac against a local Stripe mock (`worker/e2e/stripe-mock.mjs`). That mock
implements the endpoints the Worker calls: Checkout Sessions create and retrieve (with
`expand[]=subscription`), subscriptions, customers, billing portal sessions and charges. It sends
webhooks signed exactly like Stripe's (`Stripe-Signature: t=…,v1=HMAC-SHA256(whsec, "t.body")`,
with real-time timestamps). Resend and Turnstile are mocked in the same server.

    cd worker && npm install
    npx vitest run            # unit tests + the in-process end-to-end run (test/e2e.test.js)
    npm run e2e:wrangler      # the same scenario against local `wrangler dev` (workerd, local KV/R2/rate limits)
    npm run e2e               # both

The scenario (`worker/e2e/scenario.mjs`, 24 steps plus a cron check under wrangler):
- **Trial and sign-in:** trial via magic link; one trial per email; token refresh.
- **Gating:** `/topo` allowed on a trial; denied with no token, a forged token, an expired token, or no pass.
- **Purchase:**
  - the Worker-created Checkout Session (subscription mode, email prefill, metadata);
  - `/claim` while the webhook lags (trial-to-paid conversion);
  - signed `checkout.session.completed` and `invoice.paid` delivered;
  - replay is idempotent;
  - bad signature, tampered body, stale timestamp and missing header all get 400.
- **Billing changes:**
  - portal;
  - full refund revokes at once, partial refund doesn't;
  - dispute revokes and flags;
  - renewal after a year on the fake clock;
  - failed renewal changes nothing;
  - cancel at period end keeps access;
  - `customer.subscription.deleted` revokes.
- **Trial reminder:** the 48-hour reminder is not sent early, is sent once, the opt-out link works, and payers never get one.
- **Lifecycle:** trial expiry, restore on another device, delete my data.

The fake clock is the stand-in for Stripe test clocks. It needs `E2E_TEST_CLOCK=true` and a test key, and it moves the Worker's own clock through `/__e2e/clock`. Those `/__e2e/*` routes answer 404 in any other setup, and `wrangler.toml` never sets them. The mock and the Worker settings for these runs are in `worker/e2e/` (`env.mjs` holds made-up local values, not secrets).

### What the mock proves, and what only real Stripe test mode can prove
| Proven locally (mock) | Needs real Stripe test mode (`npm run e2e:stripe-test`) |
|---|---|
| The Worker's own logic end to end over HTTP: trial, tokens, KV record, gating, every webhook branch, idempotency, signature checking (same algorithm as Stripe), claim fallback, reminder timing, delete. | That Stripe accepts the exact Checkout Session parameters (API version `2025-03-31.basil`), that the hosted Checkout page and the customer portal work, and that `success_url` comes back with the real session id. |
| The request shapes the Worker sends (form encoding, `Stripe-Version`, test-key-only). | The real event payloads and their order and timing: whether `checkout.session.completed` or `invoice.paid` arrives first, retries, and `parent.subscription_details.metadata` on real invoices. |
| It runs in the real Workers runtime (workerd via `wrangler dev`), with local KV, R2 and the rate-limit bindings. | Real test-clock renewals (Smart Retries, renewal emails), refunds and disputes created in Stripe, Radar rules, the restricted key's permissions, and production KV consistency (KV is eventually consistent across locations; the local KV isn't). |
| | Resend delivery (SPF/DKIM) and real Turnstile. These stay mocked even in the real run, so no email is sent. |

### Real test-mode run (Tim, later: one command, not run yet)
Needs a Stripe account in **test mode**, the Stripe CLI (`brew install stripe/stripe-cli/stripe`,
then `stripe login`), and the test price from step 3 above.

    # terminal 1: forward test webhooks to the local Worker and copy the whsec_... it prints
    stripe listen --forward-to http://127.0.0.1:8787/stripe/webhook \
      --events checkout.session.completed,invoice.paid,invoice.payment_failed,customer.subscription.updated,customer.subscription.deleted,charge.refunded,charge.dispute.created
    # terminal 2
    cd worker
    STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... STRIPE_PRICE_ID=price_... npm run e2e:stripe-test
    # add -- --interactive to also pay the real hosted Checkout page with 4242 4242 4242 4242

The runner reads the keys from the environment and never prints them. It refuses `sk_live_` and `rk_live_` keys, and anything that isn't a test key, before it makes any network call. It:
- checks that the price exists and is a yearly test-mode price;
- runs the Worker in local `wrangler dev` against the real Stripe test API (Resend and Turnstile stay mocked);
- starts a trial and creates a real Checkout Session, then checks it through the API;
- makes a **Stripe test clock** with two customers and subscriptions, which should make `invoice.paid` arrive through `stripe listen`;
- advances the clock a year to see the renewal extend the pass;
- refunds one customer (revoked) and cancels the other (`customer.subscription.deleted` → free);
- checks that a forged webhook gets 400;
- deletes the test clock at the end (`--keep` keeps it).

Use the full **test** secret key `sk_test_...` for this run. A restricted `rk_test_` key would also need write access to test clocks, customers, payment methods, subscriptions and refunds. The Worker's production restricted key (step 6) doesn't need those.

## Fees (from memory; confirm on stripe.com/pricing)

2.9% + 30¢ per US card charge plus 0.7% Stripe Billing ≈ **$1.62 net** on $1.99. A dispute costs
$15. The App Store yearly ($1.99, 15% small-business rate) nets about $1.69.
