"""python3 -m unittest discover -s tests: scripts/anglers_hook.py (docs/SOCIAL-COUNTS.md)."""
import importlib.util
import re
import os
import pathlib
import shutil
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("ah", ROOT / "scripts" / "anglers_hook.py")
ah = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ah)
SLUGS = ["alamo", "apache", "bartlett", "canyon", "lake-pleasant", "roosevelt", "saguaro"]


class T(unittest.TestCase):
    def site(self, flag):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        shutil.copytree(ROOT / "lake", d / "lake")
        (d / "paid" / "js").mkdir(parents=True)
        cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
        cfg = re.sub(r"^(\s*SOCIAL_PLANS\s*:\s*)\w+(\s*,)", lambda m: m.group(1) + ("true" if flag else "false") + m.group(2), cfg, flags=re.M)
        (d / "paid" / "js" / "paid-config.js").write_text(cfg, encoding="utf-8")
        return d

    def test_shipped_flag_is_on(self):  # angler counts ON (Tim OK, Dec 13 2026 8:55 PM)
        self.assertTrue(ah.flag_on((ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")))
        self.assertTrue(ah.flag_on("  SOCIAL_PLANS: true,\n"))
        for v in ["false", "'true'", "1", "TRUE"]:
            self.assertFalse(ah.flag_on(f"  SOCIAL_PLANS: {v},\n"), v)

    def test_repo_lake_pages_carry_no_hook(self):
        for s in SLUGS:
            self.assertNotIn("b4u-anglers", (ROOT / "lake" / "az" / s / "index.html").read_text(encoding="utf-8"))

    def test_flag_off_pages_byte_identical(self):
        d = self.site(False)
        before = {p: p.read_bytes() for p in ah.lake_pages(d)}
        self.assertEqual(len(before), len(SLUGS))
        ah.main(["--site-dir", str(d)])
        for p, b in before.items():
            self.assertEqual(p.read_bytes(), b, p)

    def test_flag_on_one_hook_per_page_idempotent(self):
        d = self.site(True)
        ah.main(["--site-dir", str(d)])
        ah.main(["--site-dir", str(d)])
        for p in ah.lake_pages(d):
            h = p.read_text(encoding="utf-8")
            self.assertEqual(h.count('src="/paid/js/anglers.js"'), 1, p)
            self.assertLess(h.index("<!--b4u-anglers-->"), h.index("</body>"))
            self.assertIn("/pv.js", h)  # the rest of the page is untouched
        # turning the flag back off removes it again
        cfg = d / "paid" / "js" / "paid-config.js"
        cfg.write_text(cfg.read_text().replace("SOCIAL_PLANS: true,", "SOCIAL_PLANS: false,"))
        ah.main(["--site-dir", str(d)])
        for p in ah.lake_pages(d):
            self.assertEqual(p.read_bytes(), (ROOT / p.relative_to(d)).read_bytes())

    def test_build_site_runs_the_hook(self):
        sh = (ROOT / "scripts" / "build_site.sh").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/anglers_hook.py --site-dir _site", sh)


if __name__ == "__main__":
    unittest.main()
