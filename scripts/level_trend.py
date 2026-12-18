#!/usr/bin/env python3
"""7-day lake level change and trend for lakes.json (app-only, additive; see docs/lakes-json.md).

  level_change_7d_ft  published elevation_ft minus the elevation about 7 days before data_as_of,
                      in feet, rounded to 2 decimals; null when no usable reading exists.
  level_trend_7d      "rising" (>= +0.05), "falling" (<= -0.05), "steady" (strictly inside), or null.

Where the 7-day-old reading comes from, per lake (same public sources the refresh already uses):
  roosevelt, apache, canyon, saguaro, bartlett
            SRP daily report for (report date - 7 days): the same page with ?reportDate=Y-M-D.
  alamo     USACE CDA hourly elevation series (the request refresh.get_usace() already makes).
  pleasant  CAP publishes only the current reading, so the refresh keeps its own rolling snapshots
            in scripts/data/level_history.json (every lake is recorded there; it is also the
            fallback for the other six when their history request fails).

Rules: the old reading must be within 1.5 days of (data_as_of - 7 days), otherwise null. Nothing here
may fail the refresh: every problem yields null fields and a WARN line. Stdlib only, no network (the
caller passes in what it fetched).

CLI (one-off, e.g. to rebuild a lost history file from the refresh commits):
  python3 scripts/level_trend.py --seed-from-git [days]
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

MST = timezone(timedelta(hours=-7))  # Phoenix: no DST
DAYS = 7
TOLERANCE = timedelta(days=1.5)      # how far the old reading may be from (as_of - 7 days)
THRESHOLD_FT = 0.05                  # |change| below this is "steady"
MAX_ABS_CHANGE_FT = 100.0            # sanity: a bigger 7-day move means mixed units / datum, not water
M_TO_FT = 3.280839895
HISTORY_REL = Path("scripts") / "data" / "level_history.json"
KEEP_DAYS = 10                       # snapshots older than this are dropped
MIN_GAP = timedelta(hours=3)         # at most one snapshot per lake per 3 h
MAX_POINTS = 100                     # hard cap per lake (file size guard)
SRP_LAKES = ("roosevelt", "apache", "canyon", "saguaro", "bartlett")


def _num(v):
    """A finite real number, else None (bool is not a number)."""
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        return None
    return float(v)


def to_dt(v):
    """ISO date / datetime (str, date or datetime) -> aware datetime; None if unusable.
    A date-only value (SRP report date) is placed at local noon; naive times are Phoenix time."""
    try:
        if isinstance(v, datetime):
            d = v
        elif isinstance(v, date):
            d = datetime(v.year, v.month, v.day, 12)
        elif isinstance(v, str) and len(v.strip()) == 10:
            y = date.fromisoformat(v.strip())
            d = datetime(y.year, y.month, y.day, 12)
        elif isinstance(v, str) and v.strip():
            d = datetime.fromisoformat(v.strip().replace("Z", "+00:00"))
        else:
            return None
    except (ValueError, TypeError):
        return None
    return d if d.tzinfo else d.replace(tzinfo=MST)


def trend_label(change):
    """rising / falling / steady from the published (2-decimal) change; None for None."""
    c = _num(change)
    if c is None:
        return None
    if c >= THRESHOLD_FT:
        return "rising"
    if c <= -THRESHOLD_FT:
        return "falling"
    return "steady"


def change_7d(cur_elev, cur_asof, points):
    """(change_ft, past_asof_iso) or (None, None).

    `points` is an iterable of (as_of, elevation_ft). The point nearest to cur_asof - 7 days is used,
    and only if it lies within TOLERANCE of that target. Never guesses: bad input -> (None, None)."""
    cur, now_t = _num(cur_elev), to_dt(cur_asof)
    if cur is None or now_t is None:
        return None, None
    target = now_t - timedelta(days=DAYS)
    best = None
    for p in points or ():
        try:
            t, e = to_dt(p[0]), _num(p[1])
        except (TypeError, IndexError, KeyError):
            continue
        if t is None or e is None:
            continue
        off = abs(t - target)
        if off <= TOLERANCE and (best is None or off < best[0]):
            best = (off, t, e)
    if best is None:
        return None, None
    change = round(cur - best[2], 2) + 0.0  # + 0.0: never publish -0.0
    if abs(change) > MAX_ABS_CHANGE_FT:
        return None, None
    return change, best[1].astimezone(MST).isoformat(timespec="seconds")


# ---------------------------------------------------------------- source history -> points
def usace_points(doc):
    """USACE CDA timeseries document -> [(aware datetime, elevation in feet)]. Unknown unit -> []."""
    if not isinstance(doc, dict):
        return []
    unit = str(doc.get("unit") or "").strip().lower()
    if unit in ("ft", "feet", "foot"):
        k = 1.0
    elif unit in ("m", "meter", "meters", "metre", "metres"):
        k = M_TO_FT
    else:
        return []
    out = []
    for v in doc.get("values") or []:
        try:
            t, e = to_dt(v[0]), _num(v[1])
        except (TypeError, IndexError, KeyError):
            continue
        if t is not None and e is not None:
            out.append((t, e * k))
    return out


def srp_points(report, target_day):
    """Parsed SRP report (refresh.parse_srp shape) for target_day -> {lake: [(date_iso, elev_ft)]}.
    {} unless the page really is a report within one day of target_day."""
    try:
        rd = report["date"]
        if abs((rd - target_day).days) > 1:
            return {}
        return {k: [(rd.isoformat(), report["lakes"][k]["elev"])]
                for k in SRP_LAKES if _num(report["lakes"].get(k, {}).get("elev")) is not None}
    except (KeyError, TypeError, AttributeError):
        return {}


# ---------------------------------------------------------------- rolling snapshots
def load_history(path):
    """{lake: [[as_of_iso, elevation_ft], ...]} from the history file; {} if absent or unreadable."""
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
        lakes = doc.get("lakes")
    except (OSError, ValueError, AttributeError):
        return {}
    out = {}
    for k, pts in (lakes.items() if isinstance(lakes, dict) else ()):
        good = []
        for p in pts if isinstance(pts, list) else ():
            if (isinstance(p, list) and len(p) == 2 and isinstance(p[0], str)
                    and to_dt(p[0]) is not None and _num(p[1]) is not None):
                good.append([p[0], p[1]])
        out[str(k)] = good
    return out


def record(history, key, asof, elev, now):
    """Add one snapshot (as_of string as published, elevation_ft) and prune. True if history changed.
    A reading with an as_of already stored replaces its value (SRP revises a report date's numbers
    during the day; the last one wins). Otherwise it is added only if >= MIN_GAP from every other."""
    before = json.dumps(history.get(key))
    pts = [list(p) for p in history.get(key) or []]
    t, e = to_dt(asof), _num(elev)
    if isinstance(asof, str) and t is not None and e is not None:
        same = [p for p in pts if p[0] == asof]
        if same:
            same[0][1] = elev
        elif all(abs(t - to_dt(p[0])) >= MIN_GAP for p in pts):
            pts.append([asof, elev])
    floor = to_dt(now) - timedelta(days=KEEP_DAYS)
    pts = sorted((p for p in pts if to_dt(p[0]) >= floor), key=lambda p: to_dt(p[0]))[-MAX_POINTS:]
    history[key] = pts
    return json.dumps(pts) != before


def record_all(history, lakes, now):
    """Record every lake whose source answered this run. True if anything changed."""
    changed = False
    for lk in lakes:
        if isinstance(lk, dict) and lk.get("source_ok", True):
            changed |= record(history, lk.get("key"), lk.get("data_as_of"), lk.get("elevation_ft"), now)
    return changed


def save_history(path, history):
    lines = ",\n".join(f'    {json.dumps(k)}: {json.dumps(history[k], separators=(",", ":"))}' for k in history)
    text = ('{\n  "note": "Rolling lake level snapshots [data_as_of, elevation_ft] written by '
            'scripts/refresh.py (scripts/level_trend.py). Do not hand edit.",\n'
            '  "lakes": {\n' + lines + "\n  }\n}\n")
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


# ---------------------------------------------------------------- per-lake result
def compute_all(lakes, sources=None, history=None, log=None):
    """{lake key: (level_change_7d_ft, level_trend_7d)} for the lakes.json lake objects.

    For each lake the source history (`sources[key]`) is tried first, then the rolling snapshots
    (`history[key]`). A lake with no usable reading gets (None, None). Never raises."""
    sources, history, out = sources or {}, history or {}, {}
    for lk in lakes:
        key = lk.get("key") if isinstance(lk, dict) else None
        if key is None:
            continue
        change = past = used = None
        try:
            for label, pts in (("source history", sources.get(key)), ("snapshots", history.get(key))):
                change, past = change_7d(lk.get("elevation_ft"), lk.get("data_as_of"), pts)
                if change is not None:
                    used = label
                    break
        except Exception as e:  # noqa: BLE001  (never fail the refresh over the trend)
            change = None
            if log:
                log(f"WARN level trend {key}: {e}")
        out[key] = (change, trend_label(change))
        if log:
            log(f"level 7d {key}: {change:+.2f} ft {out[key][1]} (vs {past}, {used})" if change is not None
                else f"level 7d {key}: null (no reading within 1.5 days of 7 days before {lk.get('data_as_of')})")
    return out


# ---------------------------------------------------------------- CLI: seed from the refresh commits
def seed_from_git(root, days=KEEP_DAYS, now=None):
    """Rebuild the history from the lakes.json versions the refresh committed in the last `days` days.
    These are the same (data_as_of, elevation_ft) pairs record_all() would have stored."""
    now = now or datetime.now(MST)
    revs = subprocess.run(["git", "log", f"--since={days + 1} days ago", "--format=%H", "--reverse", "--", "lakes.json"],
                          cwd=root, capture_output=True, text=True, check=True).stdout.split()
    history = {}
    for rev in revs:
        r = subprocess.run(["git", "show", f"{rev}:lakes.json"], cwd=root, capture_output=True, text=True)
        try:
            lakes = json.loads(r.stdout)["lakes"]
        except (ValueError, KeyError, TypeError):
            continue
        record_all(history, lakes, now)
    return history


def main(argv):
    if len(argv) >= 2 and argv[1] == "--seed-from-git":
        root = Path(__file__).resolve().parent.parent
        history = seed_from_git(root, int(argv[2]) if len(argv) > 2 else KEEP_DAYS)
        save_history(root / HISTORY_REL, history)
        print(f"wrote {HISTORY_REL}: " + ", ".join(f"{k} {len(v)}" for k, v in history.items()))
        return 0
    print(__doc__.strip(), file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
