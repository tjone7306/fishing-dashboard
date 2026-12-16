#!/usr/bin/env python3
"""Turn on the lake data gate in the published pages, ONLY when the client flag is on (docs/GATED-DATA.md).

While PAID_CONFIG.GATE_CORE_LAKE_DATA in paid/js/paid-config.js is false (the shipped default) this
changes NOTHING: the published pages stay byte-identical and load no extra script.

When the flag is true, index.html and every lake/az/<slug>/index.html in the site dir get:
  - CSS in <head> that hides the data sections until paid/js/gated-data.js has data for this visitor;
  - a trial / sign-in card where the data would be, so the page is never blank, even without JavaScript;
  - the paid/js/gated-data.js module before </body>.
This hides data on screen only. Until the last cutover step strips it, the numbers are still in the HTML.

Idempotent; never touches the repo copies (scripts/build_site.sh runs it on _site at deploy time).
A page whose layout no longer has the expected markers is left as it is, with a warning.

  python3 scripts/gated_hook.py --site-dir _site
  python3 scripts/gated_hook.py --site-dir _site --force-on   # local preview of the "on" state
"""
import argparse
import html as H
import pathlib
import re
import sys

BLOCK_RE = re.compile(r"<!--b4u-gated-(\w+)-->.*?<!--/b4u-gated-\1-->\n?", re.S)
# Separate rules: a browser without :has() drops only the rules that use it.
HIDE = {
    "home": (".hx-band", "#hero-hourly", "#fcst-7day", "#fcst-detail", "#fcst-pick-line", ".card:has(>#fcst-7day)",
             "#ws-card", ".lake-card .lk-stats", ".lake-card .lk-name .pill", ".lake-card .lk-asof", ".lake-card .bar",
             ".lake-card .lk-cons", ".lake-card .lk-body .row:not(:has(a))", ".lake-card [data-wx-local]",
             ".lake-card .habitat"),  # the fish-structure map prints today's level and works depths out from it
    "lake": ("#map-card", "#live-stats li:not(:has([data-live=bite]))", "#live-stats [data-live]:not([data-live=bite])"),
}
CARD_BEFORE = {"home": "  <!-- 7-DAY OUTLOOK", "lake": '  <div class="card live">'}


def flag_on(config_text):
    """True only for an explicit `GATE_CORE_LAKE_DATA: true` in paid-config.js (anything else = off)."""
    m = re.search(r"^\s*GATE_CORE_LAKE_DATA\s*:\s*(\w+)\s*,", config_text, re.M)
    return bool(m and m.group(1) == "true")


def price_and_days(config_text):
    p = re.search(r"^\s*PRICE_TEXT\s*:\s*'([^']+)'", config_text, re.M)
    d = re.search(r"^\s*TRIAL_DAYS\s*:\s*(\d+)", config_text, re.M)
    return (p.group(1) if p else ""), (d.group(1) if d else "7")


def block(name, body):
    return f"<!--b4u-gated-{name}-->{body}<!--/b4u-gated-{name}-->\n"


def card_html(price, days):
    then = f", then {H.escape(price)}" if price else ""
    return (
        '<div id="b4u-gated-card" style="max-width:760px;margin:14px auto;min-height:60px"><div class="b4u-locked" role="group" '
        'aria-label="Today\'s lake data (locked)" style="border:1px dashed rgba(245,180,76,.55);border-radius:12px;'
        'padding:14px;background:#13202e;color:#eaf1f8"><b style="color:#f5e2b8">Today\'s lake data</b>'
        '<div style="font-size:14px">Water level, inflow and outflow, air temperature, bite score and the hourly forecast.</div>'
        '<a href="/paid/pass.html" style="display:inline-block;margin-top:8px;font-weight:600;color:#ffc56b">'
        f'Try free for {days} days{then}</a> <a href="/paid/pass.html" style="display:block;margin-top:8px;font-size:14px;'
        'color:#eaf1f8;text-decoration:underline">Already have a pass? Sign in</a></div></div>')


def apply_hook(html, kind, on, price="", days="7"):
    """Page HTML with the gate present exactly once (on) or absent (off). None = expected markers missing."""
    if "<!--b4u-gated-" in html:
        html = BLOCK_RE.sub("", html)
    if not on:
        return html
    mark = CARD_BEFORE[kind]
    if html.count(mark) != 1 or html.count("</head>") != 1 or "</body>" not in html:
        return None
    css = "".join(f"html:not(.b4u-data-ok) {s}{{display:none!important}}" for s in HIDE[kind])
    html = html.replace("</head>", block("css", f"<style>{css}</style>") + "</head>")
    html = html.replace(mark, block("card", card_html(price, days)) + mark)
    i = html.rfind("</body>")
    return html[:i] + block("js", '<script type="module" src="/paid/js/gated-data.js"></script>') + html[i:]


def pages(site):
    return [(site / "index.html", "home")] + [(p, "lake") for p in sorted((site / "lake" / "az").glob("*/index.html"))]


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--site-dir", required=True)
    ap.add_argument("--force-on", action="store_true")
    a = ap.parse_args(argv)
    site = pathlib.Path(a.site_dir)
    cfg = site / "paid" / "js" / "paid-config.js"
    text = cfg.read_text(encoding="utf-8") if cfg.exists() else ""
    on = a.force_on or flag_on(text)
    price, days = price_and_days(text)
    changed = 0
    for p, kind in pages(site):
        if not p.exists():
            continue
        old = p.read_text(encoding="utf-8")
        new = apply_hook(old, kind, on, price, days)
        if new is None:
            print(f"::warning::gated hook: {p.relative_to(site)} has no place for the card; left ungated", file=sys.stderr)
        elif new != old:
            p.write_text(new, encoding="utf-8")
            changed += 1
    print(f"gated hook: {'on' if on else 'off'}, {changed} page(s) changed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
