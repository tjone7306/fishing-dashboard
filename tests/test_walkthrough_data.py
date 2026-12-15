"""python3 -m unittest discover -s tests: runs the node tests for the walkthrough step / guide data
(tests/walkthrough_data.test.mjs) and checks the guide page shell. Skips the node part when node is missing.

The headless-Chrome end-to-end checks are separate and opt-in (they need Google Chrome):
    node tests/walkthrough_e2e.mjs            or            B4U_E2E=1 python3 -m unittest tests.test_walkthrough_data
"""
import os
import pathlib
import re
import shutil
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
NODE = shutil.which("node") or next((p for p in ("/opt/homebrew/opt/node@22/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node") if os.path.exists(p)), None)
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


class T(unittest.TestCase):
    @unittest.skipUnless(NODE, "node not installed")
    def test_node_data_tests_pass(self):
        r = subprocess.run([NODE, "--test", "tests/walkthrough_data.test.mjs"], cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout[-4000:] + r.stderr[-2000:])
        self.assertRegex(r.stdout, r"# fail 0")

    @unittest.skipUnless(NODE and os.environ.get("B4U_E2E") == "1" and os.path.exists(CHROME), "opt-in: B4U_E2E=1 with node and Google Chrome")
    def test_headless_e2e(self):
        r = subprocess.run([NODE, "tests/walkthrough_e2e.mjs"], cwd=ROOT, capture_output=True, text=True, timeout=900)
        self.assertEqual(r.returncode, 0, r.stdout[-6000:] + r.stderr[-2000:])

    def test_guide_page_shell(self):
        h = (ROOT / "guide" / "index.html").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"<h1[ >]", h)), 1)
        self.assertIn('<html lang="en">', h)
        self.assertIn('name="viewport"', h)
        self.assertIn('id="replay-tour"', h)
        self.assertIn(">Replay the tour<", h)
        self.assertIn('<script type="module" src="/walkthrough/guide.js"></script>', h)
        # unlisted until the walkthrough is on for everyone (scripts/walkthrough_hook.py strips this then)
        self.assertEqual(h.count("<!--b4u-walkthrough-noindex-->"), 1)
        self.assertIn('content="noindex"', h)
        # no tracking and nothing third-party on the guide page
        self.assertNotIn("pv.js", h)
        self.assertNotRegex(h, r'(src|href)="https?://(?!b4u\.fish/)')
        # every local file it references exists
        for ref in re.findall(r'(?:src|href)="(/[^"#]*)"', h):
            f = ROOT / ref.lstrip("/")
            self.assertTrue((f / "index.html").is_file() if ref.endswith("/") else f.is_file(), ref)

    def test_walkthrough_files_are_small(self):
        total = sum(p.stat().st_size for p in (ROOT / "walkthrough").iterdir() if p.is_file())
        self.assertLess(total, 80_000, "walkthrough/ should stay light")


if __name__ == "__main__":
    unittest.main()
