#!/usr/bin/env python3
"""Add the "anglers heading here" hook to the published lake pages, ONLY when the feature is on.

The public lake pages (lake/az/<slug>/index.html) get one quiet line, e.g. "5 anglers heading here this
weekend", from paid/js/anglers.js (docs/SOCIAL-COUNTS.md). While the client flag
PAID_CONFIG.SOCIAL_PLANS in paid/js/paid-config.js is false (the shipped default) this script changes
NOTHING, so the published pages stay byte-identical to today and load no extra script.

When the flag is true it inserts, just before </body> of every lake page in the site dir:
  <!--b4u-anglers--><script type="module" src="/paid/js/anglers.js"></script><!--/b4u-anglers-->
Idempotent; never touches the repo copies (scripts/build_site.sh runs it on _site at deploy time).

Usage:
  python3 scripts/anglers_hook.py --site-dir _site     # (build_site.sh)
  python3 scripts/anglers_hook.py --site-dir _site --force-on   # local preview of the "on" state
"""
import argparse
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
HOOK = '<!--b4u-anglers--><script type="module" src="/paid/js/anglers.js"></script><!--/b4u-anglers-->'
HOOK_RE = re.compile(r"<!--b4u-anglers-->.*?<!--/b4u-anglers-->\n?", re.S)


def flag_on(config_text):
    """True only for an explicit `SOCIAL_PLANS: true` in paid-config.js (anything else = off)."""
    m = re.search(r"^\s*SOCIAL_PLANS\s*:\s*(\w+)\s*,", config_text, re.M)
    return bool(m and m.group(1) == "true")


def apply_hook(html, on):
    """Page HTML with the hook present exactly once (on) or absent (off). Off never changes a page
    that has no hook."""
    if not on:
        return HOOK_RE.sub("", html) if "<!--b4u-anglers-->" in html else html
    if "<!--b4u-anglers-->" in html:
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
    print(f"anglers hook: {'on' if on else 'off'}, {changed} lake page(s) changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
