"""Where gated lake numbers are public (scripts/gated_leak_audit.py), and that every gate ships off."""
import contextlib
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import gated_hook as gh  # noqa: E402
import gated_leak_audit as au  # noqa: E402

LAKES = [{"key": "a", "elevation_ft": 1794.2, "storage_af": 167709.4}]


class GatedLeaks(unittest.TestCase):
    def test_only_the_known_public_files_hold_gated_data(self):
        found = au.audit(ROOT, json.loads((ROOT / "lakes.json").read_text())["lakes"])
        self.assertEqual([r for r in found if not au.known(r)], [])
        for rel in ("lakes.json", "watershed.json", "index.html", "lake/az/bite-statewide.json",
                    "lake/az/bartlett/index.html", "lake/az/bartlett/map.svg"):
            self.assertIn(rel, found)  # the audit still sees today's copies

    def test_share_tags_sitemap_worker_cache_and_app_files_are_clean(self):
        values = au.value_re(json.loads((ROOT / "lakes.json").read_text())["lakes"])
        for p in [ROOT / "index.html", *sorted((ROOT / "lake/az").glob("*/index.html"))]:
            kinds = {k for k, _ in au.scan(p.name, p.read_text(encoding="utf-8"), values)}
            self.assertNotIn("share", kinds, p)
        for name in ("sitemap.xml", "robots.txt", "manifest.webmanifest", "copperstate-sale.json", "sw.js", "premium.json"):
            self.assertEqual(au.scan(name, (ROOT / name).read_text(encoding="utf-8"), values), [], name)

    def test_finds_a_leak_of_each_kind(self):
        v = au.value_re(LAKES)
        self.assertEqual(au.scan("x.json", '{"a":[{"percent_full":94}]}', v), [("json", "percent_full")])
        self.assertEqual(au.scan("x.json", '{"percent_full":null,"hourly":[]}', v), [])
        html = ('<title>Level 1,794.20</title><meta name="description" content="1794.2 ft">'
                '<script type="application/ld+json">{"score":5}</script><p>167,709 AF</p>')
        self.assertEqual([k for k, _ in au.scan("x.html", html, v)], ["inline", "share", "text"])
        self.assertEqual(au.scan("x.svg", "<text>1,794.20</text>", v)[0][0], "text")
        self.assertEqual(au.scan("x.xml", "33.1794212 1,794.205 21,794.20", v), [])

    def test_exit_codes(self):
        with tempfile.TemporaryDirectory() as t, contextlib.redirect_stdout(io.StringIO()):
            d = Path(t)
            (d / "l.txt").write_text("nothing")
            src = d / "src"
            src.mkdir()
            (src / "lakes.json").write_text(json.dumps({"lakes": LAKES}))
            args = ["--site-dir", t + "/site", "--lakes", str(src / "lakes.json")]
            (d / "site").mkdir()
            self.assertEqual(au.main([*args, "--strict"]), 0)
            (d / "site/lakes.json").write_text(json.dumps({"lakes": LAKES}))
            self.assertEqual((au.main(args), au.main([*args, "--strict"])), (0, 1))
            (d / "site/new.json").write_text(json.dumps(LAKES))
            self.assertEqual(au.main(args), 1)

    def test_every_gate_ships_off(self):
        self.assertFalse(gh.flag_on((ROOT / "paid/js/paid-config.js").read_text(encoding="utf-8")))
        toml = (ROOT / "worker/wrangler.toml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^\s*GATED_LAKE_DATA\s*=.*$", toml, re.M), ['GATED_LAKE_DATA = "0"'])
        self.assertNotRegex(toml, r"(?m)^\s*LAKE_DATA_INGEST_SECRET\s*=")
        for y in sorted((ROOT / ".github/workflows").glob("*.yml")):
            self.assertNotRegex(y.read_text(encoding="utf-8"), r"GATED_LAKE_DATA_WRITE:\s*['\"]?1", y.name)
            self.assertNotIn("--force-on", y.read_text(encoding="utf-8"), y.name)
        self.assertNotIn("--force-on", (ROOT / "scripts/build_site.sh").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
