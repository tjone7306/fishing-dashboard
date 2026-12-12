#!/usr/bin/env python3
"""Keep copperstate-sale.json (read by the B4UFish app's CopperstateSaleBar) in sync with the
b4u.fish sale bar (#cst-sale-bar in index.html).

Standing rule (Tim, Dec 12 2026): any sale or promo bar on b4u.fish must also show as a small
banner in the B4UFish app, and turn off when the site bar ends.

Usage:
  python3 scripts/sync_copperstate_sale.py            # rewrite copperstate-sale.json in the repo
                                                     # (commit it together with the index.html change)
  python3 scripts/sync_copperstate_sale.py --check    # exit 1 if copperstate-sale.json is out of sync
  python3 scripts/sync_copperstate_sale.py --site-dir _site
                                                     # sync _site/copperstate-sale.json at deploy time
                                                     # (scripts/build_site.sh does this)

Rules:
  * #cst-sale-bar present, not hidden, and data-ends not passed -> active true, headline = the bar
    text (tags stripped, trailing arrow removed), end = data-ends, url = the bar's href.
  * Bar missing, hidden, or past data-ends -> active false.
  * "updated" only changes when the other fields change, so refreshes don't churn the file.
  * If the bar can't be parsed safely, the JSON is left unchanged (never guess).
App schema (build 39, Shared/Build24/CopperstateSale.swift):
  {active, percent, headline, holiday, end, url, updated}; end is ISO date-time or YYYY-MM-DD.
"""
import argparse
import datetime as dt
import html
import json
import os
import re
import sys

PHOENIX = dt.timezone(dt.timedelta(hours=-7))
DEFAULT_URL = "https://copperstatetackle.com"
KEYS = ["active", "percent", "headline", "holiday", "end", "url", "updated"]


def phoenix_today():
    return dt.datetime.now(PHOENIX).date().isoformat()


def parse_end(value):
    if not value:
        return None
    v = value.strip()
    try:
        if len(v) == 10:
            d = dt.date.fromisoformat(v)
            return dt.datetime(d.year, d.month, d.day, 23, 59, 59, tzinfo=PHOENIX)
        t = dt.datetime.fromisoformat(v.replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=PHOENIX)
        return t
    except ValueError:
        return "bad"


def bar_state(index_html, now):
    """Return dict(active, headline, end, url) or None if the bar can't be parsed."""
    m = re.search(r"<a\b([^>]*\bid=[\"']cst-sale-bar[\"'][^>]*)>(.*?)</a>", index_html, re.S | re.I)
    if not m:
        # A bar element that isn't an <a> (unexpected markup): don't guess.
        if re.search(r"\bid=[\"']cst-sale-bar[\"']", index_html):
            return None
        return {"active": False, "headline": None, "end": None, "url": DEFAULT_URL}
    attrs, inner = m.group(1), m.group(2)
    href = re.search(r"\bhref=[\"']([^\"']+)[\"']", attrs)
    ends = re.search(r"\bdata-ends=[\"']([^\"']+)[\"']", attrs)
    hidden = re.search(r"(^|\s)hidden(\s|=|$)", attrs) is not None
    url = html.unescape(href.group(1)).strip() if href else DEFAULT_URL
    url = url.rstrip("/") if url.rstrip("/") == DEFAULT_URL else url
    end_raw = ends.group(1).strip() if ends else None
    end_t = parse_end(end_raw)
    if end_t == "bad":
        return None
    text = re.sub(r"<[^>]+>", "", inner)
    text = html.unescape(text)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(r"\s*(?:→|->|&rarr;)\s*$", "", text).strip()
    active = not hidden and (end_t is None or now <= end_t)
    if active and not text:
        return None
    if not active:
        return {"active": False, "headline": None, "end": None, "url": DEFAULT_URL}
    return {"active": True, "headline": text, "end": end_raw, "url": url}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    ap.add_argument("--site-dir", help="directory holding the published index.html and copperstate-sale.json")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--now", help="ISO time override for testing")
    a = ap.parse_args()
    base = a.site_dir or a.root
    now = parse_end(a.now) if a.now else dt.datetime.now(PHOENIX)
    index_path = os.path.join(base, "index.html")
    json_path = os.path.join(base, "copperstate-sale.json")
    with open(index_path, encoding="utf-8") as f:
        state = bar_state(f.read(), now)
    if state is None:
        print("sync_copperstate_sale: could not parse #cst-sale-bar safely; leaving copperstate-sale.json unchanged")
        return 0
    try:
        with open(json_path, encoding="utf-8") as f:
            cur = json.load(f)
    except (OSError, ValueError):
        cur = {}
    new = dict(state)
    new["percent"] = cur.get("percent") if state["active"] and cur.get("active") is True else None
    new["holiday"] = cur.get("holiday") if state["active"] and cur.get("active") is True else None
    same = all(cur.get(k) == new.get(k) for k in KEYS if k != "updated") and "updated" in cur
    new["updated"] = cur.get("updated") if same else phoenix_today()
    out = {k: new.get(k) for k in KEYS}
    if cur.get("manual") is True and same:
        out["manual"] = True
    if same and cur == out:
        print("sync_copperstate_sale: in sync (active=%s)" % out["active"])
        return 0
    if a.check:
        print("sync_copperstate_sale: OUT OF SYNC; expected " + json.dumps(out))
        return 1
    with open(json_path, "w", encoding="utf-8") as f:
        f.write(json.dumps(out) + "\n")
    print("sync_copperstate_sale: wrote " + json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
