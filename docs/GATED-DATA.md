# Gated core lake data

Core lake data (air temperature, conditions, bite score, water level, inflow, outflow, key facts,
hourly) only for people on a live 7-day trial, a paid web pass, or an App Store membership linked to
their account. Checked on the server, in the Cloudflare Worker.

**Status: built, OFF everywhere.** Merging changes nothing live. Four switches, all off:

| Switch | Where | Off | On |
| --- | --- | --- | --- |
| `GATED_LAKE_DATA` | `worker/wrangler.toml` `[vars]` | `"0"`: `GET /data/*` is a plain 404 | `"1"` |
| `LAKE_DATA_INGEST_SECRET` | Worker secret + GitHub repository secret (same value) | unset: `POST /data/ingest` is a 404 | 32+ random characters |
| `GATED_LAKE_DATA_WRITE` | GitHub repository variable | unset: the refresh step is skipped | `1` |
| `GATE_CORE_LAKE_DATA` | `paid/js/paid-config.js` | `false`: published pages are byte-identical to today | `true` |

The refresh step also needs the repository variable `GATED_LAKE_DATA_URL`
(`https://b4ufish-pass.b4ufish.workers.dev/data/ingest`).

**What each switch protects.** Until the last step below, the same numbers are still public in
`lakes.json`, `lake/az/bite-statewide.json`, `watershed.json` and the page HTML. Turning on
`GATE_CORE_LAKE_DATA` hides them on screen only. The data is really private only after the last step.

## How it works

```
daily-refresh.yml -> public files, as today -> scripts/gated_copy.py -> POST /data/ingest -> private R2
                                                                                                |
index.html, lake/az/*  -> paid/js/gated-data.js -> GET /data/lakes, /data/lake/<slug>  <--------+
B4UFish app            -> app session token     -> same two routes
```

### Reading: `GET /data/lakes`, `GET /data/lake/<slug>` (`worker/src/lakedata.js`)

Headers: `Authorization: Bearer <web pass token or app session token>` and `X-B4U-Device`.
Token, session and two-device checks are the existing ones. Slugs match the public page addresses
(`lake-pleasant`, `bartlett`, ...); the 8 statewide lakes use their `weather.json` key (`mead`, ...).

200 answers:
- `/data/lakes`: `{schema_version, generated_at, page: {bs, fishing_today, watershed}, lakes: [...]}`
- `/data/lake/<slug>`: `{schema_version, generated_at, lake}`, the same lake plus `hourly` (48 hours)

Fields of each lake (one that has no value is `null`; the 8 statewide lakes have no level, wind or
satellite data):

| Group | Fields |
| --- | --- |
| Identity | `key`, `slug`, `name`, `lat`, `lon` |
| Level | `elevation_ft`, `full_pool_ft`, `below_full_ft`, `percent_full`, `storage_af`, `status`, `level_note`, `data_source`, `data_as_of`, `is_live`, `stale`, `source_ok` |
| Alamo only | `target_pool_ft`, `percent_of_target_raw`, `conservation_pool_ft`, `pct_of_conservation` |
| Whole objects, as in `lakes.json` | `flows`, `ramps`, `next_tournament`, `clarity`, `satellite` |
| `wind` | `speed_mph`, `gust_mph`, `dir_text`, `dir_deg`, `as_of`, `windward_bank`, `windward_segments`, `history_12h`, `sustained_hours`, `source`, `station`, `basis` |
| Bite | `bite`, `bite_days`, `bite_unavailable` |
| Weather | `air`, `daily`, `alerts`, and `hourly` (single lake only) |

The level, Alamo, object and wind fields keep their `lakes.json` names and values, and cover every lake
field the iPhone app reads from that file. A new `lakes.json` field the app should show must be added to
`LEVEL_FIELDS` or `WIND_FIELDS` in `scripts/gated_copy.py`; the Worker stores whatever it is sent.
`bite_score`, `bite_rating` and the `lakes.json` form of `daily` are left out: the app doesn't read them.
The app's full 7-day hourly weather (`weather.json`) is not in this document.

Every other answer has `error`, `reason`, `trial_days`, `price_text` and a free `preview`
(`{generated_at, lakes: [{slug, name, bite}]}`, where `bite` is the one-word headline, never a number):

| Status | `reason` | Meaning |
| --- | --- | --- |
| 401 | `no_token` | not signed in |
| 401 | `bad_token` | not a valid token (or app accounts are off) |
| 401 | `expired` | the pass is live but this sign-in is older than 7 days: sign in again |
| 401 | `device_removed` | not one of the account's two devices |
| 402 | `trial_ended` | the free trial is over |
| 402 | `expired` | the pass or App Store subscription ended, or was refunded |
| 402 | `no_pass` | signed in, never had a trial or pass |

503 `no_data` means nothing has been stored yet. All `/data` answers are `private, no-store`.

### Storage

Private R2, in the existing `TOPO` bucket (`b4ufish-topo`) under `lakedata/`. **No new binding is
needed.** `/topo/*` can't reach those files. To keep them apart, bind another private bucket as
`LAKE_DATA` and it is used instead. R2 was picked over KV because a new copy is readable at once
and it uses none of the account store's daily KV writes.

### Writing: `POST /data/ingest` and `scripts/gated_copy.py`

The script runs after the refresh has committed, reads the files it wrote plus `weather.json`, and
sends one document (about 190 KB) with the header `X-B4U-Ingest-Secret`. It never changes the public
files, can't fail the refresh job (3-minute limit, errors are warnings), never prints the secret, doesn't follow redirects, and refuses any field that looks like a
water temperature. The Worker rejects a wrong secret (401), a bad document (400), one over 3 MB (413),
one older than what it has (409) and one dated more than a day ahead (400). To see the document without sending it:

    python3 scripts/gated_copy.py --weather <weather.json> --out /tmp/gated.json

### Pages

`scripts/build_site.sh` runs `scripts/gated_hook.py`, which does nothing while the client flag is off.
With it on, the published home page and the 7 lake pages get CSS that hides the data, a trial / sign-in
card in its place, and `paid/js/gated-data.js`.

- **Always free:** lake names and outlines, the bite headline, weather alerts, closure notes,
  tournaments, directions, the moon calendar, the lake guides.
- **Hidden without access:** dial, highs and lows, hourly graph, 7-day outlook, levels, storage,
  watershed card, the lake structure map and the fish-structure panel (both print today's level).
- **No JavaScript, or the script fails:** the card stays, so the page is never blank.
- **Worker down:** someone with a live trial or pass sees the copy still in the page. Once that copy is
  stripped they see "try again".

The card in the page is what tells `gated-data.js` that the gate is on, so an older cached `paid-config.js`
(service worker or CDN) can't leave a member looking at the locked card.

Preview the "on" look locally: `bash scripts/build_site.sh`, then
`python3 scripts/gated_hook.py --site-dir _site --force-on`.

## Cutover, in this order

1. **Merge, then deploy the Worker with the flag off.** Check that `/data/lakes` answers 404.
2. **Set the secret.** Make one random value; store it as the Worker secret `LAKE_DATA_INGEST_SECRET`
   and as the GitHub secret of the same name. Never put it in a file.
3. **Start writing.** Set the variables `GATED_LAKE_DATA_URL`, then `GATED_LAKE_DATA_WRITE=1`. After the
   next refresh the workflow log should say `gated copy: stored 15 lakes`. Watch it for a day or two.
4. **App with sign-in live.** The app release that signs people in, links the App Store subscription and
   reads `/data/*` must be out first. It needs `SOCIAL_APP_ACCOUNTS = "on"`, which is tied to the chat
   release today (see the comment in `wrangler.toml`). That gate has to be lifted or split first.
5. **Set `GATED_LAKE_DATA = "1"`** and deploy. Check: no token gives 401 with the preview, a trial
   account gives 200.
6. **Set `GATE_CORE_LAKE_DATA: true`** and let the site deploy. Check signed out, on a trial, and with an
   ended trial.
7. **Later: stop publishing the numbers.** Only when hardly anyone is on app build 53 or older, because
   the app and its widget read the public files and would go blank. This step is **not built**. It needs:
   - `lakes.json`, `bite-statewide.json` and `watershed.json` left out of the published site (or cut down
     to the preview), and `#bs-data`, the lake cards, the watershed card and the lake page numbers removed
     from the HTML;
   - `map.svg` drawn without today's level;
   - `/satellite/`, `paid/3d.html`, `paid/bite.html` and the embedded lakes fallback in `index.html`
     changed to read from the Worker or do without (they read the public files today);
   - the service worker's `CACHE` name in `sw.js` raised, so old pages with the numbers are dropped from
     visitors' browsers;
   - the 7-day outlook and "Air now", which read the public `weather.json` in the `b4ufish-data`
     repository, changed to use the Worker. That file stays public for as long as the app needs it.

   **How to check it:** `python3 scripts/gated_leak_audit.py --site-dir _site` lists every published file that
   still has gated numbers. Today: `lakes.json`, `watershed.json`, `lake/az/bite-statewide.json`, the home page,
   and the 7 lake pages with their `map.svg`. Share tags, sitemap and structured data have none. It fails
   on a file that is not on that list. Step 7 is done when it passes with `--strict` (the public
   `weather.json` is in another repository and is not covered).

## Search traffic

- Step 6 keeps the titles, guides, species, seasons, directions and FAQ, but Google sees the numbers
  hidden behind a card. Pages titled "Water Level" may slip for "water level today" searches.
- Before step 6, add Google's paywall markup (`isAccessibleForFree: false` with the hidden sections
  named) so hidden text isn't taken for cloaking. Not built.
- Step 7 removes the numbers for good. Reword the titles, descriptions and FAQ that promise the current
  level first, and compare Search Console before and after step 6.

## Rollback

- **Pages:** set `GATE_CORE_LAKE_DATA: false`. The next deploy publishes today's pages again.
- **Worker:** set `GATED_LAKE_DATA = "0"` and deploy. Turn the page flag off first; if the Worker goes
  first, trial and pass holders still see the copy in the page, and everyone else sees the card.
- **Writing:** delete `GATED_LAKE_DATA_WRITE`. The stored copy stays as it was.
- **Secret leaked:** set a new value in both places. The secret can only write, never read.
- **After step 7:** publish the files again first, then turn the flags off.

## Limits to know about

- The copy is only as fresh as the refresh (about 5 times a day). A station's air temperature counts as
  "now" for 90 minutes; after that the page shows the forecast for the hour and says so.
- A refund from Apple is not seen by the Worker (it gets no App Store notices): that membership reads until
  its paid period ends.
- A web sign-in lasts at most 7 days. The gated pages renew it once a day, but a paying member who stays
  away for more than 7 days has to ask for a new email link, as for the 3D files today.
- Accounts from before the two-device limit are not limited until their next sign-in (existing rule).
- The small lake outlines on the home page still hint at how full a lake is.

## Tests

- `worker/test/lakedata.test.js`: flag off, every access case, device limit, app session, ingest.
- `worker/test/lakedata-bypass.test.js`: crafted tokens, paths and headers, CORS, caching, renewal.
- `tests/test_gated_leaks.py`: the list of public files with gated numbers, that the other public files
  (`guides.json`, `tournaments.json`, `copperstate-sale.json`, `sat/status.json`, ...) have none, that the gate
  adds no new copy when on, and that every gate ships off.
- `tests/test_gated_copy.py`, `tests/test_gated_hook.py`: off by default, sending, pages unchanged or gated.
- `paid/test/gated-data.test.mjs`: prompts, rendering, outage (page tests need jsdom, else they skip).
