# Paid-tier analytics (hardened)

Scope: only the new `paid/` pages (`paid/3d.html`, `paid/pass.html`). Nothing is wired into any
live page. Off by default (`paid/js/analytics-config.js` `enabled: false`); all ids are placeholders.

## Stores
- **Firebase / Firestore (canonical)**: collection `paid_events`, document id = `event_id`
  (so retries can't double count). Written with the public web API key via
  `documents:batchWrite` (non-atomic; "already exists" on a retry is fine).
- **PostHog (comparison)**: `/batch/` with `uuid = event_id` (PostHog dedupes on uuid),
  `$process_person_profile: false`, `distinct_id = session_id`. posthog-js is NOT loaded, so no
  PostHog cookies or local storage.
- **Cloudflare Web Analytics**: cookieless beacon on the paid pages only when a token is set;
  used only to cross-check pageviews.

## Events
Every event: `event_id` (uuid v4), `session_id` (random, sessionStorage, gone when the tab
closes), `ts`, `day` (Phoenix date), `os`, `device_class` (phone/tablet/desktop), `state`
(none/trial/paid/expired from the local pass token), `path`, plus small props.

`page_view`, `lake_open`, `cta_click`, `scroll_depth` (25/50/75/100), `time_bucket`
(on pagehide), funnel `trial_start`, `trial_verified`, `paywall_view`, `checkout_start`, and
`paid` (server-side only, from the Stripe webhook, `worker/src/analytics.js`; anonymous, event_id
derived from the Stripe event id).

## Privacy and hardening
- Skipped entirely when Do Not Track or Global Privacy Control is set.
- No cookies, no IP handling or hashing, no fingerprinting, no user or account ids, no emails.
- OS from `navigator.userAgentData` with a UA fallback; iPad-as-Mac via `maxTouchPoints > 1`.
- Deferred start (`requestIdleCallback`/load), every call wrapped fail-silent, localStorage
  queue (max 200), batches of 10 or every 5 s, flush on `online`, exponential retry 1 s → 60 s,
  keepalive fetch (Firestore) + `navigator.sendBeacon` (PostHog) on `pagehide`, 50 events per
  session cap.

## Firestore rules (Tim adds; create-only, validated)
```
match /paid_events/{id} {
  allow create: if request.resource.data.keys().hasOnly(['event_id','session_id','ts','day','name','os',
      'device_class','state','path','p_lake','p_pct','p_bucket','p_id','p_text','p_from','p_intent','p_trial_started','p_state'])
    && request.resource.data.name in ['page_view','lake_open','cta_click','scroll_depth','time_bucket',
      'trial_start','trial_verified','paywall_view','checkout_start','paid']
    && request.resource.data.event_id == id;
  allow read, update, delete: if false;
}
```

## Daily sanity check (Mac mini, not GitHub Actions)
`ops/analytics_sanity.py` compares yesterday's Firebase, PostHog and Cloudflare counts; flags
pageview gaps > 15% and per-event gaps > 10% (Firebase vs PostHog). launchd draft:
`ops/com.b4ufish.analytics-sanity.plist` (6:00 AM Phoenix), **not loaded**.

## Tests
`node --test paid/test/` (analytics client: 13 tests), `cd worker && npx vitest run`
(server `paid` event: 3 tests), `python3 -m unittest discover -s tests` (sanity check).
