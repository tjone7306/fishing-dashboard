"""scripts/gated_hook.py: flag off changes nothing; flag on adds the gate and a prompt to every page."""
import contextlib
import io
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import gated_hook as gh  # noqa: E402

CONFIG = (ROOT / "paid/js/paid-config.js").read_text(encoding="utf-8")


class GatedHook(unittest.TestCase):
    def site(self, flag=None):
        d = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        shutil.copytree(ROOT / "lake", d / "lake", ignore=shutil.ignore_patterns("*.svg", "*.json"))
        shutil.copy(ROOT / "index.html", d / "index.html")
        (d / "paid/js").mkdir(parents=True)
        cfg = CONFIG if flag is None else re.sub(r"(GATE_CORE_LAKE_DATA: )\w+", r"\1" + flag, CONFIG)
        (d / "paid/js/paid-config.js").write_text(cfg, encoding="utf-8")
        return d

    def run_hook(self, d, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(gh.main(["--site-dir", str(d), *args]), 0)
        return out.getvalue()

    def snapshot(self, d):
        return {p: p.read_bytes() for p in sorted(d.rglob("*.html"))}

    def test_shipped_flag_is_off(self):
        self.assertFalse(gh.flag_on(CONFIG))
        self.assertIn("GATE_CORE_LAKE_DATA: false,", CONFIG)
        for v in ("'true'", "1", "TRUE"):
            self.assertFalse(gh.flag_on(f"  GATE_CORE_LAKE_DATA: {v},\n"), v)

    def test_flag_off_pages_byte_identical(self):
        d = self.site()
        before = self.snapshot(d)
        self.assertEqual(len(before), 9)  # home, lake index, 7 lakes
        self.run_hook(d)
        self.assertEqual(self.snapshot(d), before)
        for b in before.values():
            self.assertNotIn(b"gated-data.js", b)

    def test_flag_on_gates_every_page_once_with_a_prompt(self):
        d = self.site("true")
        before = self.snapshot(d)
        self.assertNotIn("warning", self.run_hook(d))
        once = self.snapshot(d)
        self.run_hook(d)
        self.assertEqual(self.snapshot(d), once)
        gated = [p for p in once if once[p] != before[p]]
        self.assertEqual(len(gated), 8)  # not the lake index page, which has no data
        for p in gated:
            h = once[p].decode()
            self.assertEqual(h.count('id="b4u-gated-card"'), 1)
            self.assertEqual(h.count('src="/paid/js/gated-data.js"'), 1)
            card = h.split("<!--b4u-gated-card-->")[1].split("<!--/b4u-gated-card-->")[0]
            self.assertIn("Try free for 7 days, then $1.99/year", card)
            self.assertIn("Sign in", card)
            self.assertNotRegex(card, r"(?i)water temp")
            self.assertEqual(gh.BLOCK_RE.sub("", h).encode(), before[p])  # nothing else was changed

    def test_fish_structure_map_and_old_browsers_are_covered(self):
        d = self.site("true")
        self.run_hook(d)
        home = (d / "index.html").read_text(encoding="utf-8")
        self.assertIn("data-surface=", home)  # the panel prints this level, so the whole block is hidden
        self.assertIn("html:not(.b4u-data-ok) .lake-card .habitat{display:none!important}", home)
        # a browser without :has() drops those rules: the lake page numbers have one that doesn't need it
        lake = (d / "lake/az/bartlett/index.html").read_text(encoding="utf-8")
        self.assertIn("html:not(.b4u-data-ok) #live-stats [data-live]:not([data-live=bite]){display:none!important}", lake)

    def test_turning_the_flag_back_off_restores_the_pages(self):
        d = self.site("true")
        before = self.snapshot(d)
        self.run_hook(d)
        cfg = d / "paid/js/paid-config.js"
        cfg.write_text(CONFIG, encoding="utf-8")
        self.run_hook(d)
        self.assertEqual(self.snapshot(d), before)

    def test_unknown_layout_is_left_alone(self):
        d = self.site("true")
        p = d / "lake/az/alamo/index.html"
        p.write_text("<html><head></head><body>new layout</body></html>", encoding="utf-8")
        self.assertIn("warning", self.run_hook(d))
        self.assertIn("new layout", p.read_text())
        self.assertNotIn("gated", p.read_text())

    def test_build_site_runs_the_hook(self):
        self.assertIn("python3 scripts/gated_hook.py --site-dir _site", (ROOT / "scripts/build_site.sh").read_text())


if __name__ == "__main__":
    unittest.main()
