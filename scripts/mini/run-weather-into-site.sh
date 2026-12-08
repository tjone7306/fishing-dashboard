#!/bin/bash
# PREPARED, NOT INSTALLED. Do not run until the GitHub Pages cutover (see docs/pages-migration.md).
#
# B4UFish weather publisher, variant that publishes into the SITE repo (fishing-dashboard) so
# https://b4u.fish/weather.json is served by GitHub Pages. Based on ~/dev/b4ufish-data/scripts/run.sh.
# launchd would fire this every 15 min (scripts/mini/com.tim.b4ufish-weather-site.plist, NOT loaded).
# Schedule (America/Phoenix): 04:00-19:59 every invocation; 20:00-03:59 only when minute < 15 (hourly).
# Never force-pushes. A lock dir prevents overlapping runs. Commits ONLY weather.json.
#
# Paths:
#   DATA_REPO  ~/dev/b4ufish-data            source of scripts/fetch_weather.py (read, not modified)
#   SITE_REPO  ~/dev/fishing-dashboard-weather  dedicated clone of tjone7306/fishing-dashboard on main
#              (NOT ~/dev/fishing-dashboard, which has someone else's uncommitted work)
#   WORK       ~/Library/Caches/b4ufish-weather-site  private copy of fetch_weather.py + points cache
#
# fetch_weather.py writes weather.json next to its own parent dir (ROOT = script dir/..), so it is run
# from WORK/scripts/ and its output WORK/weather.json is copied to SITE_REPO/weather.json.
# WORK/weather.json is seeded from the last published site copy so the script's stale-carry-over
# (it reads the previous weather.json) works off what is actually live.
set -u
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"
DATA_REPO="$HOME/dev/b4ufish-data"
SITE_REPO="$HOME/dev/fishing-dashboard-weather"
WORK="$HOME/Library/Caches/b4ufish-weather-site"
LOCK=/tmp/b4ufish-weather-site.lock
LOG="$HOME/Library/Logs/b4ufish-weather.log"
ts() { TZ=America/Phoenix date +%FT%T%z; }

# Optional, kept out of the repo: B4UFISH_NWS_CONTACT=... (contact for the NWS User-Agent)
[ -f "$HOME/.config/b4ufish-weather.env" ] && . "$HOME/.config/b4ufish-weather.env" && export B4UFISH_NWS_CONTACT

H=$(TZ=America/Phoenix date +%H); M=$(TZ=America/Phoenix date +%M)
H=$((10#$H)); M=$((10#$M))
if [ "$H" -lt 4 ] || [ "$H" -ge 20 ]; then
  [ "$M" -lt 15 ] || exit 0
fi

if ! mkdir "$LOCK" 2>/dev/null; then
  echo "$(ts) SITE SKIP previous run still holds $LOCK" >> "$LOG"
  exit 0
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT INT TERM

cd "$SITE_REPO" || exit 1
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "$(ts) SITE ABORT $SITE_REPO is not on main" >> "$LOG"; exit 1; }
# Stay current with main (the daily-refresh bot commits often); fast-forward only.
git pull -q --ff-only origin main || { echo "$(ts) SITE pull --ff-only failed" >> "$LOG"; exit 1; }

mkdir -p "$WORK/scripts" || exit 1
cp "$DATA_REPO/scripts/fetch_weather.py" "$WORK/scripts/fetch_weather.py" || exit 1
[ -f "$WORK/scripts/points-cache.json" ] || cp "$DATA_REPO/scripts/points-cache.json" "$WORK/scripts/" 2>/dev/null
[ -f "$SITE_REPO/weather.json" ] && cp "$SITE_REPO/weather.json" "$WORK/weather.json"

/usr/bin/python3 "$WORK/scripts/fetch_weather.py" || exit 1
cp "$WORK/weather.json" "$SITE_REPO/weather.json.tmp" && mv "$SITE_REPO/weather.json.tmp" "$SITE_REPO/weather.json" || exit 1

git add -- weather.json
if git diff --cached --quiet -- weather.json; then
  exit 0
fi
# Pathspec commit: only weather.json, even if anything else were staged.
git commit -q -m "weather $(TZ=America/Phoenix date '+%Y-%m-%d %H:%M MST')" -- weather.json || exit 1
if ! git push -q origin main; then
  git pull -q --rebase origin main && git push -q origin main || {
    echo "$(ts) SITE PUSH FAILED (left committed locally)" >> "$LOG"; exit 1; }
fi
