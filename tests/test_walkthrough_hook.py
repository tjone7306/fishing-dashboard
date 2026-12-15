"""python3 -m unittest discover -s tests: scripts/walkthrough_hook.py (docs/WALKTHROUGH.md).

Proves the flag-off promises: the repo pages carry no walkthrough hook, a build with both switches off is
byte-identical and publishes no walkthrough files, and the shipped default (preview) adds only an inline
loader that requests nothing unless the visitor asked for the preview."""
import importlib.util
import pathlib
import re
import shutil
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("wh", ROOT / "scripts" / "walkthrough_hook.py")
wh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wh)
CONFIG = ROOT / "walkthrough" / "walkthrough-config.js"
SLUGS = ["alamo", "apache", "bartlett", "canyon", "lake-pleasant", "roosevelt", "saguaro"]


def set_flag(text, name, value):
    out, n = re.subn(r"^(\s*" + name + r"\s*:\s*)\w+(\s*,)", lambda m: m.group(1) + value + m.group(2), text, flags=re.M)
    assert n == 1, name
    return out


class T(unittest.TestCase):
    def site(self, walkthrough, preview):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        shutil.copytree(ROOT / "lake", d / "lake")
        shutil.copytree(ROOT / "walkthrough", d / "walkthrough")
        shutil.copytree(ROOT / "guide", d / "guide")
        shutil.copy(ROOT / "index.html", d / "index.html")
        cfg = CONFIG.read_text(encoding="utf-8")
        cfg = set_flag(cfg, "WALKTHROUGH", "true" if walkthrough else "false")
        cfg = set_flag(cfg, "PREVIEW_PARAM", "true" if preview else "false")
        (d / "walkthrough" / "walkthrough-config.js").write_text(cfg, encoding="utf-8")
        return d

    def test_shipped_switch_is_off(self):
        cfg = CONFIG.read_text(encoding="utf-8")
        self.assertRegex(cfg, r"(?m)^\s*WALKTHROUGH: false,")
        self.assertIn(wh.mode_from_config(cfg), ("preview", "off"))
        self.assertEqual(wh.mode_from_config("  WALKTHROUGH: true,\n  PREVIEW_PARAM: false,\n"), "on")
        self.assertEqual(wh.mode_from_config("  WALKTHROUGH: false,\n  PREVIEW_PARAM: true,\n"), "preview")
        self.assertEqual(wh.mode_from_config("  WALKTHROUGH: false,\n  PREVIEW_PARAM: false,\n"), "off")
        for v in ["'true'", "1", "TRUE", "on"]:          # only a literal true turns it on
            self.assertEqual(wh.mode_from_config(f"  WALKTHROUGH: {v},\n  PREVIEW_PARAM: {v},\n"), "off", v)
        self.assertEqual(wh.mode_from_config(""), "off")

    def test_repo_pages_carry_no_hook(self):
        pages = wh.pages(ROOT)
        self.assertEqual(len(pages), 2 + len(SLUGS))
        for p in pages:
            h = p.read_text(encoding="utf-8")
            self.assertNotIn("b4u-walkthrough", h, p)
            self.assertNotIn("/walkthrough/", h, p)
            self.assertNotIn('href="/guide/', h, p)

    def test_both_switches_off_is_byte_identical_and_publishes_nothing(self):
        d = self.site(False, False)
        before = {p: p.read_bytes() for p in wh.pages(d)}
        self.assertEqual(len(before), 2 + len(SLUGS))
        wh.main(["--site-dir", str(d)])
        for p, b in before.items():
            self.assertEqual(p.read_bytes(), b, p)
            self.assertEqual(b, (ROOT / p.relative_to(d)).read_bytes(), p)
        self.assertFalse((d / "walkthrough").exists())
        self.assertFalse((d / "guide").exists())

    def test_preview_adds_only_an_inert_inline_loader(self):
        d = self.site(False, True)
        wh.main(["--site-dir", str(d)])
        wh.main(["--site-dir", str(d)])      # idempotent
        for p in wh.pages(d):
            h = p.read_text(encoding="utf-8")
            src = (ROOT / p.relative_to(d)).read_text(encoding="utf-8")
            self.assertEqual(h.count(wh.MARK_OPEN), 1, p)
            # the only difference from the repo page is the one hook line before </body>
            self.assertEqual(h.replace(wh.HOOK_PREVIEW + "\n", ""), src, p)
            self.assertLess(h.index(wh.MARK_OPEN), h.rindex("</body>"))
        hook = wh.HOOK_PREVIEW
        # no tag that could trigger a request or paint anything: one inline script, no src/href/link/img/style
        self.assertEqual(hook.count("<script>"), 1)
        self.assertEqual(len(re.findall(r"<(?!/?script>|!--)", hook)), 0, hook)
        self.assertNotRegex(hook, r"<script[^>]+src=")
        # the walkthrough script is only added inside the `=== '1'` check on the preview key
        body = hook[hook.index("<script>"):]
        self.assertLess(body.index("getItem(k)==='1'"), body.index("createElement('script')"))
        self.assertLess(body.index("createElement('script')"), body.index(wh.SCRIPT_SRC))
        self.assertIn("try{", body)
        self.assertIn("catch(e){}", body)
        # guide stays unlisted while the walkthrough is not on for everyone
        self.assertIn('content="noindex', (d / "guide" / "index.html").read_text(encoding="utf-8"))

    def test_on_one_module_hook_per_page_and_back_off(self):
        d = self.site(True, True)
        wh.main(["--site-dir", str(d)])
        wh.main(["--site-dir", str(d)])
        for p in wh.pages(d):
            h = p.read_text(encoding="utf-8")
            self.assertEqual(h.count(f'<script type="module" src="{wh.SCRIPT_SRC}"></script>'), 1, p)
            self.assertEqual(h.count(wh.MARK_OPEN), 1, p)
            self.assertIn("/pv.js", h)
        self.assertNotIn("noindex", (d / "guide" / "index.html").read_text(encoding="utf-8"))
        # on -> preview swaps the hook in place; -> off restores the repo bytes
        wh.main(["--site-dir", str(d), "--mode", "preview"])
        for p in wh.pages(d):
            h = p.read_text(encoding="utf-8")
            self.assertEqual(h.count(wh.MARK_OPEN), 1, p)
            self.assertNotIn('src="' + wh.SCRIPT_SRC, h)
        wh.main(["--site-dir", str(d), "--mode", "off"])
        for p in wh.pages(d):
            self.assertEqual(p.read_bytes(), (ROOT / p.relative_to(d)).read_bytes(), p)

    def test_apply_hook_edge_cases(self):
        self.assertEqual(wh.apply_hook("<p>no body tag</p>", "on"), "<p>no body tag</p>")
        self.assertEqual(wh.apply_hook("<body>x</body>", "off"), "<body>x</body>")
        once = wh.apply_hook("<body>x</body>", "on")
        self.assertEqual(wh.apply_hook(once, "on"), once)
        self.assertEqual(wh.apply_hook(once, "off"), "<body>x</body>")

    def test_build_site_runs_the_hook_and_publishes_the_files(self):
        sh = (ROOT / "scripts" / "build_site.sh").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/walkthrough_hook.py --site-dir _site", sh)
        for name in ("walkthrough", "guide"):
            self.assertNotIn(f"--exclude='{name}'", sh)

    def test_service_worker_and_generators_do_not_reference_the_walkthrough(self):
        # nothing precaches or links the walkthrough, so "off" really means no request
        for rel in ("sw.js", "pv.js", "cst-sale-bubble.js", "manifest.webmanifest", "sitemap.xml"):
            self.assertNotIn("walkthrough", (ROOT / rel).read_text(encoding="utf-8"), rel)


if __name__ == "__main__":
    unittest.main()
