#!/usr/bin/env python3
"""Write premium.json (read ONLY by the b4u.fish site) from premium.config.json.

Same pattern as scripts/sync_copperstate_sale.py: a small stdlib script that writes a JSON file the
site reads, run in the repo (commit the result) and again by scripts/build_site.sh on the
published _site copy.

SITE ONLY. The B4UFish iOS app must never fetch premium.json: a remote file holding an outside
purchase link invites App Review rejection (3.1.1/3.1.3 anti-steering, 2.3.1 hidden features).
Web-pass promos therefore live only here, never in #cst-sale-bar or copperstate-sale.json.
Exception to Tim's Dec 12 "every site promo also shows in the app" rule: web-pass promos are
excluded from that rule (needs Tim's sign-off; see docs/PAID-TIER.md).

Usage:
  python3 scripts/build_premium_json.py                 # write ./premium.json
  python3 scripts/build_premium_json.py --site-dir _site
  python3 scripts/build_premium_json.py --check         # exit 1 if premium.json is stale, or if
                                                        # web-pass wording leaked into the app's
                                                        # copperstate-sale.json / #cst-sale-bar
"""
import argparse
import datetime as dt
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PHOENIX = dt.timezone(dt.timedelta(hours=-7))
PUBLIC_KEYS = ["product_name", "price_text", "price_cents", "currency", "interval", "trial_days",
               "paid_features", "portal_login_url", "support_email"]
LEAK = re.compile(r"stripe|web[ -]?pass|\bpass\b|/trial|/pass|/paid/", re.I)


def build(cfg, now=None):
    now = now or dt.datetime.now(PHOENIX)
    out = {k: cfg[k] for k in PUBLIC_KEYS if k in cfg}
    out["schema"] = 1
    out["site_only"] = True
    promo = cfg.get("promo") or {}
    active = bool(promo.get("active")) and bool(promo.get("text"))
    end = promo.get("end") or ""
    if active and end:
        try:
            e = dt.datetime.fromisoformat(end) if "T" in end else dt.datetime.fromisoformat(end + "T23:59:59")
            if e.tzinfo is None:
                e = e.replace(tzinfo=PHOENIX)
            active = e > now
        except ValueError:
            active = False
    # the promotion code id stays server-side (the Worker applies it); the site only shows text
    out["promo"] = {"active": active, "text": promo.get("text", "") if active else "", "end": end if active else ""}
    for k, v in out.items():
        if isinstance(v, str) and re.search(r"sk_(test|live)_|rk_(test|live)_|whsec_", v):
            raise SystemExit(f"refusing: secret-looking value in {k}")
    return out


def dump(obj):
    return json.dumps(obj, indent=1, sort_keys=True) + "\n"


def leak_problems(root):
    probs = []
    p = os.path.join(root, "copperstate-sale.json")
    if os.path.exists(p):
        s = open(p).read()
        if LEAK.search(s):
            probs.append("copperstate-sale.json mentions stripe / pass / trial: the app must never show web-pass promos")
    p = os.path.join(root, "index.html")
    if os.path.exists(p):
        m = re.search(r"<a\b[^>]*\bid=[\"']cst-sale-bar[\"'][^>]*>.*?</a>", open(p).read(), re.S | re.I)
        if m and LEAK.search(m.group(0)):
            probs.append("#cst-sale-bar mentions the web pass: keep web-pass promos out of the app-synced bar")
    return probs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default=os.path.join(ROOT, "premium.config.json"))
    ap.add_argument("--site-dir")
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    cfg = json.load(open(a.config))
    out_dir = a.site_dir or ROOT
    target = os.path.join(out_dir, "premium.json")
    want = dump(build(cfg))
    if a.check:
        probs = leak_problems(ROOT)
        have = open(target).read() if os.path.exists(target) else ""
        if have != want:
            probs.append("premium.json is out of date: run python3 scripts/build_premium_json.py")
        for p in probs:
            print("FAIL:", p)
        print("OK" if not probs else f"{len(probs)} problem(s)")
        return 1 if probs else 0
    with open(target, "w") as f:
        f.write(want)
    print("wrote", os.path.relpath(target, ROOT))
    return 0


if __name__ == "__main__":
    sys.exit(main())
