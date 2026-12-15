# Angler counts: "5 anglers heading here this weekend"

Branch `web/social-counts`, Dec 13 2026 (overnight phase B1). Nothing is live or deployed. Builds on the
"who's going" starter in `SOCIAL.md` (`worker/src/plans.js`, `paid/js/plans.js`).

**What it is:** a quiet, single line on each lake view telling you roughly how busy the lake will be, e.g.
"5 anglers heading here this weekend". Counts are anonymous, never shown under 3, and nobody ever sees who.
Members (web pass or trial) also get a small **I'm going** control next to it.

## 1. Flags (all off by default)

| Flag | Where | Shipped | Effect |
|---|---|---|---|
| `SOCIAL_PLANS` | `worker/wrangler.toml` | `"off"` | Every `/plans/*` route, including `/plans/public`, is a plain 404. Only the exact string `"on"` enables it. |
| `SOCIAL_PLANS_TRIAL` | `worker/wrangler.toml` | `"true"` | Trials count (Tim, Dec 13 2026). Unset also means true; only `"false"` makes trials view-only. |
| `SOCIAL_PLANS_MIN_SHOW` | `worker/wrangler.toml` | `"3"` | Members' banded view threshold. The public endpoint never goes below 3, whatever this says; a higher value raises the public bar too. |
| `SOCIAL_PLANS` | `paid/js/paid-config.js` | `false` | Client switch. `false` = no script on lake pages, no chip, no Worker call. |

**Flag off = today's site, byte for byte.** The lake pages in the repo carry no hook at all.
`scripts/anglers_hook.py` (run by `scripts/build_site.sh` at every Pages deploy) adds
`<!--b4u-anglers--><script type="module" src="/paid/js/anglers.js"></script><!--/b4u-anglers-->` before
`</body>` of each published `lake/az/*/index.html` **only** when `PAID_CONFIG.SOCIAL_PLANS` is `true`, and
removes it again when the flag goes back to false. Tests prove both directions
(`tests/test_anglers_hook.py`). Local preview of the on state:
`python3 scripts/anglers_hook.py --site-dir _site --force-on`.

Turning it on (Tim, later): `SOCIAL_PLANS = "on"` in wrangler.toml + deploy the Worker; `SOCIAL_PLANS: true`
in paid-config.js + the normal Pages deploy. Do both together.

## 2. Where the line shows

| Surface | What | Code |
|---|---|---|
| Public lake pages `lake/az/<slug>/` (7) | One muted line under the "Today's live conditions" facts. Members also get **I'm going…** (a day picker, today .. +6) or "You're going Sat, Dec 19 ✓ · Cancel". | `paid/js/anglers.js` `mountLakeLine` |
| Paid 3D viewer `paid/3d.html` | Appended to the one-line lake summary: "Saguaro 1526.2 ft · 4 anglers heading here tomorrow". | `appendLakeChip`, called from `viewer.js` `show()` |
| Paid bite page `paid/bite.html` | Unchanged: the existing members' line ("12 members planning Saguaro tomorrow") and the **Planning to go** button. | `bite-page.js` |
| Home lake cards `index.html` | Unchanged: the existing members-only chips ("30 going today") via `gate.js`. | `gate.js` |

Which moment the line picks (`pickMoment`): **today** if 3+, else **tomorrow** if 3+, else **this weekend**
(the bigger of the coming Saturday and Sunday in the window, never their sum, because one angler can
plan both days). Otherwise nothing. Lake-page slug `lake-pleasant` maps to plan key `pleasant`.

Nothing is rendered when: the flag is off, the count is under 3, the reply is malformed, or the Worker is
off, slow or unreachable. For a visitor that leaves the page exactly as it was.

## 3. Public counts endpoint (for the iOS app too)

`GET {WORKER_BASE}/plans/public` (today `https://b4ufish-pass.b4ufish.workers.dev/plans/public`)

- **No account, no token, no cookie, no device header.** Send nothing; credentials are not used.
- `404 {"error":"not_found"}` while `SOCIAL_PLANS` is not `"on"`: treat as "feature off, show nothing".
- `Cache-Control: public, max-age=300`. The Worker also keeps one edge copy per Cloudflare location for 5
  minutes (`caches.default`), so a busy lake page costs at most 7 KV reads per location per 5 minutes.
  Query strings are ignored.
- `Access-Control-Allow-Origin: *`.
- Only `GET`. Any other method is a 404.

### Response (version 1)

```json
{
  "v": 1,
  "today": "2026-12-13",
  "days": {
    "2026-12-13": {},
    "2026-12-14": { "saguaro": 5 },
    "2026-12-15": {},
    "2026-12-16": {},
    "2026-12-17": {},
    "2026-12-18": {},
    "2026-12-19": { "canyon": 3, "pleasant": 12 }
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `v` | int | Schema version, `1`. Ignore the reply if it is not a version you know. |
| `today` | `YYYY-MM-DD` | Arizona calendar date (UTC-7, no DST) when the reply was built. |
| `days` | object | Exactly 7 keys: `today` .. `today+6`, every date present even when empty. |
| `days[date][lake]` | int ≥ 3 | Accounts (paid + trial) planning that lake that day. **Lakes under 3 are absent.** There is no "a few" in the public reply. |

Lake keys (worker `PLAN_LAKES`): `pleasant, roosevelt, apache, canyon, saguaro, bartlett, alamo,
horseshoe, mead, powell, mohave, lyman, sancarlos, havasu, cragin`. Unknown keys must be ignored.

### App rules (keep web and iOS saying the same thing)
1. Defensive: show a number only if it is an integer ≥ 3; never sum days.
2. Moment: today → tomorrow → this weekend (max of the coming Sat/Sun in `days`, skipping today/tomorrow).
3. Wording: `"{n} anglers heading here {today|tomorrow|this weekend}"` on a lake screen;
   `"{n} anglers heading to {Lake} ..."` in a list. Never "near you", never a name, never "a few".
4. Any failure (404, offline, bad JSON, `v` ≠ 1) = show nothing. Cache the reply ~5 minutes.
5. The "I'm going" control needs a signed-in account: `POST /plans/set {lake, date}`,
   `POST /plans/cancel {date}`, `GET /plans/mine` (token + `X-B4U-Device`, see `SOCIAL.md` 1.4). Until the
   app has accounts (phase A2), the app shows the line only.

## 4. Data model, privacy, cost
- No new storage. The public reply is read from the existing `pagg:<date>` aggregates (`SOCIAL.md` 1.3):
  plans expire on their own a day after the date; the count index is HMAC-hashed and unlinkable.
- Public reply holds only lake + date + a number ≥ 3. No ids, times, ramps or names.
- Differencing: a visitor learns only that 3+ accounts picked a lake for a day.
- Cost: one `GET /plans/public` per page view at worst, served from the edge cache for 5 minutes. KV: at
  most 7 reads per Cloudflare location per 5 minutes. Fits the Workers free plan; plan writes are the
  limiting factor (`SOCIAL.md` 1.3, Workers Paid $5/month if they approach 1,000/day).

## 5. Tests
- `worker/test/plans.test.js`: public route is a 404 with the flag off; no auth needed; 3+ only, never "a
  few"; all 7 dates; headers (`public, max-age=300`, `*` CORS, no cookie); MIN_SHOW never lowers the bar;
  bogus aggregates dropped; trials counted by default; edge cache hit skips KV.
- `paid/test/anglers.test.mjs`: wording and moment choice; under-3 / malformed / offline show nothing;
  flag off makes no request and no DOM change; line placement on the real lake pages; member control
  (pick a day, your plan + Cancel, refusals); 3D viewer chip and its race guard.
- `tests/test_anglers_hook.py`: flag off leaves the published lake pages byte-identical; on adds one hook
  per page, idempotent, and removes it when turned off; `build_site.sh` runs it.

## 6. Defaults chosen tonight, open decisions
- Defaults: trials count; public threshold 3 (no "a few" in public); weekend = max of Sat/Sun; edge cache 5
  minutes; the line is shown to everyone (not only members) once the flag is on.
- Open (Tim): hide counts on a lake's tournament days? cap large numbers ("20+")? show the line on the
  home lake cards for visitors too (today only members see chips there)?
