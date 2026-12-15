# w2-b4uweb-airnow-lake: "Air now" follows the selected lake, and is on every lake page (Dec 15 2026)

Branch `web/airnow-lake-1215` (from `origin/main` 1c55078). Branch only: not merged, not deployed, no PR.
Code commit: 4a3d1a6. (This file replaces the add-to-home job's RESULT.md, which is still in git history.)

## What changed

- **Homepage box** (`#hero-airnow`): the label and the reading now use the selected lake and that
  lake's nearest station. With no lake selected it shows Saguaro Lake, as before.
- **7 lake pages** (alamo, apache, bartlett, canyon, lake-pleasant, roosevelt, saguaro): new "Air now
  near <lake>" row directly above "Local forecast hi / lo", with a large number (33.6px), the reading's
  time and the station.
- **`airnow.js`** (new): the B4UAirNow code moved out of `index.html` so all 8 pages share it. The rules
  are unchanged: station reading only when at most 90 minutes old, with time and station; otherwise that
  lake's forecast hour, "forecast, 7 AM"; otherwise a dash. The age is rechecked every minute.
- If weather.json cannot be loaded, the box uses the copy of the same lake saved in that browser, under
  the same 90-minute rule. It never shows another lake's reading.
- The homepage still requests weather.json once (shared with the 7-Day Outlook).
- No existing text was made smaller, and water temperature is not mentioned (a test checks this).

## How lake selection is detected

The homepage has no lake tabs or picker. The lakes are cards, `<details data-lake="roosevelt"
id="lake-roosevelt">`, and tapping one opens that lake's page. The box follows:

1. the address hash, on load and when it changes (`#lake-roosevelt`, `#lake-pleasant`, ...). Other hashes
   such as `#apps` keep the current lake; removing the hash returns to Saguaro;
2. a lake card being tapped or opened. **New behavior:** a tap also puts `#lake-<name>` in the homepage
   address, so pressing Back shows the lake just viewed.

## Are the lake pages generated?

Partly. The pages are hand-written, and the daily refresh (`scripts/refresh.py`) rewrites marked blocks in
them. The box is one of those blocks (`<!--lake-airnow-->`, `guide_airnow_html()`), so the refresh keeps it.
Its CSS is in each page's hand-written `<style>`, which the refresh does not touch. The reading is filled in
by the visitor's browser, because a number written at refresh time would be hours old.

## Tests

`python3 -m unittest discover -s tests`: **98 tests, all pass** (83 before). The 15 new ones are in
`tests/test_airnow_lakes.py`: each lake by hash on load, by hash change and by card; the box on every lake
page with time and station; stale reading, offline and missing-lake fallbacks; the generator keeping the box.

## Checked in headless Chrome (local copy, live weather.json, Dec 15 about 12:35 PM)

- Homepage: default, three lakes by hash on load, a hash change, a card tap, then Back. All showed the
  right lake and station.
- All 7 lake pages at 320, 390 and 1280 px: right lake and station, no sideways scrolling.
- No JavaScript exceptions. Screenshots of the homepage (320 and 390 px) and the Roosevelt page (390 and
  1280 px) looked right.

## Still needs a visual check

- A real iPhone (Safari). Only desktop Chrome at phone widths was used.
- The "forecast, <hour>" and dash states: covered by tests, not looked at on screen, because every
  station reading was fresh.

## For Tim to know

- Only the "Air now" box follows the lake. "Today's hourly" above it and the 7-Day Outlook below it
  do not change with the lake (the Outlook is for Saguaro).
- Some lakes share a station because it is the nearest one in weather.json: Roosevelt, Apache and Bartlett
  use Tonto Basin; Canyon and Saguaro use Mesa / Falcon Field. The distance is always shown.
- The sale bar was not touched, so `scripts/sync_copperstate_sale.py --check` was not run.
