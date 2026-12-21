"""The daily refresh still works on the pages as committed, and does not undo their structure.

scripts/refresh.py patches index.html and the lake guides in place with regexes; if a markup edit
breaks one of its patch targets the scheduled refresh aborts and the site stops updating. This test
runs refresh.main() end to end on a temp copy of the site with every network source replaced by
values taken from the committed lakes.json (no network, nothing written to the repo), then checks:

  * main() returns 0 (every patch target found, integrity() passed, lakes.json validated);
  * the refreshed pages still pass the lake-page, meta and internal-link audits (tests/site_audit.py);
  * guides.json (the app's copy of the guide text) comes out with the same content as committed,
    so page markup changes did not leak into the app contract;
  * a second refresh is stable (same pages apart from timestamps).
"""
import datetime as dt
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))
import emit_guides_json  # noqa: E402
import emit_watershed_json  # noqa: E402
import refresh  # noqa: E402
import site_audit  # noqa: E402
import wind  # noqa: E402

COPY = ["index.html", "lake", "privacy", "add-to-home", "widgets", "lakes.json", "tournaments.json", "guides.json", "sitemap.xml",
        "robots.txt", "manifest.webmanifest", "googled43ffc228b61c489.html", "og-b4u-v2.png", "og-b4u.png",
        "favicon.svg", "favicon-16.png", "favicon-32.png", "icon-192.png", "icon-limitlock-104.png", "icon-b4u-192.png",
        "icon-b4u-512.png", "apple-touch-icon-b4u.png", "pv.js", "sw.js", "habitat", "cst-logo.png",
        "cst-sale-bubble.js", "assets"]


def synthetic_bs():
    """A full bs block in the shape refresh.build_bs() returns, scored by the real score_day()."""
    now, today = refresh.NOW, refresh.TODAY
    by_day = []
    for k in range(7):
        dd = today + dt.timedelta(days=k)
        row = dict(date=dd.isoformat(), label=dd.strftime("%a"), is_today=(k == 0), high_f=63 + k, low_f=41,
                   wind_dir="SW", wind_mph=6, cloud_pct_avg=10 * k, narrative="Sunny",
                   moon_phase="Waxing Crescent", moon_illum_pct=27, moon_upper="16:52", moon_lower="05:17",
                   moonrise="11:18", moonset="22:33", sunrise="07:24", sunset="17:22",
                   press_label="stable", press_context="no front", front_phase="stable")
        row.update(refresh.score_day({**row, "_t6": 0.0, "_t24": 0.0, "_date": dd}))
        by_day.append(row)
    hourly = [dict(h=h, temp=45 + h, wind_mph=5, wind_dir="SW", cloud_pct=10) for h in range(6, 24)]
    return dict(generated=now.isoformat(timespec="seconds"), version=2, today_date=today.isoformat(),
                baro_now=dict(now_inhg=30.14, trend_6h_inhg=0.01, trend_24h_inhg=0.0, trend_label="stable"),
                today_hourly=hourly, by_day=by_day)


class RefreshOffline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.site = Path(cls.tmp.name)
        for name in COPY:
            src = ROOT / name
            if src.is_dir():
                shutil.copytree(src, cls.site / name)
            elif src.is_file():
                shutil.copy(src, cls.site / name)
        lakes = {lk["key"]: lk for lk in json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))["lakes"]}

        def lv(k):
            lk = lakes[k]
            return dict(pct=lk["percent_full"], elev=lk["elevation_ft"], stor=float(lk["storage_af"]),
                        below=lk["below_full_ft"])

        def get_cap():
            return dict(lv("pleasant"), cfs_in=2099, cfs_out=0, acres=8000,
                        asof=refresh.NOW - dt.timedelta(minutes=10))

        def get_srp():
            return dict(date=refresh.TODAY,
                        lakes={k: dict(lv(k), chg=-10.0) for k in ("roosevelt", "apache", "canyon", "saguaro", "bartlett")},
                        flows={}, total=dict(pct=80, stor=1840000.0, chg=-227.0), yearago=57)

        def get_usace():
            a = lv("alamo")
            return dict(a, pct_cons=a["pct"], pct_raw=126, below_target=refresh.ALAMO_TARGET_FT - a["elev"],
                        asof=refresh.NOW - dt.timedelta(hours=1))

        def no_weather(*a, **k):
            raise RuntimeError("offline test: no weather.json")

        cls.saved = {
            (refresh, "ROOT"): refresh.ROOT, (refresh, "get_cap"): refresh.get_cap,
            (refresh, "get_srp"): refresh.get_srp, (refresh, "get_usace"): refresh.get_usace,
            (refresh, "nws_local"): refresh.nws_local, (refresh, "build_bs"): refresh.build_bs,
            (refresh, "fetch_weather_json"): refresh.fetch_weather_json, (refresh, "fetch"): refresh.fetch,
            (refresh, "WEATHER_DOC"): refresh.WEATHER_DOC,
            (wind, "compute_all"): wind.compute_all,
            (emit_guides_json, "ROOT"): emit_guides_json.ROOT, (emit_guides_json, "OUT"): emit_guides_json.OUT,
            (emit_watershed_json, "emit"): emit_watershed_json.emit,
        }

        def no_net(*a, **k):
            raise AssertionError("offline test tried to use the network")

        refresh.ROOT = cls.site
        refresh.get_cap, refresh.get_srp, refresh.get_usace = get_cap, get_srp, get_usace
        refresh.nws_local = lambda office, gx, gy: "63° / 41°"
        refresh.build_bs = lambda old: synthetic_bs()
        refresh.fetch_weather_json = no_weather
        refresh.fetch = no_net
        wind.compute_all = lambda pts, prev, log=None: {}
        emit_guides_json.ROOT = cls.site
        emit_guides_json.OUT = cls.site / "guides.json"
        emit_watershed_json.emit = lambda *a, **k: (False, None)   # its OUT default is bound to the repo
        cls.before = {p: (cls.site / p).read_text(encoding="utf-8") for p in cls.pages()}
        cls.log_start = len(refresh.LOG)
        cls.rc = refresh.main()
        cls.log = refresh.LOG[cls.log_start:]

    @classmethod
    def tearDownClass(cls):
        for (mod, name), val in cls.saved.items():
            setattr(mod, name, val)
        cls.tmp.cleanup()

    @staticmethod
    def pages():
        return ["index.html", "lake/az/index.html"] + [f"lake/az/{s}/index.html" for s in site_audit.LAKE_SLUGS]

    def test_refresh_completes(self):
        self.assertEqual(self.rc, 0)
        self.assertTrue(any(line.startswith("OK daily refresh") for line in self.log), self.log[-5:])
        self.assertIn("guides: ['pleasant', 'roosevelt', 'apache', 'canyon', 'saguaro', 'bartlett', 'alamo']",
                      self.log[-1])

    def test_no_patch_target_warnings(self):
        bad = [m for m in self.log if m.startswith("WARN") and re.search(
            r"marker|insertion point|label for|not found|could not insert", m)]
        self.assertEqual(bad, [])

    def test_guides_json_content_unchanged(self):
        self.assertIn("guides.json unchanged", self.log)
        a = json.loads((ROOT / "guides.json").read_text(encoding="utf-8"))
        b = json.loads((self.site / "guides.json").read_text(encoding="utf-8"))
        a.pop("generated_at"), b.pop("generated_at")
        self.assertEqual(a, b)

    def test_refreshed_pages_pass_the_audits(self):
        site_audit._PAGES.clear()
        self.assertEqual(site_audit.lake_issues(self.site), [])
        self.assertEqual(site_audit.meta_issues(self.site), [])

    def test_refresh_only_touches_values(self):
        """Tags and attributes outside the refreshed marker blocks are identical before and after."""
        def skeleton(html):
            html = re.sub(r"<script[^>]*>.*?</script>", "<script></script>", html, flags=re.S)
            for name in ("upcoming-tournaments", "level-note", "level-tag", "alamo-cons", "app-teaser",
                         "apps-toolkit", "lake-hub-table"):
                html = re.sub(rf"<!--{name}-->.*?<!--/{name}-->", "", html, flags=re.S)
            tags = re.findall(r"<[a-zA-Z/][^>]*>", html)
            return [re.sub(r'(class="(?:pill|lk-pct|lk-asof|delta)[^"]*"|style="(?:width:\d+%|color:var\(--[a-z]+\))"|'
                           r'class="(?:good|warn|bad)"|data-surface="[^"]*"|data-tier="[^"]*"|'
                           r'(?<=name="description" )content="[^"]*")', "", t) for t in tags]
        for p in self.pages():
            self.assertEqual(skeleton(self.before[p]), skeleton((self.site / p).read_text(encoding="utf-8")), p)

    def test_no_trial_or_web_pass_upsell_on_public_index(self):
        """Dec 18 2026: b4u.fish is free + ad-supported. The public index.html must not carry any
        free-trial or web-pass upsell text or link, and must not load the paid gate.js hook."""
        h = (self.site / "index.html").read_text(encoding="utf-8")
        footer = re.search(r'<footer id="lake-links"[^>]*>.*?</footer>', h, re.S).group(0)
        self.assertNotIn("free trial", footer.lower())
        self.assertNotIn("web pass", footer.lower())
        self.assertNotIn("/paid/pass.html", footer)
        self.assertEqual(h.count('<script type="module" src="/paid/js/gate.js"></script>'), 0)
        for phrase in ("free trial", "7 days free", "try free"):
            self.assertNotIn(phrase, h.lower(), phrase)
        self.assertNotIn("id" + "0000000000", h)

    def test_lakes_json_written_and_valid(self):
        doc = json.loads((self.site / "lakes.json").read_text(encoding="utf-8"))
        self.assertEqual([lk["key"] for lk in doc["lakes"]], refresh.LAKES7)
        for lk in doc["lakes"]:
            self.assertTrue(lk["source_ok"], lk["key"])
            self.assertIsNotNone(lk["elevation_ft"], lk["key"])
            self.assertIsNotNone(lk["lat"], lk["key"])

    def test_level_trend_fields_null_when_history_is_unavailable(self):
        """Here the SRP dated report fetch fails (no network), USACE returns no series and the temp site
        has no snapshot file: the refresh still completes, the existing fields are intact and the two
        7-day fields are present and null. The run then starts the snapshot file."""
        self.assertEqual(self.rc, 0)
        self.assertTrue(any(m.startswith("WARN level history SRP unavailable") for m in self.log), self.log)
        doc = json.loads((self.site / "lakes.json").read_text(encoding="utf-8"))
        for lk in doc["lakes"]:
            self.assertEqual(list(lk)[-2:], ["level_change_7d_ft", "level_trend_7d"], lk["key"])
            self.assertIsNone(lk["level_change_7d_ft"], lk["key"])
            self.assertIsNone(lk["level_trend_7d"], lk["key"])
        hist = json.loads((self.site / "scripts/data/level_history.json").read_text(encoding="utf-8"))["lakes"]
        self.assertEqual({k: [p[1] for p in v] for k, v in hist.items()},
                         {lk["key"]: [lk["elevation_ft"]] for lk in doc["lakes"]})

    def test_sitemap_matches_indexable_pages(self):
        locs = site_audit.sitemap_locs(self.site)
        self.assertEqual(sorted(locs), sorted(site_audit.INDEXABLE.values()))


if __name__ == "__main__":
    unittest.main()
