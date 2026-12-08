# GitHub Pages migration (phase 1: prep, branch `pages-migration`)

b4u.fish is moving from Netlify to GitHub Pages (Actions-based deploy, custom domain
`b4u.fish`, DNS stays at GoDaddy). This branch only prepares the repo; nothing is cut over.

## What this branch adds

- `.nojekyll`, `CNAME` (`b4u.fish`).
- `.github/workflows/pages.yml` + `scripts/build_site.sh`: single-job deploy. Builds `_site`
  (publishable files only), writes a deterministic content hash to `_site/deployed-hash.txt`,
  and skips the deploy when the live `https://b4u.fish/deployed-hash.txt` already matches.
  Triggered by push to main (paths-ignore for `.github/**`, `scripts/**`, `docs/**`,
  `netlify/**`, `netlify.toml`, `CLAUDE.md`, `**/*.md`, `.gitignore`), manual dispatch, and
  `workflow_run` of `daily-refresh` / `satellite` (their `GITHUB_TOKEN` pushes do not fire `push`).
- Cache-busting `?t=` on site JSON fetches (Pages sends `max-age=600`, no per-path headers);
  `sw.js` bypasses its cache for `?t=` URLs (cache `b4u-fish-v4`).
- `/privacy` -> `/privacy/` everywhere, including `scripts/refresh.py`.
- `pv.js` uses geojs.io instead of the Netlify `/geo` edge function.

## Weather URL (to apply in index.html AFTER build 24 lands on main)

The weather code is not on this branch, so index.html is not edited here. Once the site reads
`weather.json`, use the Pages-hosted copy first and fall back to the existing b4ufish-data
Pages URL on any non-OK response, network error, or 6 s timeout (each attempt has its own 6 s):

```js
// Primary: same-site copy published into this repo by the Mini (scripts/mini/).
// Fallback: the b4ufish-data GitHub Pages copy (current publisher).
var WEATHER_URLS = [
  'https://b4u.fish/weather.json',
  'https://tjone7306.github.io/b4ufish-data/weather.json'
];
function fetchWeatherJson() {
  function attempt(i) {
    if (i >= WEATHER_URLS.length) return Promise.reject(new Error('weather.json unavailable'));
    var url = WEATHER_URLS[i] + (WEATHER_URLS[i].indexOf('?') === -1 ? '?' : '&') + 't=' + Date.now();
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 6000);
    return fetch(url, { cache: 'no-cache', signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .catch(function () { clearTimeout(timer); return attempt(i + 1); });
  }
  return attempt(0);
}
```

Notes:
- The `?t=` query makes `sw.js` (v4) skip its cache for these requests, so the service worker
  never stores an ever-growing set of weather.json URLs. Do not drop the `t=` param name.
- For a same-origin page the primary could also be `/weather.json`; the absolute URL is used
  so deploy previews and local servers still read the live file.
- A JSON parse error also falls through to the fallback (it rejects inside the `.then`).

## Mini change: publish weather.json into this repo (PREPARED, NOT INSTALLED)

Files (not installed, not executed, not loaded into launchd):

- `scripts/mini/run-weather-into-site.sh` — variant of `~/dev/b4ufish-data/scripts/run.sh`.
- `scripts/mini/com.tim.b4ufish-weather-site.plist` — launchd job, every 900 s, RunAtLoad.

How it works:
- Uses a dedicated clone `~/dev/fishing-dashboard-weather` (on `main`) — NOT
  `~/dev/fishing-dashboard`, which has someone else's uncommitted work.
- Same schedule rules as run.sh (America/Phoenix): 04:00–19:59 every 15 min;
  20:00–03:59 only when minute < 15 (hourly). Same lock-dir approach
  (`/tmp/b4ufish-weather-site.lock`, a separate lock so it never blocks the old publisher
  during a transition). Same optional `~/.config/b4ufish-weather.env` for the NWS contact.
- `fetch_weather.py` writes `weather.json` into its own repo root, so the script copies it from
  b4ufish-data into a private work dir (`~/Library/Caches/b4ufish-weather-site/scripts/`), seeds
  the previous `weather.json` from the site clone, runs it there, and copies the result to
  `weather.json` at the root of the site clone. b4ufish-data is never modified.
- `git pull --ff-only` before running; commits ONLY `weather.json` (pathspec commit);
  on push rejection `git pull --rebase` then push again; never force-pushes.

Install steps (at cutover, by hand):
1. `git clone https://github.com/tjone7306/fishing-dashboard.git ~/dev/fishing-dashboard-weather`
2. Run `bash ~/dev/fishing-dashboard-weather/scripts/mini/run-weather-into-site.sh` once by hand
   and check the log `~/Library/Logs/b4ufish-weather.log` and the commit.
3. Copy the plist to `~/Library/LaunchAgents/` and `launchctl load` it.
4. Decide whether to keep or unload the old `com.tim.b4ufish-weather` (b4ufish-data) job; the
   site keeps it as the fallback URL, so keeping both is safe (two NWS fetch runs per slot).

### Deploy interaction

- `scripts/**` and `docs/**` are in the `pages.yml` push `paths-ignore`, so commits that only
  touch these files do not deploy. The weather commit touches `weather.json` at the repo root,
  which is not ignored, so every weather commit triggers `pages.yml`. (The commit is a normal
  user push with the Mini's credentials, not `GITHUB_TOKEN`, so the `push` trigger fires.)
- `deployed-hash.txt` gating: if the built site is byte-identical to what is live, the deploy
  steps are skipped. `run-weather-into-site.sh` only commits when `weather.json` changed, and an
  unchanged weather.json never redeploys.
- `concurrency: pages, cancel-in-progress: true` means a burst of commits (weather + daily refresh)
  collapses to one deploy of the latest main.

## Cutover checklist (phase 2, not done here)

- Merge `pages-migration` into main; Settings -> Pages -> Source: GitHub Actions; custom domain
  `b4u.fish`, enforce HTTPS once the cert is issued.
- GoDaddy DNS: apex A/AAAA to GitHub Pages IPs, `www` CNAME to `tjone7306.github.io`.
- Remove `netlify.toml` and `netlify/` after cutover.
- Install the Mini weather job (above) and apply the weather URL snippet in index.html.

## Pre-merge test of pages.yml

A workflow file that exists only on a feature branch cannot be dispatched (`workflow_dispatch`
only works for workflows present on the default branch). To verify the deploy on the
`tjone7306.github.io` URL before merging into main:

1. On the branch, temporarily add it to the push trigger in `pages.yml`, e.g.
   `branches: [main, pages-migration]`, commit and push the branch.
2. Under Settings -> Environments -> `github-pages` -> Deployment branches, allow that branch
   (by default only main may deploy to the `github-pages` environment).
3. Check the run and the github.io site. For `push` the workflow checks out `github.sha`, so it
   builds the branch commit, not main.
4. Revert the extra branch line (back to `branches: [main]`) before merging.

`deployed-hash.txt` is compared against the live `https://b4u.fish/deployed-hash.txt`. Before
the DNS cutover b4u.fish is still served by Netlify, so the fetch returns 404 (live hash
`unknown`) and the check always deploys. That is intended.
