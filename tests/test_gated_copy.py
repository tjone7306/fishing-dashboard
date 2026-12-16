"""scripts/gated_copy.py: off by default, document shape, and how it sends (local server only)."""
import contextlib
import http.client
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import gated_copy as g  # noqa: E402

SECRET = "fake-ingest-secret-for-tests-only-000000"
WX = {"lakes": [{"key": "bartlett", "name": "Bartlett", "updated_at": "2026-12-15T11:47:00-07:00", "stale": False,
                 "station": {"id": "X", "name": "Test Stn", "distance_mi": 4.2},
                 "observed": {"time": "2026-12-15T11:35:00-07:00", "temp_f": 61, "sky": "Clear"},
                 "daily": [{"date": "2026-12-15", "hi_f": 65, "lo_f": 51, "short": "Sunny", "icon": "x"}],
                 "hourly": [{"time": f"h{i}", "temp_f": 50, "short": "Sunny"} for i in range(100)], "alerts": []}]}


def run(argv=(), env=None):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = g.main(list(argv), env or {})
    return code, out.getvalue() + err.getvalue()


class Server:
    """A local stand-in for the Worker that records every request."""
    def __init__(self, status=200, location=None):
        self.seen = seen = []

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, {k.lower(): v for k, v in self.headers.items()}, body))
                self.send_response(status)
                if location:
                    self.send_header("Location", location)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"lakes":15,"generated_at":"t"}')

            def do_GET(self):
                seen.append((self.path, dict(self.headers), None))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass
        self.http = HTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.http.server_port}/data/ingest"

    def __enter__(self):
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *a):
        self.http.shutdown()
        self.http.server_close()


class GatedCopy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.wx = os.path.join(cls.tmp.name, "w.json")
        Path(cls.wx).write_text(json.dumps(WX))
        cls.doc = g.load(ROOT, cls.wx)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def env(self, url, **over):
        return {"GATED_LAKE_DATA_WRITE": "1", "GATED_LAKE_DATA_URL": url, "LAKE_DATA_INGEST_SECRET": SECRET, **over}

    def test_off_by_default_reads_and_sends_nothing(self):
        with mock.patch.object(g, "load", side_effect=AssertionError("read")), \
                mock.patch.object(g, "send", side_effect=AssertionError("sent")):
            for env in ({}, {"GATED_LAKE_DATA_WRITE": "0", "LAKE_DATA_INGEST_SECRET": SECRET},
                        {"GATED_LAKE_DATA_WRITE": "1"},
                        self.env("https://x.invalid/data/ingest", LAKE_DATA_INGEST_SECRET="short")):
                self.assertEqual(run(env=env)[0], 0)
            self.assertIn("off", run()[1])

    def test_document(self):
        d = self.doc
        self.assertEqual(d["generated_at"], json.loads((ROOT / "lakes.json").read_text())["generated_at"])
        self.assertEqual(len(d["lakes"]), 15)
        by = {x["slug"]: x for x in d["lakes"]}
        for slug in ("lake-pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo"):
            self.assertTrue((ROOT / "lake/az" / slug / "index.html").exists())
            self.assertIsNotNone(by[slug]["elevation_ft"], slug)
            self.assertIn("flows", by[slug])
        b = by["bartlett"]
        self.assertEqual(b["air"]["observed"]["temp_f"], 61)
        self.assertNotIn("sky", b["air"]["observed"])  # a station's sky word is never shown as current
        self.assertEqual(len(b["hourly"]), g.HOURLY)
        self.assertEqual(b["bite"]["score"], b["bite_days"][0]["score"])
        self.assertIsNone(by["mead"]["elevation_ft"])
        self.assertTrue(d["page"]["bs"]["by_day"])

    def test_carries_every_lakes_json_field_the_app_reads(self):
        # Lake and Wind CodingKeys in the app's Shared/Models/Lake.swift that lakes.json has today
        lake = ("key name lat lon elevation_ft percent_full below_full_ft data_source data_as_of is_live full_pool_ft "
                "storage_af status source_ok level_note stale target_pool_ft percent_of_target_raw "
                "conservation_pool_ft pct_of_conservation flows satellite clarity ramps next_tournament").split()
        wind = ("speed_mph gust_mph dir_deg dir_text sustained_hours as_of windward_bank windward_segments source "
                "station basis history_12h").split()
        feed = json.loads((ROOT / "lakes.json").read_text())
        by = {x["key"]: x for x in self.doc["lakes"]}
        self.assertEqual(len(feed["lakes"]), 7)
        for src in feed["lakes"]:
            out = by[src["key"]]
            for f in lake:
                self.assertIn(f, out, src["key"])
                self.assertEqual(out[f], src.get(f), (src["key"], f))
            for f in wind:
                self.assertEqual((out["wind"] or {}).get(f), (src.get("wind") or {}).get(f), (src["key"], f))
        self.assertEqual(self.doc["page"]["fishing_today"], feed.get("fishing_today"))

    def test_app_fields_with_fixed_values(self):
        pool = {"target_pool_ft": 1125.0, "percent_of_target_raw": 126, "conservation_pool_ft": 1160.4,
                "pct_of_conservation": 54}
        wind = {"windward_segments": [[[34.2, -113.6], [34.3, -113.5]]], "sustained_hours": 3,
                "history_12h": [{"t": "2026-12-15T00:35:00-07:00", "mph": 9, "dir_deg": 50}]}
        sat = {"latest_url": "https://b4u.fish/sat/alamo/2026-12-09.jpg", "history": [], "bbox": [1, 2, 3, 4]}
        alamo, other = g.build({"generated_at": "t", "lakes": [
            {"key": "alamo", "name": "Alamo", **pool, "wind": wind, "satellite": sat, "source_ok": True},
            {"key": "canyon", "name": "Canyon"}]}, None, None, None)["lakes"]
        self.assertEqual({k: alamo[k] for k in pool}, pool)
        self.assertEqual((alamo["wind"], alamo["satellite"], alamo["source_ok"]), (wind, sat, True))
        self.assertEqual([other[k] for k in (*pool, "wind", "satellite", "source_ok")], [None] * 7)

    def test_never_carries_water_temperature(self):
        self.assertEqual(g.bad_keys(self.doc), [])
        with self.assertRaises(ValueError):
            g.build({"generated_at": "t", "lakes": [{"key": "a", "name": "A", "flows": {"water_temp_f": 60}}]},
                    None, None, None)
        for part in ("satellite", "wind"):  # wind keeps listed fields only; inside those the check still applies
            src = {"history": [{"water_temp_f": 60}], "history_12h": [{"water_temp_f": 60}]}
            with self.assertRaises(ValueError):
                g.build({"generated_at": "t", "lakes": [{"key": "a", "name": "A", part: src}]}, None, None, None)

    def test_missing_weather_still_builds(self):
        with contextlib.redirect_stderr(io.StringIO()):
            d = g.load(ROOT, os.path.join(self.tmp.name, "none.json"))
        self.assertIsNone(d["lakes"][0]["air"])
        self.assertEqual(d["lakes"][0]["hourly"], [])

    def test_sends_once_with_secret_and_generic_client(self):
        with Server() as s:
            code, out = run(["--weather", self.wx], self.env(s.url))
        self.assertEqual(code, 0, out)
        self.assertEqual(len(s.seen), 1)
        path, h, body = s.seen[0]
        self.assertEqual((path, h["x-b4u-ingest-secret"], h["user-agent"]),
                         ("/data/ingest", SECRET, "lake-data-sync/1"))
        self.assertEqual(body["schema_version"], 1)
        self.assertNotIn(SECRET, out)

    def test_errors_and_redirects_fail_without_leaking_the_secret(self):
        with Server() as other, Server(302, other.url) as s:
            code, out = run(["--weather", self.wx], self.env(s.url))
            self.assertEqual((code, other.seen), (1, []))
        self.assertNotIn(SECRET, out)
        for url in ("http://x.invalid/data/ingest", "https://x.invalid/other", "ftp://x.invalid/data/ingest",
                    "https://x.invalid/data/ingest?a=1"):
            with self.assertRaises(ValueError):
                g.check_url(url)

    def test_secret_is_never_printed_even_when_it_is_not_a_legal_header(self):
        # http.client quotes an illegal header value in its error, and the step prints errors to the public log.
        with Server() as s:
            code, out = run(["--weather", self.wx], self.env(s.url, LAKE_DATA_INGEST_SECRET=SECRET + "\n"))
            self.assertEqual((code, s.seen[0][1]["x-b4u-ingest-secret"]), (0, SECRET))  # pasted line break: trimmed
            self.assertNotIn(SECRET, out)
            for bad in (SECRET + "\nX-Other: 1", SECRET + " x", SECRET + "\u2019"):
                code, out = run(["--weather", self.wx], self.env(s.url, LAKE_DATA_INGEST_SECRET=bad))
                self.assertEqual(code, 0)
                self.assertIn("nothing sent", out)
                self.assertNotIn(SECRET, out)
            self.assertEqual(len(s.seen), 1)
        with mock.patch.object(g, "send", side_effect=ValueError("Invalid header value " + repr(SECRET))):
            code, out = run(["--weather", self.wx], self.env("https://x.invalid/data/ingest"))
        self.assertEqual(code, 1)
        self.assertNotIn(SECRET, out)

    def test_any_failure_is_a_warning_not_a_traceback(self):
        env = self.env("https://x.invalid/data/ingest")
        for exc in (KeyError("generated_at"), TypeError("x"), AttributeError("x"), OSError("x")):
            with mock.patch.object(g, "load", side_effect=exc):
                code, out = run(env=env)
            self.assertEqual((code, "::warning::" in out), (1, True), exc)
        for exc in (http.client.IncompleteRead(b""), http.client.BadStatusLine("x"), TimeoutError()):
            with mock.patch.object(g, "send", side_effect=exc):
                code, out = run(["--weather", self.wx], env)
            self.assertEqual((code, "::warning::" in out), (1, True), exc)

    def test_workflow_step_is_wired_and_cannot_fail_the_refresh(self):
        y = (ROOT / ".github/workflows/daily-refresh.yml").read_text()
        name = "- name: Write the gated lake data copy"
        step = y[y.index(name):].split("- name: Dispatch satellite")[0]
        self.assertIn("continue-on-error: true", step)
        self.assertRegex(step, r"timeout-minutes: [1-5]\n")  # a hang can't use up the job's own limit
        self.assertIn("vars.GATED_LAKE_DATA_WRITE == '1'", step)
        self.assertIn("run: python3 scripts/gated_copy.py", step)
        self.assertGreater(y.index(name), y.index("- name: Commit if changed"))


if __name__ == "__main__":
    unittest.main()
