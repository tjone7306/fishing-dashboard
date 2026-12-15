# x-web-worker-tests: b4u.fish Worker test coverage (Dec 15 2026)

Branch `web/worker-tests-1215`, from main 41b8aaf. Nothing is merged or deployed.

## Result

| | Before | After |
|---|---|---|
| Worker tests | 197 pass | 415 pass |
| Lines covered | 97.9% | 99.9% |
| Branches covered | 86.7% (1734 of 1999) | 97.9% (2369 of 2419) |
| Functions covered | 98.2% | 100% |

Two real billing bugs and one small chat bug are fixed. Ten more problems are listed below and not fixed.

## Fixed

The live Worker keeps all three until this branch is merged and the Worker is deployed.

1. **A refunded pass could be claimed back** (`worker/src/stripe.js`). After a full refund, a dispute or an
   immediate cancellation, reopening the Checkout success page (`pass.html?claim=cs_...`) gave the pass back. The
   runbook says access ends at once. The same subscription now stays off; buying again still works.
2. **Cancelling a spare subscription ended the live pass** (`worker/src/stripe.js`). This could happen if someone
   bought twice in two tabs, or if Stripe's "deleted" message for last year's subscription came late. The Worker now
   ignores subscription updates and deletions for any subscription other than the one on the account.
3. **Chat socket** (`worker/src/chat/thread-do.js`). A `null` frame was answered `server`; it is now `bad_request`.
   Chat is still off.

## Not fixed

Each one is held in place by a test in `worker/test/pinned-findings.test.js`, so a later fix will show up there. I left
`worker/src/index.js` alone because the gated-data branch edits it.

| # | Problem | Suggested fix |
|---|---|---|
| 1 | **A dispute can be missed for good.** If the charge lookup at Stripe fails once, the Worker still answers 200, so Stripe never retries and the pass stays on. | In `index.js`, answer 500 when that lookup fails. |
| 2 | **Unlimited free trials.** "Delete my data", then signing up again, starts a new trial. The pass page says one per email. | Tim's decision: keep a small "trial used" marker after deletion, or accept it. |
| 3 | A web sign-in link goes to the "+tag" address as typed but opens the base account. This matters only at mail providers where name+tag is someone else's mailbox. | In `index.js`, mail the normalized address, as the app route already does. |
| 4 | Fully refunding a spare second purchase ends the pass that is still being paid for. | Look up which subscription the charge paid for. Until then, restore by hand (runbook section 8). |
| 5 | An `invoice.paid` message that arrives after the refund turns the pass back on. | Compare Stripe's event times. |
| 6 | After buying during a trial and then deleting the account, a reminder key (account id only, no email) stays until its hour comes. The cron then clears it and sends nothing. | Delete the key when the trial converts. |
| 7 | A reminder that goes out late still says "ends in 2 days". | Word it from the real end time. |
| 8 | Screen names such as "Bass 455", "Bass Therapist" and "Dr. Fish" are refused. | Loosen the filter in `profile.js`. |
| 9 | `wrangler.toml` allows 5 sign-in emails per minute per address; the code asks for 5 per hour. Turnstile still applies. | Add the hourly KV count alongside the Cloudflare limit. |
| 10 | The chat thread list can skip a thread updated in the same millisecond as the last one on a page. | Page by time and id. |

## New test files (`worker/test/`)

| File | Tests | Covers |
|---|---|---|
| `stripe-edge.test.js` | 41 | signatures, every event type, claim, checkout, portal, account lookup |
| `topo-gating.test.js` | 15 | who gets the 3D map files, paths never served, headers, all real files in `paid/topo` |
| `routes-edge.test.js` | 40 | malformed input, link expiry, Turnstile, rate limits, CORS, error answers, reminder cron |
| `units-edge.test.js` | 32 | tokens, device list, email, plans, names |
| `app-edge.test.js` | 37 | Sign in with Apple, certificates, App Store receipts, app sessions (flag off today) |
| `chat-edge.test.js` | 43 | chat input, paging, limits, admin, races, sockets (flag off today) |
| `pinned-findings.test.js` | 10 | the table above |

`edge-helpers.js` holds the shared helpers, including a stricter fake KV that expires keys and returns lists in pages.
`app-fakes.js` gained one option.

## Checks

- The full suite passed on every run, including four in a row on the near-final version. It uses fakes only: no live
  or paid calls.
- I broke the source on purpose in 27 places. The new tests caught 26, and I added a test for the last one.
- Trial merge with `web/gated-lake-data-1215`: no conflicts in any file then on this branch, 430 tests pass. Both
  branches also replace this `RESULT.md`, so expect a conflict there; keep either one.
- Trial merge with `web/social-alerts`: 454 tests pass. `wrangler.toml` conflicts, as it already does with main.
- The trial merges ran before the last added test and this file. I did not run the real Cloudflare runtime
  (`wrangler dev`), the Python tests or the `paid/test` page tests; this branch changes only Worker files.

Run it: `cd worker && npm ci && npm test`. Coverage also needs `npm i --no-save @vitest/coverage-v8@3.2.7`, then
`npx vitest run --coverage --coverage.include='src/**'`.
