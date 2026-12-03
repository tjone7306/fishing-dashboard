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
             "windward_bank", "windward_segments", "source", "station", "basis")
SAT_KEYS = ("latest_url", "latest_date", "cloud_pct", "scene_id", "source", "sensed_at", "bbox",
            "history", "credit", "note")
CLARITY_KEYS = ("status", "ndti", "date", "reliable", "reason")
CLARITY_STATUS = ("clear", "stained", "muddy", None)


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


def card_flows(card: str | None, key: str, asof: str | None, now: datetime) -> dict:
    """Server-rendered card flows (data-snap-cfs-in/out). Never the client-side USGS JS."""
    vals = {}
    for side in ("in", "out"):
        val = None
        if card:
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


def emit(html: str, overlay: dict | None = None) -> dict:
    overlay = overlay or {}
    bs = script_json(html, "bs-data") or {}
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
                    "flows": card_flows(None, key, None, now),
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
                "flows": card_flows(card, key, asof, now),
            }
        )

    return {
        "generated_at": generated,
        "schema_version": 1,
        "lakes": lakes,
    }


def null_wind() -> dict:
    w = {k: None for k in WIND_KEYS}
    w["windward_segments"] = []
    w["source"] = "NWS"
    return w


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


def add_extras(doc: dict, wind: dict | None = None, sat_status: dict | None = None) -> dict:
    """Append wind / satellite / clarity to every lake (after all existing fields; additive only)."""
    wind = wind or {}
    sat_status = sat_status if sat_status is not None else load_sat_status()
    for lk in doc["lakes"]:
        k = lk["key"]
        w = wind.get(k)
        lk["wind"] = {kk: (w.get(kk) if kk != "windward_segments" else (w.get(kk) or [])) for kk in WIND_KEYS} \
            if isinstance(w, dict) else null_wind()
        lk["satellite"] = satellite_obj(sat_status.get(k))
        lk["clarity"] = clarity_obj(sat_status.get(k))
    return doc


def _validate_extras(lk: dict) -> None:
    k = lk.get("key")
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
    s = lk.get("satellite")
    if s is not None:
        if not isinstance(s, dict) or tuple(s) != SAT_KEYS or not isinstance(s["history"], list) or len(s["history"]) > 8:
            raise SystemExit(f"lakes.json: {k} satellite shape")
        if (s["latest_url"] is None) != (s["latest_date"] is None):
            raise SystemExit(f"lakes.json: {k} satellite latest_url/latest_date mismatch")
    c = lk.get("clarity")
    if c is not None:
        if not isinstance(c, dict) or tuple(c) != CLARITY_KEYS or c["status"] not in CLARITY_STATUS:
            raise SystemExit(f"lakes.json: {k} clarity shape")
        if c["reliable"] != (c["status"] is not None) or (c["status"] is None) != (c["ndti"] is None):
            raise SystemExit(f"lakes.json: {k} clarity status/ndti/reliable mismatch")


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
