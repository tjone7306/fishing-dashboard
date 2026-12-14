"""scripts/market_hook.py: the lake-page "Gear for sale near here" hook (docs/SOCIAL-MARKET.md)."""
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import market_hook as H  # noqa: E402


class MarketHookTest(unittest.TestCase):
    def test_shipped_config_is_off(self):
        cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
        self.assertFalse(H.flag_on(cfg))
        self.assertTrue(H.flag_on(cfg.replace("SOCIAL_MARKET: false,", "SOCIAL_MARKET: true,")))
        self.assertFalse(H.flag_on("SOCIAL_MARKET: 'true',"))  # only the literal true

    def test_off_leaves_pages_byte_identical(self):
        for p in sorted((ROOT / "lake" / "az").glob("*/index.html")):
            html = p.read_text(encoding="utf-8")
            self.assertEqual(H.apply_hook(html, False), html, p)
            self.assertNotIn("market-lake.js", html, p)

    def test_on_inserts_once_before_body_and_off_removes(self):
        html = "<html><body><p>x</p></body></html>"
        on = H.apply_hook(html, True)
        self.assertEqual(on.count(H.HOOK), 1)
        self.assertLess(on.index(H.HOOK), on.index("</body>"))
        self.assertEqual(H.apply_hook(on, True), on)  # idempotent
        self.assertEqual(H.apply_hook(on, False), html)

    def test_cli_on_a_site_copy(self):
        with tempfile.TemporaryDirectory() as d:
            site = pathlib.Path(d)
            (site / "paid" / "js").mkdir(parents=True)
            (site / "lake" / "az" / "saguaro").mkdir(parents=True)
            page = site / "lake" / "az" / "saguaro" / "index.html"
            page.write_text("<body>lake</body>", encoding="utf-8")
            cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
            (site / "paid" / "js" / "paid-config.js").write_text(cfg, encoding="utf-8")
            run = lambda *a: subprocess.run([sys.executable, str(ROOT / "scripts" / "market_hook.py"), "--site-dir", d, *a],
                                            check=True, capture_output=True, text=True).stdout
            self.assertIn("off, 0 lake page(s) changed", run())
            self.assertEqual(page.read_text(encoding="utf-8"), "<body>lake</body>")
            self.assertIn("on, 1 lake page(s) changed", run("--force-on"))
            self.assertIn(H.HOOK, page.read_text(encoding="utf-8"))

    def test_build_site_runs_the_hook(self):
        self.assertIn("python3 scripts/market_hook.py --site-dir _site", (ROOT / "scripts" / "build_site.sh").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
