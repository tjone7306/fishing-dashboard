"""Footer sponsor pill, static checks: data schema, bundled fallback, footer-only placement, refresh
preservation and publishing. Behaviour in a browser: node tests/sponsor_browser_test.mjs."""
import json
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import refresh  # noqa: E402

PAGES = ["index.html", "lake/az/index.html", "add-to-home/index.html", "widgets/index.html",
         "privacy/index.html", "satellite/index.html", "404.html"]
PAGES += [f"lake/az/{slug}/index.html" for slug, _, _ in refresh.GUIDE_NAV]
NO_SPONSOR = ["googled43ffc228b61c489.html"]


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


DATA = json.loads(read("sponsors.json"))


class SponsorData(unittest.TestCase):
    def test_schema_and_order(self):
        self.assertEqual(DATA["version"], 1)
        self.assertEqual([s["id"] for s in DATA["sponsors"]], ["limitlock", "livebms"])
        for s in DATA["sponsors"]:
            for key in ("name", "tagline", "appStoreId", "appStoreUrl", "icon"):
                self.assertTrue(s[key].strip(), key)
            self.assertTrue(s["appStoreUrl"].startswith("https://apps.apple.com/"))
            self.assertTrue(s["appStoreUrl"].endswith("/id" + s["appStoreId"]))
            self.assertTrue(s["icon"].startswith("https://b4u.fish/"))
            self.assertTrue((ROOT / s["icon"][len("https://b4u.fish/"):]).is_file(), s["icon"])
            self.assertEqual(set(s["colors"]), {"accent", "gradientStart", "gradientEnd"})
            for key, value in s["colors"].items():
                self.assertRegex(value, r"^#[0-9A-F]{6}$")
                self.assertEqual(s[key], value, "direct field matches the nested one")

    def test_compact_wording_keeps_the_full_names_and_pitches(self):
        limitlock, livebms = DATA["sponsors"]
        self.assertEqual((limitlock["displayName"], livebms["displayName"]), ("LimitLock", "Live BMS"))
        self.assertEqual(limitlock["name"], "LimitLock: Fish Culling")
        self.assertEqual(livebms["name"], "Live BMS: Battery Monitor")
        for s in DATA["sponsors"]:
            self.assertLess(len(s["shortTagline"]), len(s["tagline"]))

    def test_bundled_fallback_matches_the_published_file(self):
        m = re.search(r"var FALLBACK = (\{.*?\n  \]\});", read("sponsor.js"), re.S)
        self.assertIsNotNone(m)
        self.assertEqual(json.loads(m.group(1)), DATA)

    def test_no_water_temperature_and_no_tracking(self):
        text = read("sponsor.js") + read("sponsors.json")
        for bad in ("water temp", "water temperature", "sendBeacon", "gtag", "firebase", "addDoc"):
            self.assertNotIn(bad.lower(), text.lower())

    def test_netlify_headers(self):
        block = re.search(r'for = "/sponsors\.json".*?(?=\n\[\[|\Z)', read("netlify.toml"), re.S)
        self.assertIsNotNone(block)
        self.assertIn('Access-Control-Allow-Origin = "*"', block.group(0))


class Placement(unittest.TestCase):
    def test_one_slot_inside_the_last_footer_of_each_page(self):
        for rel in PAGES:
            with self.subTest(page=rel):
                html = read(rel)
                self.assertEqual(html.count("data-b4u-sponsor>"), 1)
                self.assertEqual(html.count('src="/sponsor.js"'), 1)
                start, end = html.rfind("<footer"), html.rfind("</footer>")
                self.assertTrue(start < html.index("data-b4u-sponsor>") < end)
                between = html[html.index("<!--/b4u-sponsor-->") + len("<!--/b4u-sponsor-->"):end]
                self.assertEqual(between.strip(), "", "the pill is the last thing in the footer")

    def test_pages_without_sponsors(self):
        for rel in NO_SPONSOR:
            with self.subTest(page=rel):
                self.assertNotIn("sponsor.js", read(rel))


class RefreshKeepsTheSlot(unittest.TestCase):
    def test_idempotent_on_committed_pages(self):
        for rel in PAGES:
            with self.subTest(page=rel):
                self.assertEqual(refresh.ensure_sponsor_footer_in(read(rel)), read(rel))

    def test_restores_a_dropped_slot_in_the_last_footer_only(self):
        page = "<body><footer>a</footer><main>x</main><footer>b</footer></body>"
        out = refresh.ensure_sponsor_footer_in(page)
        self.assertEqual(out.count("data-b4u-sponsor>"), 1)
        self.assertLess(out.index("<footer>b"), out.index("data-b4u-sponsor>"))
        self.assertEqual(refresh.ensure_sponsor_footer_in(out), out)

    def test_page_without_footer_is_untouched(self):
        self.assertEqual(refresh.ensure_sponsor_footer_in("<body></body>"), "<body></body>")

    def test_refresh_main_calls_it(self):
        self.assertIn("    ensure_all_sponsor_footers()\n", read("scripts/refresh.py"))


@unittest.skipUnless(shutil.which("rsync") and shutil.which("bash"), "needs bash and rsync")
class Published(unittest.TestCase):
    def test_build_site_publishes_the_pill_files(self):
        subprocess.run(["bash", str(ROOT / "scripts" / "build_site.sh")], check=True,
                       capture_output=True, cwd=ROOT)
        try:
            for rel in ("sponsor.js", "sponsors.json", "sponsor-icons/limitlock.jpg",
                        "sponsor-icons/livebms.jpg"):
                self.assertEqual((ROOT / "_site" / rel).read_bytes(), (ROOT / rel).read_bytes(), rel)
        finally:
            shutil.rmtree(ROOT / "_site", ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
