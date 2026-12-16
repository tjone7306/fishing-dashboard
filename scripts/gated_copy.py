#!/usr/bin/env python3
"""Write the private (gated) copy of the core lake data to the Worker (docs/GATED-DATA.md).

Runs after the data refresh in daily-refresh.yml and only READS the files the refresh wrote
(lakes.json, the #bs-data block in index.html, lake/az/bite-statewide.json, watershed.json) plus
the b4ufish-data weather.json. The public files are never changed, so the app and the widget see
no difference.

OFF unless all three are set (the workflow passes them in):
  GATED_LAKE_DATA_WRITE=1       repository variable, the on switch
  GATED_LAKE_DATA_URL           repository variable, https://<worker>/data/ingest
  LAKE_DATA_INGEST_SECRET       repository secret, same value as the Worker secret of that name
Off = prints one line, reads nothing, sends nothing, exits 0.

  python3 scripts/gated_copy.py                                     # what the workflow runs
  python3 scripts/gated_copy.py --out /tmp/x.json --weather w.json  # build only, never sends
"""
import argparse
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEATHER_URL = "https://tjone7306.github.io/b4ufish-data/weather.json"
CLIENT = "lake-data-sync/1"  # generic on purpose: no person, project or address in a request header
HEADER = "X-B4U-Ingest-Secret"
MIN_SECRET = 32              # worker/src/lakedata.js MIN_INGEST_SECRET
HOURLY = 48                  # forecast hours kept per lake
SLUGS = {"pleasant": "lake-pleasant"}  # public page slug where it differs from the lakes.json key

# Every per-lake field the iPhone app reads from lakes.json must be in these two lists (Shared/Models/Lake.swift
# in the app repository). Left out on purpose, the app doesn't read them: bite_score, bite_rating, daily.
LEVEL_FIELDS = ("elevation_ft", "full_pool_ft", "below_full_ft", "percent_full", "storage_af", "status",
                "level_note", "data_source", "data_as_of", "is_live", "stale", "flows", "ramps",
                "next_tournament", "clarity", "satellite", "source_ok",
                # Alamo only, null for the other lakes
                "target_pool_ft", "percent_of_target_raw", "conservation_pool_ft", "pct_of_conservation")
WIND_FIELDS = ("speed_mph", "gust_mph", "dir_text", "dir_deg", "as_of", "windward_bank", "source", "station", "basis",
               "windward_segments", "history_12h", "sustained_hours")
HOUR_FIELDS = ("time", "temp_f", "wind_mph", "gust_mph", "wind_dir", "precip_pct", "sky_pct", "short")
DAILY_FIELDS = ("date", "name", "hi_f", "lo_f", "wind_mph_max", "wind_dir", "gust_mph_max", "precip_pct", "short")
BAD_KEY = re.compile(r"water_?temp", re.I)  # standing rule: "temperature" always means air temperature


def pick(d, fields):
    return {k: d[k] for k in fields if k in d} if isinstance(d, dict) else None


def bs_data(html):
    m = re.search(r'<script id="bs-data" type="application/json">(.*?)</script>', html, re.S)
    return json.loads(m.group(1)) if m else None


def lake_entry(key, name, lake, bite, wx):
    """One lake. Any source may be missing (the statewide lakes have no level data): the field is None."""
    days = (bite or {}).get("days") or []
    today = days[0] if days else None
    where = lake or bite or wx or {}
    out = {"key": key, "slug": SLUGS.get(key, key), "name": name, "lat": where.get("lat"), "lon": where.get("lon")}
    out.update(dict.fromkeys(LEVEL_FIELDS))
    out.update(pick(lake, LEVEL_FIELDS) or {})
    out["wind"] = pick((lake or {}).get("wind"), WIND_FIELDS)
    out["bite"] = pick(today, ("date", "score", "tier", "verdict", "best_window", "reason", "best_hours"))
    out["bite_unavailable"] = (bite or {}).get("unavailable")
    out["bite_days"] = [pick(d, ("date", "score", "tier", "verdict", "best_window")) for d in days]
    out["air"] = None if not wx else {
        "observed": pick(wx.get("observed"), ("time", "temp_f", "wind_mph", "gust_mph", "wind_dir")),
        "station": pick(wx.get("station"), ("name", "distance_mi")),
        "updated_at": wx.get("updated_at"), "stale": bool(wx.get("stale"))}
    out["daily"] = [pick(d, DAILY_FIELDS) for d in (wx or {}).get("daily") or []]
    out["alerts"] = (wx or {}).get("alerts") or []
    out["hourly"] = [pick(h, HOUR_FIELDS) for h in ((wx or {}).get("hourly") or [])[:HOURLY]]
    return out


def bad_keys(v, path=""):
    if isinstance(v, dict):
        return [p for k, x in v.items()
                for p in ([path + k] if BAD_KEY.search(k) else []) + bad_keys(x, path + k + ".")]
    return [p for x in v for p in bad_keys(x, path)] if isinstance(v, list) else []


def by_key(doc):
    return {x["key"]: x for x in (doc or {}).get("lakes") or [] if isinstance(x, dict) and x.get("key")}


def build(lakes_doc, bs, statewide, weather, watershed=None):
    lakes, bites, wx = by_key(lakes_doc), by_key(statewide), by_key(weather)
    names = {k: x.get("name") or k for src in (wx, bites, lakes) for k, x in src.items()}
    order = list(lakes) + [k for k in bites if k not in lakes]
    doc = {"schema_version": 1, "generated_at": lakes_doc["generated_at"],
           "page": {"bs": bs, "fishing_today": lakes_doc.get("fishing_today"), "watershed": watershed},
           "lakes": [lake_entry(k, names[k], lakes.get(k), bites.get(k), wx.get(k)) for k in order]}
    if not doc["lakes"]:
        raise ValueError("no lakes")
    bad = bad_keys(doc)
    if bad:
        raise ValueError("water temperature field in the source data: " + ", ".join(bad[:5]))
    return doc


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the secret header to another address."""
    def redirect_request(self, *a, **k):
        return None


def check_url(url):
    u = urllib.parse.urlsplit(url)
    local = u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost")
    if not (u.scheme == "https" or local) or not u.hostname or u.username or u.query or u.path != "/data/ingest":
        raise ValueError("GATED_LAKE_DATA_URL must be https://<worker host>/data/ingest")
    return url


def send(url, secret, doc, timeout=30):
    r = urllib.request.Request(
        check_url(url), data=json.dumps(doc, separators=(",", ":"), allow_nan=False).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "User-Agent": CLIENT, HEADER: secret})
    with urllib.request.build_opener(_NoRedirect).open(r, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8"))


def load_weather(src):
    """The weather feed, or None when it can't be read (levels and bite scores still go out)."""
    try:
        if not src.startswith("https://"):
            return json.loads(Path(src).expanduser().read_text(encoding="utf-8"))
        r = urllib.request.Request(src, headers={"User-Agent": CLIENT})
        with urllib.request.urlopen(r, timeout=30) as res:
            return json.loads(res.read().decode("utf-8"))
    except (OSError, ValueError) as e:
        print(f"gated copy: weather not available ({type(e).__name__}); air temperature and hourly left empty",
              file=sys.stderr)
        return None


def load(root, weather_src):
    def js(p):
        return json.loads((root / p).read_text(encoding="utf-8"))
    ws = js("watershed.json") if (root / "watershed.json").exists() else None
    return build(js("lakes.json"), bs_data((root / "index.html").read_text(encoding="utf-8")),
                 js("lake/az/bite-statewide.json"), load_weather(weather_src), ws)


def main(argv=None, env=os.environ, root=ROOT):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="write the document to this file and send nothing")
    ap.add_argument("--weather", default=WEATHER_URL, help="weather.json file or https URL")
    a = ap.parse_args(argv)
    if a.out:
        Path(a.out).write_text(json.dumps(load(root, a.weather)), encoding="utf-8")
        print(f"gated copy: wrote {a.out}, nothing sent")
        return 0
    if env.get("GATED_LAKE_DATA_WRITE") != "1":
        print("gated copy: off")
        return 0
    # strip: a secret pasted with a line break is not a legal header, and http.client quotes it in its error
    url, secret = (env.get("GATED_LAKE_DATA_URL") or "").strip(), (env.get("LAKE_DATA_INGEST_SECRET") or "").strip()
    if not url or len(secret) < MIN_SECRET:
        print("::warning::gated copy: switched on, but GATED_LAKE_DATA_URL or LAKE_DATA_INGEST_SECRET "
              "(32+ characters) is missing; nothing sent")
        return 0
    if not re.fullmatch(r"[!-~]+", secret):
        print("::warning::gated copy: LAKE_DATA_INGEST_SECRET has a space, line break or special character; nothing sent")
        return 0
    try:
        doc = load(root, a.weather)
        check_url(url)
    except Exception as e:  # noqa: BLE001  odd source data must end in a warning, never a traceback
        print(f"::warning::gated copy not built: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    try:
        res = send(url, secret, doc)
    except urllib.error.HTTPError as e:
        print(f"::warning::gated copy: the Worker answered {e.code}", file=sys.stderr)
        return 1
    except (OSError, ValueError, http.client.HTTPException) as e:
        # Type only: the text of a send error can quote the request headers, and one of them is the secret.
        print(f"::warning::gated copy not sent: {type(e).__name__}", file=sys.stderr)
        return 1
    res = res if isinstance(res, dict) else {}
    print(f"gated copy: stored {res.get('lakes')} lakes, generated {res.get('generated_at')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
