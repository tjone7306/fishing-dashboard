"""Offline tests for scripts/wind.py using saved NWS GeoJSON fixtures.

Monkeypatches wind.get_json and wind.STATIONS_CACHE so zero network calls happen and
scripts/data/nws_stations.json is never touched. Also validates windward() geometry on both
a synthetic square lake (exact downwind proof) and the real scripts/data/shorelines.json.
"""
from __future__ import annotations

import copy
import datetime as dt
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "scripts"
sys.path.insert(0, str(ROOT / "scripts"))
import wind  # noqa: E402

UTC = dt.timezone.utc
MST = wind.MST


def load_json(name: str):
    return json.loads((FIX / name).read_text(encoding="utf-8"))


class WindStationAndObsTests(unittest.TestCase):
    def test_stations_for_discovers_sorts_by_distance_caps_at_4_and_caches(self):
        pts = load_json("nws_points.json")
        st_list = load_json("nws_stations_list.json")

        def fake_get(url, **kw):
            if "/points/" in url:
                return pts
            if url.endswith("/stations"):
                return st_list
            raise AssertionError(f"unexpected url: {url}")

        cache = {}
        with mock.patch.object(wind, "get_json", side_effect=fake_get) as m:
            info, changed = wind.stations_for("pleasant", 33.877, -112.2733, cache)
            self.assertTrue(changed)
            self.assertEqual(m.call_count, 2)
            # BAD1 (null coords) skipped; capped at STATIONS_PER_LAKE=4; nearest first
            self.assertEqual(len(info["stations"]), 4)
            ids = [s["id"] for s in info["stations"]]
            self.assertEqual(ids[0], "PLSA3")
            self.assertNotIn("BAD1", ids)
            self.assertTrue(all(info["stations"][i]["dist_km"] <= info["stations"][i + 1]["dist_km"]
                                for i in range(len(info["stations"]) - 1)))
            self.assertEqual(info["grid"], {"office": "PSR", "x": 154, "y": 77})

            # Second call at same coords hits cache (no HTTP)
            info2, changed2 = wind.stations_for("pleasant", 33.877, -112.2733, cache)
            self.assertFalse(changed2)
            self.assertEqual(info2, info)
            self.assertEqual(m.call_count, 2)

            # Moved coordinates (>1e-4 deg) refreshes cache
            _, changed3 = wind.stations_for("pleasant", 33.88, -112.2733, cache)
            self.assertTrue(changed3)
            self.assertEqual(m.call_count, 4)

    def test_fetch_obs_parses_units_drops_qc_x_and_sorts_newest_first(self):
        raw = load_json("nws_station_obs.json")
        now = dt.datetime(2026, 12, 15, 19, 10, tzinfo=UTC)
        with mock.patch.object(wind, "get_json", return_value=raw):
            obs = wind.fetch_obs("KDVT", now)
        # 10 features in fixture; 1 has windSpeed QC="X" -> 9 valid obs
        self.assertEqual(len(obs), 9)
        self.assertTrue(all(obs[i]["t"] >= obs[i + 1]["t"] for i in range(len(obs) - 1)))
        # Newest: 18.52 km/h -> ~11.51 mph, gust 29.63 km/h -> ~18.41 mph, dir 265
        self.assertAlmostEqual(obs[0]["mph"], 18.52 * 0.621371, places=3)
        self.assertAlmostEqual(obs[0]["gust"], 29.63 * 0.621371, places=3)
        self.assertEqual(obs[0]["dir"], 265.0)
        # Second: 4.6 m/s -> ~10.29 mph, gust null
        self.assertAlmostEqual(obs[1]["mph"], 4.6 * 2.23694, places=3)
        self.assertIsNone(obs[1]["gust"])
        # Third: 8.0 kt -> ~9.21 mph, gust QC="Q" -> None
        self.assertAlmostEqual(obs[2]["mph"], 8.0 * 1.15078, places=3)
        self.assertIsNone(obs[2]["gust"])
        # Oldest: 0.0 km/h preserved as 0.0
        self.assertEqual(obs[-1]["mph"], 0.0)

    def test_sustained_hours_and_history_12h_bucketing_gaps_and_wraparound(self):
        raw = load_json("nws_station_obs.json")
        now = dt.datetime(2026, 12, 15, 19, 10, tzinfo=UTC)
        with mock.patch.object(wind, "get_json", return_value=raw):
            obs = wind.fetch_obs("KDVT", now)
        # Buckets from 18:53Z:
        # h=0 (17:53..18:53]: 18:53 (11.5 mph, 265)
        # h=1 (16:53..17:53]: 17:53 (10.3 mph, 270)
        # h=2 (15:53..16:53]: 16:53 (9.2 mph, 250)
        # h=3 (14:53..15:53]: 15:20 (9.2 mph, 280)  (15:53 had QC=X so dropped!)
        # h=4 (13:53..14:53]: EMPTY -> stops sustained_hours at 4!
        self.assertEqual(wind.sustained_hours(obs, 265.0), 4)

        # history_12h is oldest-first, skips empty hour bucket (never invents/interpolates!)
        hist = wind.history_12h(obs)
        self.assertEqual(len(hist), 9)
        self.assertTrue(all(hist[i]["t"] < hist[i + 1]["t"] for i in range(len(hist) - 1)))
        self.assertTrue(all(h["t"].endswith("-07:00") for h in hist))
        # Variable/missing dir stays None in history
        self.assertTrue(any(h["dir_deg"] is None for h in hist))

        # Wraparound across North (350° vs 20° -> angdiff 30° <= 45° sustained; 310° -> 50° breaks)
        t0 = dt.datetime(2026, 12, 15, 18, 0, tzinfo=UTC)
        wrap_obs = [
            {"t": t0, "mph": 8.0, "dir": 10.0},
            {"t": t0 - dt.timedelta(hours=1), "mph": 7.0, "dir": 340.0},  # diff 30 <= 45
            {"t": t0 - dt.timedelta(hours=2), "mph": 6.0, "dir": 320.0},  # diff 50 > 45 -> stop
        ]
        self.assertEqual(wind.sustained_hours(wrap_obs, 10.0), 2)
        # Below SUSTAIN_MPH (5 mph) -> 0
        self.assertEqual(wind.sustained_hours([{"t": t0, "mph": 4.9, "dir": 10.0}], 10.0), 0)
        self.assertEqual(wind.sustained_hours(wrap_obs, None), 0)


class WindGeometryAndFallbackTests(unittest.TestCase):
    def test_windward_synthetic_square_lake_downwind_convention(self):
        # 2 km x 2 km square lake centered at (33.8, -112.2)
        lat0, lon0 = 33.8, -112.2
        dlat, dlon = 0.01, 0.012  # ~2.2 km E-W and N-S (well above MIN_FETCH_M=300)
        ring = [
            [lon0 - dlon, lat0 - dlat],
            [lon0 + dlon, lat0 - dlat],
            [lon0 + dlon, lat0 + dlat],
            [lon0 - dlon, lat0 + dlat],
            [lon0 - dlon, lat0 - dlat],
        ]
        with mock.patch.object(wind, "shorelines", return_value={"sq": {"ring": ring}}):
            # West wind (270°) pushes water onto East bank (lon = lon0 + dlon)
            label_e, segs_e = wind.windward("sq", 270.0)
            self.assertEqual(label_e, "E bank")
            self.assertTrue(segs_e)
            for seg in segs_e:
                for lat, lon in seg:
                    self.assertAlmostEqual(lon, lon0 + dlon, places=3)

            # North wind (0°) pushes water onto South bank (lat = lat0 - dlat)
            label_s, segs_s = wind.windward("sq", 0.0)
            self.assertEqual(label_s, "S bank")
            self.assertTrue(segs_s)
            for seg in segs_s:
                for lat, lon in seg:
                    self.assertAlmostEqual(lat, lat0 - dlat, places=3)

            # Unknown lake falls back cleanly to downwind dir8 label and empty segments
            self.assertEqual(wind.windward("missing_lake", 225.0), ("NE bank", []))

    def test_windward_on_real_shorelines_json_respects_point_budget(self):
        shores = wind.shorelines()
        for key in ("pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo"):
            self.assertIn(key, shores)
            for deg in (0, 90, 180, 225, 270):
                label, segs = wind.windward(key, deg)
                self.assertTrue(label.endswith(" bank"), (key, deg, label))
                total_pts = sum(len(s) for s in segs)
                self.assertLessEqual(total_pts, wind.MAX_POINTS, (key, deg, total_pts))

    def test_station_fallback_shared_obs_cache_and_forecast_fallback(self):
        obs_good = load_json("nws_station_obs.json")
        now = dt.datetime(2026, 12, 15, 19, 10, tzinfo=UTC)
        # Station S_STALE has all obs shifted 4h older (> MAX_OBS_AGE_H=3); S_SHARED is fresh
        obs_stale = copy.deepcopy(obs_good)
        for feat in obs_stale["features"]:
            t = dt.datetime.fromisoformat(feat["properties"]["timestamp"]) - dt.timedelta(hours=4)
            feat["properties"]["timestamp"] = t.isoformat()
        obs_few = {"features": obs_good["features"][:3]}  # < MIN_OBS (8)
        fc_hourly = {
            "properties": {
                "periods": [
                    {
                        "startTime": "2026-12-15T12:00:00-07:00",
                        "endTime": "2026-12-15T13:00:00-07:00",
                        "windSpeed": "10 to 15 mph",
                        "windDirection": "WSW",
                    }
                ]
            }
        }
        cache = {
            "roosevelt": {
                "lat": 33.67, "lon": -111.15, "grid": {"office": "PSR", "x": 194, "y": 63},
                "stations": [{"id": "S_STALE", "dist_km": 10.0}, {"id": "S_SHARED", "dist_km": 20.0}],
            },
            "apache": {
                "lat": 33.58, "lon": -111.2333, "grid": {"office": "PSR", "x": 190, "y": 60},
                "stations": [{"id": "S_SHARED", "dist_km": 25.0}],
            },
            "alamo": {
                "lat": 34.234, "lon": -113.578, "grid": {"office": "PSR", "x": 109, "y": 100},
                "stations": [{"id": "S_FEW", "dist_km": 15.0}],
            },
        }
        calls = []

        def fake_get(url, **kw):
            calls.append(url)
            if "/stations/S_STALE/" in url:
                return obs_stale
            if "/stations/S_SHARED/" in url:
                return obs_good
            if "/stations/S_FEW/" in url:
                return obs_few
            if "/forecast/hourly" in url:
                return fc_hourly
            raise AssertionError(f"unexpected url: {url}")

        with mock.patch.object(wind, "get_json", side_effect=fake_get), \
             mock.patch.object(wind, "load_cache", return_value=cache), \
             mock.patch.object(wind, "save_cache"):
            res = wind.compute_all(
                {"roosevelt": (33.67, -111.15), "apache": (33.58, -111.2333), "alamo": (34.234, -113.578)},
                log=lambda m: None, now=now,
            )

        # S_SHARED fetched ONCE even though both roosevelt and apache use it
        self.assertEqual(sum(1 for u in calls if "/stations/S_SHARED/" in u), 1)
        self.assertEqual((res["roosevelt"]["station"], res["roosevelt"]["basis"]), ("S_SHARED", "observed"))
        self.assertEqual((res["apache"]["station"], res["apache"]["basis"]), ("S_SHARED", "observed"))
        self.assertEqual(res["roosevelt"]["speed_mph"], 12)
        self.assertEqual(res["roosevelt"]["gust_mph"], 18)
        self.assertEqual(res["roosevelt"]["dir_text"], "W")
        self.assertEqual(res["roosevelt"]["sustained_hours"], 4)
        self.assertEqual(len(res["roosevelt"]["history_12h"]), 9)

        # Alamo fell back to hourly forecast ("10 to 15 mph" -> 15, WSW -> 248 deg)
        al = res["alamo"]
        self.assertEqual(al["basis"], "forecast")
        self.assertIsNone(al["station"])
        self.assertEqual(al["speed_mph"], 15)
        self.assertIsNone(al["gust_mph"])
        self.assertIsNone(al["sustained_hours"])
        self.assertEqual(al["history_12h"], [])
        self.assertEqual(al["dir_text"], "WSW")

    def test_calm_wind_and_outage_last_good_retention_policy(self):
        now = dt.datetime(2026, 12, 15, 19, 10, tzinfo=UTC)
        recent_prev = {
            "speed_mph": 9, "gust_mph": None, "dir_deg": 225, "dir_text": "SW",
            "sustained_hours": 3, "as_of": "2026-12-15T09:00:00-07:00",  # 3h10m old <= 6h
            "windward_bank": "NE bank", "windward_segments": [], "source": "NWS",
            "station": "KDVT", "basis": "observed",
            # Deliberately omit history_12h to verify legacy prev normalization -> []
        }
        stale_prev = dict(recent_prev, as_of="2026-12-15T05:00:00-07:00")  # 7h10m old > 6h

        cache = {
            "pleasant": {"lat": 33.877, "lon": -112.2733, "grid": {"office": "PSR", "x": 154, "y": 77},
                         "stations": [{"id": "KDVT", "dist_km": 20.0}]},
            "roosevelt": {"lat": 33.67, "lon": -111.15, "grid": {"office": "PSR", "x": 194, "y": 63},
                          "stations": [{"id": "TTBA3", "dist_km": 25.0}]},
            "canyon": {"lat": 33.54, "lon": -111.46, "grid": {"office": "PSR", "x": 182, "y": 59},
                       "stations": [{"id": "KFFZ", "dist_km": 26.0}]},
        }
        calm_fc = {"properties": {"periods": [{
            "startTime": "2026-12-15T12:00:00-07:00", "endTime": "2026-12-15T13:00:00-07:00",
            "windSpeed": "2 mph", "windDirection": "W",
        }]}}

        def fake_get(url, **kw):
            if "/gridpoints/PSR/182,59/" in url:
                return calm_fc
            raise RuntimeError("NWS 503")

        with mock.patch.object(wind, "get_json", side_effect=fake_get), \
             mock.patch.object(wind, "load_cache", return_value=cache), \
             mock.patch.object(wind, "save_cache"):
            res = wind.compute_all(
                {"pleasant": (33.877, -112.2733), "roosevelt": (33.67, -111.15),
                 "canyon": (33.54, -111.46), "apache": (None, None)},
                prev={"pleasant": recent_prev, "roosevelt": stale_prev},
                log=lambda m: None, now=now,
            )

        # Recent prev kept WITH ORIGINAL as_of and normalized history_12h=[]
        self.assertEqual(res["pleasant"]["as_of"], "2026-12-15T09:00:00-07:00")
        self.assertEqual(res["pleasant"]["speed_mph"], 9)
        self.assertEqual(res["pleasant"]["history_12h"], [])
        # Expired prev (>6h) dropped to null_wind (never pretends stale wind is current)
        self.assertIsNone(res["roosevelt"]["as_of"])
        self.assertIsNone(res["roosevelt"]["speed_mph"])
        self.assertEqual(res["roosevelt"]["windward_segments"], [])
        # Calm (<3 mph) gets "Calm" and empty segments
        self.assertEqual(res["canyon"]["windward_bank"], "Calm")
        self.assertEqual(res["canyon"]["windward_segments"], [])
        # Missing lat/lon never raises, returns null_wind
        self.assertIsNone(res["apache"]["speed_mph"])

    def test_wind_text_formatting(self):
        self.assertEqual(wind.wind_text(None), "—")
        self.assertEqual(wind.wind_text(wind.null_wind()), "—")
        self.assertEqual(wind.wind_text({"speed_mph": 1, "windward_bank": "Calm"}), "Calm")
        self.assertEqual(
            wind.wind_text({"speed_mph": 12, "gust_mph": 18, "dir_text": "SW", "windward_bank": "NE bank"}),
            "SW 12 mph · G18 · Northeast bank",
        )
        # Gust < speed + 5 omitted
        self.assertEqual(
            wind.wind_text({"speed_mph": 12, "gust_mph": 15, "dir_text": "W", "windward_bank": "E bank"}),
            "W 12 mph · East bank",
        )


if __name__ == "__main__":
    unittest.main()
