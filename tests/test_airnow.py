"""Honest current air temperature on the homepage ("Air now" under Today's hourly).

    python3 -m unittest tests.test_airnow     (or: python3 -m unittest discover -s tests)

Runs the pure B4UAirNow functions from index.html's <script id="airnow-js"> in node (skipped when
node is not installed). Same rules as the iOS app's AirTempNow.swift: station observation only when
at most 90 minutes old (labelled with its time and station), else the lake grid point's current
NWS forecast hour (labelled "forecast, 7 AM"), else a dash; sky word only from that forecast hour.
"""
import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")

# Arizona is UTC-7 all year; 2026-12-15 07:05 MST.
NOW = "2026-12-15T07:05:00-07:00"


def lake(obs_time="2026-12-15T06:11:00-07:00", obs_temp=34, obs_sky="Clear", hourly=True,
         name="TONTO BASIN", dist=18.7):
    lk = {"key": "bartlett", "station": {"id": "TTBA3", "name": name, "distance_mi": dist}}
    if obs_time is not None:
        lk["observed"] = {"time": obs_time, "temp_f": obs_temp, "sky": obs_sky}
    if hourly:
        lk["hourly"] = [
            {"time": "2026-12-15T06:00:00-07:00", "temp_f": 37, "short": "Clear"},
            {"time": "2026-12-15T07:00:00-07:00", "temp_f": 39, "short": "Sunny"},
            {"time": "2026-12-15T08:00:00-07:00", "temp_f": 44, "short": "Mostly Cloudy"},
        ]
    return lk


def minutes_before(now_iso, minutes):
    from datetime import datetime, timedelta
    return (datetime.fromisoformat(now_iso) - timedelta(minutes=minutes)).isoformat()


@unittest.skipUnless(NODE, "node not installed")
class AirNowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        html = (REPO / "index.html").read_text(encoding="utf-8")
        m = re.search(r'<script id="airnow-js">(.*?)</script>', html, re.S)
        assert m, "index.html has no <script id=\"airnow-js\">"
        cls.tmp = tempfile.TemporaryDirectory()
        cls.js = Path(cls.tmp.name) / "airnow.js"
        cls.js.write_text(m.group(1), encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def call(self, fn, *args):
        """Run B4UAirNow.<fn>(*args) in node (times are passed as epoch ms) and return the JSON result."""
        script = ("const a=require(process.argv[1]);const x=JSON.parse(process.argv[2]);"
                  "const r=a[x.fn](...x.args);process.stdout.write(JSON.stringify(r===undefined?null:r));")
        out = subprocess.run([NODE, "-e", script, str(self.js), json.dumps({"fn": fn, "args": list(args)})],
                             capture_output=True, text=True, check=True)
        return json.loads(out.stdout)

    def ms(self, iso):
        from datetime import datetime
        return int(datetime.fromisoformat(iso).timestamp() * 1000)

    def now_for(self, iso):
        return self.call("airNow", lake(obs_time=iso), self.ms(NOW))

    # --- 90-minute cutoff ---
    def test_89_minutes_is_current(self):
        r = self.now_for(minutes_before(NOW, 89))
        self.assertEqual(r["source"], "observed")
        self.assertEqual(r["text"], "34°")

    def test_90_minutes_is_still_current(self):
        self.assertEqual(self.now_for(minutes_before(NOW, 90))["source"], "observed")

    def test_91_minutes_falls_back_to_forecast(self):
        r = self.now_for(minutes_before(NOW, 91))
        self.assertEqual(r["source"], "forecast")
        self.assertEqual(r["text"], "39°")
        self.assertEqual(r["label"], "forecast, 7 AM")

    def test_missing_observation_uses_forecast_hour(self):
        r = self.call("airNow", lake(obs_time=None), self.ms(NOW))
        self.assertEqual((r["text"], r["label"], r["source"]), ("39°", "forecast, 7 AM", "forecast"))

    def test_observation_without_temperature_uses_forecast_hour(self):
        r = self.call("airNow", lake(obs_temp=None), self.ms("2026-12-15T06:30:00-07:00"))
        self.assertEqual((r["text"], r["label"]), ("37°", "forecast, 6 AM"))

    def test_nothing_current_shows_dash(self):
        r = self.call("airNow", lake(obs_time=minutes_before(NOW, 200), hourly=False), self.ms(NOW))
        self.assertEqual((r["text"], r["label"], r["sky"], r["source"]), ("—", "", "", "none"))
        # A forecast that no longer covers now is not used either (no stale or other number).
        r = self.call("airNow", lake(obs_time=None), self.ms("2026-12-15T11:00:00-07:00"))
        self.assertEqual(r["text"], "—")
        r = self.call("airNow", None, self.ms(NOW))
        self.assertEqual(r["text"], "—")

    def test_future_observation_time_counts_as_current(self):
        # Clock skew of a few minutes must not hide a fresh reading.
        self.assertEqual(self.now_for("2026-12-15T07:08:00-07:00")["source"], "observed")

    # --- labels ---
    def test_observed_label_format(self):
        r = self.call("airNow", lake(), self.ms(NOW))
        self.assertEqual(r["label"], "6:11 AM · Tonto Basin stn, 19 mi")

    def test_observed_label_without_name_or_distance(self):
        ms = self.ms("2026-12-15T06:11:00-07:00")
        self.assertEqual(self.call("observedLabel", ms, None, 18.7), "6:11 AM · nearest stn")
        self.assertEqual(self.call("observedLabel", ms, "  ", None), "6:11 AM · nearest stn")
        self.assertEqual(self.call("observedLabel", ms, "TONTO BASIN", None), "6:11 AM · Tonto Basin stn")

    def test_time_and_hour_labels(self):
        self.assertEqual(self.call("timeLabel", self.ms("2026-12-15T12:05:00-07:00")), "12:05 PM")
        self.assertEqual(self.call("timeLabel", self.ms("2026-12-15T00:00:00-07:00")), "12:00 AM")
        self.assertEqual(self.call("forecastLabel", self.ms("2026-12-15T07:00:00-07:00")), "forecast, 7 AM")
        self.assertEqual(self.call("forecastLabel", self.ms("2026-12-15T13:00:00-07:00")), "forecast, 1 PM")

    def test_station_names(self):
        cases = {
            "TONTO BASIN": "Tonto Basin",
            "Phoenix, Phoenix-Deer Valley Municipal Airport": "Phoenix-Deer Valley",
            "Page, Page Municipal Airport": "Page",
            "Bullhead City, Laughlin/Bullhead International Airport": "Laughlin/Bullhead",
            "St. Johns, St. Johns Industrial Airpark": "St. Johns",
            "Havasu City Airport": "Havasu City",
            "Phoenix-Mesa Gateway Airport": "Phoenix-Mesa Gateway",
            "Mesa / Falcon Field": "Mesa / Falcon Field",
            "MESA / FALCON FIELD": "Mesa / Falcon Field",
            "Overton": "Overton",
            "Airport": "Airport",
        }
        for raw, want in cases.items():
            self.assertEqual(self.call("stationName", raw), want, raw)
        self.assertIsNone(self.call("stationName", ""))
        self.assertIsNone(self.call("stationName", None))

    # --- sky only as forecast ---
    def test_sky_comes_only_from_forecast_hour(self):
        # The station says "Overcast"; only the current forecast hour ("Sunny") may be shown.
        r = self.call("airNow", lake(obs_sky="Overcast"), self.ms(NOW))
        self.assertEqual(r["source"], "observed")
        self.assertEqual(r["sky"], "forecast: sunny")
        r = self.call("airNow", lake(obs_time=None), self.ms("2026-12-15T08:30:00-07:00"))
        self.assertEqual(r["sky"], "forecast: cloudy")  # "Mostly Cloudy" -> WMO 3

    def test_no_sky_without_forecast_hour(self):
        r = self.call("airNow", lake(obs_sky="Clear", hourly=False), self.ms(NOW))
        self.assertEqual(r["source"], "observed")
        self.assertEqual(r["sky"], "")

    def test_sky_words(self):
        for short, want in {"Sunny": "sunny", "Mostly Clear": "mostly sunny", "Partly Cloudy": "partly cloudy",
                            "Slight Chance Rain Showers": "partly cloudy", "Chance Light Rain": "rain",
                            "Sunny then Chance Showers And Thunderstorms": "storms", "Patchy Fog": "fog",
                            "": None}.items():
            self.assertEqual(self.call("skyWord", short), want, short)


class AirNowMarkupTest(unittest.TestCase):
    def test_markup_and_no_number_on_chart_cursor(self):
        html = (REPO / "index.html").read_text(encoding="utf-8")
        for needle in ('id="hero-airnow"', 'id="hero-airnow-t"', 'id="hero-airnow-lbl"', 'id="hero-airnow-sky"'):
            self.assertIn(needle, html)
        # The hourly chart cursor marks the time only; it no longer prints a temperature as "now".
        self.assertNotIn("+'° now'", html)
        self.assertIn("nTxt='now'", html)


if __name__ == "__main__":
    unittest.main()
