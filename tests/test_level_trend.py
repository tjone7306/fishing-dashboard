"""lakes.json level_change_7d_ft / level_trend_7d (scripts/level_trend.py, wired in scripts/refresh.py).

No network: source fetchers are replaced. Covers the trend thresholds (incl. exactly +/-0.05), rounding,
the 1.5-day window, missing history -> null, a failed history fetch -> null without breaking anything,
units (feet; metres converted; unknown unit ignored), the rolling snapshot file, and the validator.
"""
import datetime as dt
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, str(ROOT / "scripts"))
import emit_lakes_json as emitter  # noqa: E402
import level_trend as lt  # noqa: E402
import refresh  # noqa: E402

MST = lt.MST


def srp_html(day, elevs):
    """A minimal SRP daily report page in the shape refresh.parse_srp() reads."""
    names = {"roosevelt": "Roosevelt Lake (Roosevelt Dam)", "apache": "Apache Lake (Horse Mesa Dam)",
             "canyon": "Canyon Lake (Mormon Flat Dam)", "saguaro": "Saguaro Lake (Stewart Mountain Dam)",
             "bartlett": "Bartlett Lake (Bartlett Dam)"}
    names = dict(names, horseshoe="Horseshoe Lake (Horseshoe Dam)")
    rows = "".join(f"<tr><td>{names[k]}</td><td>80</td><td>{e:,.2f}</td><td>100,000</td><td>5.00</td>"
                   f"<td>1,000</td><td>10</td><td>0.00</td></tr>" for k, e in dict(elevs, horseshoe=2016.75).items())
    return (f"<script>var reportDate = '{day:%m %d, %Y}';</script>"
            f"<table><tr><th></th><th>% Full</th><th>Elevation (ft)</th></tr>{rows}</table>"
            "<table><tr><td>Salt River at Roosevelt</td><td>100</td></tr></table>")


class TrendLabel(unittest.TestCase):
    def test_thresholds(self):
        cases = [(0.05, "rising"), (0.06, "rising"), (3.2, "rising"), (-0.05, "falling"), (-0.06, "falling"),
                 (-7, "falling"), (0.04, "steady"), (-0.04, "steady"), (0.0, "steady"), (0, "steady")]
        for change, want in cases:
            self.assertEqual(lt.trend_label(change), want, change)

    def test_null_and_junk(self):
        for v in (None, "0.4", True, float("nan"), float("inf")):
            self.assertIsNone(lt.trend_label(v), v)

    def test_exactly_at_threshold_after_subtraction(self):
        # 1678.58 - 1678.53 is 0.04999... in binary floating point; the published value is 0.05 -> rising.
        ch, _ = lt.change_7d(1678.58, "2026-12-18", [("2026-12-11", 1678.53)])
        self.assertEqual((ch, lt.trend_label(ch)), (0.05, "rising"))
        ch, _ = lt.change_7d(1678.53, "2026-12-18", [("2026-12-11", 1678.58)])
        self.assertEqual((ch, lt.trend_label(ch)), (-0.05, "falling"))
        ch, _ = lt.change_7d(1678.57, "2026-12-18", [("2026-12-11", 1678.53)])
        self.assertEqual((ch, lt.trend_label(ch)), (0.04, "steady"))


class Change7d(unittest.TestCase):
    def test_signed_and_rounded_to_2_decimals(self):
        self.assertEqual(lt.change_7d(2133.43, "2026-12-18", [("2026-12-11", 2132.62)])[0], 0.81)
        self.assertEqual(lt.change_7d(1604.41, "2026-12-18", [("2026-12-11", 1607.02)])[0], -2.61)
        self.assertEqual(lt.change_7d(1134.074, "2026-12-18", [("2026-12-11", 1134.0401)])[0], 0.03)
        ch = lt.change_7d(1500.0, "2026-12-18", [("2026-12-11", 1500.004)])[0]
        self.assertEqual(ch, 0.0)
        self.assertEqual(str(ch), "0.0")  # never "-0.0"

    def test_missing_history_is_null(self):
        for pts in (None, [], [("2026-12-11", None)], [(None, 1500.0)], [("garbage", 1500.0)], [("2026-12-11",)]):
            self.assertEqual(lt.change_7d(1500.0, "2026-12-18", pts), (None, None), pts)

    def test_missing_current_is_null(self):
        pts = [("2026-12-11", 1500.0)]
        self.assertEqual(lt.change_7d(None, "2026-12-18", pts), (None, None))
        self.assertEqual(lt.change_7d(1500.0, None, pts), (None, None))
        self.assertEqual(lt.change_7d(1500.0, "not a date", pts), (None, None))

    def test_window_is_one_and_a_half_days(self):
        cur = "2026-12-18T08:00:00-07:00"   # target 2026-12-11T08:00
        inside = [("2026-12-12T20:00:00-07:00", 1499.0)]    # exactly +1.5 days
        outside = [("2026-12-12T20:01:00-07:00", 1499.0)]
        early_out = [("2026-12-09T19:59:00-07:00", 1499.0)]
        self.assertEqual(lt.change_7d(1500.0, cur, inside)[0], 1.0)
        self.assertEqual(lt.change_7d(1500.0, cur, outside), (None, None))
        self.assertEqual(lt.change_7d(1500.0, cur, early_out), (None, None))
        # the newest readings (yesterday, today) are never used as "7 days ago"
        self.assertEqual(lt.change_7d(1500.0, cur, [("2026-12-17T08:00:00-07:00", 1499.0), (cur, 1500.0)]),
                         (None, None))

    def test_nearest_reading_to_the_target_wins(self):
        pts = [("2026-12-10T08:00:00-07:00", 1490.0), ("2026-12-11T09:00:00-07:00", 1499.5),
               ("2026-12-12T08:00:00-07:00", 1495.0)]
        ch, past = lt.change_7d(1500.0, "2026-12-18T08:00:00-07:00", pts)
        self.assertEqual((ch, past), (0.5, "2026-12-11T09:00:00-07:00"))

    def test_utc_and_local_times_compare_correctly(self):
        pts = [(dt.datetime(2026, 12, 11, 15, 0, tzinfo=dt.timezone.utc), 1134.04)]  # = 08:00 Phoenix
        ch, past = lt.change_7d(1134.07, "2026-12-18T08:00:00-07:00", pts)
        self.assertEqual((ch, past), (0.03, "2026-12-11T08:00:00-07:00"))

    def test_absurd_change_is_null(self):
        # 1134 ft vs a value in metres: mixed units must not publish a 780 ft "change"
        self.assertEqual(lt.change_7d(1134.07, "2026-12-18", [("2026-12-11", 345.6)]), (None, None))


class Units(unittest.TestCase):
    DOC = {"unit": "ft", "values": [["2026-12-11T15:00:00Z", 1134.04, "x"], ["2026-12-11T16:00:00Z", None, "x"],
                                    ["bad", 1.0, "x"], ["2026-12-18T15:00:00Z", 1134.07, "x"]]}

    def test_usace_feet(self):
        pts = lt.usace_points(self.DOC)
        self.assertEqual([e for _, e in pts], [1134.04, 1134.07])
        self.assertEqual(pts[0][0], dt.datetime(2026, 12, 11, 8, 0, tzinfo=MST))

    def test_usace_metres_are_converted_to_feet(self):
        pts = lt.usace_points({"unit": "m", "values": [["2026-12-11T15:00:00Z", 345.0]]})
        self.assertAlmostEqual(pts[0][1], 1131.89, places=2)

    def test_usace_unknown_unit_is_ignored(self):
        for unit in (None, "", "cfs", "ac-ft"):
            self.assertEqual(lt.usace_points(dict(self.DOC, unit=unit)), [], unit)
        self.assertEqual(lt.usace_points(None), [])

    def test_get_usace_keeps_its_values_and_adds_history(self):
        def fake(unit):
            def fetch_json(url, **kw):
                if "Alamo.Elev" in url:
                    return dict(self.DOC, unit=unit)
                return {"unit": "ac-ft", "values": [["2026-12-18T15:00:00Z", 160000.0, "x"]]}
            return fetch_json
        saved = refresh.fetch_json
        try:
            refresh.fetch_json = fake("ft")
            a = refresh.get_usace()
            refresh.fetch_json = fake("furlongs")
            b = refresh.get_usace()
        finally:
            refresh.fetch_json = saved
        self.assertEqual((a["elev"], a["stor"], a["asof"].isoformat()), (1134.07, 160000.0, "2026-12-18T08:00:00-07:00"))
        self.assertEqual(len(a["hist"]), 2)
        self.assertEqual(b["hist"], [])                       # unknown unit: no history ...
        self.assertEqual({k: v for k, v in a.items() if k != "hist"},
                         {k: v for k, v in b.items() if k != "hist"})  # ... and the same lake values


class SrpHistory(unittest.TestCase):
    ELEVS = {"roosevelt": 2132.62, "apache": 1909.48, "canyon": 1607.02, "saguaro": 1526.43, "bartlett": 1794.45}

    def test_dated_report_is_requested_and_parsed(self):
        day, seen = dt.date(2026, 12, 11), []
        saved = refresh.fetch
        try:
            refresh.fetch = lambda url, **kw: seen.append(url) or srp_html(day, self.ELEVS)
            rep = refresh.get_srp_history(day)
        finally:
            refresh.fetch = saved
        self.assertEqual(seen, ["https://streamflow.watershedconnection.com/dwr?reportDate=2026-12-11"])
        pts = lt.srp_points(rep, day)
        self.assertEqual(pts["roosevelt"], [("2026-12-11", 2132.62)])
        self.assertEqual(sorted(pts), sorted(lt.SRP_LAKES))

    def test_report_for_another_date_is_rejected(self):
        # e.g. the site ignores the parameter and serves today's report
        rep = refresh.parse_srp(srp_html(dt.date(2026, 12, 18), self.ELEVS))
        self.assertEqual(lt.srp_points(rep, dt.date(2026, 12, 11)), {})
        self.assertEqual(lt.srp_points(None, dt.date(2026, 12, 11)), {})
        self.assertEqual(lt.srp_points({"date": dt.date(2026, 12, 11)}, dt.date(2026, 12, 11)), {})

    def test_one_day_off_is_accepted(self):
        rep = refresh.parse_srp(srp_html(dt.date(2026, 12, 10), self.ELEVS))
        self.assertEqual(len(lt.srp_points(rep, dt.date(2026, 12, 11))), 5)


class Snapshots(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 18, 8, 30, tzinfo=MST)

    def test_record_gap_replace_and_prune(self):
        h = {}
        self.assertTrue(lt.record(h, "pleasant", "2026-12-18T05:46:10-07:00", 1678.5, self.NOW))
        self.assertFalse(lt.record(h, "pleasant", "2026-12-18T06:46:10-07:00", 1678.52, self.NOW))  # < 3 h
        self.assertTrue(lt.record(h, "pleasant", "2026-12-18T08:46:10-07:00", 1678.58, self.NOW))
        self.assertFalse(lt.record(h, "pleasant", "2026-12-18T08:46:10-07:00", 1678.58, self.NOW))  # same
        self.assertEqual(len(h["pleasant"]), 2)
        # SRP date-only as_of: a revised value for the same report date replaces the earlier one
        self.assertTrue(lt.record(h, "roosevelt", "2026-12-17", 2133.37, self.NOW))
        self.assertTrue(lt.record(h, "roosevelt", "2026-12-17", 2133.39, self.NOW))
        self.assertEqual(h["roosevelt"], [["2026-12-17", 2133.39]])
        # older than KEEP_DAYS is dropped; junk is never stored
        self.assertFalse(lt.record(h, "roosevelt", "2026-12-01", 2130.0, self.NOW))
        for asof, elev in ((None, 1.0), ("2026-12-16", None), ("nope", 1.0), ("2026-12-16", "x"), ("2026-12-16", True)):
            self.assertFalse(lt.record(h, "roosevelt", asof, elev, self.NOW), (asof, elev))
        later = self.NOW + dt.timedelta(days=11)
        self.assertTrue(lt.record(h, "roosevelt", "2026-12-29", 2134.0, later))
        self.assertEqual(h["roosevelt"], [["2026-12-29", 2134.0]])

    def test_record_all_skips_failed_sources(self):
        h = {}
        lakes = [{"key": "pleasant", "data_as_of": "2026-12-18T05:46:10-07:00", "elevation_ft": 1678.5, "source_ok": True},
                 {"key": "alamo", "data_as_of": "2026-12-18T05:00:00-07:00", "elevation_ft": 1134.08, "source_ok": False}]
        self.assertTrue(lt.record_all(h, lakes, self.NOW))
        self.assertEqual(h, {"pleasant": [["2026-12-18T05:46:10-07:00", 1678.5]]})

    def test_save_load_round_trip_and_bad_files(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "scripts" / "data" / "level_history.json"
            self.assertEqual(lt.load_history(p), {})            # missing
            h = {"pleasant": [["2026-12-11T05:46:10-07:00", 1676.14]], "roosevelt": [["2026-12-11", 2132.62]]}
            lt.save_history(p, h)
            self.assertEqual(lt.load_history(p), h)
            self.assertIn("lakes", json.loads(p.read_text(encoding="utf-8")))
            p.write_text("{not json", encoding="utf-8")
            self.assertEqual(lt.load_history(p), {})
            p.write_text('{"lakes": {"pleasant": [["2026-12-11", 1.0], ["x", 2.0], [3], "junk"], "apache": 5}}',
                         encoding="utf-8")
            self.assertEqual(lt.load_history(p), {"pleasant": [["2026-12-11", 1.0]], "apache": []})
            p.write_text("[1, 2]", encoding="utf-8")
            self.assertEqual(lt.load_history(p), {})

    def test_committed_history_file_is_well_formed(self):
        p = ROOT / lt.HISTORY_REL
        doc = json.loads(p.read_text(encoding="utf-8"))
        self.assertEqual(lt.load_history(p), doc["lakes"])     # nothing dropped by the tolerant loader
        self.assertLessEqual(set(doc["lakes"]), set(emitter.LAKE_KEYS))
        for k, pts in doc["lakes"].items():
            self.assertLessEqual(len(pts), lt.MAX_POINTS, k)
            self.assertEqual(pts, sorted(pts, key=lambda q: lt.to_dt(q[0])), k)
        self.assertLess(p.stat().st_size, 20000)


class ComputeAll(unittest.TestCase):
    LAKES = [{"key": "pleasant", "elevation_ft": 1678.58, "data_as_of": "2026-12-18T08:16:10-07:00"},
             {"key": "roosevelt", "elevation_ft": 2133.43, "data_as_of": "2026-12-18"},
             {"key": "alamo", "elevation_ft": 1134.07, "data_as_of": "2026-12-18T08:00:00-07:00"},
             {"key": "canyon", "elevation_ft": None, "data_as_of": None}]

    def test_source_history_first_then_snapshots_then_null(self):
        sources = {"roosevelt": [("2026-12-11", 2132.62)], "alamo": []}
        history = {"pleasant": [["2026-12-11T05:46:10-07:00", 1676.14]], "roosevelt": [["2026-12-11", 2000.0]],
                   "alamo": [["2026-12-11T08:00:00-07:00", 1134.04]]}
        log = []
        out = lt.compute_all(self.LAKES, sources, history, log=log.append)
        self.assertEqual(out, {"pleasant": (2.44, "rising"), "roosevelt": (0.81, "rising"),
                               "alamo": (0.03, "steady"), "canyon": (None, None)})
        self.assertIn("source history", log[1])
        self.assertIn("snapshots", log[0])
        self.assertIn("snapshots", log[2])
        self.assertIn("null", log[3])

    def test_no_history_at_all_is_null_everywhere(self):
        out = lt.compute_all(self.LAKES)
        self.assertEqual(set(out.values()), {(None, None)})
        self.assertEqual(len(out), 4)

    def test_broken_inputs_never_raise(self):
        out = lt.compute_all(self.LAKES + [None, {"no": "key"}], {"pleasant": 7, "roosevelt": "text", "alamo": [None, 5]},
                             {"pleasant": {"a": 1}})
        self.assertEqual(set(out.values()), {(None, None)})


class Validator(unittest.TestCase):
    def check(self, **fields):
        emitter._validate_level_trend({"key": "pleasant", **fields})

    def test_accepts_consistent_pairs_and_absence(self):
        self.check()  # older documents without the fields
        for ch, tr in ((None, None), (0.42, "rising"), (0.05, "rising"), (-0.05, "falling"), (-0.31, "falling"),
                       (0.04, "steady"), (-0.04, "steady"), (0.0, "steady"), (0, "steady"), (3, "rising")):
            self.check(level_change_7d_ft=ch, level_trend_7d=tr)

    def test_rejects_bad_types_and_inconsistent_trend(self):
        bad = [dict(level_change_7d_ft=0.42), dict(level_trend_7d="rising"),
               dict(level_change_7d_ft=None, level_trend_7d="steady"),
               dict(level_change_7d_ft=0.42, level_trend_7d=None),
               dict(level_change_7d_ft=0.42, level_trend_7d="falling"),
               dict(level_change_7d_ft=0.05, level_trend_7d="steady"),
               dict(level_change_7d_ft=-0.05, level_trend_7d="steady"),
               dict(level_change_7d_ft=0.04, level_trend_7d="rising"),
               dict(level_change_7d_ft=0.42, level_trend_7d="Rising"),
               dict(level_change_7d_ft="0.42", level_trend_7d="rising"),
               dict(level_change_7d_ft=True, level_trend_7d="rising"),
               dict(level_change_7d_ft=0.123, level_trend_7d="rising"),
               dict(level_change_7d_ft=float("nan"), level_trend_7d=None),
               dict(level_change_7d_ft=780.0, level_trend_7d="rising")]
        for fields in bad:
            with self.assertRaises(SystemExit, msg=fields):
                self.check(**fields)

    def test_validate_runs_the_check_on_a_whole_document(self):
        doc = json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))
        for lk in doc["lakes"]:
            lk["level_change_7d_ft"], lk["level_trend_7d"] = -0.31, "falling"
        raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        emitter.validate(doc, raw)
        self.assertLess(len(raw), emitter.MAX_BYTES)
        doc["lakes"][3]["level_trend_7d"] = "rising"
        with self.assertRaises(SystemExit):
            emitter.validate(doc, raw)

    def test_computed_values_always_pass_the_validator(self):
        for cents in range(-30, 31):
            ch, _ = lt.change_7d(1500.0 + cents / 100, "2026-12-18", [("2026-12-11", 1500.0)])
            self.check(level_change_7d_ft=ch, level_trend_7d=lt.trend_label(ch))


if __name__ == "__main__":
    unittest.main()
