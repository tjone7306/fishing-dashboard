# Walkthrough: first-run tour, help button, "How to use b4u.fish" guide

Status: built, **OFF for visitors** (`WALKTHROUGH: false`). Preview with `?walkthrough=1`.

## What it is

- **Tour**: a short spotlight tour that runs once on a first visit. Dashboard: up to 7 steps
  (bite score, hourly graph, 7-Day Outlook, lake cards, "going" chip for members, web pass extras,
  help button). Lake guide page: up to 5 steps (map, today's conditions, anglers heading here,
  tournaments, help button). Skip on every step, Back / Next, "2 of 6" progress. Escape or a tap
  outside closes it. A step whose target is missing or hidden is skipped.
- **Help button**: a "?" pinned bottom right on the dashboard, the lake hub and every lake guide.
  It opens the guide.
- **Guide**: `/guide/`, one section per live tool, with "Replay the tour".

## Switches (`walkthrough/walkthrough-config.js`)

| Switch | Shipped | Meaning |
|---|---|---|
| `WALKTHROUGH` | `false` | `true` = on for every visitor |
| `PREVIEW_PARAM` | `true` | while the master switch is off, `?walkthrough=1` turns it on in that browser only (`?walkthrough=0` turns it back off) |
| `TOUR_VERSION` | `1` | bump to show the tour once more to everyone |
| `SITE_FLAGS.LAKE_CARD_DETAILS` | `false` | set `true` if the dashboard lake cards expand again; the fish-structure map / Focus mode guide section then appears |

Turn it on for everyone: set `WALKTHROUGH: true`, commit, merge to main. The next Pages deploy adds
the hook. Nothing else to edit.

## How it reaches the pages (generated vs hand-edited)

No page in the repo is edited. `index.html`, `lake/az/index.html` and the lake guides are patched
daily by the refresh script, so the hook is added to the **published copy** instead:
`scripts/build_site.sh` runs `scripts/walkthrough_hook.py --site-dir _site` at every deploy (the same
pattern as `scripts/anglers_hook.py`). A daily refresh cannot drop it.

| Config | What the published pages get |
|---|---|
| `WALKTHROUGH: true` | one `<script type="module" src="/walkthrough/walkthrough.js">` before `</body>` |
| off + `PREVIEW_PARAM: true` (shipped) | one small inline loader: no request and no change on screen unless the browser asked for the preview |
| both `false` | pages byte-identical to a build without the walkthrough; `/walkthrough/` and `/guide/` are not published |

Hand-written files: `walkthrough/*` (config, data, tour engine, guide script, two CSS files),
`guide/index.html`, `scripts/walkthrough_hook.py`.

## Adding or changing a step or guide section

Edit `walkthrough/walkthrough-data.js` only. Steps and sections are plain data:

```js
{ id: 'going', page: 'home', requires: 'SOCIAL_PLANS', targets: ['#snap-list .b4u-going'], title: '...', body: '...' }
```

`requires` names a flag (or a list). Flags are every boolean in `PAID_CONFIG`
(`paid/js/paid-config.js`) plus `SITE_FLAGS`. An item shows only when its flags are `true`, so the
member-messages section appears by itself the day `SOCIAL_CHAT` is turned on. Keep copy plain, US
units, and do not describe anything that is app-only.

## Storage and privacy

One localStorage key, `b4u_walkthrough_v<TOUR_VERSION>`, e.g. `{"home":"done","lake":"shown"}`, plus
`b4u_walkthrough_preview` for a browser that asked for the preview. No cookies, no tracking, no
network call beyond the walkthrough's own files and `paid-config.js` (read for flags).

## Tests

```
python3 -m unittest discover -s tests          # includes the hook tests and the node data tests
node --test tests/walkthrough_data.test.mjs    # step / guide data, flag filtering, seen-state
node tests/walkthrough_e2e.mjs                 # headless Chrome end-to-end (optional; needs Chrome)
node tests/walkthrough_shots.mjs --out <dir>   # screenshots of every step, the button and the guide
```
