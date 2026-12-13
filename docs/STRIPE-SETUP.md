# Stripe setup for the b4u.fish web pass (TEST mode first)

Everything here is done by Tim in the Stripe dashboard. Claude created no account and ran nothing
against Stripe. All values in the repo are placeholders (`sk_test_...`, `price_...`, `whsec_...`).

## How the code uses Stripe

- **No Payment Link.** The Worker creates each Checkout Session itself (`POST /checkout`,
  `worker/src/stripe.js` `checkoutParams`):
  `mode=subscription`, the $2/year price, `customer_email` prefilled (the buyer can't change it),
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
   - by hand: Product catalog → Add product "b4u.fish web pass", Recurring, $2.00 USD, Yearly,
     lookup key `b4ufish_web_pass_yearly`.
   Put the `price_...` id in `premium.config.json` (`stripe_price_id`) and
   `worker/wrangler.toml` (`STRIPE_PRICE_ID`).
4. Settings → Billing → **Customer portal**: enable it; allow cancelling **at end of period**;
   allow updating the payment method; turn off plan switching. Copy the portal "login link"
   into `premium.config.json` `portal_login_url` (fallback for people with no account record).
5. Settings → Billing → Subscriptions and emails: turn on **Smart Retries**, emails for failed
   payments, and **renewal reminder** emails (needed for the auto-renew notice).
6. Developers → API keys: create a **restricted key** with write access to Checkout Sessions,
   Customer portal and read access to Charges, Customers, Subscriptions. Then:
   `cd worker && npx wrangler secret put STRIPE_SECRET_KEY` (paste the `rk_test_...`).
7. Developers → Webhooks → Add endpoint `https://<worker host>/stripe/webhook` with the 7 events
   above. Copy the signing secret: `npx wrangler secret put STRIPE_WEBHOOK_SECRET`.
8. Radar → Rules: `Block if :card_country: != 'US'` (US-only sales; avoids EU VAT registration).
9. Optional promos: Product catalog → Coupons → create a coupon and a promotion code; put the
   **promotion code id** (`promo_...`) in `premium.config.json` `promo.code` and set
   `promo.active` true. Web-pass promos stay site-only (never in `copperstate-sale.json`).
10. Test: start a trial on the site, buy with card `4242 4242 4242 4242`, check the KV record
    turns paid; use **Test clocks** (Billing → Test clocks) to advance a year and see
    `invoice.paid` extend it; cancel in the portal; refund in the dashboard and check access ends.
    Local webhook testing: `stripe listen --forward-to localhost:8787/stripe/webhook`.
11. Go live: repeat 3–8 in live mode, `wrangler secret put` the live values, one real $2
    purchase, then refund it.

## Fees (from memory; confirm on stripe.com/pricing)

2.9% + 30¢ per US card charge plus 0.7% Stripe Billing ≈ **$1.63 net** on $2.00. A dispute costs
$15. The App Store yearly ($1.99, 15% small-business rate) nets about $1.69.
