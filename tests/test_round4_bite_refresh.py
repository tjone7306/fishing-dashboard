"""Round 4 (brief4 item 5c): the paid bite page's data really comes from refresh.py.

Drives refresh.write_bite_statewide() (the hook main() calls after lakes.json) with a synthetic
weather.json for all 7 lakes and 7 days of USNO rows, into a temp folder, and checks that every lake
gets a score and hour-by-hour rows plus best windows for every day. No network.
"""
import datetime as dt
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "tests"))
import bite_statewide as bsw  # noqa: E402
import refresh  # noqa: E402
from test_bite_statewide import wx_block  # noqa: E402

MST = bsw.MST


class RefreshWritesBiteStatewide(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 13, 6, 10, tzinfo=MST)

    def setUp(self):
        self.saved = (refresh.WEATHER_DOC, refresh.NOW, refresh.ROOT)
        self.tmp = tempfile.TemporaryDirectory()
        (Path(self.tmp.name) / "lake" / "az").mkdir(parents=True)

    def tearDown(self):
        refresh.WEATHER_DOC, refresh.NOW, refresh.ROOT = self.saved
        self.tmp.cleanup()

    def test_all_seven_lakes_get_scores_and_hourly_best_times_for_seven_days(self):
        with open(os.path.join(ROOT, "lakes.json"), encoding="utf-8") as f:
            doc = json.load(f)
        keys = [lk["key"] for lk in doc["lakes"]]
        self.assertEqual(sorted(keys), sorted(refresh.LAKES7))
        refresh.WEATHER_DOC = {"lakes": [wx_block(k, self.NOW, wind=4 + 2 * i, sky=10 * i)
                                         for i, k in enumerate(keys)]}
        refresh.NOW = self.NOW
        refresh.ROOT = Path(self.tmp.name)
        by_day = [dict(date=(self.NOW.date() + dt.timedelta(days=k)).isoformat(), sunrise="07:24", sunset="17:21",
                       moon_upper="16:10", moon_lower="04:35", moonrise="10:50", moonset="21:36",
                       moon_phase="Waxing Crescent") for k in range(7)]
        refresh.write_bite_statewide(doc, {"by_day": by_day})
        out = Path(self.tmp.name) / bsw.OUT_REL
        self.assertTrue(out.exists(), "refresh.write_bite_statewide wrote nothing")
        s = json.loads(out.read_text(encoding="utf-8"))
        bsw.validate(s)
        # round 5: the writer now lists 15 lakes; this synthetic weather.json only has the 7, so the 8
        # statewide lakes must say why they have no score (test_round5_statewide covers all 15)
        self.assertEqual(s["lake_count"], 15)
        self.assertEqual(len(s["ranking_today"]), 7)
        for lake in s["lakes"][7:]:
            self.assertEqual((lake["ok"], lake["unavailable"]), (False, "Score unavailable: no weather data for this lake"))
        for lake in s["lakes"][:7]:
            self.assertTrue(lake["ok"], lake["key"])
            self.assertEqual(len(lake["days"]), 7, lake["key"])
            for d in lake["days"]:
                self.assertTrue(0 <= d["score"] <= 100)
                self.assertTrue(d["hours"], (lake["key"], d["date"]))
                self.assertEqual(len(d["best_hours"]), 2, (lake["key"], d["date"]))
        # different winds give different scores across lakes (not one Phoenix number copied 7 times)
        self.assertGreater(len({r["score"] for r in s["ranking_today"]}), 1)

    def test_main_calls_the_writer_after_lakes_json(self):
        src = Path(refresh.__file__).read_text(encoding="utf-8")
        body = src[src.index("def main():"):]
        self.assertIn("write_bite_statewide(doc, bs)", body)

    def test_committed_sample_has_all_seven_lakes_with_hours(self):
        with open(os.path.join(ROOT, bsw.OUT_REL), encoding="utf-8") as f:
            s = json.load(f)
        bsw.validate(s)
        self.assertEqual(len(s["lakes"]), 15)  # round 5
        for lake in s["lakes"]:
            self.assertTrue(lake["days"] and lake["days"][0]["hours"] and lake["days"][0]["best_hours"], lake["key"])


if __name__ == "__main__":
    unittest.main()
