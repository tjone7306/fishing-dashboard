"""Statewide bite scores + hour-by-hour best times (scripts/bite_statewide.py).

python3 -m unittest discover -s tests

Parity: tests/fixtures/bite-score-fixture.json is a read-only copy of the app's
LakeGlanceTests/Fixtures/bite-score-fixture.json (b4ufish-chips-bites 81b1bef, build 43), which the
app's Swift BiteScore.scoreDay must reproduce. Here the Python original score_day() must reproduce it
too, so the server-side per-lake scores and the app's on-phone scores come from the same function.
"""
import datetime as dt
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import bite_statewide as bsw  # noqa: E402
import refresh  # noqa: E402  (no network at import)

MST = bsw.MST
FIX = os.path.join(ROOT, "tests", "fixtures", "bite-score-fixture.json")
FEED_NOW = dt.datetime(2026, 12, 5, 4, 31, 41, tzinfo=dt.timezone.utc)  # 2026-12-04 21:31 MST


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


PHX_ASTRO = {"2026-12-04": dict(sunrise="07:17", sunset="17:20", moon_upper="08:54", moon_lower="21:19",
                                moonrise="03:17", moonset="14:25", moon_phase="Waning Crescent")}


def synth_snap(now, p_now, p6, p24, wind, deg, cloud, high, low, days=7):
    """The app test's snapshot(): 72 hourly points from the previous Phoenix midnight, pressure
    p_now except the hours nearest now-6h / now-24h (BiteScoreParityTests.snapshot)."""
    today = now.astimezone(MST).date()
    start = dt.datetime(today.year, today.month, today.day, tzinfo=MST) - dt.timedelta(days=1)
    hours = []
    for i in range(72):
        t = start + dt.timedelta(hours=i)
        p = p_now
        if abs((t - (now - dt.timedelta(hours=6))).total_seconds()) < 1800:
            p = p6
        if abs((t - (now - dt.timedelta(hours=24))).total_seconds()) < 1800:
            p = p24
        hours.append(dict(t=t, temp=(high + low) / 2, wind=wind, deg=deg, cloud=cloud, p=p, precip=0))
    dd = {(today + dt.timedelta(days=k)).isoformat(): {"hi_f": high, "lo_f": low, "wind_dir": None}
          for k in range(days)}
    return dict(hours=hours, current_p=p_now, days=dd)


class ScoreDayParity(unittest.TestCase):
    def test_python_score_day_reproduces_the_app_fixture(self):
        f = load(FIX)
        self.assertGreaterEqual(len(f["cases"]), 40)
        for c in f["cases"]:
            i = dict(c["input"])
            i["_date"] = dt.date.fromisoformat(i["date"])
            fp = bsw.front_phase(i["_t24"])
            self.assertEqual(fp, c["front_phase"], c["name"])
            self.assertEqual(bsw.trend_label(i["_t6"]), c["press_label"], c["name"])
            i.update(front_phase=fp, press_label=c["press_label"], press_context=bsw.FRONT_CTX[fp])
            r = refresh.score_day(i)
            e = c["expected"]
            self.assertEqual((r["score"], r["tier"], r["verdict"], r["best_window"], r["reason"]),
                             (e["score"], e["tier"], e["verdict"], e["best_window"], e["reason"]), c["name"])

    def test_fixture_covers_every_band_edge(self):
        scores = {c["expected"]["score"] for c in load(FIX)["cases"]}
        for edge in (34, 35, 54, 55, 69, 70, 84, 85):
            self.assertIn(edge, scores)

    def test_helpers_match_refresh(self):
        for t in (-0.2, -0.05, -0.02, 0, 0.01, 0.05, 0.06):
            self.assertEqual(bsw.trend_label(t), refresh.trend_label(t))
        for d in (0, 11, 12, 250, 355, 359.9):
            self.assertEqual(bsw.deg2dir(d), refresh.deg2dir(d))
        for m in (474, -30, 725, 0, 1439):
            self.assertEqual(bsw.hm12(m), refresh.ampm(m))
            self.assertEqual(bsw.mfmt(m), refresh.mfmt(m))


class EngineRecipeParity(unittest.TestCase):
    """Same cases as the app's BiteScoreParityTests engine tests (BiteEngine.dayInput)."""

    def test_phoenix_kphx_inputs_reproduce_the_feed_score(self):
        s = synth_snap(FEED_NOW, 29.93, 29.89, 29.99, wind=0, deg=None, cloud=66, high=66, low=46)
        i = bsw.day_input("2026-12-04", s, PHX_ASTRO["2026-12-04"], FEED_NOW)
        self.assertEqual((i["_t6"], i["_t24"]), (0.04, -0.06))
        self.assertEqual((i["moon_upper"], i["moon_lower"]), ("08:54", "21:19"))
        self.assertEqual((i["wind_dir"], i["wind_mph"], i["cloud_pct_avg"]), ("", 0, 66))
        r = refresh.score_day(dict(i))
        self.assertEqual(r["score"], 52)
        self.assertEqual(r["verdict"], "Tough day")
        self.assertEqual(r["reason"], "Rising pressure (no front) + waning crescent overhead window near dawn/dusk")
        self.assertEqual(r["best_window"], "7:54 AM – 9:54 AM")

    def test_lake_weather_changes_the_score(self):
        p = synth_snap(FEED_NOW, 29.93, 29.89, 29.99, wind=7, deg=225, cloud=66, high=66, low=46)
        m = synth_snap(FEED_NOW, 30.02, 30.04, 30.02, wind=12, deg=20, cloud=5, high=58, low=41)
        a = refresh.score_day(bsw.day_input("2026-12-04", p, PHX_ASTRO["2026-12-04"], FEED_NOW))
        b = refresh.score_day(bsw.day_input("2026-12-04", m, PHX_ASTRO["2026-12-04"], FEED_NOW))
        self.assertNotEqual(a["score"], b["score"])
        i = bsw.day_input("2026-12-04", p, PHX_ASTRO["2026-12-04"], FEED_NOW)
        self.assertEqual((i["wind_dir"], i["wind_mph"]), ("SW", 7))

    def test_forecast_day_has_flat_pressure_and_quarter_rate(self):
        s = synth_snap(FEED_NOW, 29.93, 29.89, 29.99, wind=7, deg=225, cloud=10, high=70, low=50)
        astro = dict(PHX_ASTRO["2026-12-04"])
        i = bsw.day_input("2026-12-05", s, astro, FEED_NOW)
        # noon today vs noon yesterday are both p_now in the synthetic snapshot
        self.assertEqual((i["_t24"], i["_t6"], i["front_phase"]), (0.0, 0.0, "stable"))

    def test_no_astro_or_no_temps_means_no_score(self):
        s = synth_snap(FEED_NOW, 29.93, 29.89, 29.99, wind=7, deg=225, cloud=10, high=70, low=50)
        self.assertIsNone(bsw.day_input("2026-12-04", s, None, FEED_NOW))
        s["days"] = {}
        s["hours"] = [dict(h, temp=None) for h in s["hours"]]
        self.assertIsNone(bsw.day_input("2026-12-04", s, PHX_ASTRO["2026-12-04"], FEED_NOW))


def wx_block(key, now, wind=8, deg=225, sky=40, temp=70, p_hist=29.95, lat=33.45, lon=-112.07):
    """A weather.json lake block: 24 h observed_history before now, hourly forecast for 7 days.
    lat / lon default to refresh.py's USNO Phoenix point (round 5: sun/moon come from them)."""
    first = now.replace(minute=0, second=0, microsecond=0) + dt.timedelta(hours=1)
    hist = [{"time": (now - dt.timedelta(hours=k)).isoformat(), "pressure_inhg": p_hist, "wind_mph": 3,
             "wind_dir_deg": 200} for k in range(24, 0, -1)]
    hourly = [{"time": (first + dt.timedelta(hours=k)).isoformat(), "temp_f": temp, "wind_mph": wind,
               "wind_dir_deg": deg, "sky_pct": sky, "precip_pct": 0} for k in range(156)]
    today = now.astimezone(MST).date()
    daily = [{"date": (today + dt.timedelta(days=k)).isoformat(), "hi_f": temp + 5, "lo_f": temp - 15,
              "wind_dir": "SW"} for k in range(7)]
    return {"key": key, "lat": lat, "lon": lon, "updated_at": now.isoformat(), "stale": False,
            "observed": {"pressure_inhg": p_hist},
            "observed_history": hist, "hourly": hourly, "daily": daily}


class HourByHour(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 13, 6, 10, tzinfo=MST)
    ASTRO = {"2026-12-13": dict(sunrise="07:24", sunset="17:21", moon_upper="16:10", moon_lower="04:35",
                                moonrise="10:50", moonset="21:36", moon_phase="Waxing Crescent")}

    def test_snapshot_puts_history_before_forecast_and_forecast_has_no_pressure(self):
        s = bsw.snapshot(wx_block("pleasant", self.NOW))
        fc = [h for h in s["hours"] if h["temp"] is not None]
        hist = [h for h in s["hours"] if h["temp"] is None]
        self.assertTrue(all(h["p"] is None for h in fc))
        self.assertTrue(all(h["p"] == 29.95 for h in hist))
        self.assertLess(hist[-1]["t"], fc[0]["t"])

    def test_hour_index_rewards_solunar_and_light_and_penalises_wind(self):
        a = self.ASTRO["2026-12-13"]
        calm = {"wind": 8, "cloud": 40, "temp": 70}
        peak, kind, why = bsw.hour_index(16, a, calm)  # overhead major 15:10-17:10, sunset 17:21
        mid, _, _ = bsw.hour_index(13, a, calm)
        self.assertEqual(kind, "major")
        self.assertIn("near sunset", why)
        self.assertGreater(peak, mid)
        windy, _, why_w = bsw.hour_index(16, a, {"wind": 25, "cloud": 40, "temp": 70})
        self.assertLess(windy, peak)
        self.assertIn("windy", why_w)
        hot, _, why_h = bsw.hour_index(16, a, {"wind": 8, "cloud": 40, "temp": 104})
        self.assertLess(hot, peak)
        self.assertIn("hot", why_h)
        for h in range(bsw.HOUR_FIRST, bsw.HOUR_LAST + 1):
            self.assertTrue(0 <= bsw.hour_index(h, a, calm)[0] <= 100)

    def test_best_hours_are_two_non_overlapping_windows_from_now_on(self):
        s = bsw.snapshot(wx_block("pleasant", self.NOW))
        rows = bsw.hour_rows("2026-12-13", s, self.ASTRO["2026-12-13"], self.NOW)
        self.assertTrue(rows)
        self.assertGreaterEqual(rows[0]["h"], 6)  # 05:00 hour is over at 06:10
        best = bsw.best_hours("2026-12-13", rows)
        self.assertEqual(len(best), 2)
        self.assertGreaterEqual(best[0]["index"], best[1]["index"])
        s0, s1 = int(best[0]["start"][11:13]), int(best[1]["start"][11:13])
        self.assertGreaterEqual(abs(s0 - s1), 2)
        self.assertEqual(best[0]["start"], "2026-12-13T15:00:00-07:00")  # overhead major + sunset
        self.assertEqual(best[0]["text"], "3:00 PM – 5:00 PM")
        later = bsw.hour_rows("2026-12-13", s, self.ASTRO["2026-12-13"], self.NOW.replace(hour=20, minute=5))
        self.assertEqual([r["h"] for r in later], [20, 21])

    def test_best_hours_handles_short_days(self):
        self.assertEqual(bsw.best_hours("2026-12-13", []), [])
        one = [{"h": 21, "index": 50, "why": []}]
        self.assertEqual(bsw.best_hours("2026-12-13", one), [])


class Build(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 13, 6, 10, tzinfo=MST)

    def test_lakes_json_has_the_seven_lakes_and_no_patch(self):
        keys = [lk["key"] for lk in load(os.path.join(ROOT, "lakes.json"))["lakes"]]
        self.assertEqual(sorted(keys), sorted(refresh.LAKES7))
        self.assertEqual(len(keys), 7)
        self.assertNotIn("jojoba", keys)

    def test_build_scores_every_lake_and_ranks_today(self):
        lakes = [("pleasant", "Lake Pleasant"), ("roosevelt", "Roosevelt Lake"), ("alamo", "Alamo Lake")]
        wdoc = {"lakes": [wx_block("pleasant", self.NOW, wind=8, sky=60),
                          wx_block("roosevelt", self.NOW, wind=25, sky=0, temp=50)]}
        astro = HourByHour.ASTRO
        doc = bsw.build(wdoc, astro, self.NOW, refresh.score_day, lakes, 34)
        bsw.validate(doc)
        by = {l["key"]: l for l in doc["lakes"]}
        self.assertTrue(by["pleasant"]["ok"])
        self.assertFalse(by["alamo"]["ok"])  # missing from weather.json: nothing invented
        self.assertEqual(by["alamo"]["days"], [])
        self.assertEqual(by["alamo"]["unavailable"], "Score unavailable: no weather data for this lake")
        self.assertEqual(len(by["pleasant"]["days"]), 7)  # round 5: sun/moon computed for all 7 days
        self.assertEqual(doc["astro_check"]["max_diff_min"], 0)  # sunmoon.py at Phoenix == these USNO rows
        self.assertEqual([r["key"] for r in doc["ranking_today"]][0], "pleasant")
        self.assertGreater(by["pleasant"]["days"][0]["score"], by["roosevelt"]["days"][0]["score"])
        self.assertEqual(doc["phoenix_wide_score_today"], 34)
        json.loads(bsw.dumps(doc))

    def test_validate_rejects_bad_scores(self):
        bad = {"schema_version": 1, "lakes": [{"key": "x", "days": [{"date": "d", "score": 101, "tier": "peak",
                                                                    "hours": [], "best_hours": []}]}]}
        with self.assertRaises(ValueError):
            bsw.validate(bad)

    def test_astro_from_fishing_today_round_trips_the_live_feed(self):
        ft = load(os.path.join(ROOT, "lakes.json"))["fishing_today"]
        a = bsw.astro_from_fishing_today(ft)
        self.assertEqual(len(a), 1)
        (ds, v), = a.items()
        self.assertEqual(v["sunrise"], ft["sunrise"][11:16])
        if v["moon_upper"]:
            w = bsw.solunar_windows(v)
            starts = {bsw.mfmt(s) for k, s, e, l in w}
            for m in (ft["solunar"]["major"] + ft["solunar"]["minor"]):
                self.assertIn(m["start"][11:16], starts)

    def test_refresh_hook_never_raises(self):
        old = refresh.WEATHER_DOC
        try:
            refresh.WEATHER_DOC = None
            refresh.write_bite_statewide({"lakes": []}, {"by_day": []})  # logs a WARN, returns
        finally:
            refresh.WEATHER_DOC = old

    def test_branch_sample_file_is_valid(self):
        p = os.path.join(ROOT, bsw.OUT_REL)
        if os.path.exists(p):
            doc = load(p)
            bsw.validate(doc)
            self.assertEqual(doc["lake_count"], 15)

class SameBestWindowFinding(unittest.TestCase):
    """Round 3: every lake showed "Best 3:00 PM - 5:00 PM" on Dec 13 2026 (a real limit, not a bug: the
    hour index is mostly solunar + sunrise/sunset, windows are whole hours). Round 5: 15 lakes, each with
    its own sun/moon times; they now spread ~25 min across the state and the top window can differ."""

    def setUp(self):
        with open(os.path.join(ROOT, "lake", "az", "bite-statewide.json")) as f:
            self.doc = json.load(f)

    def _best(self, rows, astro):
        rr = [dict(r, index=bsw.hour_index(r["h"], astro, {"wind": r["wind_mph"], "cloud": r["sky_pct"],
                                                           "temp": r["temp_f"]})[0]) for r in rows]
        return bsw.best_hours(self.doc["today"], rr)

    def _shift(self, astro, minutes):
        a = dict(astro)
        for k in ("sunrise", "sunset", "moon_upper", "moon_lower", "moonrise", "moonset"):
            if a.get(k):
                a[k] = bsw.mfmt(round(bsw.tmin(a[k]) + minutes))
        return a

    def test_lakes_have_different_weather(self):
        winds = {tuple(r["wind_mph"] for r in l["days"][0]["hours"]) for l in self.doc["lakes"]}
        self.assertGreater(len(winds), 3, "per-lake weather really differs")
        seconds = {l["days"][0]["best_hours"][1]["text"] for l in self.doc["lakes"]}
        self.assertGreater(len(seconds), 1, "second-best windows differ, so lakes are not sharing one data set")

    def test_statewide_sun_and_moon_spread_is_not_just_minutes(self):
        today = [l["days"][0]["astro"] for l in self.doc["lakes"]]
        rise = [bsw.tmin(a["sunrise"]) for a in today]
        self.assertGreaterEqual(max(rise) - min(rise), 20)  # Lyman ~07:15 to Lake Mead ~07:40
        # The live file is regenerated every day and some days every lake really does share one best
        # window, so the "top window can differ" finding is checked on the saved Dec 13 sample.
        with open(os.path.join(ROOT, "paid", "test", "fixtures", "bite-statewide-2026-12-13.json")) as f:
            sample = json.load(f)
        tops = {l["days"][0]["best_hours"][0]["text"] for l in sample["lakes"]}
        self.assertGreater(len(tops), 1, "Dec 13 sample: Lake Mohave's best window differs from the rest")

    def test_best_hours_does_follow_the_inputs(self):
        d = self.doc["lakes"][0]["days"][0]
        self.assertNotEqual(self._best(d["hours"], self._shift(d["astro"], -240))[0]["text"],
                            self._best(d["hours"], d["astro"])[0]["text"])


if __name__ == "__main__":
    unittest.main()
