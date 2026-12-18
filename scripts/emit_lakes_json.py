#!/usr/bin/env python3
"""Serialize lakes.json from the working dashboard index.html.

Reads the SAME file this run just patched (cards + bs-data + tournaments-data).
Does not fetch SRP/CAP/USACE and does not scrape https://b4u.fish.

Optional overlay JSON (from this run's gathered timestamps) supplies
data_as_of when present; otherwise as-of is parsed from the card badge.
Unavailable values become JSON null. Never invents numbers.

Additive objects (appended after every existing field, see docs/lakes-json.md):
  wind       from scripts/wind.py (NWS). refresh.py passes this run's values; the CLI
             fetches them live only with --wind, else they are null objects.
  satellite  from sat/status.json (written by scripts/satellite.py / satellite.yml)
  clarity    from sat/status.json (same scene as satellite)
  ramps      from scripts/data/ramps.json (hand-edited; a malformed file aborts before writing)
  fishing_today (top level, after `lakes`) from the same bs-data as bite_score: no second
             scoring algorithm; solunar windows reuse refresh.windows(). Since 2026-12-07 it also
             carries today's Phoenix-wide high_f / low_f / cloud_pct_avg (bs-data today row) and
             today_hourly [{h, temp}] (bs-data today_hourly, hours 6..23) for the app hero; null / []
             when absent. App-only: lakes.json, never the rendered pages.

The public homepage no longer embeds the full bs-data or card flow numbers (app-only), so the
CLI below yields null bite / fishing_today / flows values; scripts/refresh.py passes them in
via emit(bs=..., flows=...).

Usage:
  python3 emit_lakes_json.py <index.html> <out/lakes.json> [asof_iso.json] [--wind] [--sat sat/status.json]
"""
from __future__ import annotations

import json
import re
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

LAKE_KEYS = (
    "pleasant",
    "roosevelt",
    "apache",
    "canyon",
    "saguaro",
    "bartlett",
    "alamo",
)
SOURCE_MAP = {"cap": "cap", "srp": "srp", "usace": "usace"}
# Self-imposed size guard (not an app limit). Raised from 8192 to 32768 when wind segments, satellite
# history and clarity were added (~17 KB typical); the iPhone app tolerates this size.
MAX_BYTES = 32768
ROOT = Path(__file__).resolve().parent.parent
SAT_STATUS = ROOT / "sat" / "status.json"
RAMPS_FILE = ROOT / "scripts" / "data" / "ramps.json"
TZ = "-07:00"

# Where each card flow number comes from (scripts/refresh.py: vals[key]["cfs_in"/"cfs_out"]).
# A source is reported only when the card holds a real number; placeholders
# ("SRP", "CAP", "NA") become null with a null source. Lakes/sides missing here
# never have a server-side number (SRP-internal releases / no published feed).
FLOW_SOURCES = {
    ("pleasant", "in"): "CAP aquaportal PP_Flow",
    ("pleasant", "out"): "CAP aquaportal RiverOutletFlow",
    ("roosevelt", "in"): "SRP report: Salt River at Roosevelt + Tonto Creek (sum; USGS gauges via SRP)",
    ("saguaro", "out"): "SRP report: Saguaro Lake release",
    ("bartlett", "in"): "SRP report: Horseshoe release",
    ("bartlett", "out"): "SRP report: Bartlett Lake release",
}
FLOW_KEYS = ("inflow_cfs", "outflow_cfs", "inflow_source", "outflow_source", "as_of", "stale")
WIND_KEYS = ("speed_mph", "gust_mph", "dir_deg", "dir_text", "sustained_hours", "as_of",
             "windward_bank", "windward_segments", "source", "station", "basis", "history_12h")
WIND_LIST_KEYS = ("windward_segments", "history_12h")  # always arrays, never null
WIND_HIST_KEYS = ("t", "mph", "dir_deg")
SAT_KEYS = ("latest_url", "latest_date", "cloud_pct", "scene_id", "source", "sensed_at", "bbox",
            "history", "credit", "note", "checked_at", "age_days", "newest_scene_date", "skipped")
SAT_SKIPPED_KEYS = ("date", "reason")
SAT_SKIPPED_MAX = 6  # same cap as SKIPPED_MAX in scripts/satellite.py (lakes.json size budget)
CLARITY_KEYS = ("status", "ndti", "date", "reliable", "reason")
CLARITY_STATUS = ("clear", "stained", "muddy", None)
RAMP_KEYS = ("name", "status", "note", "official_url", "checked")
RAMP_STATUS = ("open", "closed", "limited")
# Official public pages only (Tonto NF, Maricopa County Parks, Arizona State Parks).
RAMP_URL_PREFIXES = ("https://www.fs.usda.gov/r03/tonto/", "https://www.maricopacountyparks.net/",
                     "https://azstateparks.com/")
RAMP_BANNED = ("midweek bass",)
PHONE_RE = re.compile(r"\(?\b\d{3}\)?[\s.\-]?\d{3}[\s.\-]\d{4}\b")
FT_KEYS = ("scope", "score", "rating", "reason", "best_window", "solunar", "pressure_inhg",
           "pressure_trend", "moon", "sunrise", "sunset", "as_of",
           "high_f", "low_f", "cloud_pct_avg", "today_hourly")
FT_HOUR_KEYS = ("h", "temp")
FT_HOURS = range(6, 24)  # refresh.build_bs today_hourly covers local hours 6..23
PT_KEYS = ("label", "raw_label", "rate_inhg_per_6h", "change_24h_inhg", "context")
PT_LABEL = {"rising-fast": "rising", "rising": "rising", "stable": "steady",
            "falling": "falling", "falling-fast": "falling"}
SOL_KEYS = ("start", "end", "kind")
# Per-lake 7-day forecast (`daily`, added by scripts/refresh.py): NWS data from weather.json mapped into
# these legacy array keys (kept so older app builds keep working; see docs/lakes-json.md).
DAILY_KEYS = ("time", "temperature_2m_max", "temperature_2m_min", "wind_speed_10m_max",
              "wind_direction_10m_dominant", "weather_code", "precipitation_probability_max")
DAILY_DAYS = 7
# 7-day level change (added 2026-12-18 by scripts/refresh.py via scripts/level_trend.py; app-only).
LEVEL_KEYS = ("level_change_7d_ft", "level_trend_7d")
LEVEL_TREND_FT = 0.05
LEVEL_CHANGE_MAX_FT = 100.0
DAILY_BANNED = ("score", "sunrise", "sunset")


def daily_ok(d) -> bool:
    """Light shape check for a lake's `daily` block: exact keys, 7 equal-length arrays, string dates,
    numeric-or-null values, no score/sunrise/sunset anywhere."""
    if not isinstance(d, dict) or tuple(d) != DAILY_KEYS:
        return False
    if any(b in kk for kk in d for b in DAILY_BANNED):
        return False
    if any(not isinstance(d[kk], list) or len(d[kk]) != DAILY_DAYS for kk in DAILY_KEYS):
        return False
    if not all(isinstance(t, str) and len(t) == 10 for t in d["time"]):
        return False
    return all(v is None or (not isinstance(v, bool) and isinstance(v, (int, float)))
               for kk in DAILY_KEYS[1:] for v in d[kk])


def _na(s: str | None) -> bool:
    if s is None:
        return True
    t = s.strip().upper().replace(" ", "")
    return t in ("", "NA", "N/A", "NR", "N/R", "NONE", "NULL", "—", "-")


def num(s: str | None, as_int: bool = False):
    """Parse a published number. NA / missing → None. Never guesses."""
    if _na(s):
        return None
    t = (
        s.strip()
        .replace(",", "")
        .replace("\u2212", "-")
        .replace("\u2013", "-")
        .replace("%", "")
        .replace("ft", "")
        .strip()
    )
    if _na(t):
        return None
    try:
        v = float(t)
    except ValueError:
        return None
    if as_int:
        if not v.is_integer():
            return int(round(v))
        return int(v)
    if v.is_integer() and "." not in t:
        return int(v)
    return v


def script_json(html: str, script_id: str):
    m = re.search(
        rf'<script id="{re.escape(script_id)}" type="application/json">(.*?)</script>',
        html,
        re.S,
    )
    if not m:
        return None
    raw = m.group(1).strip()
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def year_for(month: int, day: int, today: date) -> int:
    """Attach a year to M/D using today. If M/D is after today, it's last year."""
    y = today.year
    try:
        candidate = date(y, month, day)
    except ValueError:
        return y
    if candidate > today:
        return y - 1
    return y


def parse_badge_asof(text: str, source: str | None, today: date) -> str | None:
    """Convert a freshness badge to ISO 8601. Date-only when no time is published."""
    if not text:
        return None
    t = re.sub(r"\s+", " ", text).strip()
    tm = re.search(r"(\d{1,2}):(\d{2})\s*([AP]M)", t, re.I)
    md = re.search(r"\b(\d{1,2})/(\d{1,2})\b", t)

    def with_time(d: date) -> str:
        if not tm:
            return d.isoformat()
        h = int(tm.group(1))
        mi = int(tm.group(2))
        ap = tm.group(3).upper()
        if ap == "PM" and h != 12:
            h += 12
        if ap == "AM" and h == 12:
            h = 0
        return f"{d.isoformat()}T{h:02d}:{mi:02d}:00{TZ}"

    nd = re.search(r"(\d+)\s*d\s+old", t, re.I)
    if source == "cap" and tm:
        d = today
        if nd:
            d = today - timedelta(days=int(nd.group(1)))
        return with_time(d)
    if source == "srp" and md:
        month, day = int(md.group(1)), int(md.group(2))
        return date(year_for(month, day, today), month, day).isoformat()
    if source == "usace":
        if re.search(r"\btoday\b", t, re.I):
            return today.isoformat()
        if md:
            month, day = int(md.group(1)), int(md.group(2))
            return date(year_for(month, day, today), month, day).isoformat()
    if tm:
        return with_time(today)
    if md:
        month, day = int(md.group(1)), int(md.group(2))
        return date(year_for(month, day, today), month, day).isoformat()
    return None


def card_for(html: str, key: str) -> str | None:
    m = re.search(
        rf'<details[^>]*\bdata-lake="{re.escape(key)}"[^>]*>.*?</details>',
        html,
        re.S,
    )
    return m.group(0) if m else None


def attr(tag: str, name: str) -> str | None:
    m = re.search(rf'\b{re.escape(name)}="([^"]*)"', tag)
    return m.group(1) if m else None


def inner(card: str, pattern: str) -> str | None:
    m = re.search(pattern, card, re.S)
    if not m:
        return None
    return re.sub(r"<[^>]+>", "", m.group(1)).strip()


def asof_is_stale(asof: str | None, now: datetime) -> bool:
    """Same age rule as refresh.py's lake `stale`: SRP date >= 3 days, timestamp > 24 h."""
    if not asof:
        return True
    try:
        if len(asof) == 10:
            return (now.date() - date.fromisoformat(asof)).days >= 3
        return (now - datetime.fromisoformat(asof)).total_seconds() > 86400
    except (ValueError, TypeError):
        return True


def _flow_val(v):
    """refresh.py vals[key]["cfs_in"/"cfs_out"]: a number, or a placeholder ("SRP", "NA", None) -> None.
    Rounded the same way the card used to print it (fint), so values are unchanged."""
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v:
        return None
    return int(round(v))


def card_flows(card: str | None, key: str, asof: str | None, now: datetime, given: dict | None = None) -> dict:
    """Lake flows. `given` ({"in": v, "out": v}, from refresh.py) wins; otherwise the legacy
    server-rendered card spans (data-snap-cfs-in/out), which the public homepage no longer has."""
    vals = {}
    for side in ("in", "out"):
        val = None
        if isinstance(given, dict):
            val = _flow_val(given.get(side))
        elif card:
            m = re.search(rf'<span data-snap-cfs-{side}([^>]*)>([^<]*)</span>', card)
            if m and "sf-na" not in m.group(1):
                val = num(m.group(2))
        vals[side] = val
    return {
        "inflow_cfs": vals["in"],
        "outflow_cfs": vals["out"],
        "inflow_source": FLOW_SOURCES.get((key, "in")) if vals["in"] is not None else None,
        "outflow_source": FLOW_SOURCES.get((key, "out")) if vals["out"] is not None else None,
        "as_of": asof,
        "stale": asof_is_stale(asof, now),
    }


def next_tournament(events: list | None, today: date):
    if not events:
        return None
    upcoming = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        ds = ev.get("date")
        if not ds:
            continue
        try:
            d = date.fromisoformat(str(ds)[:10])
        except ValueError:
            continue
        if d >= today:
            upcoming.append((d, ev))
    if not upcoming:
        return None
    upcoming.sort(key=lambda x: x[0])
    d, ev = upcoming[0]
    name = ev.get("series") or ev.get("name")
    if not name:
        return None
    return {"name": str(name), "date": d.isoformat()}


def emit(html: str, overlay: dict | None = None, bs: dict | None = None, flows: dict | None = None) -> dict:
    """`bs` / `flows` let refresh.py pass this run's full data: the homepage only embeds a
    minimal bs-data (no score, windows or pressure) and no flow numbers (app-only)."""
    overlay = overlay or {}
    flows = flows or {}
    bs = bs if isinstance(bs, dict) else (script_json(html, "bs-data") or {})
    tourney = script_json(html, "tournaments-data") or {}
    today_s = bs.get("today_date") or tourney.get("today")
    try:
        today = date.fromisoformat(str(today_s)[:10]) if today_s else date.today()
    except ValueError:
        today = date.today()

    now = datetime.now().astimezone()
    generated = bs.get("generated")
    if not isinstance(generated, str) or not generated.strip():
        generated = datetime.now().astimezone().isoformat(timespec="seconds")

    today_row = None
    for row in bs.get("by_day") or []:
        if isinstance(row, dict) and row.get("is_today"):
            today_row = row
            break
    if today_row is None and isinstance(bs.get("by_day"), list) and bs["by_day"]:
        today_row = bs["by_day"][0] if isinstance(bs["by_day"][0], dict) else None

    bite_score = None
    bite_rating = None
    if today_row:
        bite_score = today_row.get("score")
        if isinstance(bite_score, bool) or bite_score is None:
            bite_score = None
        elif isinstance(bite_score, (int, float)):
            bite_score = int(bite_score)
        else:
            bite_score = num(str(bite_score), as_int=True)
        verdict = today_row.get("verdict")
        bite_rating = str(verdict) if verdict else None

    by_lake = tourney.get("by_lake") if isinstance(tourney.get("by_lake"), dict) else {}

    lakes = []
    for key in LAKE_KEYS:
        card = card_for(html, key)
        if not card:
            lakes.append(
                {
                    "key": key,
                    "name": None,
                    "lat": None,
                    "lon": None,
                    "elevation_ft": None,
                    "percent_full": None,
                    "below_full_ft": None,
                    "data_source": None,
                    "data_as_of": None,
                    "is_live": False,
                    "bite_score": bite_score,
                    "bite_rating": bite_rating,
                    "next_tournament": next_tournament(by_lake.get(key), today),
                    "flows": card_flows(None, key, None, now, flows.get(key)),
                }
            )
            continue
        open_end = card.find(">") + 1
        head = card[:open_end]
        name = attr(head, "data-label")
        if not name:
            name = inner(card, r'class="lk-name"[^>]*>([^<]+)')
        lat = num(attr(head, "data-lat"))
        lon = num(attr(head, "data-lon"))
        pct_txt = inner(card, r'<span class="lk-pct[^"]*"[^>]*>(.*?)</span>')
        elev_b = inner(card, r'<span class="lk-elev"[^>]*>\s*<b>(.*?)</b>')
        below_txt = None
        em = re.search(
            r'<span class="lk-elev"[^>]*>\s*<b>[^<]*</b>\s*ft\s*[·•]\s*([^<]+)',
            card,
        )
        if em:
            below_txt = em.group(1).strip()
        asof_src = None
        asof_txt = None
        am = re.search(
            r'<span class="lk-asof[^"]*"([^>]*)>(.*?)</span>',
            card,
            re.S,
        )
        if am:
            asof_src = attr("x " + am.group(1), "data-asof-source")
            asof_txt = re.sub(r"<[^>]+>", "", am.group(2)).strip()
        source = SOURCE_MAP.get((asof_src or "").lower())
        asof = overlay.get(key)
        if not asof:
            asof = parse_badge_asof(asof_txt or "", source, today)
        below = None
        if below_txt:
            msign = re.search(r'([+\u2212\-]\s*[\d.,]+)', below_txt)
            below = num(msign.group(1) if msign else below_txt)
            if below is not None and re.search(r"\babove\b", below_txt, re.I):
                below = -abs(below)
        is_live = bool(asof_txt) and asof_txt.lower().startswith("live")
        lakes.append(
            {
                "key": key,
                "name": name or None,
                "lat": lat,
                "lon": lon,
                "elevation_ft": num(elev_b),
                "percent_full": num(pct_txt, as_int=True),
                "below_full_ft": below,
                "data_source": source,
                "data_as_of": asof,
                "is_live": is_live,
                "bite_score": bite_score,
                "bite_rating": bite_rating,
                "next_tournament": next_tournament(by_lake.get(key), today),
                "flows": card_flows(card, key, asof, now, flows.get(key)),
            }
        )

    return {
        "generated_at": generated,
        "schema_version": 1,
        "lakes": lakes,
        "fishing_today": fishing_today(bs, today_row),
    }


# ---------------------------------------------------------------- fishing_today (additive)
def _hhmm_iso(day: str | None, hhmm, offset_min: int = 0) -> str | None:
    """'YYYY-MM-DD' + 'HH:MM' (+ minutes, may cross midnight) -> ISO 8601 with -07:00. None if unusable."""
    try:
        h, m = str(hhmm).split(":")
        t = datetime.fromisoformat(f"{day}T00:00:00") + timedelta(minutes=int(h) * 60 + int(m) + offset_min)
    except (TypeError, ValueError):
        return None
    return t.isoformat(timespec="seconds") + TZ


def _min_iso(day: str | None, mins) -> str | None:
    """Minutes after local midnight of `day` (refresh.windows() values; may be <0 or >=1440) -> ISO."""
    if not isinstance(mins, int):
        return None
    return _hhmm_iso(day, "00:00", mins)


def _numv(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _intv(v):
    """Whole-number value as int (refresh rounds these already); anything else -> None."""
    v = _numv(v)
    if v is None or v != v or v in (float("inf"), float("-inf")):
        return None
    return int(round(v))


def _pct(v):
    """0..100 or None (an out-of-range sky cover is dropped, not clamped)."""
    return v if v is not None and 0 <= v <= 100 else None


def _today_hourly(bs: dict) -> list:
    """bs["today_hourly"] (build_bs: h 6..23 with temp/wind/cloud) -> [{"h", "temp"}] only.
    Entries whose h or temp is not numeric (or h outside 6..23 / not increasing) are skipped."""
    out = []
    src = bs.get("today_hourly")
    for e in src if isinstance(src, list) else []:
        if not isinstance(e, dict):
            continue
        h, temp = _numv(e.get("h")), _numv(e.get("temp"))
        if h is None or temp is None or temp != temp or temp in (float("inf"), float("-inf")):
            continue
        if not float(h).is_integer() or int(h) not in FT_HOURS:
            continue
        if out and int(h) <= out[-1]["h"]:
            continue
        out.append({"h": int(h), "temp": temp})
    return out


def _solunar_helpers():
    """refresh.windows / tmin / ampm: the exact functions the bite score uses (no second algorithm)."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import refresh  # noqa: E402  (definitions only at import time; main() is guarded)
    return refresh.windows, refresh.tmin, refresh.ampm


def fishing_today(bs: dict | None, row: dict | None) -> dict:
    """Phoenix-wide 'fishing today' summary from the bs-data today row + baro_now. Null-safe."""
    bs = bs if isinstance(bs, dict) else {}
    row = row if isinstance(row, dict) else {}
    baro = bs.get("baro_now") if isinstance(bs.get("baro_now"), dict) else {}
    day = row.get("date") or bs.get("today_date")
    score = row.get("score")
    score = int(score) if _numv(score) is not None else None
    major, minor, bw_start, bw_end = [], [], None, None
    best_txt = row.get("best_window") if isinstance(row.get("best_window"), str) else None
    if day and row:
        try:
            windows, tmin, ampm = _solunar_helpers()
            wins = windows({k: tmin(row.get(k)) for k in ("moon_upper", "moon_lower", "moonrise", "moonset")})
        except Exception as e:  # noqa: BLE001  (never fail the refresh over solunar detail)
            print(f"WARN fishing_today solunar: {e}", file=sys.stderr)
            wins, ampm = [], None
        for kind, a, b, label in sorted(wins, key=lambda w: w[1]):
            item = {"start": _min_iso(day, a), "end": _min_iso(day, b), "kind": label}
            (major if kind == "major" else minor).append(item)
            # best_window text is score_day's f"{ampm(a)} – {ampm(b)}" of one of these windows
            if best_txt and bw_start is None and ampm and f"{ampm(a)} \u2013 {ampm(b)}" == best_txt:
                bw_start, bw_end = item["start"], item["end"]
    raw = baro.get("trend_label") or row.get("press_label")
    raw = raw if isinstance(raw, str) else None
    illum = row.get("moon_illum_pct")
    return {
        "scope": "phoenix-wide",
        "score": score,
        "rating": str(row["verdict"]) if row.get("verdict") else None,
        "reason": str(row["reason"]) if row.get("reason") else None,
        "best_window": {"start": bw_start, "end": bw_end, "text": best_txt},
        "solunar": {"major": major, "minor": minor},
        "pressure_inhg": _numv(baro.get("now_inhg")),
        "pressure_trend": {
            "label": PT_LABEL.get(raw) if raw else None,
            "raw_label": raw,
            "rate_inhg_per_6h": _numv(baro.get("trend_6h_inhg")),
            "change_24h_inhg": _numv(baro.get("trend_24h_inhg")),
            "context": row.get("front_phase") if isinstance(row.get("front_phase"), str) else None,
        },
        "moon": {"phase": row.get("moon_phase") if isinstance(row.get("moon_phase"), str) else None,
                 "illumination_pct": int(illum) if _numv(illum) is not None else None},
        "sunrise": _hhmm_iso(day, row.get("sunrise")) if day else None,
        "sunset": _hhmm_iso(day, row.get("sunset")) if day else None,
        "as_of": bs.get("generated") if isinstance(bs.get("generated"), str) and bs.get("generated") else None,
        # Added 2026-12-07 (app-only): Phoenix-wide today Hi/Lo/Sky + hourly temps for the app hero.
        "high_f": _intv(row.get("high_f")),
        "low_f": _intv(row.get("low_f")),
        "cloud_pct_avg": _pct(_intv(row.get("cloud_pct_avg"))),
        "today_hourly": _today_hourly(bs),
    }


def null_wind() -> dict:
    w = {k: None for k in WIND_KEYS}
    w["windward_segments"] = []
    w["history_12h"] = []
    w["source"] = "NWS"
    return w


# ---------------------------------------------------------------- ramps (additive)
def _check_ramp(where: str, r) -> dict:
    if not isinstance(r, dict) or set(r) != set(RAMP_KEYS):
        raise SystemExit(f"{where}: needs exactly {list(RAMP_KEYS)}")
    if not isinstance(r["name"], str) or not r["name"].strip():
        raise SystemExit(f"{where}: name must be a non-empty string")
    if r["status"] not in RAMP_STATUS:
        raise SystemExit(f"{where}: status must be one of {RAMP_STATUS}")
    if r["note"] is not None and (not isinstance(r["note"], str) or not r["note"].strip()):
        raise SystemExit(f"{where}: note must be a non-empty string or null")
    if not isinstance(r["official_url"], str) or not r["official_url"].startswith(RAMP_URL_PREFIXES):
        raise SystemExit(f"{where}: official_url must start with one of {RAMP_URL_PREFIXES}")
    try:
        if not isinstance(r["checked"], str) or len(r["checked"]) != 10:
            raise ValueError
        date.fromisoformat(r["checked"])
    except ValueError:
        raise SystemExit(f"{where}: checked must be YYYY-MM-DD") from None
    text = " ".join(str(r[k] or "") for k in RAMP_KEYS)
    if PHONE_RE.search(text):
        raise SystemExit(f"{where}: phone numbers are not allowed")
    if any(b in text.lower() for b in RAMP_BANNED):
        raise SystemExit(f"{where}: banned text")
    return {k: r[k] for k in RAMP_KEYS}


def load_ramps(path: Path | None = None) -> dict:
    """{lake: [ramp, ...]} from scripts/data/ramps.json. Strict: a missing or malformed file raises
    SystemExit (like validate()), so a bad hand edit stops the run before anything is written."""
    path = Path(path or RAMPS_FILE)
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise SystemExit(f"ramps.json: unreadable ({e})") from None
    lakes = doc.get("lakes") if isinstance(doc, dict) else None
    if not isinstance(lakes, dict) or set(lakes) != set(LAKE_KEYS):
        raise SystemExit(f"ramps.json: `lakes` must have exactly the keys {list(LAKE_KEYS)}")
    out = {}
    for k in LAKE_KEYS:
        if not isinstance(lakes[k], list):
            raise SystemExit(f"ramps.json: {k} must be a list")
        out[k] = [_check_ramp(f"ramps.json: {k}[{i}]", r) for i, r in enumerate(lakes[k])]
    return out


def load_sat_status(path: Path | None = None) -> dict:
    """Per-lake entries of sat/status.json, or {} if absent/unreadable (never fails the refresh)."""
    try:
        doc = json.loads(Path(path or SAT_STATUS).read_text(encoding="utf-8"))
        lakes = doc.get("lakes")
        return lakes if isinstance(lakes, dict) else {}
    except (OSError, ValueError):
        return {}


def _r(v, nd):
    return round(v, nd) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def satellite_obj(st: dict | None) -> dict:
    st = st if isinstance(st, dict) else {}
    out = {k: st.get(k) for k in SAT_KEYS}
    out["history"] = [
        {"url": h.get("url"), "date": h.get("date"), "cloud_pct": h.get("cloud_pct")}
        for h in (st.get("history") or [])[:8] if isinstance(h, dict)
    ]
    out["bbox"] = [_r(v, 5) for v in st["bbox"]] if isinstance(st.get("bbox"), list) and len(st["bbox"]) == 4 else None
    age = out["age_days"]
    out["age_days"] = age if isinstance(age, int) and not isinstance(age, bool) else None
    for f in ("checked_at", "newest_scene_date"):
        out[f] = out[f] if isinstance(out[f], str) and out[f] else None
    out["skipped"] = [
        {"date": s.get("date"), "reason": str(s.get("reason") or "")[:24] or None}
        for s in (st.get("skipped") or [])[:SAT_SKIPPED_MAX] if isinstance(s, dict) and isinstance(s.get("date"), str)
    ]
    if not st:
        out["note"] = "no satellite status yet"
    return out


def clarity_obj(st: dict | None) -> dict:
    c = (st or {}).get("clarity") if isinstance(st, dict) else None
    c = c if isinstance(c, dict) else {}
    out = {k: c.get(k) for k in CLARITY_KEYS}
    out["ndti"] = _r(out["ndti"], 3)
    out["reliable"] = bool(out["reliable"]) and out["status"] in ("clear", "stained", "muddy")
    if not out["reliable"]:
        out["status"], out["ndti"] = None, None
        out["reason"] = out["reason"] or "no usable scene"
    return out


def add_extras(doc: dict, wind: dict | None = None, sat_status: dict | None = None,
               ramps: dict | None = None) -> dict:
    """Append wind / satellite / clarity / ramps to every lake (after all existing fields; additive only)."""
    wind = wind or {}
    sat_status = sat_status if sat_status is not None else load_sat_status()
    ramps = ramps if ramps is not None else load_ramps()
    for lk in doc["lakes"]:
        k = lk["key"]
        w = wind.get(k)
        lk["wind"] = {kk: (w.get(kk) if kk not in WIND_LIST_KEYS else (w.get(kk) or [])) for kk in WIND_KEYS} \
            if isinstance(w, dict) else null_wind()
        lk["satellite"] = satellite_obj(sat_status.get(k))
        lk["clarity"] = clarity_obj(sat_status.get(k))
        lk["ramps"] = [dict(r) for r in ramps.get(k, [])]
    return doc


def _validate_level_trend(lk: dict) -> None:
    """Both fields or neither; change is null or a finite 2-decimal number of feet; the trend matches it."""
    k = lk.get("key")
    if not any(f in lk for f in LEVEL_KEYS):
        return
    if not all(f in lk for f in LEVEL_KEYS):
        raise SystemExit(f"lakes.json: {k} needs both {list(LEVEL_KEYS)}")
    ch, tr = lk["level_change_7d_ft"], lk["level_trend_7d"]
    if ch is None:
        if tr is not None:
            raise SystemExit(f"lakes.json: {k} level_trend_7d must be null when level_change_7d_ft is null")
        return
    if (isinstance(ch, bool) or not isinstance(ch, (int, float)) or ch != ch
            or abs(ch) > LEVEL_CHANGE_MAX_FT or round(ch, 2) != ch):
        raise SystemExit(f"lakes.json: {k} level_change_7d_ft must be a 2-decimal number of feet or null")
    want = "rising" if ch >= LEVEL_TREND_FT else "falling" if ch <= -LEVEL_TREND_FT else "steady"
    if tr != want:
        raise SystemExit(f"lakes.json: {k} level_trend_7d {tr!r} does not match change {ch} (expected {want!r})")


def _validate_extras(lk: dict) -> None:
    k = lk.get("key")
    _validate_level_trend(lk)
    w = lk.get("wind")
    if w is not None:
        if not isinstance(w, dict) or tuple(w) != WIND_KEYS:
            raise SystemExit(f"lakes.json: {k} wind shape")
        for f in ("speed_mph", "gust_mph", "dir_deg", "sustained_hours"):
            if w[f] is not None and (isinstance(w[f], bool) or not isinstance(w[f], int)):
                raise SystemExit(f"lakes.json: {k} wind.{f} not int")
        segs = w["windward_segments"]
        if not isinstance(segs, list) or sum(len(s) for s in segs) > 80:
            raise SystemExit(f"lakes.json: {k} wind.windward_segments shape/size")
        if w["speed_mph"] is None and w["as_of"] is not None:
            raise SystemExit(f"lakes.json: {k} wind as_of without speed")
        hist = w["history_12h"]
        if not isinstance(hist, list) or len(hist) > 12:
            raise SystemExit(f"lakes.json: {k} wind.history_12h shape/size")
        for p in hist:
            if (not isinstance(p, dict) or tuple(p) != WIND_HIST_KEYS or not isinstance(p["t"], str)
                    or isinstance(p["mph"], bool) or not isinstance(p["mph"], int)
                    or (p["dir_deg"] is not None and (isinstance(p["dir_deg"], bool) or not isinstance(p["dir_deg"], int)))):
                raise SystemExit(f"lakes.json: {k} wind.history_12h point shape")
    s = lk.get("satellite")
    if s is not None:
        if not isinstance(s, dict) or tuple(s) != SAT_KEYS or not isinstance(s["history"], list) or len(s["history"]) > 8:
            raise SystemExit(f"lakes.json: {k} satellite shape")
        if (s["latest_url"] is None) != (s["latest_date"] is None):
            raise SystemExit(f"lakes.json: {k} satellite latest_url/latest_date mismatch")
        if s["age_days"] is not None and (isinstance(s["age_days"], bool) or not isinstance(s["age_days"], int)):
            raise SystemExit(f"lakes.json: {k} satellite.age_days not int")
        sk = s["skipped"]
        if (not isinstance(sk, list) or len(sk) > SAT_SKIPPED_MAX
                or any(not isinstance(e, dict) or tuple(e) != SAT_SKIPPED_KEYS or not isinstance(e["date"], str)
                       for e in sk)):
            raise SystemExit(f"lakes.json: {k} satellite.skipped shape/size")
    c = lk.get("clarity")
    if c is not None:
        if not isinstance(c, dict) or tuple(c) != CLARITY_KEYS or c["status"] not in CLARITY_STATUS:
            raise SystemExit(f"lakes.json: {k} clarity shape")
        if c["reliable"] != (c["status"] is not None) or (c["status"] is None) != (c["ndti"] is None):
            raise SystemExit(f"lakes.json: {k} clarity status/ndti/reliable mismatch")
    rp = lk.get("ramps")
    if rp is not None:
        if not isinstance(rp, list):
            raise SystemExit(f"lakes.json: {k} ramps not a list")
        for i, r in enumerate(rp):
            if not isinstance(r, dict) or tuple(r) != RAMP_KEYS:
                raise SystemExit(f"lakes.json: {k} ramps[{i}] shape")
            _check_ramp(f"lakes.json: {k} ramps[{i}]", r)
    if lk.get("daily") is not None and not daily_ok(lk["daily"]):
        raise SystemExit(f"lakes.json: {k} daily shape")


def _validate_fishing_today(ft) -> None:
    if not isinstance(ft, dict) or tuple(ft) != FT_KEYS or ft["scope"] != "phoenix-wide":
        raise SystemExit("lakes.json: fishing_today shape")
    if ft["score"] is not None and (isinstance(ft["score"], bool) or not isinstance(ft["score"], int)
                                    or not 0 <= ft["score"] <= 100):
        raise SystemExit("lakes.json: fishing_today.score")
    bw = ft["best_window"]
    if not isinstance(bw, dict) or tuple(bw) != ("start", "end", "text") or (bw["start"] is None) != (bw["end"] is None):
        raise SystemExit("lakes.json: fishing_today.best_window")
    sol = ft["solunar"]
    if not isinstance(sol, dict) or tuple(sol) != ("major", "minor"):
        raise SystemExit("lakes.json: fishing_today.solunar shape")
    for kind in ("major", "minor"):
        if not isinstance(sol[kind], list) or len(sol[kind]) > 2:
            raise SystemExit(f"lakes.json: fishing_today.solunar.{kind}")
        for w in sol[kind]:
            if not isinstance(w, dict) or tuple(w) != SOL_KEYS or not all(isinstance(w[x], str) for x in SOL_KEYS):
                raise SystemExit(f"lakes.json: fishing_today.solunar.{kind} window")
    pt = ft["pressure_trend"]
    if not isinstance(pt, dict) or tuple(pt) != PT_KEYS or pt["label"] not in ("rising", "steady", "falling", None):
        raise SystemExit("lakes.json: fishing_today.pressure_trend")
    for v in (ft["pressure_inhg"], pt["rate_inhg_per_6h"], pt["change_24h_inhg"]):
        if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
            raise SystemExit("lakes.json: fishing_today pressure not numeric")
    if not isinstance(ft["moon"], dict) or tuple(ft["moon"]) != ("phase", "illumination_pct"):
        raise SystemExit("lakes.json: fishing_today.moon")
    for f in ("high_f", "low_f", "cloud_pct_avg"):
        if ft[f] is not None and (isinstance(ft[f], bool) or not isinstance(ft[f], int)):
            raise SystemExit(f"lakes.json: fishing_today.{f} not int")
    if ft["cloud_pct_avg"] is not None and not 0 <= ft["cloud_pct_avg"] <= 100:
        raise SystemExit("lakes.json: fishing_today.cloud_pct_avg out of range")
    th = ft["today_hourly"]
    if not isinstance(th, list) or len(th) > len(FT_HOURS):
        raise SystemExit("lakes.json: fishing_today.today_hourly shape/size")
    prev = None
    for p in th:
        if (not isinstance(p, dict) or tuple(p) != FT_HOUR_KEYS
                or isinstance(p["h"], bool) or not isinstance(p["h"], int) or p["h"] not in FT_HOURS
                or isinstance(p["temp"], bool) or not isinstance(p["temp"], (int, float))):
            raise SystemExit("lakes.json: fishing_today.today_hourly point shape")
        if prev is not None and p["h"] <= prev:
            raise SystemExit("lakes.json: fishing_today.today_hourly hours not increasing")
        prev = p["h"]


def validate(doc: dict, raw: bytes) -> None:
    if doc.get("schema_version") != 1:
        raise SystemExit("lakes.json: schema_version must be 1")
    if not isinstance(doc.get("generated_at"), str) or not doc["generated_at"]:
        raise SystemExit("lakes.json: generated_at missing")
    lakes = doc.get("lakes")
    if not isinstance(lakes, list) or len(lakes) != 7:
        raise SystemExit("lakes.json: expected 7 lakes")
    keys = [lk.get("key") for lk in lakes]
    if keys != list(LAKE_KEYS):
        raise SystemExit(f"lakes.json: lake key order {keys}")
    for lk in lakes:
        fl = lk.get("flows")
        if not isinstance(fl, dict) or tuple(fl) != FLOW_KEYS:
            raise SystemExit(f"lakes.json: {lk.get('key')} flows shape")
        for side in ("inflow", "outflow"):
            v, src = fl[f"{side}_cfs"], fl[f"{side}_source"]
            if v is not None and (isinstance(v, bool) or not isinstance(v, (int, float))):
                raise SystemExit(f"lakes.json: {lk['key']} {side}_cfs not numeric")
            if (v is None) != (src is None):
                raise SystemExit(f"lakes.json: {lk['key']} {side}_source must be null iff value is null")
        if not isinstance(fl["stale"], bool):
            raise SystemExit(f"lakes.json: {lk['key']} flows.stale not bool")
        _validate_extras(lk)
    if "fishing_today" in doc:
        _validate_fishing_today(doc["fishing_today"])
    text = raw.decode("utf-8")
    if "NaN" in text or "Infinity" in text:
        raise SystemExit("lakes.json: non-finite number")
    if len(raw) > MAX_BYTES:
        raise SystemExit(f"lakes.json: {len(raw)} bytes exceeds {MAX_BYTES}")


def main(argv: list[str]) -> int:
    want_wind = "--wind" in argv
    sat_path = None
    if "--sat" in argv:
        i = argv.index("--sat")
        sat_path = Path(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    argv = [a for a in argv if a != "--wind"]
    if len(argv) < 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    html_path = Path(argv[1])
    out_path = Path(argv[2])
    overlay = {}
    if len(argv) >= 4 and argv[3] not in ("", "-"):
        overlay = json.loads(Path(argv[3]).read_text(encoding="utf-8"))
        if not isinstance(overlay, dict):
            raise SystemExit("asof overlay must be a JSON object of lake → ISO timestamp")
    html = html_path.read_text(encoding="utf-8")
    doc = emit(html, overlay)
    wind = None
    if want_wind:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import wind as windmod  # noqa: E402  (stdlib only)
        wind = windmod.compute_all({lk["key"]: (lk["lat"], lk["lon"]) for lk in doc["lakes"]},
                                   log=lambda m: print(m, file=sys.stderr))
    add_extras(doc, wind, load_sat_status(sat_path))
    raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    validate(doc, raw)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw)
    print(f"wrote {out_path}  {len(raw)} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
