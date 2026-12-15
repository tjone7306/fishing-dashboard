#!/usr/bin/env python3
"""Add the walkthrough hook (first-run tour + "?" help button) to the PUBLISHED pages, by flag.

The walkthrough lives in its own files (walkthrough/*.js, walkthrough/walkthrough.css, guide/index.html).
The repo copies of index.html and the lake pages are never edited: this script runs on the _site copy at
every deploy (scripts/build_site.sh), so the daily refresh cannot drop the hook. It reads two switches
from walkthrough/walkthrough-config.js:

  WALKTHROUGH: true
      every page gets, just before </body>:
        <!--b4u-walkthrough--><script type="module" src="/walkthrough/walkthrough.js"></script><!--/b4u-walkthrough-->
      and the guide page loses its "noindex" tag.
  WALKTHROUGH: false, PREVIEW_PARAM: true      (the shipped default)
      every page gets a small INLINE loader instead. It makes no request and changes nothing on screen
      unless the visitor opened a page with ?walkthrough=1 (remembered in localStorage; ?walkthrough=0
      forgets it). Lets Tim preview the tour on the live site before turning it on for everyone.
  WALKTHROUGH: false, PREVIEW_PARAM: false
      pages are left byte-identical and _site/walkthrough/ and _site/guide/ are removed.

Idempotent. Pages: index.html, lake/az/index.html, lake/az/<slug>/index.html.

Usage:
  python3 scripts/walkthrough_hook.py --site-dir _site              # (build_site.sh)
  python3 scripts/walkthrough_hook.py --site-dir _site --mode on    # local preview of a state: on | preview | off
"""
import argparse
import pathlib
import re
import shutil
import sys

MARK_OPEN, MARK_CLOSE = "<!--b4u-walkthrough-->", "<!--/b4u-walkthrough-->"
SCRIPT_SRC = "/walkthrough/walkthrough.js"
PREVIEW_KEY = "b4u_walkthrough_preview"
HOOK_ON = f'{MARK_OPEN}<script type="module" src="{SCRIPT_SRC}"></script>{MARK_CLOSE}'
# Inline, no request unless the preview key is set. Kept tiny and dependency-free on purpose.
HOOK_PREVIEW = (
    f"{MARK_OPEN}<script>(function(){{try{{var q=location.search,s=window.localStorage,k='{PREVIEW_KEY}';"
    "if(/[?&]walkthrough=1(&|$)/.test(q))s.setItem(k,'1');"
    "else if(/[?&]walkthrough=0(&|$)/.test(q))s.removeItem(k);"
    "if(s.getItem(k)==='1'){var e=document.createElement('script');e.type='module';"
    f"e.src='{SCRIPT_SRC}';document.body.appendChild(e);}}"
    f"}}catch(e){{}}}})();</script>{MARK_CLOSE}"
)
HOOK_RE = re.compile(re.escape(MARK_OPEN) + r".*?" + re.escape(MARK_CLOSE) + r"\n?", re.S)
NOINDEX_RE = re.compile(r"<!--b4u-walkthrough-noindex-->.*?<!--/b4u-walkthrough-noindex-->\n?", re.S)
HOOKS = {"on": HOOK_ON, "preview": HOOK_PREVIEW}


def _flag(config_text, name):
    """True only for an explicit `<NAME>: true,` line (anything else = off)."""
    m = re.search(r"^\s*" + re.escape(name) + r"\s*:\s*(\w+)\s*,", config_text, re.M)
    return bool(m and m.group(1) == "true")


def mode_from_config(config_text):
    if _flag(config_text, "WALKTHROUGH"):
        return "on"
    if _flag(config_text, "PREVIEW_PARAM"):
        return "preview"
    return "off"


def apply_hook(html, mode):
    """Page HTML with exactly one hook for the mode ("on" / "preview"), or none ("off").
    "off" never changes a page that has no hook."""
    if mode == "off":
        return HOOK_RE.sub("", html) if MARK_OPEN in html else html
    hook = HOOKS[mode]
    if MARK_OPEN in html:
        return HOOK_RE.sub(lambda _m: hook + "\n", html, count=1)
    i = html.rfind("</body>")
    if i < 0:
        return html
    return html[:i] + hook + "\n" + html[i:]


def pages(site):
    out = [site / "index.html", site / "lake" / "az" / "index.html"]
    out += sorted((site / "lake" / "az").glob("*/index.html"))
    return [p for p in out if p.is_file()]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--mode", choices=["on", "preview", "off"], help="override the config (local preview)")
    a = ap.parse_args(argv)
    site = pathlib.Path(a.site_dir)
    cfg = site / "walkthrough" / "walkthrough-config.js"
    mode = a.mode or (mode_from_config(cfg.read_text(encoding="utf-8")) if cfg.exists() else "off")
    changed = 0
    for p in pages(site):
        old = p.read_text(encoding="utf-8")
        new = apply_hook(old, mode)
        if new != old:
            p.write_text(new, encoding="utf-8")
            changed += 1
    guide = site / "guide" / "index.html"
    if mode == "on" and guide.is_file():
        g = guide.read_text(encoding="utf-8")
        g2 = NOINDEX_RE.sub("", g)
        if g2 != g:
            guide.write_text(g2, encoding="utf-8")
    if mode == "off":
        for d in (site / "walkthrough", site / "guide"):
            if d.is_dir():
                shutil.rmtree(d)
    print(f"walkthrough hook: {mode}, {changed} page(s) changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
