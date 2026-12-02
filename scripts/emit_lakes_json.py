#!/usr/bin/env python3
"""Serialize lakes.json from the working dashboard index.html.

Reads the SAME file this run just patched (cards + bs-data + tournaments-data).
Does not fetch SRP/CAP/USACE and does not scrape https://b4u.fish.

Optional overlay JSON (from this run's gathered timestamps) supplies
data_as_of when present; otherwise as-of is parsed from the card badge.
Unavailable values become JSON null. Never invents numbers.

Usage:
  python3 emit_lakes_json.py <index.html> <out/lakes.json> [asof_iso.json]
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
MAX_BYTES = 8192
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
    text = raw.decode("utf-8")
    if "NaN" in text or "Infinity" in text:
        raise SystemExit("lakes.json: non-finite number")
    if len(raw) > MAX_BYTES:
        raise SystemExit(f"lakes.json: {len(raw)} bytes exceeds {MAX_BYTES}")


def main(argv: list[str]) -> int:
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
    raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    validate(doc, raw)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw)
    print(f"wrote {out_path}  {len(raw)} bytes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
