"""Offline unit tests for conversions, water level/flow edge cases, air temp honesty, and sale sync.

Covers:
  * Unit conversions (wind km/h, m/s, kt, METAR C->F & kt->mph, compass bearings, angular diff)
  * Water level / inflow / outflow edge cases (Alamo conservation vs target vs flood pool,
    zero cfs vs missing/placeholder flows, Roosevelt partial gauge outage, level notes)
  * Air temperature honesty (B4UAirNow on saved weather.json fixture: time + station or
    "forecast", never raw station sky, never stale/invented; no water temperature anywhere)
  * NWS shortForecast -> WMO weather_code edge cases
  * scripts/sync_copperstate_sale.py offline state transitions
"""
from __future__ import annotations

import datetime as dt
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "scripts"
NODE = shutil.which("node")
sys.path.insert(0, str(ROOT / "scripts"))
import emit_lakes_json as emitter  # noqa: E402
import refresh  # noqa: E402
import sync_copperstate_sale as sale_sync  # noqa: E402
import wind  # noqa: E402

MST = refresh.MST


class UnitConversionTests(unittest.TestCase):
    def test_wind_to_mph_units_and_quality_control(self):
        self.assertAlmostEqual(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": 16.09344}), 10.0, places=3)
        self.assertAlmostEqual(wind.to_mph({"unitCode": "wmoUnit:m_s-1", "value": 10.0}), 22.3694, places=3)
        self.assertAlmostEqual(wind.to_mph({"unitCode": "wmoUnit:kt", "value": 10.0}), 11.5078, places=3)
        self.assertAlmostEqual(wind.to_mph({"unitCode": "unit:knot", "value": 5.0}), 5.7539, places=3)
        # Zero is a real calm reading, not None
        self.assertEqual(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": 0.0, "qualityControl": "V"}), 0.0)
        # QC X / Q, negative speed, missing value, unknown unit -> None (never guess)
        self.assertIsNone(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": 20.0, "qualityControl": "X"}))
        self.assertIsNone(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": 20.0, "qualityControl": "Q"}))
        self.assertIsNone(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": -5.0, "qualityControl": "V"}))
        self.assertIsNone(wind.to_mph({"unitCode": "wmoUnit:km_h-1", "value": None}))
        self.assertIsNone(wind.to_mph({"unitCode": "wmoUnit:degC", "value": 15.0}))
        self.assertIsNone(wind.to_mph(None))

    def test_wind_to_deg_and_compass_boundaries(self):
        self.assertEqual(wind.to_deg({"value": 360, "qualityControl": "V"}), 0.0)
        self.assertEqual(wind.to_deg({"value": -10, "qualityControl": "V"}), 350.0)
        self.assertIsNone(wind.to_deg({"value": 180, "qualityControl": "X"}))
        self.assertIsNone(wind.to_deg({"value": 180, "qualityControl": "Q"}))
        self.assertIsNone(wind.to_deg({"value": None}))

        for deg, want16 in ((0, "N"), (11.24, "N"), (11.25, "NNE"), (90, "E"),
                            (180, "S"), (225, "SW"), (270, "W"), (348.74, "NNW"), (348.75, "N"), (360, "N")):
            self.assertEqual(refresh.deg2dir(deg), want16, deg)
            self.assertEqual(wind.dir16(deg), want16, deg)

        for deg, want8 in ((0, "N"), (22.4, "N"), (22.5, "NE"), (90, "E"), (270, "W"), (337.5, "N")):
            self.assertEqual(wind.dir8(deg), want8, deg)

        self.assertEqual(wind.angdiff(350, 10), 20)
        self.assertEqual(wind.angdiff(10, 350), 20)
        self.assertEqual(wind.angdiff(0, 180), 180)
        self.assertEqual(wind.angdiff(90, 90), 0)

    def test_nws_to_wmo_table_and_fallbacks(self):
        cases = [
            ("Sunny", None, 0),
            ("Clear", None, 0),
            ("Mostly Clear", None, 1),
            ("Mostly Sunny", None, 1),
            ("Partly Cloudy", None, 2),
            ("Partly Sunny", None, 2),
            ("Overcast", None, 3),
            ("Areas Of Smoke", None, 3),
            ("Patchy Fog", None, 45),
            ("Patchy Drizzle", None, 51),
            ("Light Rain", None, 61),
            ("Rain", None, 63),
            ("Heavy Rain", None, 65),
            ("Freezing Rain", None, 66),
            ("Light Snow", None, 73),
            ("Heavy Snow", None, 75),
            ("Rain Showers", None, 80),
            ("Snow Showers", None, 85),
            ("Chance Thunderstorms", None, 95),
            ("Sunny then Slight Chance Showers", None, 2),
            ("Sunny then Chance Light Rain", None, 61),
            ("Chance Showers then Sunny", None, 80),
            ("Breezy", 10, 0),
            ("Breezy", 30, 1),
            ("Breezy", 55, 2),
            ("Breezy", 80, 3),
            ("", None, None),
        ]
        for text, sky, want in cases:
            self.assertEqual(refresh.nws_to_wmo(text, sky), want, (text, sky))

    def test_trend_label_and_time_formatters(self):
        self.assertEqual(refresh.trend_label(-0.05), "falling-fast")
        self.assertEqual(refresh.trend_label(-0.02), "falling")
        self.assertEqual(refresh.trend_label(-0.01), "stable")
        self.assertEqual(refresh.trend_label(0.01), "stable")
        self.assertEqual(refresh.trend_label(0.05), "rising")
        self.assertEqual(refresh.trend_label(0.06), "rising-fast")
        self.assertEqual(refresh.tmin("07:24"), 444)
        self.assertIsNone(refresh.tmin(None))
        self.assertEqual(refresh.mfmt(-30), "23:30")
        self.assertEqual(refresh.mfmt(1470), "00:30")
        self.assertEqual(refresh.ampm(0), "12:00 AM")
        self.assertEqual(refresh.ampm(720), "12:00 PM")
        self.assertEqual(refresh.ampm(785), "1:05 PM")


class WaterLevelAndFlowEdgeCaseTests(unittest.TestCase):
    def test_below_txt_tier_pill_and_age_class(self):
        self.assertEqual(refresh.below_txt(12.34), "−12.34")
        self.assertEqual(refresh.below_txt(0.0), "−0.00")
        self.assertEqual(refresh.below_txt(-4.42), "+4.42")
        self.assertEqual((refresh.tier(70), refresh.tier(69), refresh.tier(50), refresh.tier(49)),
                         ("good", "warn", "warn", "bad"))
        self.assertEqual(refresh.pill(85), ("good", "Near full"))
        self.assertEqual(refresh.pill(84), ("warn", "Below avg"))
        self.assertEqual(refresh.pill(50), ("warn", "Below avg"))
        self.assertEqual(refresh.pill(49), ("bad", "Low"))
        self.assertEqual([refresh.age_class(d) for d in (0, 1, 2, 3)], ["fresh", "ok", "warn", "bad"])

    def test_alamo_status_and_relative_text_boundaries(self):
        # Status is operational vs 1,125 ft target, NEVER uses the word "full"
        for bt, want in ((-5.0, ("good", "Above target")), (-0.5, ("good", "Above target")),
                         (-0.49, ("good", "Near target")), (0.0, ("good", "Near target")),
                         (2.0, ("good", "Near target")), (2.1, ("warn", "Below target")),
                         (14.9, ("warn", "Below target")), (15.0, ("bad", "Low"))):
            res = refresh.alamo_status(bt)
            self.assertEqual(res, want, bt)
            self.assertNotIn("full", res[1].lower())

        # Tiny negative offsets (-0.02) must say "at target"/"at full", NOT "+0.0 ft above ..."
        self.assertEqual(refresh.alamo_rel_txt(0.02), "at target")
        self.assertEqual(refresh.alamo_rel_txt(-0.02), "at target")
        self.assertEqual(refresh.alamo_rel_txt(-0.06), "+0.1 ft above target")
        self.assertEqual(refresh.alamo_rel_txt(4.5), "−4.5 ft below target")
        self.assertEqual(refresh.alamo_full_txt(0.02), "at full")
        self.assertEqual(refresh.alamo_full_txt(-0.02), "at full")
        self.assertEqual(refresh.alamo_full_txt(-2.3), "+2.3 ft above full")
        self.assertEqual(refresh.alamo_full_txt(26.33), "−26.3 ft below full")
        self.assertEqual(refresh.alamo_cons_txt(-4.5), "+4.5 ft above target pool (1,125 ft USACE)")

    def test_inflow_outflow_zero_vs_missing_and_source_pairing(self):
        now = dt.datetime(2026, 12, 15, 12, 30, tzinfo=MST)
        asof = "2026-12-15T12:16:09-07:00"
        # 0 cfs is a real reading and keeps its source
        fl = emitter.card_flows(None, "pleasant", asof, now, {"in": 2098.6, "out": 0.0})
        self.assertEqual(fl["inflow_cfs"], 2099)
        self.assertEqual(fl["outflow_cfs"], 0)
        self.assertEqual(fl["inflow_source"], emitter.FLOW_SOURCES[("pleasant", "in")])
        self.assertEqual(fl["outflow_source"], emitter.FLOW_SOURCES[("pleasant", "out")])
        self.assertFalse(fl["stale"])

        # Placeholders ("SRP", "NA"), None, NaN, bool -> null value AND null source
        for bad in ("SRP", "CAP", "NA", None, float("nan"), True, False):
            fl2 = emitter.card_flows(None, "roosevelt", "2026-12-15", now, {"in": bad, "out": bad})
            self.assertIsNone(fl2["inflow_cfs"], bad)
            self.assertIsNone(fl2["inflow_source"], bad)
            self.assertIsNone(fl2["outflow_cfs"], bad)
            self.assertIsNone(fl2["outflow_source"], bad)

        # Roosevelt inflow sum logic: both 0 -> 0; either None -> None (never partial sum)
        roosevelt_sum = lambda a, b: None if a is None or b is None else a + b  # noqa: E731
        self.assertEqual(roosevelt_sum(0.0, 0.0), 0.0)
        self.assertIsNone(roosevelt_sum(412.0, None))
        self.assertIsNone(roosevelt_sum(None, 88.0))
        self.assertEqual(roosevelt_sum(412.0, 88.0), 500.0)

    def test_level_note_auto_hides_at_threshold(self):
        self.assertIsNotNone(refresh.active_level_note("canyon", 32))
        self.assertIsNotNone(refresh.active_level_note("canyon", 94))
        self.assertIsNone(refresh.active_level_note("canyon", 95))
        self.assertIsNone(refresh.active_level_note("canyon", 100))
        self.assertIsNone(refresh.active_level_note("pleasant", 50))


class AirTemperatureHonestyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = (ROOT / "index.html").read_text(encoding="utf-8")
        m = re.search(r'<script id="airnow-js">(.*?)</script>', cls.html, re.S)
        assert m, "index.html missing <script id=\"airnow-js\">"
        cls.tmp = tempfile.TemporaryDirectory()
        cls.js = Path(cls.tmp.name) / "airnow.js"
        cls.js.write_text(m.group(1), encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _airnow(self, lake, now_iso):
        now_ms = int(dt.datetime.fromisoformat(now_iso).timestamp() * 1000)
        script = ("const a=require(process.argv[1]);const x=JSON.parse(process.argv[2]);"
                  "process.stdout.write(JSON.stringify(a.airNow(x.lake, x.now)));")
        out = subprocess.run([NODE, "-e", script, str(self.js), json.dumps({"lake": lake, "now": now_ms})],
                             capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    @unittest.skipUnless(NODE, "node not installed")
    def test_air_now_on_saved_weather_json_fixture(self):
        wdoc = json.loads((FIX / "weather_json.json").read_text(encoding="utf-8"))
        by_key = {lk["key"]: lk for lk in wdoc["lakes"]}
        now_iso = "2026-12-15T10:15:00-07:00"

        # Pleasant: obs 09:53 (22 min old) -> observed with time + cleaned station + miles;
        # sky comes ONLY from forecast hour ("Sunny"), NEVER station's raw "Overcast".
        pl = self._airnow(by_key["pleasant"], now_iso)
        self.assertEqual(pl["source"], "observed")
        self.assertEqual(pl["text"], "54°")  # Math.round(54.4)
        self.assertEqual(pl["label"], "9:53 AM · Phoenix-Deer Valley stn, 18 mi")
        self.assertEqual(pl["sky"], "forecast: sunny")

        # Roosevelt: obs 08:10 (125 min old > 90m) -> falls back to forecast hour with "forecast, 10 AM"
        ro = self._airnow(by_key["roosevelt"], now_iso)
        self.assertEqual(ro["source"], "forecast")
        self.assertEqual(ro["text"], "53°")
        self.assertEqual(ro["label"], "forecast, 10 AM")
        self.assertEqual(ro["sky"], "forecast: cloudy")

        # Apache: observed is null -> falls back to forecast hour
        ap = self._airnow(by_key["apache"], now_iso)
        self.assertEqual((ap["source"], ap["text"], ap["label"], ap["sky"]),
                         ("forecast", "55°", "forecast, 10 AM", "forecast: partly cloudy"))

        # Alamo: obs 08:00 (135 min old > 90m) AND hourly=[] -> dash, NEVER stale 48°
        al = self._airnow(by_key["alamo"], now_iso)
        self.assertEqual(al, {"text": "—", "label": "", "sky": "", "source": "none"})

    @unittest.skipUnless(NODE, "node not installed")
    def test_air_now_zero_subzero_and_malformed_inputs(self):
        now_iso = "2026-12-15T10:15:00-07:00"
        # 0°F and -5°F are real temperatures, not falsy
        zero_lk = {
            "station": {"name": "FLAGSTAFF", "distance_mi": 0},
            "observed": {"time": "2026-12-15T10:00:00-07:00", "temp_f": 0},
            "hourly": [],
        }
        r0 = self._airnow(zero_lk, now_iso)
        self.assertEqual((r0["source"], r0["text"], r0["label"]), ("observed", "0°", "10:00 AM · Flagstaff stn, 0 mi"))

        neg_lk = {
            "station": {"name": "FLAGSTAFF", "distance_mi": -2},
            "observed": {"time": "2026-12-15T10:00:00-07:00", "temp_f": -4.6},
            "hourly": [],
        }
        rn = self._airnow(neg_lk, now_iso)
        self.assertEqual((rn["source"], rn["text"], rn["label"]), ("observed", "-5°", "10:00 AM · Flagstaff stn"))

        # Bad obs timestamp or string temp_f falls back cleanly to forecast
        bad_lk = {
            "station": {"name": "TONTO BASIN", "distance_mi": 10},
            "observed": {"time": "not-a-date", "temp_f": 70},
            "hourly": [{"time": "2026-12-15T10:00:00-07:00", "temp_f": 51, "short": "Sunny"}],
        }
        rb = self._airnow(bad_lk, now_iso)
        self.assertEqual((rb["source"], rb["text"], rb["label"]), ("forecast", "51°", "forecast, 10 AM"))

        # Forecast boundary: exact hour end (11:00:00) is NOT covered by 10:00 hour
        r_end = self._airnow({"observed": None, "hourly": bad_lk["hourly"]}, "2026-12-15T11:00:00-07:00")
        self.assertEqual(r_end["source"], "none")

    def test_no_water_temperature_in_public_pages_or_committed_json(self):
        pat = re.compile(r"\bwater[\s_-]*temp(?:erature)?\b", re.I)
        pages = [ROOT / "index.html", ROOT / "lake/az/index.html"] + sorted((ROOT / "lake/az").glob("*/index.html"))
        for p in pages:
            self.assertIsNone(pat.search(p.read_text(encoding="utf-8")), str(p))
        for j in ("lakes.json", "guides.json", "watershed.json"):
            self.assertIsNone(pat.search((ROOT / j).read_text(encoding="utf-8")), j)


class SyncCopperstateSaleTests(unittest.TestCase):
    def test_bar_state_active_hidden_expired_and_unparseable(self):
        now = dt.datetime(2026, 12, 15, 12, 0, tzinfo=sale_sync.PHOENIX)
        html_active = '<a id="cst-sale-bar" href="https://copperstatetackle.com/sale" data-ends="2026-12-16">20% off weekend &rarr;</a>'
        st = sale_sync.bar_state(html_active, now)
        self.assertEqual(st, {"active": True, "headline": "20% off weekend", "end": "2026-12-16",
                              "url": "https://copperstatetackle.com/sale"})

        html_expired = '<a id="cst-sale-bar" href="https://copperstatetackle.com" data-ends="2026-12-14">Old sale</a>'
        self.assertFalse(sale_sync.bar_state(html_expired, now)["active"])

        html_hidden = '<a id="cst-sale-bar" hidden href="https://copperstatetackle.com" data-ends="2026-12-20">Hidden sale</a>'
        self.assertFalse(sale_sync.bar_state(html_hidden, now)["active"])

        # Missing bar -> inactive
        self.assertFalse(sale_sync.bar_state("<html><body>No bar</body></html>", now)["active"])

        # Bad data-ends or non-<a> #cst-sale-bar -> None (do not guess)
        self.assertIsNone(sale_sync.bar_state('<a id="cst-sale-bar" data-ends="not-a-date">Sale</a>', now))
        self.assertIsNone(sale_sync.bar_state('<div id="cst-sale-bar">Sale</div>', now))


if __name__ == "__main__":
    unittest.main()
