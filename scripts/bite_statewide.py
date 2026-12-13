#!/usr/bin/env python3
"""Statewide bite scores and hour-by-hour best times (paid web tier, branch web/paid-tier).

Writes `lake/az/bite-statewide.json`: for 15 lakes (round 5) and each of the next 7 days. The 7
Phoenix-area lakes come from lakes.json (pleasant, roosevelt, apache, canyon, saguaro, bartlett,
alamo; the Jojoba 6 m patch is a 3D detail patch on Bartlett, not a lake). The 8 statewide lakes
(STATEWIDE_LAKES below: horseshoe, mead, powell, mohave, lyman, sancarlos, havasu, cragin) are NOT
in lakes.json (that file stays exactly as app build 43 reads it); their weather is already in
weather.json, which carries all 15 lakes with lat / lon. For each lake and day:
  * the bite score from refresh.py `score_day()` (the Python original; the app's Swift
    `BiteScore.scoreDay` is a copy, recorded against it in the app's bite-score-fixture.json),
    fed with THAT LAKE's own weather instead of the Phoenix-wide inputs behind
    lakes.json `bite_score` / `fishing_today`;
  * an hour-by-hour bite index (05:00-21:00 local) and the two best 2-hour windows.

Inputs, built the way the app's `BiteEngine.dayInput` builds them from weather.json (which is the
same recipe as refresh.py `build_bs`, applied per lake):
  * pressure: today t6 / t24 = station pressure now minus the observed_history hour nearest 6 h /
    24 h ago (within 3 h), rounded to 0.01 inHg; other days t24 = noon minus previous noon (no
    pressure forecast exists, so this is 0 for forecast days, as in build_bs) and t6 = t24 / 4;
  * wind: mean speed of local hours 06-18, direction = speed-weighted mean of those hours on a
    16-point compass (falls back to the daily dominant direction when calm);
  * cloud: mean sky cover of hours 06-18; high / low: the day's forecast high / low;
  * sun and moon (round 5): computed for THE LAKE'S OWN lat / lon from weather.json, in Arizona
    time (UTC-7, no DST), by scripts/sunmoon.py, a port of the app's SunMoon.swift (the app does
    the same on the phone, so the 7 Phoenix lakes now match the app's per-lake behaviour too).
    The moon's upper transit borrows the previous day's + 50 min when it falls outside the day
    and underfoot = overhead + 745 min, as refresh.py and the app's BiteEngine do. refresh.py's
    USNO Phoenix rows are used only as a cross-check (`astro_check` in the output). A lake with
    no coordinates gets no score ("Score unavailable: ..."), never Phoenix's times.

This module is stdlib only and never does network I/O. refresh.py calls `build()` with the
weather.json document it already fetched and its own `score_day`; the CLI below builds the same
file from local copies (used for the branch sample and tests):

    python3 scripts/bite_statewide.py --weather ~/dev/b4ufish-data/weather.json \
        --lakes lakes.json --out lake/az/bite-statewide.json

Gating: this is public data like lakes.json (the paid UI is honor-system gating on screen; see
docs/PAID-TIER.md "Honest gating"). The iOS app does not read this file.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import sunmoon  # noqa: E402  (stdlib only, no network)

MST = timezone(timedelta(hours=-7))  # Phoenix, no DST
DIR16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
SCHEMA_VERSION = 1
DAYS = 7
HOUR_FIRST, HOUR_LAST = 5, 21  # hour-by-hour span (score_day's fishable() is 05:00-22:00)
OUT_REL = "lake/az/bite-statewide.json"
STALE_MAX_HOURS = 48  # a weather block older than this gives "Score unavailable", not a score
PHOENIX_LATLON = (33.45, -112.07)  # refresh.py usno() point, used only for astro_check

# The 8 statewide lakes (keys as in weather.json and the app's StatewideLakes.swift), with the
# display names used on bite.html: the app's full names, Cragin shortened from
# "C.C. Cragin (Blue Ridge)" so it fits a phone row, and "San Carlos" (the app's display name).
STATEWIDE_LAKES = [("horseshoe", "Horseshoe Lake"), ("mead", "Lake Mead"), ("powell", "Lake Powell"),
                   ("mohave", "Lake Mohave"), ("lyman", "Lyman Lake"), ("sancarlos", "San Carlos"),
                   ("havasu", "Lake Havasu"), ("cragin", "C.C. Cragin")]


def all_lakes(lakes_doc):
    """[(key, name, group)]: the lakes.json lakes (group "phoenix") then STATEWIDE_LAKES ("statewide"),
    without duplicates."""
    out = [(lk["key"], lk.get("name") or lk["key"], "phoenix") for lk in (lakes_doc or {}).get("lakes") or []]
    seen = {k for k, _, _ in out}
    out += [(k, n, "statewide") for k, n in STATEWIDE_LAKES if k not in seen]
    return out


# ------------------------------------------------------------------ small helpers
def parse_t(s):
    if not s:
        return None
    try:
        t = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=MST)


def deg2dir(d):
    return DIR16[int((d % 360) / 22.5 + 0.5) % 16]


def tmin(s):
    if not s:
        return None
    h, m = str(s).split(":")[:2]
    return int(h) * 60 + int(m)


def mfmt(mins):
    mins %= 1440
    return f"{mins // 60:02d}:{mins % 60:02d}"


def hm12(mins):
    mins %= 1440
    h, m = divmod(mins, 60)
    return f"{(h % 12) or 12}:{m:02d} {'AM' if h < 12 else 'PM'}"


def trend_label(t):
    if t <= -0.05:
        return "falling-fast"
    if t < -0.01:
        return "falling"
    if t <= 0.01:
        return "stable"
    if t <= 0.05:
        return "rising"
    return "rising-fast"


def front_phase(t24):
    return "pre-front" if t24 <= -0.08 else "post-front" if t24 >= 0.08 else "stable"


FRONT_CTX = {"pre-front": "falling ahead of a front", "post-front": "rising behind a front", "stable": "no front"}


def midnight(ds):
    d = date.fromisoformat(ds)
    return datetime(d.year, d.month, d.day, tzinfo=MST)


# ------------------------------------------------------------------ weather.json -> snapshot
def snapshot(wlake):
    """weather.json lake block -> {hours: [...], current_p, days: {date: daily}} (as the app's
    NWSWeatherCopy.Lake.snapshot: observed_history before the first forecast hour, then the
    hourly forecast, which has no pressure)."""
    fc = []
    for h in wlake.get("hourly") or []:
        t = parse_t(h.get("time"))
        if t is None:
            continue
        deg = h.get("wind_dir_deg")
        if deg is None and h.get("wind_dir") in DIR16:
            deg = DIR16.index(h["wind_dir"]) * 22.5
        fc.append(dict(t=t, temp=h.get("temp_f"), wind=h.get("wind_mph"), deg=deg, cloud=h.get("sky_pct"),
                       p=None, precip=h.get("precip_pct")))
    fc.sort(key=lambda x: x["t"])
    first = fc[0]["t"] if fc else datetime.max.replace(tzinfo=timezone.utc)
    hist = []
    for o in wlake.get("observed_history") or []:
        t = parse_t(o.get("time"))
        if t is None or not t < first - timedelta(minutes=30):
            continue
        hist.append(dict(t=t, temp=None, wind=o.get("wind_mph"), deg=o.get("wind_dir_deg"), cloud=None,
                         p=o.get("pressure_inhg"), precip=None))
    hist.sort(key=lambda x: x["t"])
    obs = wlake.get("observed") or {}
    days = {d.get("date"): d for d in wlake.get("daily") or [] if isinstance(d, dict) and d.get("date")}
    return dict(hours=hist + fc, current_p=obs.get("pressure_inhg"), days=days)


def hour_nearest(hours, t):
    if not hours:
        return None
    best = min(hours, key=lambda h: abs((h["t"] - t).total_seconds()))
    return best if abs((best["t"] - t).total_seconds()) <= 3 * 3600 else None


def hours_on(hours, ds, lo, hi):
    m0 = midnight(ds)
    return [h for h in hours if lo <= math.floor((h["t"] - m0).total_seconds() / 3600) <= hi]


# ------------------------------------------------------------------ astro (sun / moon)
def astro_from_by_day(by_day):
    """refresh.py build_bs() `by_day` rows -> {date: astro} (USNO, Phoenix)."""
    out = {}
    for r in by_day or []:
        out[r["date"]] = {k: r.get(k) for k in ("sunrise", "sunset", "moon_upper", "moon_lower", "moonrise",
                                                 "moonset", "moon_phase")}
    return out


def astro_from_fishing_today(ft):
    """lakes.json `fishing_today` -> {today: astro}. Offline fallback for the CLI: only today's
    sun / moon times are in lakes.json (solunar windows are the event time +-60 min)."""
    if not ft:
        return {}
    sr, ss = parse_t(ft.get("sunrise")), parse_t(ft.get("sunset"))
    if not sr or not ss:
        return {}
    ds = sr.astimezone(MST).date().isoformat()

    def centre(group, kind):
        for w in (ft.get("solunar") or {}).get(group) or []:
            if w.get("kind") == kind and parse_t(w.get("start")):
                return mfmt(int((parse_t(w["start"]).astimezone(MST) - midnight(ds)).total_seconds() // 60) + 60)
        return None

    hm = lambda t: t.astimezone(MST).strftime("%H:%M")  # noqa: E731
    return {ds: dict(sunrise=hm(sr), sunset=hm(ss), moon_upper=centre("major", "overhead"),
                     moon_lower=centre("major", "underfoot"), moonrise=centre("minor", "moonrise"),
                     moonset=centre("minor", "moonset"), moon_phase=(ft.get("moon") or {}).get("phase"))}


def lake_astro(lat, lon, today, days=DAYS):
    """{date: astro} for `days` days from `today` (a date) at the lake's own lat / lon, Arizona time.
    Same keys as astro_from_by_day() plus moon_illum. Upper transit missing that day -> previous
    day's + 50 min (refresh.py / app BiteEngine); underfoot = overhead + 745 min."""
    out = {}
    prev = sunmoon.day((today - timedelta(days=1)).isoformat(), lat, lon)
    for k in range(days):
        ds = (today + timedelta(days=k)).isoformat()
        d = sunmoon.day(ds, lat, lon)
        up = tmin(d["upper"])
        if up is None and prev.get("upper"):
            up = tmin(prev["upper"]) + 50
        out[ds] = {"sunrise": d["sunrise"], "sunset": d["sunset"],
                   "moon_upper": mfmt(up) if up is not None else None,
                   "moon_lower": mfmt(up + 745) if up is not None else None,
                   "moonrise": d["moonrise"], "moonset": d["moonset"],
                   "moon_phase": d["phase"], "moon_illum": d["illum"]}
        prev = d
    return out


def astro_check(reference, today, days=DAYS):
    """Compare sunmoon.py at refresh.py's USNO point with USNO rows ({date: astro}); returns
    {vs, days, max_diff_min, missing} (missing: events one side has and the other not)."""
    mine = lake_astro(*PHOENIX_LATLON, today, days)
    worst, n, missing = 0, 0, []
    for ds, ref in sorted((reference or {}).items()):
        if ds not in mine:
            continue
        n += 1
        for k in ("sunrise", "sunset", "moonrise", "moonset", "moon_upper"):
            a, b = tmin(mine[ds].get(k)), tmin(ref.get(k))
            if (a is None) != (b is None):
                missing.append(f"{ds} {k}")
            elif a is not None:
                diff = abs(a - b)
                worst = max(worst, min(diff, 1440 - diff))
    return {"vs": "USNO Phoenix (33.45, -112.07)", "days": n, "max_diff_min": worst, "missing": missing}


def _age_hours(updated_at, now):
    t = parse_t(updated_at)
    return None if t is None else (now - t).total_seconds() / 3600


def unavailable_reason(w, now):
    """Why a lake gets no score at all, or None. Honest gaps, never a made-up number."""
    if not w:
        return "Score unavailable: no weather data for this lake"
    if not isinstance(w.get("lat"), (int, float)) or not isinstance(w.get("lon"), (int, float)):
        return "Score unavailable: no coordinates for this lake (sun and moon times need them)"
    if not w.get("hourly"):
        return "Score unavailable: no hourly forecast for this lake"
    age = _age_hours(w.get("updated_at"), now)
    if age is None:
        return "Score unavailable: weather update time unknown"
    if age > STALE_MAX_HOURS:
        return f"Score unavailable: weather is stale (last updated {int(age)} hours ago)"
    return None


# ------------------------------------------------------------------ per-lake score_day input
def day_input(ds, snap, astro, now):
    """score_day() input for one lake and one date (None when the date has no usable data)."""
    if not astro or not astro.get("sunrise") or not astro.get("sunset"):
        return None
    hours = snap["hours"]
    m0 = midnight(ds)
    if ds == now.astimezone(MST).date().isoformat():
        t6 = t24 = 0.0
        p_now = snap.get("current_p")
        if p_now is None:
            h = hour_nearest(hours, now)
            p_now = h and h["p"]
        if p_now is not None:
            h6 = hour_nearest(hours, now - timedelta(hours=6))
            if h6 and h6["p"] is not None:
                t6 = round(p_now - h6["p"], 2)
            h24 = hour_nearest(hours, now - timedelta(hours=24))
            if h24 and h24["p"] is not None:
                t24 = round(p_now - h24["p"], 2)
    else:
        t24 = 0.0
        noon = m0 + timedelta(hours=12)
        b, c = hour_nearest(hours, noon), hour_nearest(hours, noon - timedelta(days=1))
        if b and c and b["p"] is not None and c["p"] is not None:
            t24 = round(b["p"] - c["p"], 2)
        t6 = round(t24 / 4, 3)
    day = hours_on(hours, ds, 6, 18)
    speeds = [h["wind"] for h in day if h["wind"] is not None]
    wind_mph = round(sum(speeds) / len(speeds)) if speeds else 0
    x = y = 0.0
    for h in day:
        if h["wind"] is None or h["deg"] is None:
            continue
        x += h["wind"] * math.cos(math.radians(h["deg"]))
        y += h["wind"] * math.sin(math.radians(h["deg"]))
    if x == 0 and y == 0:
        wd = (snap["days"].get(ds) or {}).get("wind_dir")
        wind_dir = wd if wd in DIR16 else ""
    else:
        wind_dir = deg2dir(math.degrees(math.atan2(y, x)))
    clouds = [h["cloud"] for h in day if h["cloud"] is not None]
    cloud = round(sum(clouds) / len(clouds)) if clouds else 0
    temps = [h["temp"] for h in hours_on(hours, ds, 0, 23) if h["temp"] is not None]
    d = snap["days"].get(ds) or {}
    hi = d.get("hi_f") if d.get("hi_f") is not None else (max(temps) if temps else None)
    lo = d.get("lo_f") if d.get("lo_f") is not None else (min(temps) if temps else None)
    if hi is None or lo is None:
        return None
    fp = front_phase(t24)
    return {"date": ds, "_date": date.fromisoformat(ds), "_t6": t6, "_t24": t24,
            "sunrise": astro["sunrise"], "sunset": astro["sunset"], "moon_upper": astro.get("moon_upper"),
            "moon_lower": astro.get("moon_lower"), "moonrise": astro.get("moonrise"), "moonset": astro.get("moonset"),
            "moon_phase": astro.get("moon_phase"), "wind_dir": wind_dir, "wind_mph": wind_mph,
            "cloud_pct_avg": cloud, "high_f": round(hi), "low_f": round(lo),
            "press_label": trend_label(t6), "press_context": FRONT_CTX[fp], "front_phase": fp}


# ------------------------------------------------------------------ hour by hour
def solunar_windows(astro):
    """[(kind, start_min, end_min, label)] exactly like refresh.py windows()."""
    out = []
    for key, kind, lbl in (("moon_upper", "major", "overhead"), ("moon_lower", "major", "underfoot"),
                           ("moonrise", "minor", "moonrise"), ("moonset", "minor", "moonset")):
        m = tmin(astro.get(key))
        if m is not None:
            out.append((kind, m - 60, m + 60, lbl))
    return out


def _overlap(a0, a1, b0, b1):
    return max(0, min(a1, b1) - max(a0, b0))


def wind_pts(ws):
    """score_day's wind-speed bands, rescaled to 20."""
    if ws is None:
        return 6
    return 20 if 6 <= ws <= 15 else 13 if (4 <= ws <= 5 or 16 <= ws <= 20) else 6 if ws <= 3 else 0


def cloud_pts(c):
    """score_day's cloud bands (out of 10)."""
    if c is None:
        return 3
    return 10 if c >= 60 else 7 if c >= 30 else 5 if c >= 10 else 3


HOUR_MAX = 35 + 25 + 20 + 10


def hour_index(h, astro, wx):
    """Bite index 0-100 for local hour h (h:00-h+1:00) from the same factors as score_day, hour by
    hour: solunar window overlap (major 35 / minor 20), light (sunrise / sunset within 60 / 120 /
    180 min: 25 / 15 / 8), wind speed (score_day bands, 20), cloud (score_day bands, 10), and a
    heat (>= 100 F: -10) or cold (<= 40 F: -5) penalty. Returns (index, solunar kind, why[])."""
    a0, a1 = h * 60, h * 60 + 60
    mid = a0 + 30
    sol, kind, why = 0.0, None, []
    for k, s, e, lbl in solunar_windows(astro):
        for off in (-1440, 0, 1440):
            ov = _overlap(a0, a1, s + off, e + off)
            if ov:
                pts = (35 if k == "major" else 20) * ov / 60
                if pts > sol:
                    sol, kind = pts, k
                    why_lbl = f"solunar {k} ({lbl})"
    if kind:
        why.append(why_lbl)
    light = 0
    near = [abs(mid - m) for m in (tmin(astro.get("sunrise")), tmin(astro.get("sunset"))) if m is not None]
    if near:
        dmin = min(near)
        light = 25 if dmin <= 60 else 15 if dmin <= 120 else 8 if dmin <= 180 else 0
        if dmin <= 120:
            why.append("near sunrise" if near.index(dmin) == 0 else "near sunset")
    ws = wx.get("wind") if wx else None
    wp = wind_pts(ws)
    if wp == 20:
        why.append("light chop")
    elif wp == 0:
        why.append("windy")
    cp = cloud_pts(wx.get("cloud") if wx else None)
    if cp >= 7:
        why.append("cloud cover")
    pen = 0
    temp = wx.get("temp") if wx else None
    if temp is not None and temp >= 100:
        pen = -10
        why.append("hot")
    elif temp is not None and temp <= 40:
        pen = -5
        why.append("cold")
    raw = sol + light + wp + cp + pen
    return max(0, min(100, round(raw * 100 / HOUR_MAX))), kind, why


def hour_rows(ds, snap, astro, now):
    """[{h, index, temp_f, wind_mph, wind_dir, sky_pct, solunar, why}] for the hours of `ds` that have
    a forecast (past hours of today are left out: the best time is from now on)."""
    fc = {}
    m0 = midnight(ds)
    for h in snap["hours"]:
        if h["temp"] is None and h["cloud"] is None:  # observed_history rows (no forecast)
            continue
        k = math.floor((h["t"] - m0).total_seconds() / 3600)
        if HOUR_FIRST <= k <= HOUR_LAST:
            fc[k] = h
    rows = []
    now_l = now.astimezone(MST)
    for k in range(HOUR_FIRST, HOUR_LAST + 1):
        wx = fc.get(k)
        if wx is None or m0 + timedelta(hours=k + 1) <= now_l:
            continue
        idx, kind, why = hour_index(k, astro, wx)
        rows.append({"h": k, "index": idx, "temp_f": wx["temp"], "wind_mph": wx["wind"],
                     "wind_dir": deg2dir(wx["deg"]) if wx["deg"] is not None else None,
                     "sky_pct": wx["cloud"], "solunar": kind, "why": why})
    return rows


def best_hours(ds, rows, n=2, span=2):
    """Top `n` non-overlapping `span`-hour windows of consecutive hours by mean index (ties: earlier)."""
    by_h = {r["h"]: r for r in rows}
    cand = []
    for r in rows:
        hs = [r["h"] + i for i in range(span)]
        if all(h in by_h for h in hs):
            cand.append((sum(by_h[h]["index"] for h in hs) / span, hs))
    cand.sort(key=lambda c: (-c[0], c[1][0]))
    picked = []
    for sc, hs in cand:
        if any(set(hs) & set(p[1]) for p in picked):
            continue
        picked.append((sc, hs))
        if len(picked) == n:
            break
    m0 = midnight(ds)
    out = []
    for sc, hs in picked:
        why = []
        for h in hs:
            for w in by_h[h]["why"]:
                if w not in why:
                    why.append(w)
        s, e = hs[0] * 60, (hs[-1] + 1) * 60
        out.append({"start": (m0 + timedelta(minutes=s)).isoformat(timespec="seconds"),
                    "end": (m0 + timedelta(minutes=e)).isoformat(timespec="seconds"),
                    "text": f"{hm12(s)} – {hm12(e)}", "index": round(sc), "why": why})
    return out


# ------------------------------------------------------------------ build
def lake_days(wlake, astro_by_date, now, score_day, days=DAYS):
    snap = snapshot(wlake)
    today = now.astimezone(MST).date()
    out = []
    for k in range(days):
        ds = (today + timedelta(days=k)).isoformat()
        astro = astro_by_date.get(ds)
        inp = day_input(ds, snap, astro, now)
        if inp is None:
            continue
        r = score_day(dict(inp))
        rows = hour_rows(ds, snap, astro, now)
        out.append({"date": ds, "score": r["score"], "tier": r["tier"], "verdict": r["verdict"],
                    "astro": {k2: astro.get(k2) for k2 in ("sunrise", "sunset", "moonrise", "moonset", "moon_upper",
                                                           "moon_lower", "moon_phase", "moon_illum")},
                    "best_window": r["best_window"], "reason": r["reason"],
                    "inputs": {k2: inp[k2] for k2 in ("_t6", "_t24", "wind_mph", "wind_dir", "cloud_pct_avg",
                                                       "high_f", "low_f", "front_phase")},
                    "hours": rows, "best_hours": best_hours(ds, rows)})
    return out


def build(weather_doc, usno_by_date, now, score_day, lakes, phoenix_today=None):
    """lakes: [(key, name)] or [(key, name, group)] in display order (see all_lakes()).
    usno_by_date: refresh.py's USNO Phoenix rows ({date: astro}), used only for `astro_check`; each
    lake's sun / moon times are computed from its own weather.json lat / lon. phoenix_today: lakes.json
    fishing_today score (shown for comparison). A lake that lacks data gets ok=false, no days and an
    `unavailable` reason (never an invented score)."""
    wx = {lk.get("key"): lk for lk in (weather_doc or {}).get("lakes") or [] if isinstance(lk, dict)}
    today_d = now.astimezone(MST).date()
    today = today_d.isoformat()
    out_lakes = []
    for item in lakes:
        key, name = item[0], item[1]
        group = item[2] if len(item) > 2 else "phoenix"
        w = wx.get(key)
        entry = {"key": key, "name": name, "group": group, "ok": False, "lat": None, "lon": None,
                 "weather_as_of": None, "weather_stale": None, "unavailable": None, "days": []}
        if w:
            entry["weather_as_of"] = w.get("updated_at")
            entry["weather_stale"] = bool(w.get("stale"))
        why = unavailable_reason(w, now)
        if why is None:
            entry["lat"], entry["lon"] = w["lat"], w["lon"]
            try:
                astro = lake_astro(w["lat"], w["lon"], today_d)
                entry["days"] = lake_days(w, astro, now, score_day)
                entry["ok"] = bool(entry["days"])
                if not entry["ok"]:
                    why = "Score unavailable: the forecast has no usable days"
            except Exception as e:  # noqa: BLE001  (one bad lake never sinks the others)
                entry["error"] = f"{type(e).__name__}: {e}"[:200]
                why = "Score unavailable: this lake's data could not be read"
        entry["unavailable"] = why
        out_lakes.append(entry)
    ranking = sorted(({"key": l["key"], "name": l["name"], "score": l["days"][0]["score"],
                       "verdict": l["days"][0]["verdict"]}
                      for l in out_lakes if l["days"] and l["days"][0]["date"] == today),
                     key=lambda r: (-r["score"], r["key"]))
    return {"schema_version": SCHEMA_VERSION, "generated_at": now.astimezone(MST).isoformat(timespec="seconds"),
            "today": today, "scope": "per-lake", "lake_count": len(lakes),
            "phoenix_wide_score_today": phoenix_today,
            "source": "score_day() from scripts/refresh.py fed with each lake's NWS weather (weather.json); "
                      "sun/moon: computed for each lake's own lat/lon, Arizona time (scripts/sunmoon.py, "
                      "the app's SunMoon method)",
            "astro_check": astro_check(usno_by_date, today_d) if usno_by_date else None,
            "ranking_today": ranking, "lakes": out_lakes}


def validate(doc):
    """Shape check; raises ValueError. Used by refresh.py before writing and by --check."""
    if doc.get("schema_version") != SCHEMA_VERSION or not isinstance(doc.get("lakes"), list):
        raise ValueError("bad top level")
    for l in doc["lakes"]:
        for d in l.get("days") or []:
            if not (0 <= d["score"] <= 100) or d["tier"] not in ("peak", "good", "fair", "tough", "skip"):
                raise ValueError(f"bad score {l['key']} {d.get('date')}")
            for r in d["hours"]:
                if not (0 <= r["index"] <= 100) or not (HOUR_FIRST <= r["h"] <= HOUR_LAST):
                    raise ValueError(f"bad hour {l['key']} {d['date']} {r}")
            if len(d["best_hours"]) > 2:
                raise ValueError("too many best windows")
    return True


def dumps(doc):
    return json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n"


def _load_score_day():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import refresh  # noqa: E402  (stdlib + emit_lakes_json only; no network at import)
    return refresh.score_day


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--weather", required=True, help="local weather.json (b4ufish-data)")
    ap.add_argument("--lakes", default="lakes.json")
    ap.add_argument("--out", default=None, help=f"write here (e.g. {OUT_REL})")
    ap.add_argument("--now", default=None, help="ISO time to treat as now (default: weather.json generated_at)")
    ap.add_argument("--check", default=None, help="validate an existing bite-statewide.json and exit")
    a = ap.parse_args(argv)
    if a.check:
        validate(json.loads(Path(a.check).read_text(encoding="utf-8")))
        print(f"{a.check}: OK")
        return 0
    wdoc = json.loads(Path(a.weather).expanduser().read_text(encoding="utf-8"))
    ldoc = json.loads(Path(a.lakes).read_text(encoding="utf-8"))
    now = parse_t(a.now) if a.now else (parse_t(wdoc.get("generated_at")) or datetime.now(MST))
    astro = astro_from_fishing_today(ldoc.get("fishing_today"))  # USNO Phoenix today: cross-check only
    lakes = all_lakes(ldoc)
    doc = build(wdoc, astro, now, _load_score_day(), lakes, (ldoc.get("fishing_today") or {}).get("score"))
    validate(doc)
    raw = dumps(doc)
    if a.out:
        Path(a.out).write_text(raw, encoding="utf-8")
    print(f"{len(lakes)} lakes; days per lake: " + ", ".join(f"{l['key']} {len(l['days'])}" for l in doc["lakes"]))
    print("today ranking: " + ", ".join(f"{r['key']} {r['score']}" for r in doc["ranking_today"]))
    gaps = [f"{l['key']}: {l['unavailable']}" for l in doc["lakes"] if l["unavailable"]]
    print("gaps: " + ("; ".join(gaps) if gaps else "none"))
    print(f"astro_check: {doc['astro_check']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
