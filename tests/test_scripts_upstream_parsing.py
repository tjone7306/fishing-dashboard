"""Offline fixture tests for upstream source parsers in scripts/refresh.py.

Every upstream feed (CAP, SRP DWR HTML, USACE CWMS timeseries, NWS forecast / hourly /
gridpoint skyCover, KPHX raw METAR, USNO sun/moon, and b4ufish-data weather.json) is loaded
from saved fixtures under tests/fixtures/scripts/ with all network fetches monkeypatched.
"""
from __future__ import annotations

import copy
import datetime as dt
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "scripts"
sys.path.insert(0, str(ROOT / "scripts"))
import emit_lakes_json as emitter  # noqa: E402
import refresh  # noqa: E402

MST = refresh.MST


def load_json(name: str):
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def load_text(name: str) -> str:
    return (FIX / name).read_text(encoding="utf-8")


class CapParsingTests(unittest.TestCase):
    def test_parses_saved_cap_fixture(self):
        raw = load_json("cap_opslakepleasant.json")
        with mock.patch.object(refresh, "fetch_json", return_value=raw) as m:
            v = refresh.get_cap()
        m.assert_called_once()
        self.assertAlmostEqual(v["elev"], 1678.37)
        self.assertEqual(v["pct"], 74)  # round(73.8)
        self.assertAlmostEqual(v["stor"], 638582.6)
        self.assertAlmostEqual(v["below"], 1702.0 - 1678.37, places=2)
        self.assertEqual(v["cfs_in"], 2099)  # round(2098.6)
        self.assertEqual(v["cfs_out"], 0)    # 0 is a real reading, not None
        self.assertEqual(v["acres"], 7684)
        self.assertEqual(v["asof"], dt.datetime(2026, 12, 15, 12, 16, 9, tzinfo=MST))

    def test_aware_utc_record_time_converts_to_mst(self):
        raw = load_json("cap_opslakepleasant.json")
        raw["RecordTime"] = "2026-12-15T19:16:09Z"
        with mock.patch.object(refresh, "fetch_json", return_value=raw):
            v = refresh.get_cap()
        self.assertEqual(v["asof"], dt.datetime(2026, 12, 15, 12, 16, 9, tzinfo=MST))

    def test_out_of_range_cap_values_raise(self):
        for field, bad in (("LP_Elev", 1490.0), ("LP_Elev", 1715.0), ("LP_PercentFull", 105), ("LP_PercentFull", -1)):
            raw = load_json("cap_opslakepleasant.json")
            raw[field] = bad
            with mock.patch.object(refresh, "fetch_json", return_value=raw):
                with self.assertRaises(RuntimeError, msg=f"{field}={bad}"):
                    refresh.get_cap()


class SrpParsingTests(unittest.TestCase):
    def test_parses_saved_srp_html_fixture(self):
        html = load_text("srp_dwr.html")
        with mock.patch.object(refresh, "fetch", return_value=html):
            srp = refresh.get_srp()
        self.assertEqual(srp["date"], dt.date(2026, 12, 15))
        self.assertEqual(set(refresh.SRP_ROWS), {k for k in srp["lakes"] if not k.startswith("_")})
        r = srp["lakes"]["roosevelt"]
        self.assertEqual((r["pct"], r["elev"], r["stor"], r["below"], r["chg"]),
                         (84, 2133.19, 1390942.0, 17.81, 1825.0))
        c = srp["lakes"]["canyon"]
        self.assertEqual((c["pct"], c["elev"], c["stor"], c["below"], c["chg"]),
                         (32, 1605.19, 18215.0, 55.31, -4.0))
        self.assertEqual(srp["total"], {"pct": 80, "stor": 1843092.0, "chg": 47.0})
        self.assertEqual(srp["yearago"], 57)
        self.assertEqual(refresh.flow(srp, "Salt River at Roosevelt"), 412.0)
        self.assertEqual(refresh.flow(srp, "Tonto Creek"), 88.0)
        self.assertEqual(refresh.flow(srp, "Horseshoe"), 0.0)
        self.assertEqual(refresh.flow(srp, "Saguaro Lake"), 255.0)
        self.assertEqual(refresh.flow(srp, "Bartlett Lake"), 1140.0)
        self.assertIsNone(refresh.flow(srp, "Verde Below Tangle"))
        self.assertIsNone(refresh.flow(srp, "Nonexistent Gauge"))

    def test_srp_negative_system_change_and_fallback_below_when_rem_el_nr(self):
        html = load_text("srp_dwr.html").replace("<td>47 </td>", "<td>-227 </td>").replace("<td>17.81</td>", "<td>n/r</td>")
        with mock.patch.object(refresh, "fetch", return_value=html):
            srp = refresh.get_srp()
        self.assertEqual(srp["total"]["chg"], -227.0)
        self.assertAlmostEqual(srp["lakes"]["roosevelt"]["below"], 2151.0 - 2133.19, places=2)

    def test_srp_rejects_missing_date_tables_or_incomplete_rows(self):
        html = load_text("srp_dwr.html")
        with mock.patch.object(refresh, "fetch", return_value="<html>no date</html>"):
            with self.assertRaises(RuntimeError):
                refresh.get_srp()
        with mock.patch.object(refresh, "fetch", return_value="<script>var reportDate='12 15, 2026';</script><table></table>"):
            with self.assertRaises(RuntimeError):
                refresh.get_srp()
        broken_row = html.replace("<td>2,133.19</td>", "<td>n/r</td>")
        with mock.patch.object(refresh, "fetch", return_value=broken_row):
            with self.assertRaises(RuntimeError):
                refresh.get_srp()
        missing_lake = html.replace("Bartlett Lake", "Unknown Lake")
        with mock.patch.object(refresh, "fetch", return_value=missing_lake):
            with self.assertRaises(RuntimeError):
                refresh.get_srp()


class UsaceParsingTests(unittest.TestCase):
    def test_parses_saved_usace_fixtures_skipping_trailing_nulls(self):
        elev_doc = load_json("usace_alamo_elev.json")
        stor_doc = load_json("usace_alamo_stor.json")

        def fake_fetch_json(url, **kw):
            if "Alamo.Elev" in url:
                return elev_doc
            if "Alamo.Stor" in url:
                return stor_doc
            raise AssertionError(f"unexpected url: {url}")

        with mock.patch.object(refresh, "fetch_json", side_effect=fake_fetch_json):
            al = refresh.get_usace()
        self.assertAlmostEqual(al["elev"], 1134.07)
        self.assertAlmostEqual(al["stor"], 175114.0)
        self.assertEqual(al["pct"], round(175114.0 / refresh.ALAMO_CONSERVATION_AF * 100))
        self.assertEqual(al["pct_cons"], al["pct"])
        self.assertEqual(al["pct_raw"], round(175114.0 / refresh.ALAMO_TARGET_AF * 100))
        self.assertAlmostEqual(al["below"], refresh.ALAMO_CONSERVATION_FT - 1134.07, places=2)
        self.assertAlmostEqual(al["below_target"], refresh.ALAMO_TARGET_FT - 1134.07, places=2)
        self.assertEqual(al["asof"], dt.datetime(2026, 12, 15, 12, 0, 0, tzinfo=MST))

    def test_usace_flood_pool_above_conservation_not_clamped(self):
        elev_doc = {"values": [["2026-12-15T19:00:00Z", 1165.4, 0]]}
        stor_doc = {"values": [["2026-12-15T19:00:00Z", 350000.0, 0]]}
        with mock.patch.object(refresh, "fetch_json", side_effect=lambda u, **k: elev_doc if "Elev" in u else stor_doc):
            al = refresh.get_usace()
        self.assertGreater(al["pct"], 100)
        self.assertLess(al["below"], 0)
        self.assertAlmostEqual(al["below"], -5.0, places=2)

    def test_usace_rejects_empty_values_and_out_of_range_elev(self):
        with mock.patch.object(refresh, "fetch_json", return_value={"values": [["2026-12-15T19:00:00Z", None, 5]]}):
            with self.assertRaises(RuntimeError):
                refresh.get_usace()
        bad_elev = {"values": [["2026-12-15T19:00:00Z", 900.0, 0]]}
        stor_doc = load_json("usace_alamo_stor.json")
        with mock.patch.object(refresh, "fetch_json", side_effect=lambda u, **k: bad_elev if "Elev" in u else stor_doc):
            with self.assertRaises(RuntimeError):
                refresh.get_usace()


class NwsMetarUsnoParsingTests(unittest.TestCase):
    def test_nws_local_extracts_day_high_and_night_low(self):
        fc = load_json("nws_forecast.json")
        with mock.patch.object(refresh, "fetch_json", return_value=fc):
            self.assertEqual(refresh.nws_local("PSR", 154, 77), "65° / 42°")
        # Evening order: Tonight first, Tomorrow daytime second
        fc_eve = {"properties": {"periods": fc["properties"]["periods"][1:4]}}
        with mock.patch.object(refresh, "fetch_json", return_value=fc_eve):
            self.assertEqual(refresh.nws_local("PSR", 154, 77), "68° / 42°")
        # Missing nighttime period -> raises
        only_day = {"properties": {"periods": [p for p in fc["properties"]["periods"][:4] if p["isDaytime"]]}}
        with mock.patch.object(refresh, "fetch_json", return_value=only_day):
            with self.assertRaises(RuntimeError):
                refresh.nws_local("PSR", 154, 77)

    def test_parse_metar_and_baro_from_saved_fixture(self):
        raw = load_text("kphx_metar.txt")
        now_utc = dt.datetime(2026, 12, 15, 17, 15, tzinfo=dt.timezone.utc)
        obs = refresh.parse_metar(raw, now=now_utc)
        # Non-KPHX (KDVT) and comment lines ignored
        self.assertEqual(len(obs), 7)
        # Sorted oldest -> newest in MST
        self.assertTrue(all(obs[i]["t"] <= obs[i + 1]["t"] for i in range(len(obs) - 1)))
        # 151051Z: 00/M05 -> 32 F, 00000KT -> 0 mph, A3010 -> 30.10
        m_zero = [o for o in obs if o["t"] == dt.datetime(2026, 12, 15, 3, 51, tzinfo=MST)][0]
        self.assertEqual((m_zero["temp"], m_zero["wind_mph"], m_zero["alt"]), (32, 0, 30.10))
        # 151351Z: VRB04KT -> 5 mph, VRB
        m_vrb = [o for o in obs if o["t"] == dt.datetime(2026, 12, 15, 6, 51, tzinfo=MST)][0]
        self.assertEqual((m_vrb["wind_dir"], m_vrb["wind_mph"]), ("VRB", 5))
        # 151651Z: 24012G20KT -> WSW, round(12 * 1.15078) = 14 mph; 12C -> 54F; A3002 -> 30.02
        latest = obs[-1]
        self.assertEqual((latest["wind_dir"], latest["wind_mph"], latest["temp"], latest["alt"]),
                         ("WSW", 14, 54, 30.02))
        bn = refresh.baro(obs)
        self.assertEqual(bn["now_inhg"], 30.02)
        self.assertEqual(bn["trend_6h_inhg"], -0.08)   # 30.02 - 30.10 (1051Z is 6h before 1651Z)
        self.assertEqual(bn["trend_24h_inhg"], -0.16)  # 30.02 - 30.18 (141651Z is 24h before 1651Z)
        self.assertEqual(bn["trend_label"], "falling-fast")

    def test_parse_metar_month_rollover_negative_c_and_eol_temp(self):
        raw = "KPHX 282351Z 35010KT 10SM CLR M05/M10\nKPHX 010051Z 01008KT 10SM CLR M00/M04 A3000"
        now_utc = dt.datetime(2027, 3, 1, 1, 10, tzinfo=dt.timezone.utc)
        obs = refresh.parse_metar(raw, now=now_utc)
        self.assertEqual(len(obs), 2)
        # 2027-02-28 23:51 UTC -> 2027-02-28 16:51 MST; -5 C -> 23 F
        self.assertEqual(obs[0]["t"], dt.datetime(2027, 2, 28, 16, 51, tzinfo=MST))
        self.assertEqual(obs[0]["temp"], 23)
        # M00 -> 32 F
        self.assertEqual(obs[1]["temp"], 32)
        with self.assertRaises(RuntimeError):
            refresh.baro([obs[0]])  # no altimeter

    def test_usno_parses_saved_fixture_and_missing_events(self):
        raw = load_json("usno_oneday.json")
        with mock.patch.object(refresh, "fetch_json", return_value=raw):
            u = refresh.usno(dt.date(2026, 12, 15))
        self.assertEqual(u, {
            "sunrise": "07:24", "sunset": "17:22", "moonrise": "11:18",
            "moonset": "22:33", "upper": "16:52", "phase": "Waxing Crescent", "illum": 37,
        })
        raw_no_upper = copy.deepcopy(raw)
        raw_no_upper["properties"]["data"]["moondata"] = [{"phen": "Rise", "time": "23:55"}]
        raw_no_upper["properties"]["data"]["fracillum"] = None
        with mock.patch.object(refresh, "fetch_json", return_value=raw_no_upper):
            u2 = refresh.usno(dt.date(2026, 12, 16))
        self.assertIsNone(u2["upper"])
        self.assertIsNone(u2["moonset"])
        self.assertEqual(u2["illum"], 0)


class WeatherJsonAndBuildBsTests(unittest.TestCase):
    def setUp(self):
        self.saved = (refresh.NOW, refresh.TODAY)
        refresh.NOW = dt.datetime(2026, 12, 15, 10, 15, tzinfo=MST)
        refresh.TODAY = refresh.NOW.date()

    def tearDown(self):
        refresh.NOW, refresh.TODAY = self.saved

    def test_fetch_weather_json_validates_schema(self):
        payload = (FIX / "weather_json.json").read_bytes()

        class FakeResp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        with mock.patch("urllib.request.urlopen", return_value=FakeResp(payload)):
            doc = refresh.fetch_weather_json(tries=1)
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(len(doc["lakes"]), 7)

        bad = json.dumps({"schema_version": 2, "lakes": []}).encode()
        with mock.patch("urllib.request.urlopen", return_value=FakeResp(bad)):
            with self.assertRaises(RuntimeError):
                refresh.fetch_weather_json(tries=1)

    def test_daily_from_weather_maps_fields_and_handles_afternoon_nulls(self):
        wdoc = load_json("weather_json.json")
        by_key = {lk["key"]: lk for lk in wdoc["lakes"]}
        pl = refresh.daily_from_weather(by_key["pleasant"])
        self.assertTrue(emitter.daily_ok(pl))
        self.assertEqual(pl["time"][0], "2026-12-15")
        self.assertEqual(len(pl["time"]), 7)
        self.assertEqual(pl["wind_direction_10m_dominant"], [225, 337, 270, 247, 315, 22, None])
        # Sunny=0, Mostly Clear=1, Partly Cloudy=2, Sunny then Slight Chance Showers=2,
        # Chance Light Rain=61, Patchy Fog=45, "" with sky_pct_avg=10 -> 0
        self.assertEqual(pl["weather_code"], [0, 1, 2, 2, 61, 45, 0])

        # Roosevelt has hi_f=None on day 0 (after NWS switches to "Tonight") -> allowed
        ro = refresh.daily_from_weather(by_key["roosevelt"])
        self.assertIsNone(ro["temperature_2m_max"][0])
        self.assertEqual(ro["weather_code"][3], 95)  # "Sunny then Chance Showers And Thunderstorms"

        # Canyon has 5 of 7 days -> accepted, missing days become None
        ca = refresh.daily_from_weather(by_key["canyon"])
        self.assertTrue(emitter.daily_ok(ca))
        self.assertIsNone(ca["temperature_2m_max"][5])
        self.assertIsNone(ca["weather_code"][6])

        # Fewer than 5 days covering this week -> raises ValueError
        short = copy.deepcopy(by_key["canyon"])
        short["daily"] = short["daily"][:4]
        with self.assertRaises(ValueError):
            refresh.daily_from_weather(short)

    def test_build_bs_end_to_end_with_saved_fixtures_and_p1d_duration(self):
        fc = load_json("nws_forecast.json")
        hr = load_json("nws_hourly.json")
        grid = load_json("nws_gridpoint.json")
        metar = load_text("kphx_metar.txt")
        usno_raw = load_json("usno_oneday.json")
        usno_no_upper = copy.deepcopy(usno_raw)
        usno_no_upper["properties"]["data"]["moondata"] = [
            {"phen": "Rise", "time": "12:05"}, {"phen": "Set", "time": "23:20"}
        ]

        def fake_fetch_json(url, **kw):
            if url.endswith("/forecast/hourly"):
                return hr
            if url.endswith("/forecast"):
                return fc
            if url.endswith("/PSR/165,59"):
                return grid
            if "aa.usno.navy.mil" in url:
                return usno_no_upper if "date=2026-12-16" in url else usno_raw
            raise AssertionError(f"unexpected json url: {url}")

        def fake_fetch(url, **kw):
            if "aviationweather.gov" in url:
                return metar
            raise AssertionError(f"unexpected text url: {url}")

        now_utc = refresh.NOW.astimezone(dt.timezone.utc)
        orig_parse_metar = refresh.parse_metar
        with mock.patch.object(refresh, "fetch_json", side_effect=fake_fetch_json), \
             mock.patch.object(refresh, "fetch", side_effect=fake_fetch), \
             mock.patch.object(refresh, "parse_metar", side_effect=lambda raw: orig_parse_metar(raw, now=now_utc)):
            bs = refresh.build_bs(None)

        self.assertEqual(bs["today_date"], "2026-12-15")
        self.assertEqual(len(bs["today_hourly"]), 18)  # hours 6..23
        self.assertEqual([e["h"] for e in bs["today_hourly"]], list(range(6, 24)))
        # Past hours (6..9) use KPHX METAR observations; hour 10+ use NWS hourly forecast
        by_h = {e["h"]: e for e in bs["today_hourly"]}
        self.assertEqual(by_h[6]["temp"], 43)   # 06C -> 43F from METAR 151351Z
        self.assertEqual(by_h[9]["temp"], 54)   # 12C -> 54F from METAR 151651Z
        self.assertEqual(by_h[10]["temp"], 55)  # NWS hourly 10:00
        self.assertEqual(by_h[14]["temp"], 65)  # NWS hourly 14:00
        # Null skyCover at 19:00 defaults cleanly to 0 without crashing
        self.assertEqual(by_h[19]["cloud_pct"], 0)
        # 2026-12-16 P1D (24h, value=30) must NOT bleed into 2026-12-17 00:00 (25th hour bug fixed)
        self.assertEqual(len(bs["by_day"]), 7)
        self.assertEqual(bs["by_day"][1]["cloud_pct_avg"], 30)
        self.assertEqual(bs["by_day"][2]["cloud_pct_avg"], 50)
        # 2026-12-16 missing Upper Transit derived from 2026-12-15 (16:52 + 50 min = 17:42)
        self.assertEqual(bs["by_day"][1]["moon_upper"], "17:42")
        self.assertEqual(bs["by_day"][1]["moon_lower"], "06:07")  # (17:42 + 745 min) % 1440
        # Today uses KPHX baro (-0.08 / -0.16 -> pre-front); future days have stable pressure
        self.assertEqual(bs["by_day"][0]["front_phase"], "pre-front")
        self.assertEqual(bs["by_day"][0]["press_label"], "falling-fast")
        self.assertEqual(bs["by_day"][1]["front_phase"], "stable")
        self.assertEqual(bs["by_day"][1]["press_label"], "stable")


if __name__ == "__main__":
    unittest.main()
