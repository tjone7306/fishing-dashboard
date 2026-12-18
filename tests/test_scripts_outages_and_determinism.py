"""Offline tests for upstream outage handling, emit_lakes_json.py determinism, and emit_* scripts.

Tests:
  * Upstream outages in refresh.main() on isolated temp copies of the site (zero network):
      - CAP outage next day: Pleasant keeps last-good level, POSITIVE below_full_ft, ORIGINAL
        data_as_of (never invents today's date), source_ok=False, stale=True, is_live=False,
        last-good flows with stale=True; watershed.json keeps SRP with null CAP basin.
      - SRP outage next day: all 5 SRP lakes keep last-good values with POSITIVE below_full_ft,
        original data_as_of, source_ok=False, stale=True; watershed.json left untouched.
      - USACE outage next day (+ "at full" card case): Alamo keeps last-good values, exact 2-dp
        below_full_ft, original ISO data_as_of (never invents today's date from "USACE · today"),
        and preserves its 4 conservation/target fields.
      - All 7 lake sources fail -> Abort, writes nothing.
      - Core weather (build_bs) fails -> Abort, writes nothing.
      - NWS local forecast fails -> lake card keeps last-good wx, refresh succeeds.
      - weather.json fails (lake_dailies) -> reuses valid previous daily covering today, drops
        expired/malformed previous daily to null (never invents).
      - Public-page forbidden content guard aborts before writing.
  * Deterministic byte-for-byte output of emit_lakes_json.py (emit + add_extras + CLI),
    below_full_ft card sign parsing, parse_badge_asof / year_for, fishing_today sanitization,
    ramps.json validation, and validate() rejection cases.
  * Offline tests for emit_guides_json.py and emit_watershed_json.py.
"""
from __future__ import annotations

import copy
import datetime as dt
import json
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "scripts"
sys.path.insert(0, str(ROOT / "scripts"))
import emit_guides_json  # noqa: E402
import emit_lakes_json as emitter  # noqa: E402
import emit_watershed_json  # noqa: E402
import refresh  # noqa: E402
import wind  # noqa: E402

MST = refresh.MST

SITE_COPY = [
    "index.html", "lake", "privacy", "add-to-home", "widgets", "lakes.json",
    "tournaments.json", "guides.json", "watershed.json", "sitemap.xml",
    "robots.txt", "manifest.webmanifest", "googled43ffc228b61c489.html",
    "og-b4u-v2.png", "og-b4u.png", "favicon.svg", "favicon-16.png", "favicon-32.png",
    "icon-192.png", "icon-limitlock-104.png", "icon-b4u-192.png", "icon-b4u-512.png",
    "apple-touch-icon-b4u.png", "pv.js", "sw.js", "habitat", "cst-logo.png",
    "cst-sale-bubble.js", "assets",
]


def _make_site_copy(dst: Path):
    for name in SITE_COPY:
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, dst / name)
        elif src.is_file():
            shutil.copy(src, dst / name)


def _synthetic_bs(now: dt.datetime):
    today = now.date()
    by_day = []
    for k in range(7):
        dd = today + dt.timedelta(days=k)
        row = dict(
            date=dd.isoformat(), label=dd.strftime("%a"), is_today=(k == 0),
            high_f=65 + k, low_f=42, wind_dir="SW", wind_mph=7, cloud_pct_avg=10,
            narrative="Sunny", moon_phase="Waxing Crescent", moon_illum_pct=37,
            moon_upper="16:52", moon_lower="05:17", moonrise="11:18", moonset="22:33",
            sunrise="07:24", sunset="17:22", press_label="stable", press_context="no front",
            front_phase="stable",
        )
        row.update(refresh.score_day({**row, "_t6": 0.0, "_t24": 0.0, "_date": dd}))
        by_day.append(row)
    hourly = [dict(h=h, temp=44 + h, wind_mph=5, wind_dir="SW", cloud_pct=10) for h in range(6, 24)]
    return dict(
        generated=now.isoformat(timespec="seconds"), version=2, today_date=today.isoformat(),
        baro_now=dict(now_inhg=30.08, trend_6h_inhg=0.0, trend_24h_inhg=0.0, trend_label="stable"),
        today_hourly=hourly, by_day=by_day,
    )


def _fixture_cap(now: dt.datetime):
    raw = json.loads((FIX / "cap_opslakepleasant.json").read_text(encoding="utf-8"))
    raw["RecordTime"] = (now - dt.timedelta(minutes=12)).strftime("%Y-%m-%dT%H:%M:%S")
    with mock.patch.object(refresh, "fetch_json", return_value=raw):
        return refresh.get_cap()


def _fixture_srp(today: dt.date):
    html = (FIX / "srp_dwr.html").read_text(encoding="utf-8")
    html = re.sub(r"var reportDate\s*=\s*'[^']+'", f"var reportDate = '{today:%m %d, %Y}'", html)
    with mock.patch.object(refresh, "fetch", return_value=html):
        return refresh.get_srp()


def _fixture_usace(now: dt.datetime):
    e = json.loads((FIX / "usace_alamo_elev.json").read_text(encoding="utf-8"))
    s = json.loads((FIX / "usace_alamo_stor.json").read_text(encoding="utf-8"))
    ts = (now - dt.timedelta(minutes=30)).astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    e["values"][-2][0] = ts
    s["values"][-2][0] = ts
    with mock.patch.object(refresh, "fetch_json", side_effect=lambda u, **k: e if "Elev" in u else s):
        return refresh.get_usace()


class UpstreamOutageTests(unittest.TestCase):
    def _run_refresh(self, site: Path, run_now: dt.datetime, *,
                     cap_fn=None, srp_fn=None, usace_fn=None,
                     nws_fn=None, bs_fn=None, wx_fn=None):
        def no_net(*a, **k):
            raise AssertionError("offline outage test tried to access network")

        cap_val = _fixture_cap(run_now) if cap_fn is None else None
        srp_val = _fixture_srp(run_now.date()) if srp_fn is None else None
        usace_val = _fixture_usace(run_now) if usace_fn is None else None
        cap_fn = cap_fn or (lambda: cap_val)
        srp_fn = srp_fn or (lambda: srp_val)
        usace_fn = usace_fn or (lambda: usace_val)
        nws_fn = nws_fn or (lambda office, gx, gy: "65° / 42°")
        bs_fn = bs_fn or (lambda old: _synthetic_bs(run_now))
        wx_fn = wx_fn or (lambda *a, **k: (_ for _ in ()).throw(RuntimeError("offline: no weather.json")))

        with mock.patch.object(refresh, "ROOT", site), \
             mock.patch.object(refresh, "NOW", run_now), \
             mock.patch.object(refresh, "TODAY", run_now.date()), \
             mock.patch.object(refresh, "WEATHER_DOC", None), \
             mock.patch.object(refresh, "get_cap", side_effect=cap_fn), \
             mock.patch.object(refresh, "get_srp", side_effect=srp_fn), \
             mock.patch.object(refresh, "get_usace", side_effect=usace_fn), \
             mock.patch.object(refresh, "nws_local", side_effect=nws_fn), \
             mock.patch.object(refresh, "build_bs", side_effect=bs_fn), \
             mock.patch.object(refresh, "fetch_weather_json", side_effect=wx_fn), \
             mock.patch.object(refresh, "fetch", side_effect=no_net), \
             mock.patch.object(wind, "compute_all", return_value={}), \
             mock.patch.object(emit_guides_json, "ROOT", site), \
             mock.patch.object(emit_guides_json, "OUT", site / "guides.json"), \
             mock.patch.object(emit_watershed_json, "OUT", site / "watershed.json"):
            return refresh.main()

    def test_cap_outage_next_day_preserves_timestamp_positive_below_and_not_live(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            prev_lakes = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}
            prev_pl = prev_lakes["pleasant"]
            next_day = dt.datetime(2026, 12, 16, 14, 0, tzinfo=MST)

            rc = self._run_refresh(site, next_day, cap_fn=lambda: (_ for _ in ()).throw(RuntimeError("CAP 503")))
            self.assertEqual(rc, 0)

            after = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}
            pl = after["pleasant"]
            self.assertFalse(pl["source_ok"])
            self.assertTrue(pl["stale"])
            self.assertFalse(pl["is_live"])
            # Must keep exact last-good elevation, POSITIVE below_full_ft, and ORIGINAL data_as_of
            self.assertEqual(pl["elevation_ft"], prev_pl["elevation_ft"])
            self.assertEqual(pl["below_full_ft"], prev_pl["below_full_ft"])
            self.assertGreater(pl["below_full_ft"], 0)
            self.assertEqual(pl["data_as_of"], prev_pl["data_as_of"])
            # Flows carry over last good numbers with stale=True and original as_of
            self.assertEqual(pl["flows"]["inflow_cfs"], prev_pl["flows"]["inflow_cfs"])
            self.assertEqual(pl["flows"]["outflow_cfs"], prev_pl["flows"]["outflow_cfs"])
            self.assertEqual(pl["flows"]["as_of"], prev_pl["data_as_of"])
            self.assertTrue(pl["flows"]["stale"])
            # Healthy sources still updated
            self.assertTrue(after["roosevelt"]["source_ok"])
            self.assertTrue(after["alamo"]["source_ok"])
            # watershed.json updated SRP, with CAP basin all-null (never invented)
            ws = json.loads((site / "watershed.json").read_text())
            cap_b = [b for b in ws["basins"] if b["key"] == "cap"][0]
            self.assertIsNone(cap_b["storage_af"])
            self.assertIsNone(cap_b["pct_full"])
            self.assertIsNone(cap_b["as_of"])

    def test_srp_outage_next_day_preserves_all_five_lakes_and_leaves_watershed_untouched(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            prev_lakes = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}
            ws_before = (site / "watershed.json").read_bytes()
            next_day = dt.datetime(2026, 12, 16, 14, 0, tzinfo=MST)

            rc = self._run_refresh(site, next_day, srp_fn=lambda: (_ for _ in ()).throw(RuntimeError("SRP timeout")))
            self.assertEqual(rc, 0)

            after = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}
            for k in ("roosevelt", "apache", "canyon", "saguaro", "bartlett"):
                self.assertFalse(after[k]["source_ok"], k)
                self.assertTrue(after[k]["stale"], k)
                self.assertEqual(after[k]["elevation_ft"], prev_lakes[k]["elevation_ft"], k)
                self.assertEqual(after[k]["below_full_ft"], prev_lakes[k]["below_full_ft"], k)
                self.assertGreater(after[k]["below_full_ft"], 0, k)  # never sign-inverted!
                self.assertEqual(after[k]["data_as_of"], prev_lakes[k]["data_as_of"], k)
                self.assertTrue(after[k]["flows"]["stale"], k)
                self.assertEqual(after[k]["flows"]["as_of"], prev_lakes[k]["data_as_of"], k)
            # watershed.json must NOT be overwritten when SRP fails
            self.assertEqual((site / "watershed.json").read_bytes(), ws_before)

    def test_usace_outage_next_day_preserves_timestamp_precision_and_alamo_fields(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            prev_al = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}["alamo"]
            next_day = dt.datetime(2026, 12, 16, 14, 0, tzinfo=MST)

            rc = self._run_refresh(site, next_day, usace_fn=lambda: (_ for _ in ()).throw(RuntimeError("USACE 502")))
            self.assertEqual(rc, 0)

            al = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}["alamo"]
            self.assertFalse(al["source_ok"])
            self.assertTrue(al["stale"])
            # Must NOT fabricate 2026-12-16 from "USACE · today" card badge!
            self.assertEqual(al["data_as_of"], prev_al["data_as_of"])
            self.assertEqual(al["below_full_ft"], prev_al["below_full_ft"])
            for field in ("percent_of_target_raw", "target_pool_ft", "conservation_pool_ft", "pct_of_conservation"):
                self.assertEqual(al.get(field), prev_al[field], field)

    def test_usace_outage_when_card_says_at_full_without_prev_lakes_json_does_not_abort(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            # Simulate Alamo card displaying "at full" and missing lakes.json
            idx = site / "index.html"
            h = idx.read_text(encoding="utf-8")
            a, b = refresh.card_span(h, "alamo")
            c = re.sub(r'<span class="lk-elev"><b>[^<]*</b> ft · [^<]*</span>',
                       '<span class="lk-elev"><b>1,160.40</b> ft · at full</span>', h[a:b], count=1)
            idx.write_text(h[:a] + c + h[b:], encoding="utf-8")
            (site / "lakes.json").unlink()
            run_now = dt.datetime(2026, 12, 15, 14, 0, tzinfo=MST)

            rc = self._run_refresh(site, run_now, usace_fn=lambda: (_ for _ in ()).throw(RuntimeError("USACE down")))
            self.assertEqual(rc, 0)
            al = {lk["key"]: lk for lk in json.loads((site / "lakes.json").read_text())["lakes"]}["alamo"]
            self.assertEqual(al["below_full_ft"], 0.0)
            self.assertFalse(al["source_ok"])

    def test_all_lake_sources_failing_aborts_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            idx_before = (site / "index.html").read_bytes()
            lakes_before = (site / "lakes.json").read_bytes()
            fail = lambda: (_ for _ in ()).throw(RuntimeError("upstream down"))  # noqa: E731
            with self.assertRaises(refresh.Abort):
                self._run_refresh(site, dt.datetime(2026, 12, 16, 10, 0, tzinfo=MST),
                                  cap_fn=fail, srp_fn=fail, usace_fn=fail)
            self.assertEqual((site / "index.html").read_bytes(), idx_before)
            self.assertEqual((site / "lakes.json").read_bytes(), lakes_before)

    def test_core_weather_failure_aborts_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            idx_before = (site / "index.html").read_bytes()
            lakes_before = (site / "lakes.json").read_bytes()
            with self.assertRaises(RuntimeError):
                self._run_refresh(site, dt.datetime(2026, 12, 16, 10, 0, tzinfo=MST),
                                  bs_fn=lambda old: (_ for _ in ()).throw(RuntimeError("KPHX down")))
            self.assertEqual((site / "index.html").read_bytes(), idx_before)
            self.assertEqual((site / "lakes.json").read_bytes(), lakes_before)

    def test_nws_local_outage_keeps_last_wx_and_preserves_airnow_markup(self):
        with tempfile.TemporaryDirectory() as td:
            site = Path(td)
            _make_site_copy(site)
            orig_html = (site / "index.html").read_text(encoding="utf-8")
            a, b = refresh.card_span(orig_html, "bartlett")
            prev_wx = re.search(r'data-wx-local>([^<]+)<', orig_html[a:b]).group(1)

            def flaky_nws(office, gx, gy):
                if (gx, gy) == (177, 73):  # bartlett
                    raise RuntimeError("NWS gridpoint 503")
                return "71° / 46°"

            rc = self._run_refresh(site, dt.datetime(2026, 12, 15, 14, 0, tzinfo=MST), nws_fn=flaky_nws)
            self.assertEqual(rc, 0)
            after_html = (site / "index.html").read_text(encoding="utf-8")
            a2, b2 = refresh.card_span(after_html, "bartlett")
            self.assertEqual(re.search(r'data-wx-local>([^<]+)<', after_html[a2:b2]).group(1), prev_wx)
            # Air now honest temperature markup & script survive refresh intact
            self.assertIn('id="hero-airnow"', after_html)
            self.assertIn('<script id="airnow-js">', after_html)

    def test_lake_dailies_outage_keeps_fresh_prev_and_drops_expired_prev(self):
        saved_today = refresh.TODAY
        try:
            refresh.TODAY = dt.date(2026, 12, 15)
            good_daily = {
                "time": [(dt.date(2026, 12, 14) + dt.timedelta(days=k)).isoformat() for k in range(7)],
                "temperature_2m_max": [65] * 7, "temperature_2m_min": [42] * 7,
                "wind_speed_10m_max": [10] * 7, "wind_direction_10m_dominant": [225] * 7,
                "weather_code": [0] * 7, "precipitation_probability_max": [0] * 7,
            }
            expired_daily = copy.deepcopy(good_daily)
            expired_daily["time"] = [(dt.date(2026, 12, 1) + dt.timedelta(days=k)).isoformat() for k in range(7)]
            doc = {"lakes": [{"key": "pleasant"}, {"key": "roosevelt"}, {"key": "apache"}]}
            prev_doc = {"lakes": [
                {"key": "pleasant", "daily": good_daily},
                {"key": "roosevelt", "daily": expired_daily},
                {"key": "apache", "daily": {"bad": True}},
            ]}
            with mock.patch.object(refresh, "fetch_weather_json", side_effect=RuntimeError("503")):
                out = refresh.lake_dailies(doc, prev_doc)
            self.assertEqual(out["pleasant"], good_daily)  # last date 2026-12-20 >= TODAY
            self.assertIsNone(out["roosevelt"])            # expired (last date 2026-12-07 < TODAY)
            self.assertIsNone(out["apache"])               # malformed
        finally:
            refresh.TODAY = saved_today

    def test_public_forbidden_hits_catches_app_only_leaks(self):
        clean_html = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertEqual(refresh.public_forbidden_hits(clean_html), [])
        leaked = clean_html.replace("</body>", "<div>solunar major window</div></body>")
        self.assertIn("solunar", refresh.public_forbidden_hits(leaked))
        leaked_flow = clean_html.replace("</body>", "<div>inflow 500 cfs</div></body>")
        self.assertIn("inflow/outflow", refresh.public_forbidden_hits(leaked_flow))


class EmitLakesJsonDeterminismTests(unittest.TestCase):
    def test_emit_and_add_extras_byte_for_byte_deterministic_across_times(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        sat = emitter.load_sat_status(ROOT / "sat" / "status.json")
        ramps = emitter.load_ramps(ROOT / "scripts" / "data" / "ramps.json")
        bs = _synthetic_bs(dt.datetime(2026, 12, 15, 12, 37, 32, tzinfo=MST))
        overlay = {
            "pleasant": "2026-12-15T12:16:09-07:00",
            "roosevelt": "2026-12-15", "apache": "2026-12-15", "canyon": "2026-12-15",
            "saguaro": "2026-12-15", "bartlett": "2026-12-15",
            "alamo": "2026-12-15T12:00:00-07:00",
        }
        flows = {
            "pleasant": {"in": 2099, "out": 0},
            "roosevelt": {"in": 500, "out": "SRP"},
            "apache": {"in": "SRP", "out": "SRP"},
            "canyon": {"in": "SRP", "out": "SRP"},
            "saguaro": {"in": "SRP", "out": 255},
            "bartlett": {"in": 0, "out": 1140},
            "alamo": {"in": "NA", "out": "NA"},
        }

        def render_bytes():
            doc = emitter.emit(html, overlay=overlay, bs=bs, flows=flows)
            emitter.add_extras(doc, wind={}, sat_status=sat, ramps=ramps)
            raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            emitter.validate(doc, raw)
            return raw, doc

        raw1, doc1 = render_bytes()
        raw2, _ = render_bytes()
        self.assertEqual(raw1, raw2)
        # Even if called explicitly with UTC vs MST now matching generated_at, output matches
        doc_utc = emitter.emit(html, overlay=overlay, bs=bs, flows=flows,
                               now=dt.datetime(2026, 12, 15, 19, 37, 32, tzinfo=dt.timezone.utc))
        emitter.add_extras(doc_utc, wind={}, sat_status=sat, ramps=ramps)
        raw_utc = (json.dumps(doc_utc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        self.assertEqual(raw1, raw_utc)
        # Every lake's below_full_ft is positive on the committed below-full cards!
        for lk in doc1["lakes"]:
            self.assertGreater(lk["below_full_ft"], 0, lk["key"])
        # Exact key order on every nested contract object
        self.assertEqual([lk["key"] for lk in doc1["lakes"]], list(emitter.LAKE_KEYS))
        self.assertEqual(tuple(doc1["fishing_today"]), emitter.FT_KEYS)
        for lk in doc1["lakes"]:
            self.assertEqual(tuple(lk["flows"]), emitter.FLOW_KEYS)
            self.assertEqual(tuple(lk["wind"]), emitter.WIND_KEYS)
            self.assertEqual(tuple(lk["satellite"]), emitter.SAT_KEYS)
            self.assertEqual(tuple(lk["clarity"]), emitter.CLARITY_KEYS)

    def test_cli_main_produces_identical_bytes_on_repeated_runs(self):
        with tempfile.TemporaryDirectory() as td:
            out1 = Path(td) / "a.json"
            out2 = Path(td) / "b.json"
            rc1 = emitter.main(["emit_lakes_json.py", str(ROOT / "index.html"), str(out1),
                                "--sat", str(ROOT / "sat" / "status.json")])
            rc2 = emitter.main(["emit_lakes_json.py", str(ROOT / "index.html"), str(out2),
                                "--sat", str(ROOT / "sat" / "status.json")])
            self.assertEqual((rc1, rc2), (0, 0))
            self.assertEqual(out1.read_bytes(), out2.read_bytes())

    def test_below_full_ft_sign_parsing_table(self):
        base = (ROOT / "index.html").read_text(encoding="utf-8")

        def parsed_below(key, rel_text):
            a, b = refresh.card_span(base, key)
            c = re.sub(r'<span class="lk-elev"><b>[^<]*</b> ft · [^<]*</span>',
                       f'<span class="lk-elev"><b>1,600.00</b> ft · {rel_text}</span>', base[a:b], count=1)
            doc = emitter.emit(base[:a] + c + base[b:])
            return {lk["key"]: lk["below_full_ft"] for lk in doc["lakes"]}[key]

        cases = [
            ("pleasant", "−23.63", 23.63),
            ("pleasant", "+4.42", -4.42),
            ("pleasant", "−0.00", 0.0),
            ("pleasant", "+0.00", 0.0),
            ("alamo", "−26.3 ft below full", 26.3),
            ("alamo", "+2.1 ft above full", -2.1),
            ("alamo", "at full", 0.0),
            ("roosevelt", "12.50", 12.5),
        ]
        for key, text, want in cases:
            got = parsed_below(key, text)
            self.assertEqual(got, want, (key, text))
            if want == 0.0:
                self.assertFalse(str(got).startswith("-"), (key, text, got))

    def test_parse_badge_asof_and_year_rollover(self):
        today = dt.date(2026, 1, 2)
        # 12/31 on Jan 2 belongs to previous year (2025)
        self.assertEqual(emitter.year_for(12, 31, today), 2025)
        self.assertEqual(emitter.year_for(1, 2, today), 2026)
        self.assertEqual(emitter.parse_badge_asof("data 12/31 · 2d old", "srp", today), "2025-12-31")
        self.assertEqual(emitter.parse_badge_asof("live 12:05 AM", "cap", dt.date(2026, 12, 15)),
                         "2026-12-15T00:05:00-07:00")
        self.assertEqual(emitter.parse_badge_asof("updated 12:30 PM", "cap", dt.date(2026, 12, 15)),
                         "2026-12-15T12:30:00-07:00")
        self.assertEqual(emitter.parse_badge_asof("2d old · 1:15 PM", "cap", dt.date(2026, 12, 15)),
                         "2026-12-13T13:15:00-07:00")
        self.assertEqual(emitter.parse_badge_asof("USACE · today", "usace", dt.date(2026, 12, 15)), "2026-12-15")
        self.assertEqual(emitter.parse_badge_asof("USACE · 12/31 · 2d old", "usace", today), "2025-12-31")
        self.assertIsNone(emitter.parse_badge_asof("", "cap", today))

    def test_fishing_today_sanitizes_hourly_and_solunar(self):
        bs = _synthetic_bs(dt.datetime(2026, 12, 15, 12, 0, tzinfo=MST))
        bs["today_hourly"] = [
            {"h": 5, "temp": 40},            # outside 6..23 -> skipped
            {"h": 6, "temp": 45},
            {"h": 6, "temp": 46},            # duplicate hour -> skipped
            {"h": 7, "temp": float("nan")},  # NaN -> skipped
            {"h": 8, "temp": 52},
            {"h": 24, "temp": 48},           # outside 6..23 -> skipped
        ]
        bs["by_day"][0]["cloud_pct_avg"] = 120  # out of 0..100 -> dropped to None
        ft = emitter.fishing_today(bs, bs["by_day"][0])
        self.assertEqual(ft["today_hourly"], [{"h": 6, "temp": 45}, {"h": 8, "temp": 52}])
        self.assertIsNone(ft["cloud_pct_avg"])
        self.assertEqual(len(ft["solunar"]["major"]), 2)
        self.assertEqual(len(ft["solunar"]["minor"]), 2)
        self.assertIsNotNone(ft["best_window"]["start"])
        self.assertIsNotNone(ft["best_window"]["end"])

    def test_validate_and_load_ramps_reject_bad_inputs(self):
        doc = json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))
        raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        emitter.validate(doc, raw)

        # Flow source/value mismatch rejected
        bad_flow = copy.deepcopy(doc)
        bad_flow["lakes"][0]["flows"]["inflow_cfs"] = None
        bad_flow["lakes"][0]["flows"]["inflow_source"] = "CAP"
        with self.assertRaises(SystemExit):
            emitter.validate(bad_flow, raw)

        # Non-finite JSON rejected
        with self.assertRaises(SystemExit):
            emitter.validate(doc, b'{"x":NaN}')

        # Oversize JSON rejected
        with self.assertRaises(SystemExit):
            emitter.validate(doc, b"x" * (emitter.MAX_BYTES + 1))

        # Malformed ramps.json rejected: phone number, unofficial URL, bad date, banned text
        ramps_base = json.loads((ROOT / "scripts" / "data" / "ramps.json").read_text(encoding="utf-8"))
        for mutator in (
            lambda r: r["lakes"]["pleasant"][0].update(note="Call 602-555-1234 for info"),
            lambda r: r["lakes"]["pleasant"][0].update(official_url="https://example.com/ramps"),
            lambda r: r["lakes"]["pleasant"][0].update(checked="12/02/2026"),
            lambda r: r["lakes"]["pleasant"][0].update(note="Per Midweek Bass forum"),
            lambda r: r["lakes"].pop("alamo"),
        ):
            bad_r = copy.deepcopy(ramps_base)
            mutator(bad_r)
            with tempfile.TemporaryDirectory() as td:
                p = Path(td) / "ramps.json"
                p.write_text(json.dumps(bad_r), encoding="utf-8")
                with self.assertRaises(SystemExit):
                    emitter.load_ramps(p)


class EmitGuidesAndWatershedTests(unittest.TestCase):
    def test_emit_guides_helpers_validation_and_idempotency(self):
        self.assertEqual(emit_guides_json.clean("  <b>Hello</b> &amp; ( world ) , ok ! "), "Hello & (world), ok!")
        self.assertEqual(emit_guides_json.drive_time("Take SR-87, about 45 minutes from Phoenix."), "about 45 minutes")
        self.assertEqual(
            emit_guides_json.drive_time("Drive 20 minutes to the turnoff, plan on roughly 2.5 hours total."),
            "roughly 2.5 hours",
        )
        self.assertIsNone(emit_guides_json.drive_time("No drive time listed here."))

        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "guides.json"
            with mock.patch.object(emit_guides_json, "OUT", out):
                changed1, doc1 = emit_guides_json.emit()
                self.assertTrue(changed1)
                self.assertEqual(len(doc1["lakes"]), 7)
                self.assertEqual(doc1["lakes"][-1]["recreation_pool_ft"], 1070)
                # Second emit with unchanged pages returns changed=False and does not rewrite
                mtime1 = out.stat().st_mtime_ns
                changed2, _ = emit_guides_json.emit()
                self.assertFalse(changed2)
                self.assertEqual(out.stat().st_mtime_ns, mtime1)
                self.assertEqual(emit_guides_json.main(["--check"]), 0)

                # Validation catches leftover markup, missing seasonal slot, bad maps_url
                bad = copy.deepcopy(doc1)
                bad["lakes"][0]["about"]["text"] += " &nbsp;"
                with self.assertRaises(emit_guides_json.GuideError):
                    emit_guides_json.validate(bad)
                bad2 = copy.deepcopy(doc1)
                del bad2["lakes"][0]["seasonal"]["summer"]
                with self.assertRaises(emit_guides_json.GuideError):
                    emit_guides_json.validate(bad2)
                bad3 = copy.deepcopy(doc1)
                bad3["lakes"][0]["maps_url"] = "https://example.com/map"
                with self.assertRaises(emit_guides_json.GuideError):
                    emit_guides_json.validate(bad3)

    def test_emit_watershed_edge_cases_and_utc_now_boundary(self):
        srp = _fixture_srp(dt.date(2026, 12, 15))
        # 2026-12-16T02:00:00Z is still 2026-12-15 19:00 MST!
        now_utc = dt.datetime(2026, 12, 16, 2, 0, tzinfo=dt.timezone.utc)
        prev = {"basins": [{"key": "cap", "storage_af": 635000.0, "as_of": "2026-12-14T18:00:00-07:00"}]}
        cap_no_asof = {"stor": 638582.6, "pct": 74, "asof": None}
        doc = emit_watershed_json.build(srp, cap_no_asof, prev, now_utc)
        self.assertEqual(doc["generated_at"], "2026-12-15T19:00:00-07:00")
        cap_b = [b for b in doc["basins"] if b["key"] == "cap"][0]
        # cur_day must be Phoenix 2026-12-15 (not UTC 2026-12-16), so prev 2026-12-14 is yesterday!
        self.assertEqual(cap_b["change_af_vs_yesterday"], 3582.6)

        # Missing one lake's chg makes that basin's change_af_vs_yesterday null (never partial sum)
        srp2 = copy.deepcopy(srp)
        srp2["lakes"]["canyon"]["chg"] = None
        doc2 = emit_watershed_json.build(srp2, None, None, now_utc)
        salt_b = [b for b in doc2["basins"] if b["key"] == "salt"][0]
        self.assertIsNone(salt_b["change_af_vs_yesterday"])
        self.assertIsNotNone(salt_b["storage_af"])
        self.assertIsNone(salt_b["pct_full"])

        # emit() respects monkeypatched OUT
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "watershed.json"
            with mock.patch.object(emit_watershed_json, "OUT", out):
                changed1, _ = emit_watershed_json.emit(srp, cap_no_asof, now_utc)
                changed2, _ = emit_watershed_json.emit(srp, cap_no_asof, now_utc + dt.timedelta(minutes=5))
                self.assertTrue(changed1)
                self.assertFalse(changed2)
                self.assertTrue(out.exists())


if __name__ == "__main__":
    unittest.main()
