#!/usr/bin/env python3
"""Add the "Gear for sale near here" hook to the published lake pages, ONLY when the marketplace is on.

The public lake pages (lake/az/<slug>/index.html) get a quiet strip of up to 3 member listings tagged with
that lake, from paid/js/market-lake.js (docs/SOCIAL-MARKET.md section 8). While the client flag
PAID_CONFIG.SOCIAL_MARKET in paid/js/paid-config.js is false (the shipped default) this script changes
NOTHING, so the published pages stay byte-identical to today and load no extra script.

When the flag is true it inserts, just before </body> of every lake page in the site dir:
  <!--b4u-market--><script type="module" src="/paid/js/market-lake.js"></script><!--/b4u-market-->
Idempotent; never touches the repo copies (scripts/build_site.sh runs it on _site at deploy time).

Usage:
  python3 scripts/market_hook.py --site-dir _site            # (build_site.sh)
  python3 scripts/market_hook.py --site-dir _site --force-on # local preview of the "on" state
"""
import argparse
import pathlib
import re
import sys

HOOK = '<!--b4u-market--><script type="module" src="/paid/js/market-lake.js"></script><!--/b4u-market-->'
HOOK_RE = re.compile(r"<!--b4u-market-->.*?<!--/b4u-market-->\n?", re.S)


def flag_on(config_text):
    """True only for an explicit `SOCIAL_MARKET: true` in paid-config.js (anything else = off)."""
    m = re.search(r"^\s*SOCIAL_MARKET\s*:\s*(\w+)\s*,", config_text, re.M)
    return bool(m and m.group(1) == "true")


def apply_hook(html, on):
    """Page HTML with the hook present exactly once (on) or absent (off). Off never changes a page
    that has no hook."""
    if not on:
        return HOOK_RE.sub("", html) if "<!--b4u-market-->" in html else html
    if "<!--b4u-market-->" in html:
        return HOOK_RE.sub(HOOK + "\n", html, count=1)
    i = html.rfind("</body>")
    if i < 0:
        return html
    return html[:i] + HOOK + "\n" + html[i:]


def lake_pages(site):
    return sorted(p for p in (site / "lake" / "az").glob("*/index.html"))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--force-on", action="store_true")
    a = ap.parse_args(argv)
    site = pathlib.Path(a.site_dir)
    cfg = site / "paid" / "js" / "paid-config.js"
    on = a.force_on or (cfg.exists() and flag_on(cfg.read_text(encoding="utf-8")))
    changed = 0
    for p in lake_pages(site):
        old = p.read_text(encoding="utf-8")
        new = apply_hook(old, on)
        if new != old:
            p.write_text(new, encoding="utf-8")
            changed += 1
    print(f"market hook: {'on' if on else 'off'}, {changed} lake page(s) changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
