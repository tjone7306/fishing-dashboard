#!/usr/bin/env python3
"""Add the "What's working (from local anglers)" block to the published lake pages, ONLY when it is on.

Data: data/social_reports.json (schema v1, scripts/social_reports.py, docs/SOCIAL-REPORTS.md).
Flag: PAID_CONFIG.SHOW_SOCIAL_REPORTS in paid/js/paid-config.js. While it is false (the shipped default)
this script changes NOTHING, so every published lake page stays byte-identical.

When the flag is true and the data file is valid, each lake page in the site dir that has at least one tip
from the last 14 days gets one static card (no script, no network call from the browser), inserted just
before the page's "About <lake>" heading:
  <!--b4u-social-reports--><div class="card" data-social-reports>...</div><!--/b4u-social-reports-->
Every tip credits its creator and links to the original post (opens in a new tab). Tips that would put
app-only words on a free page (refresh.py PUBLIC_FORBIDDEN: inflow/outflow, solunar, barometer, satellite,
clarity) are left out of the page. Idempotent; turning the flag off removes the block again. Never touches
the repo copies (scripts/build_site.sh runs it on _site at deploy time).

Usage:
  python3 scripts/social_reports_hook.py --site-dir _site
  python3 scripts/social_reports_hook.py --site-dir _site --force-on   # local preview of the "on" state
"""
from __future__ import annotations

import argparse
import html
import json
import pathlib
import re
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import social_reports as sr  # noqa: E402

START, END = "<!--b4u-social-reports-->", "<!--/b4u-social-reports-->"
BLOCK_RE = re.compile(r"[ \t]*" + re.escape(START) + r".*?" + re.escape(END) + r"\n?", re.S)
ANCHOR_RE = re.compile(r"\n  <h2>About ")
FALLBACK_RE = re.compile(r"\n  <h2>Fish species</h2>")
PUBLIC_FORBIDDEN_RE = re.compile(r"(?i)solunar|barometer|barometric|inflow|outflow|satellite|clarity")
METRIC_RE = re.compile(
    r"\b\d[\d,.]*\s?(?:km|kilometers?|kilometres?|meters?|metres?|°\s?C|hectares?|km/h|kph|m³|liters?|litres?|hPa|mb)\b",
    re.I,
)
PHX = timezone(timedelta(hours=-7))
TITLE = "What's working (from local anglers)"
NOTE = ("Short summaries of public posts from the last 14 days, in our own words. "
        "Tap a source to see the original.")


def flag_on(config_text):
    """True only for an explicit `SHOW_SOCIAL_REPORTS: true` in paid-config.js (anything else = off)."""
    m = re.search(r"^\s*SHOW_SOCIAL_REPORTS\s*:\s*(\w+)\s*,", config_text, re.M)
    return bool(m and m.group(1) == "true")


def load_doc(path):
    """Valid schema v1 document or None (missing, unreadable or invalid = show nothing)."""
    try:
        doc = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return doc if not sr.validate(doc) else None


def _page_safe(tip):
    blob = f"{tip['text']} {tip['species']} {tip['source']['creator']}"
    return not PUBLIC_FORBIDDEN_RE.search(blob) and not METRIC_RE.search(tip["text"])


def page_tips(doc, lake_key, now):
    tips = sr.fresh_tips(((doc or {}).get("lakes") or {}).get(lake_key, {}).get("tips"), now)
    return [t for t in tips if _page_safe(t)][:sr.MAX_TIPS]


def _date(published):
    d = sr.parse_time(published).astimezone(PHX)
    return f"{d:%b} {d.day}"


def render_block(tips):
    if not tips:
        return ""
    e = lambda s: html.escape(str(s), quote=True)  # noqa: E731
    lis = []
    for n, t in enumerate(tips):
        s = t["source"]
        border = "" if n == len(tips) - 1 else ";border-bottom:1px solid rgba(255,255,255,.06)"
        label = sr.PLATFORM_LABEL.get(s["platform"], s["platform"])
        lis.append(
            f'<li style="padding:9px 0{border};overflow-wrap:anywhere"><span>{e(t["text"])}</span>'
            f' <span style="color:var(--muted);font-size:.85rem">({e(t["species"].capitalize())})</span><br>'
            f'<a href="{e(s["url"])}" target="_blank" rel="noopener noreferrer nofollow"'
            f' style="display:inline-flex;align-items:center;min-height:44px;font-size:.85rem">'
            f'{e(s["creator"])} on {e(label)} · {e(_date(s["published"]))}</a></li>')
    return (f'{START}<div class="card" data-social-reports><strong>{e(TITLE)}</strong>'
            f'<ul style="list-style:none;padding:0;margin:8px 0 0">{"".join(lis)}</ul>'
            f'<p style="margin:8px 0 0;font-size:.78rem;color:var(--muted)">{e(NOTE)}</p></div>{END}')


def apply_block(page, block):
    """Page HTML with the block present exactly once (block non-empty) or absent. An empty block never
    changes a page that has none."""
    if START in page:
        page = BLOCK_RE.sub("", page)
    if not block:
        return page
    m = ANCHOR_RE.search(page) or FALLBACK_RE.search(page)
    if not m:
        return page
    i = m.start() + 1  # keep the newline before the heading
    return page[:i] + "  " + block + "\n" + page[i:]


def lake_pages(site):
    return sorted(p for p in (site / "lake" / "az").glob("*/index.html") if p.parent.name in sr.PAGE_TO_KEY)


def main(argv=None, now=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--force-on", action="store_true")
    a = ap.parse_args(argv)
    try:
        return _run(a, now or datetime.now(timezone.utc))
    except Exception as e:  # noqa: BLE001 - scripts/build_site.sh runs with set -e: a problem here must
        # never block a site deploy. Pages already written stay valid (each write is one whole page).
        print(f"social reports hook: skipped after an error ({type(e).__name__}: {e})")
        return 0


def _run(a, now):
    site = pathlib.Path(a.site_dir)
    cfg = site / "paid" / "js" / "paid-config.js"
    on = a.force_on or (cfg.exists() and flag_on(cfg.read_text(encoding="utf-8")))
    doc = load_doc(site / "data" / "social_reports.json") if on else None
    changed = 0
    for p in lake_pages(site):
        old = p.read_text(encoding="utf-8")
        if not on and START not in old:
            continue  # flag off: never even rewrite the file
        block = render_block(page_tips(doc, sr.PAGE_TO_KEY[p.parent.name], now)) if on else ""
        new = apply_block(old, block)
        if new != old:
            p.write_text(new, encoding="utf-8")
            changed += 1
    state = "off" if not on else ("on" if doc else "on, no valid data/social_reports.json")
    print(f"social reports hook: {state}, {changed} lake page(s) changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
