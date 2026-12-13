"""Round 5 (brief5): bite-statewide covers 15 lakes (the 7 in lakes.json + 8 statewide lakes from
weather.json), each with its own sun / moon times computed from its lat / lon in Arizona time.

No network: sun / moon come from scripts/sunmoon.py (port of the app's SunMoon.swift), checked here
against the USNO values the app's BiteScoreParityTests record.
"""
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "tests"))
import bite_statewide as bsw  # noqa: E402
import refresh  # noqa: E402
import sunmoon  # noqa: E402
from test_bite_statewide import wx_block  # noqa: E402

MST = bsw.MST
# lat / lon as in weather.json and the app (LakeGlance build 43: lakes.json + StatewideLakes.swift)
COORDS = {
    "pleasant": (33.877, -112.2733), "roosevelt": (33.67, -111.15), "apache": (33.58, -111.2333),
    "canyon": (33.54, -111.46), "saguaro": (33.568, -111.545), "bartlett": (33.8167, -111.6333),
    "alamo": (34.234, -113.578), "horseshoe": (33.99788479, -111.72353901), "mead": (36.13164568, -114.4425973),
    "powell": (36.99261838, -111.47845079), "mohave": (35.42989177, -114.64757333),
    "lyman": (34.37448424, -109.3848182), "sancarlos": (33.1753361, -110.5280194),
    "havasu": (34.450302, -114.370267), "cragin": (34.55226568, -111.18849707),
}
STATEWIDE = ["horseshoe", "mead", "powell", "mohave", "lyman", "sancarlos", "havasu", "cragin"]
BASE = "f14f909"  # round 4 head: lakes.json and index.html must be unchanged since


def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


class SunMoonMatchesUSNO(unittest.TestCase):
    """The app's recorded USNO values (LakeGlanceTests/BiteScoreParityTests.swift)."""

    def test_phoenix_2026_12_04(self):
        d = sunmoon.day("2026-12-04", 33.45, -112.07)
        self.assertEqual([d[k] for k in ("sunrise", "sunset", "upper", "moonrise", "moonset")],
                         ["07:17", "17:20", "08:54", "03:17", "14:25"])
        self.assertEqual((d["phase"], d["illum"]), ("Waning Crescent", 16))

    def test_elsewhere(self):
        m = sunmoon.day("2026-12-05", 36.13, -114.44)  # Lake Mead
        self.assertEqual([m[k] for k in ("sunrise", "sunset", "moonrise", "moonset", "upper")],
                         ["07:34", "17:23", "04:32", "15:00", "09:49"])
        p = sunmoon.day("2026-12-23", 33.877, -112.2733)
        self.assertEqual([p[k] for k in ("sunrise", "sunset", "moonrise", "moonset")], ["07:31", "17:25", "17:05", "07:20"])
        self.assertIsNone(p["upper"])
        self.assertEqual(p["phase"], "Full Moon")
        q = sunmoon.day("2026-12-16", 33.877, -112.2733)
        self.assertIsNone(q["moonset"])
        self.assertEqual((q["upper"], q["phase"], q["illum"]), ("18:16", "Waxing Crescent", 46))
        self.assertEqual(sunmoon.day("2026-12-30", 33.45, -112.07)["phase"], "Third Quarter")

    def test_todays_feed_usno_row(self):
        ft = load(os.path.join(ROOT, "lakes.json"))["fishing_today"]
        ref = bsw.astro_from_fishing_today(ft)
        chk = bsw.astro_check(ref, dt.date.fromisoformat(next(iter(ref))))
        self.assertEqual(chk["days"], 1)
        self.assertLessEqual(chk["max_diff_min"], 1)
        self.assertEqual(chk["missing"], [])


class FifteenLakes(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 13, 6, 10, tzinfo=MST)

    def setUp(self):
        self.saved = (refresh.WEATHER_DOC, refresh.NOW, refresh.ROOT)
        self.tmp = tempfile.TemporaryDirectory()
        (Path(self.tmp.name) / "lake" / "az").mkdir(parents=True)

    def tearDown(self):
        refresh.WEATHER_DOC, refresh.NOW, refresh.ROOT = self.saved
        self.tmp.cleanup()

    def _write(self, blocks):
        doc = load(os.path.join(ROOT, "lakes.json"))
        refresh.WEATHER_DOC = {"lakes": blocks}
        refresh.NOW = self.NOW
        refresh.ROOT = Path(self.tmp.name)
        by_day = [dict(date=(self.NOW.date() + dt.timedelta(days=k)).isoformat(),
                       **{("moon_upper" if a == "upper" else a): v
                          for a, v in sunmoon.day((self.NOW.date() + dt.timedelta(days=k)).isoformat(),
                                                  33.45, -112.07).items() if a != "date"})
                  for k in range(7)]
        refresh.write_bite_statewide(doc, {"by_day": by_day})
        out = Path(self.tmp.name) / bsw.OUT_REL
        self.assertTrue(out.exists())
        s = load(out)
        bsw.validate(s)
        return s

    def test_all_lakes_names_and_order(self):
        lakes = bsw.all_lakes(load(os.path.join(ROOT, "lakes.json")))
        self.assertEqual(len(lakes), 15)
        self.assertEqual([k for k, _, _ in lakes][7:], STATEWIDE)
        names = {k: n for k, n, _ in lakes}
        self.assertEqual([names[k] for k in STATEWIDE],
                         ["Horseshoe Lake", "Lake Mead", "Lake Powell", "Lake Mohave", "Lyman Lake", "San Carlos",
                          "Lake Havasu", "C.C. Cragin"])
        self.assertEqual({g for _, _, g in lakes[:7]}, {"phoenix"})
        self.assertEqual({g for _, _, g in lakes[7:]}, {"statewide"})

    def test_writer_outputs_15_lakes_x_7_days_with_hours_best_windows_and_own_sun_moon(self):
        keys = [k for k, _, _ in bsw.all_lakes(load(os.path.join(ROOT, "lakes.json")))]
        s = self._write([wx_block(k, self.NOW, wind=4 + i, sky=5 * i, lat=COORDS[k][0], lon=COORDS[k][1])
                         for i, k in enumerate(keys)])
        self.assertEqual(s["lake_count"], 15)
        self.assertEqual(len(s["lakes"]), 15)
        self.assertEqual(len(s["ranking_today"]), 15)
        self.assertLessEqual(s["astro_check"]["max_diff_min"], 1)
        for lake in s["lakes"]:
            k = lake["key"]
            self.assertTrue(lake["ok"], k)
            self.assertIsNone(lake["unavailable"], k)
            self.assertEqual((lake["lat"], lake["lon"]), COORDS[k])
            self.assertEqual(len(lake["days"]), 7, k)
            for d in lake["days"]:
                self.assertTrue(0 <= d["score"] <= 100)
                self.assertTrue(d["hours"], (k, d["date"]))
                self.assertEqual(len(d["best_hours"]), 2, (k, d["date"]))
                own = sunmoon.day(d["date"], *COORDS[k])
                a = d["astro"]
                for key in ("sunrise", "sunset", "moonrise", "moonset"):
                    self.assertEqual(a[key], own[key], (k, d["date"], key))
                # moon data for every day: a transit (own, or the previous day's + 50 min) and rise or set
                self.assertTrue(a["moon_upper"] and a["moon_lower"], (k, d["date"]))
                self.assertTrue(a["moonrise"] or a["moonset"], (k, d["date"]))
                if own["upper"]:
                    self.assertEqual(a["moon_upper"], own["upper"])
        by = {l["key"]: l for l in s["lakes"]}
        # far lakes really get different times: Powell / Lyman vs Phoenix-area Pleasant
        t = lambda k, f: bsw.tmin(by[k]["days"][0]["astro"][f])  # noqa: E731
        self.assertGreaterEqual(t("pleasant", "sunset") - t("powell", "sunset"), 8)
        self.assertGreaterEqual(t("mead", "sunrise") - t("lyman", "sunrise"), 20)
        self.assertGreaterEqual(abs(t("mohave", "moon_upper") - t("lyman", "moon_upper")), 15)

    def test_gaps_are_honest(self):
        keys = [k for k, _, _ in bsw.all_lakes(load(os.path.join(ROOT, "lakes.json")))]
        blocks = []
        for k in keys:
            b = wx_block(k, self.NOW, lat=COORDS[k][0], lon=COORDS[k][1])
            if k == "cragin":
                del b["lat"], b["lon"]
            elif k == "powell":
                b["hourly"] = []
            elif k == "lyman":
                b["updated_at"] = (self.NOW - dt.timedelta(hours=72)).isoformat()
                b["stale"] = True
            if k != "havasu":
                blocks.append(b)
        s = self._write(blocks)
        by = {l["key"]: l for l in s["lakes"]}
        self.assertEqual(by["cragin"]["unavailable"],
                         "Score unavailable: no coordinates for this lake (sun and moon times need them)")
        self.assertEqual(by["powell"]["unavailable"], "Score unavailable: no hourly forecast for this lake")
        self.assertTrue(by["lyman"]["unavailable"].startswith("Score unavailable: weather is stale (last updated 72"))
        self.assertEqual(by["havasu"]["unavailable"], "Score unavailable: no weather data for this lake")
        for k in ("cragin", "powell", "lyman", "havasu"):
            self.assertEqual((by[k]["ok"], by[k]["days"]), (False, []), k)  # no score, no Phoenix fallback
        self.assertEqual(len(s["ranking_today"]), 11)
        self.assertNotIn("cragin", {r["key"] for r in s["ranking_today"]})

    def test_committed_sample_is_15_lakes_x_7_days(self):
        s = load(os.path.join(ROOT, bsw.OUT_REL))
        bsw.validate(s)
        self.assertEqual([l["key"] for l in s["lakes"]][7:], STATEWIDE)
        self.assertEqual(len(s["ranking_today"]), 15)
        for lake in s["lakes"]:
            self.assertEqual(len(lake["days"]), 7, lake["key"])
            for d in lake["days"]:
                self.assertTrue(d["hours"] and len(d["best_hours"]) == 2 and d["astro"]["sunrise"], lake["key"])


class FreeSiteUnchanged(unittest.TestCase):
    def test_lakes_json_still_the_seven_lakes_for_app_build_43(self):
        keys = [lk["key"] for lk in load(os.path.join(ROOT, "lakes.json"))["lakes"]]
        self.assertEqual(sorted(keys), sorted(refresh.LAKES7))
        self.assertFalse(set(keys) & set(STATEWIDE))

    def test_lakes_json_and_free_page_byte_identical_to_round4(self):
        try:
            subprocess.run(["git", "cat-file", "-e", BASE], cwd=ROOT, check=True, capture_output=True)
        except (subprocess.CalledProcessError, FileNotFoundError):
            self.skipTest(f"{BASE} not in this clone")
        for f in ("lakes.json", "index.html", "copperstate-sale.json", "lake/az/index.html"):
            old = subprocess.run(["git", "show", f"{BASE}:{f}"], cwd=ROOT, check=True, capture_output=True).stdout
            self.assertEqual(Path(ROOT, f).read_bytes(), old, f)

    def test_free_page_has_no_statewide_lake_cards(self):
        html = Path(ROOT, "index.html").read_text(encoding="utf-8")
        for k in STATEWIDE:
            self.assertNotIn(f'data-lake="{k}"', html)


if __name__ == "__main__":
    unittest.main()
