#!/usr/bin/env python3
"""List every published file that still holds gated lake data (docs/GATED-DATA.md, "Cutover" step 7).

Reads a built site (or the repository root) and reports, per file, where gated numbers are:
  json    gated field names in a .json file
  value   today's level or storage as a value in a .json file, whatever the field is called
  inline  gated field names in a JSON block inside a page (#bs-data, structured data)
  share   today's level or storage in a <meta> tag or the title
  text    today's level or storage anywhere else in a page, script, map, feed or sitemap
It changes nothing and sends nothing. KNOWN is the to-do list of step 7: today's public copies, which the
app and the pages still read. A file that is not on it is a new leak (exit 1). With --strict any finding is
(exit 1): that is the check to run once step 7 is built.

  bash scripts/build_site.sh && python3 scripts/gated_leak_audit.py --site-dir _site
"""
import argparse
import fnmatch
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
KEYS = {
    "elevation_ft", "below_full_ft", "percent_full", "pct_full", "storage_af", "inflow_cfs", "outflow_cfs",
    "percent_of_target_raw", "pct_of_conservation", "change_af_vs_yesterday",
    "speed_mph", "gust_mph", "wind_mph", "wind_mph_max", "gust_mph_max", "windward_bank", "history_12h",
    "score", "bite_score", "bite_rating", "best_hours", "best_window",
    "observed", "temp", "temp_f", "hi_f", "lo_f", "hourly", "today_hourly", "by_day",
    # Added Dec 18 2026: names the public feeds also use for the same locked numbers, so a new file that copies
    # only these is still caught.
    "flows", "pct_full_year_ago", "pct_change_vs_year_ago",
    "high_f", "low_f", "temperature_2m_max", "temperature_2m_min", "precipitation_probability_max",
    "wind_speed_10m_max", "wind_direction_10m_dominant", "wind_dir", "dir_deg", "dir_text", "mph", "sustained_hours",
    "pressure_inhg", "change_24h_inhg", "rate_inhg_per_6h", "cloud_pct_avg", "sky_pct",
    "phoenix_wide_score_today", "ranking_today",
}
KNOWN = {
    "lakes.json": "public feed, read by the app, /satellite/ and the 3D viewer",
    "watershed.json": "public feed, read by the app",
    "lake/az/bite-statewide.json": "public feed, read by paid/bite.html",
    "index.html": "#bs-data, lake cards, watershed card",
    "lake/az/*/index.html": "live conditions list",
    "lake/az/*/map.svg": "structure map drawn with today's level",
}
# Not published (scripts/build_site.sh), so the repository root can be checked as well as _site.
SKIP = {".git", ".github", "scripts", "docs", "netlify", "worker", "tools", "tests", "ops", "node_modules",
        "_site", "__pycache__", ".gen-dump"}
# Everything else is read as text, so a new kind of data file (.csv, .geojson, .ics, no suffix) is checked too.
BINARY = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".pdf",
          ".zip", ".gz", ".bin", ".glb", ".mp4", ".webm", ".mp3", ".wasm"}
UNPUBLISHED = {".md", ".py"}  # scripts/build_site.sh leaves these out
JSONISH = (".json", ".webmanifest", ".geojson", ".topojson", ".map")


def gated_keys(v):
    """Gated field names that hold a value anywhere in a JSON document."""
    if isinstance(v, dict):
        hit = {k for k, x in v.items() if k in KEYS and x not in (None, "", [], {})}
        return hit.union(*(gated_keys(x) for x in v.values()))
    return set().union(*(gated_keys(x) for x in v)) if isinstance(v, list) else set()


def value_re(lakes):
    """Matches today's level and storage of any lake, with or without the thousands comma."""
    forms = set()
    for lake in lakes:
        ft, af = lake.get("elevation_ft"), lake.get("storage_af")
        if ft is not None:
            forms |= {f"{ft:,.2f}", f"{ft:.2f}", f"{ft:,.1f}", f"{ft:.1f}", str(ft)}
        if af is not None:
            forms |= {f"{af:,.0f}", f"{af:.0f}"}
    # An exact full-pool number ("1,125.0") says nothing about today; short numbers match by chance.
    forms = {f for f in forms if len(re.sub(r"\D", "", f)) >= 5}
    return re.compile(r"(?<![\d.-])(?<!\d,)(?:" + "|".join(sorted(map(re.escape, forms), key=len, reverse=True)) + r")(?!\d)") if forms else None


def leaf_values(v, values):
    """Today's level or storage held as a string or number anywhere in a JSON document, under any field name."""
    if isinstance(v, dict):
        return set().union(*(leaf_values(x, values) for x in v.values()))
    if isinstance(v, list):
        return set().union(*(leaf_values(x, values) for x in v))
    if isinstance(v, bool) or not isinstance(v, (str, int, float)):
        return set()
    return {m for m in values.findall(v if isinstance(v, str) else repr(v))}


def scan(name, text, values):
    """[(kind, detail)] for one file."""
    out = []
    if name.endswith(JSONISH):
        try:
            doc = json.loads(text)
        except ValueError:
            doc = None
        if doc is not None:
            keys = gated_keys(doc)
            if keys:
                out.append(("json", ", ".join(sorted(keys))))
            hits = leaf_values(doc, values) if values else set()
            if hits:
                out.append(("value", ", ".join(sorted(hits)[:6])))
            return out
    if name.endswith(".html"):
        for m in re.finditer(r'<script[^>]*type="application/(?:ld\+)?json"[^>]*>(.*?)</script>', text, re.S):
            try:
                keys = gated_keys(json.loads(m.group(1)))
            except ValueError:
                keys = set()
            if keys:
                out.append(("inline", ", ".join(sorted(keys))))
        if values:
            tags = re.findall(r"<meta\b[^>]*>|<title>.*?</title>", text, re.S)
            hits = {h for t in tags for h in values.findall(t)}
            if hits:
                out.append(("share", ", ".join(sorted(hits))))
            text = re.sub(r"<meta\b[^>]*>|<title>.*?</title>", "", text, flags=re.S)
    if values:
        hits = set(values.findall(text))
        if hits:
            out.append(("text", ", ".join(sorted(hits)[:6])))
    return out


def audit(site, lakes):
    """{relative path: [(kind, detail)]} for every published text file with gated data in it."""
    values, found = value_re(lakes), {}
    for p in sorted(site.rglob("*")):
        rel = p.relative_to(site)
        if p.suffix.lower() in BINARY | UNPUBLISHED or SKIP & set(rel.parts) or rel.parts[:2] in (("paid", "test"), ("paid", "topo")) or not p.is_file():
            continue
        hits = scan(rel.name, p.read_text(encoding="utf-8", errors="replace"), values)
        if hits:
            found[rel.as_posix()] = hits
    return found


def known(rel):
    return next((why for pat, why in KNOWN.items() if fnmatch.fnmatchcase(rel, pat) and rel.count("/") == pat.count("/")), None)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--lakes", default=str(ROOT / "lakes.json"), help="where today's numbers come from")
    ap.add_argument("--strict", action="store_true", help="the known public copies count as leaks too")
    a = ap.parse_args(argv)
    found = audit(pathlib.Path(a.site_dir), json.loads(pathlib.Path(a.lakes).read_text(encoding="utf-8"))["lakes"])
    new = [r for r in found if not known(r)]
    for rel, hits in found.items():
        print(f"{'known' if known(rel) else 'NEW  '}  {rel}")
        for kind, detail in hits:
            print(f"         {kind}: {detail}")
    print(f"gated leak audit: {len(found)} file(s) with gated data, {len(new)} not on the known list")
    return 1 if new or (a.strict and found) else 0


if __name__ == "__main__":
    sys.exit(main())
