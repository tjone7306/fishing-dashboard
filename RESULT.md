# x-web-lake-seo: search and share data for b4u.fish (Dec 15 2026)

Branch `web/lake-seo-tests-1215`, from `origin/main` 41b8aaf. Nothing merged, deployed or published.

## What changed on the pages

| Where | Change |
|---|---|
| Lake guides (7) | Title now leads with the search phrase: "Lake Pleasant Water Level Today & Fishing Report". New description per lake, and the share tags use the same text. |
| Lake guides | A dated report line replaces "tracked on the b4u.fish dashboard": level, percent full, feet below full, air temperature, bite word, next tournament. It uses only facts already on the page. |
| Lake guides | Real headings on the live card and the tournament card. The button opens that lake's card on the dashboard, not just the top of the page. |
| Lake guides | JSON-LD: page, lake (location, map, full pool, level, percent full, storage), breadcrumb, FAQ, site, publisher, and one event per listed tournament. FAQ markup now matches the visible text; before, it did not. |
| Homepage | New title, description and main heading ("Phoenix Lake Levels"). The lake name on each card is a real link; before, the cards worked by script only. |
| Homepage | The static HTML shows today's values. It had July's: high 100°, low 78°, a 108° graph. Visitors with JavaScript already saw the right numbers. |
| Lake index | Title and heading now say "Arizona". |
| `404.html` | New page with links to the dashboard and all lakes. |
| `sitemap.xml` | Privacy, widgets and add-to-home no longer claim to change every refresh. |
| Guide copy | Lines about "cooling water", "warm water" and "warming pockets" reworded on all 7 lakes (air temperature only rule). `guides.json`, which the app reads, was regenerated with the same wording. |

Canonical URLs, `robots.txt` and the lake-to-lake links were already right. They are now covered by tests.

## How it works

`scripts/seo.py` writes all of this from `lakes.json`, `tournaments.json` and the page itself. The daily
refresh runs it near the end; if it fails, the refresh logs a warning and carries on. By hand:
`python3 scripts/seo.py` (or `--check`). To add a page to the sitemap, edit `SITEMAP` in that file.

## Tests

- Python: 83 before, 119 now, all pass (35 in the new `tests/test_seo.py`, 1 more in the offline refresh test).
- I broke the pages 12 different ways on purpose; the new tests caught all 12.
- `tests/site_audit.py` was updated to the new titles and headings. Its one remaining issue was there before:
  `paid/3d.html` links to `pass.html#signin`, which does not exist.
- Headless Chrome, 7 pages at 320, 390 and 1280 px: no sideways scrolling and no contrast problems. The only
  new small tap targets are the lake names on the homepage cards; the whole card around them opens the same page.
- `scripts/build_site.sh` builds, and the built site passes the same audit.
- Not checked: a real phone, Google's Rich Results Test and Search Console (they need the live site), and a
  full refresh against the real data sources (only the offline one was run).

## Merging

Merges cleanly with `origin/main`, `web/airnow-lake-1215` and `web/gated-lake-data-1215` as of 1 PM, apart from
this RESULT.md. A later data refresh on main can conflict in the lake pages, `index.html` or `sitemap.xml`. If so,
take main's copy of those files, run `python3 scripts/seo.py`, then `python3 scripts/emit_guides_json.py`.

## For Tim

1. **Canyon Lake tournament on Feb 20, 2027 (Roostertales).** Our own note says the Forest Service closure runs
   through Feb 28, with reopening targeted for mid-January. Worth checking with the club. It was already listed;
   it is now in the event markup too.
2. **Your email is in the refresh script.** The User-Agent in `scripts/refresh.py` includes your Yahoo address,
   so it goes to the sites the refresh fetches from. It was there before this job and I did not change it.
   Keep it, or pick a different contact?
3. **Read the report line** on one lake page before merging. It is new visible text and sits above the numbers.
4. **The bite score code has a part commented "Water temp (15)"** (`scripts/refresh.py`). I only saw the comment
   and left the scoring alone. The new test finds no water temperature wording on any published page.
5. Not done, needs your call: today's level inside the Google description, ramp status or satellite photos on the
   public lake pages, a share image per lake, and an intro paragraph on the homepage.
