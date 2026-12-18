"""Where gated lake numbers are public (scripts/gated_leak_audit.py), and that every gate ships off."""
import contextlib
import io
import json
import re
import shutil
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

    def test_other_public_data_files_are_read_and_clean(self):
        # Files the app or the pages fetch that must never carry the locked numbers.
        lakes = json.loads((ROOT / "lakes.json").read_text())["lakes"]
        values = au.value_re(lakes)
        for name in ("guides.json", "tournaments.json", "copperstate-sale.json", "premium.json", "sat/status.json",
                     "lake/az/_maps/nws_grids.json", "manifest.webmanifest", "sw.js", "pv.js", "cst-sale-bubble.js"):
            p = ROOT / name
            self.assertTrue(p.is_file(), name)
            self.assertEqual(au.scan(p.name, p.read_text(encoding="utf-8"), values), [], name)
        # every published .json is either on the step 7 list or clean, and the audit really opened each one
        found = au.audit(ROOT, lakes)
        published = [p.relative_to(ROOT).as_posix() for p in ROOT.rglob("*.json")
                     if not au.SKIP & set(p.relative_to(ROOT).parts) and p.relative_to(ROOT).parts[:2] not in (("paid", "test"), ("paid", "topo"))]
        self.assertGreaterEqual(len(published), 15)
        self.assertEqual(sorted(r for r in published if r in found),
                         ["lake/az/bite-statewide.json", "lakes.json", "watershed.json"])

    def test_new_field_names_values_in_json_and_new_file_kinds_are_caught(self):
        v = au.value_re(LAKES)
        for doc in ('{"high_f":71}', '{"d":[{"low_f":40}]}', '{"flows":{"x":1}}', '{"pct_full_year_ago":55}',
                    '{"wind_dir":"S"}', '{"pressure_inhg":29.9}', '{"ranking_today":["a"]}'):
            self.assertEqual([k for k, _ in au.scan("new.json", doc, v)], ["json"], doc)
        # today's level or storage under a field name nobody listed, as text or as a number
        self.assertEqual(au.scan("guides.json", '{"facts":[{"v":"Now at 1,794.20 ft"}]}', v), [("value", "1,794.20")])
        self.assertEqual(au.scan("x.json", '{"lvl":1794.2,"id":17942,"lat":33.17942}', v), [("value", "1794.2")])
        self.assertEqual(au.scan("x.geojson", '{"af":167709}', v), [("value", "167709")])
        self.assertEqual(au.scan("x.json", '{"full_pool_ft":1798,"name":"Bartlett","ok":true}', v), [])
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            (d / "levels.csv").write_text("bartlett,1794.20\n")
            (d / "feed").write_text("167,709 AF")
            (d / "notes.md").write_text("1794.20")          # not published
            (d / "photo.jpg").write_bytes(b"1794.20")       # images are not read
            (d / "worker").mkdir()
            (d / "worker/x.json").write_text('{"score":5}')  # not published
            self.assertEqual(sorted(au.audit(d, LAKES)), ["feed", "levels.csv"])

    def test_gate_on_adds_no_new_copy_and_the_prompt_holds_no_numbers(self):
        lakes = json.loads((ROOT / "lakes.json").read_text())["lakes"]
        d = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        site = d / "site"
        shutil.copytree(ROOT, site, ignore=lambda dir_, names: [
            n for n in names if n in au.SKIP or Path(n).suffix.lower() in au.BINARY | au.UNPUBLISHED
            or (Path(dir_).name == "paid" and n in ("test", "topo"))])
        off = au.audit(site, lakes)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(gh.main(["--site-dir", str(site), "--force-on"]), 0)
        self.assertEqual(err.getvalue(), "")  # every page still has a place for the card
        on = au.audit(site, lakes)
        self.assertEqual(sorted(on), sorted(off))  # the gate publishes nothing new
        self.assertEqual([r for r in on if not au.known(r)], [])
        values = au.value_re(lakes)
        pages = [site / "index.html", *sorted((site / "lake/az").glob("*/index.html"))]
        self.assertEqual(len(pages), 8)
        for p in pages:
            h = p.read_text(encoding="utf-8")
            added = "".join(m.group(0) for m in gh.BLOCK_RE.finditer(h))
            self.assertIn('id="b4u-gated-card"', added, p)
            self.assertEqual(values.findall(added), [], p)
            self.assertNotRegex(added, r"(?i)water temp|\d\s*(?:ft|AF|cfs|mph|°)", p)
        # the client script holds no lake numbers; the service worker and sitemap know nothing of the Worker data
        self.assertEqual(au.scan("gated-data.js", (site / "paid/js/gated-data.js").read_text(encoding="utf-8"), values), [])
        sw = (site / "sw.js").read_text(encoding="utf-8")
        self.assertIn("u.origin !== self.location.origin", sw)  # Worker answers (another origin) are never cached
        for name in ("sw.js", "sitemap.xml", "robots.txt"):
            self.assertNotRegex((site / name).read_text(encoding="utf-8"), r"/data/|workers\.dev|gated|lakedata", name)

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
