#!/usr/bin/env python3
"""Emit watershed.json (https://b4u.fish/watershed.json): SRP Salt + Verde system and CAP
(Lake Pleasant) storage roll-up for the app. Kept separate so lakes.json stays < 32 KB.

Called from refresh.py main() with the get_srp() / get_cap() results it already has. Never
invents numbers: anything unavailable is null. The caller must not call emit() when SRP failed
(the previous file is then kept untouched). Rewrites only when content (ignoring generated_at)
changed. Stdlib only. See docs/watershed-json.md.

Usage: python3 scripts/emit_watershed_json.py --selftest
"""
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "watershed.json"
TZ = timezone(timedelta(hours=-7))  # Phoenix, no DST
SCHEMA_VERSION = 1
MAX_BYTES = 32 * 1024

BASINS = [("salt", "Salt River", ["roosevelt", "apache", "canyon", "saguaro"]),
          ("verde", "Verde River", ["horseshoe", "bartlett"])]
# Full-pool storage capacities (AF) for the SRP lakes are not in refresh.py, so Salt/Verde
# pct_full is null. Add {key: af} here only from a cited source to enable it.
CAPACITY_AF = {}


def _n(x):
    """Number -> int if whole else float; None stays None."""
    if x is None:
        return None
    x = float(x)
    return int(x) if x.is_integer() else round(x, 1)


def _sum(vals):
    return None if any(v is None for v in vals) else _n(sum(vals))


def _basin(key, name, lakes, srp_lakes):
    rows = [srp_lakes.get(k) or {} for k in lakes]
    stor = _sum([r.get("stor") for r in rows])
    pct = None
    if stor is not None and all(k in CAPACITY_AF for k in lakes):
        pct = round(stor / sum(CAPACITY_AF[k] for k in lakes) * 100)
    return {"key": key, "name": name, "lakes": lakes, "storage_af": stor, "pct_full": pct,
            "change_af_vs_yesterday": _sum([r.get("chg") for r in rows])}


def _cap_basin(cap, prev, now):
    b = {"key": "cap", "name": "CAP · Lake Pleasant", "lakes": ["pleasant"], "storage_af": None,
         "pct_full": None, "change_af_vs_yesterday": None, "as_of": None}
    if not cap or cap.get("stor") is None:
        return b
    asof = cap.get("asof")
    b["storage_af"] = _n(cap["stor"])
    b["pct_full"] = _n(cap.get("pct"))
    b["as_of"] = asof.astimezone(TZ).isoformat(timespec="seconds") if asof else None
    cur_day = (asof or now).astimezone(TZ).date()
    p = next((x for x in (prev or {}).get("basins", []) if x.get("key") == "cap"), None)
    if p and p.get("storage_af") is not None and p.get("as_of"):
        try:
            p_day = datetime.fromisoformat(p["as_of"]).astimezone(TZ).date()
        except (TypeError, ValueError):
            p_day = None
        if p_day == cur_day - timedelta(days=1):
            b["change_af_vs_yesterday"] = _n(cap["stor"] - p["storage_af"])
        elif p_day == cur_day and p.get("change_af_vs_yesterday") is not None:
            # same-day rerun: keep the same previous-day baseline (prev storage - prev change)
            base = p["storage_af"] - p["change_af_vs_yesterday"]
            b["change_af_vs_yesterday"] = _n(cap["stor"] - base)
    return b


def build(srp, cap, prev, now):
    """Pure: srp = get_srp() result (required), cap = get_cap() result or None,
    prev = previous watershed.json dict or None, now = aware datetime. Returns the doc."""
    if not srp or not srp.get("lakes"):
        raise ValueError("SRP data required")
    lakes = srp["lakes"]
    t = srp.get("total") or {}
    ya = srp.get("yearago")
    if ya is None:
        ya = (lakes.get("_yearago") or {}).get("pct")
    pct = t.get("pct")
    rd = srp.get("date")
    return {
        "generated_at": now.astimezone(TZ).isoformat(timespec="seconds"),
        "schema_version": SCHEMA_VERSION,
        "srp_report_date": rd.isoformat() if isinstance(rd, date) else None,
        "system": {
            "name": "SRP Salt + Verde system",
            "storage_af": _n(t.get("stor")),
            "pct_full": _n(pct),
            "change_af_vs_yesterday": _n(t.get("chg")),
            "pct_full_year_ago": _n(ya),
            "pct_change_vs_year_ago": _n(pct - ya) if pct is not None and ya is not None else None,
        },
        "basins": [_basin(k, n, ls, lakes) for k, n, ls in BASINS] + [_cap_basin(cap, prev, now)],
    }


def _strip(d):
    return {k: v for k, v in (d or {}).items() if k != "generated_at"}


def load_prev(path=None):
    path = OUT if path is None else path
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return None


def emit(srp, cap, now, path=None):
    """Build and write if content changed. Returns (changed, doc). Raises on bad input."""
    path = OUT if path is None else path
    prev = load_prev(path)
    doc = build(srp, cap, prev, now)
    if prev is not None and _strip(prev) == _strip(doc):
        return False, doc
    raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    if len(raw) > MAX_BYTES:
        raise ValueError(f"watershed.json too large: {len(raw)} bytes")
    tmp = path.with_suffix(".json.tmp")
    tmp.write_bytes(raw)
    tmp.replace(path)
    return True, doc


def _selftest():
    import tempfile
    now = datetime(2026, 12, 7, 20, 30, tzinfo=TZ)
    lk = {k: dict(stor=s, pct=p, chg=c) for k, s, p, c in [
        ("roosevelt", 1500000, 90, -500), ("apache", 240000, 98, 10), ("canyon", 55000, 97, -5),
        ("saguaro", 65000, 94, 0), ("horseshoe", 20000, 15, 300), ("bartlett", 120000, 67, None)]}
    lk["_yearago"] = {"pct": 70}
    srp = dict(date=date(2026, 12, 7), lakes=lk, total=dict(pct=80, stor=2000000.0, chg=-195.0),
               yearago=None, flows={})
    cap = dict(stor=700000.0, pct=62, asof=datetime(2026, 12, 7, 20, 0, tzinfo=TZ))
    d = build(srp, cap, None, now)
    s, v, c = d["basins"]
    assert d["srp_report_date"] == "2026-12-07" and d["generated_at"] == "2026-12-07T20:30:00-07:00"
    assert d["system"]["pct_full_year_ago"] == 70 and d["system"]["pct_change_vs_year_ago"] == 10
    assert s["storage_af"] == 1860000 and s["change_af_vs_yesterday"] == -495 and s["pct_full"] is None
    assert v["storage_af"] == 140000 and v["change_af_vs_yesterday"] is None  # bartlett chg missing
    assert c["storage_af"] == 700000 and c["pct_full"] == 62 and c["change_af_vs_yesterday"] is None
    # previous-day CAP baseline -> change; same-day rerun keeps that baseline; older -> null
    prev = {"basins": [{"key": "cap", "storage_af": 699000, "as_of": "2026-12-06T20:00:00-07:00"}]}
    c1 = build(srp, cap, prev, now)["basins"][2]
    assert c1["change_af_vs_yesterday"] == 1000
    c2 = build(srp, dict(cap, stor=700500.0), {"basins": [c1]}, now)["basins"][2]
    assert c2["change_af_vs_yesterday"] == 1500
    prev["basins"][0]["as_of"] = "2026-12-05T20:00:00-07:00"
    assert build(srp, cap, prev, now)["basins"][2]["change_af_vs_yesterday"] is None
    # CAP unavailable -> nulls; SRP missing -> error; total missing -> system nulls
    assert build(srp, None, None, now)["basins"][2]["storage_af"] is None
    assert build(dict(srp, total=None), cap, None, now)["system"]["pct_change_vs_year_ago"] is None
    try:
        build(None, cap, None, now)
        raise AssertionError("expected ValueError")
    except ValueError:
        pass
    # emit: writes once, unchanged on rerun with a different generated_at
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "watershed.json"
        assert emit(srp, cap, now, p)[0] is True
        assert emit(srp, cap, now + timedelta(minutes=5), p)[0] is False
        assert emit(srp, dict(cap, stor=700001.0), now, p)[0] is True
        raw = p.read_bytes()
        assert len(raw) < MAX_BYTES
    print(json.dumps(d, ensure_ascii=False, separators=(",", ":")))
    print(f"selftest OK ({len(raw)} bytes)")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        _selftest()
    else:
        sys.exit(__doc__)
