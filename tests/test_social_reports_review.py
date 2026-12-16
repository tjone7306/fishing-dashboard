"""Review fixes (y-web-agy-review, Dec 15 2026) for scripts/social_reports.py: lake matching against
same-named lakes in other states, rig names that contain a state, water-temperature wordings that do not
use the word "temperature", and the secret scrub on the per-lake failure log. Fixtures only, no network."""
import contextlib
import importlib.util
import io
import pathlib
import sys
import unittest
from datetime import datetime, timezone
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
_spec = importlib.util.spec_from_file_location("social_reports_review_sr", ROOT / "scripts" / "social_reports.py")
sr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sr)


def item(title, text=""):
    return SimpleNamespace(title=title, text=text, captions="")


class OtherStateLakes(unittest.TestCase):
    def test_sponsor_and_town_words_do_not_make_other_states_arizona(self):
        cases = [
            ("roosevelt", "Lake Roosevelt walleye limits", "Washington trip. Sponsors: Phoenix Boats"),
            ("roosevelt", "FDR Lake Roosevelt jigging", "Spokane. Gear from Mesa Tackle"),
            ("canyon", "Canyon Lake bass", "New Braunfels hill country. Phoenix bass boats"),
            ("pleasant", "Lake Pleasant smallies", "Adirondack trip, Mesa Tackle, Peoria"),
        ]
        for key, title, text in cases:
            with self.subTest(title=title):
                self.assertFalse(sr.lake_match(key, item(title, text)))

    def test_arizona_posts_still_match(self):
        cases = [
            ("canyon", "Canyon Lake crappie", "Canyon Lake out of Mesa"),
            ("canyon", "Canyon Lake AZ bass", "they are not at New Braunfels"),
            ("roosevelt", "Roosevelt Lake bass", "Tonto Basin ramp at first light"),
            ("saguaro", "Texas rig tips at Saguaro Lake", "dragging plastics on the points"),
            ("apache", "Carolina rigged at Apache Lake", "slow on the bottom"),
        ]
        for key, title, text in cases:
            with self.subTest(title=title):
                self.assertTrue(sr.lake_match(key, item(title, text)))

    def test_a_real_other_state_title_is_still_dropped(self):
        self.assertFalse(sr.lake_match("saguaro", item("Saguaro Lake trip report from Texas", "plastics")))


class WaterTemperatureWordings(unittest.TestCase):
    BANNED = ["water in the low 60s, jigs on points", "mid-50s water, drop shot", "bite in 60s water on jigs",
              "the water is 61 now so slow down", "water's 58 so slow down", "water is warming up, cranks on rocks",
              "cold front, water cooling, jig slow", "cold water, slow jigs", "62-degree water", "Water is 58F",
              "surface temps rising", "58°F on the flats"]
    OK = ["jig the 20 foot ledges at dawn", "drop shot on points in the morning",
          "Topwater early on the flats near the coves", "slow roll a spinnerbait along the riprap"]

    def test_banned(self):
        for t in self.BANNED:
            with self.subTest(t=t):
                self.assertTrue(sr.BANNED_RE.search(t))

    def test_ok(self):
        for t in self.OK:
            with self.subTest(t=t):
                self.assertIsNone(sr.BANNED_RE.search(t))


class FailureLogScrub(unittest.TestCase):
    def test_lake_failure_log_scrubs_secrets(self):
        class Boom:
            def search(self, key, since, now):
                raise RuntimeError("upstream said key=FAKE-SECRET-123 is bad")

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            doc, ok = sr.build_report([Boom()], None, datetime(2026, 12, 15, tzinfo=timezone.utc),
                                      secrets=("FAKE-SECRET-123",))
        self.assertIsNone(doc)
        self.assertEqual(ok, 0)
        self.assertNotIn("FAKE-SECRET-123", buf.getvalue())
        self.assertIn("failed", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
