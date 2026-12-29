"""Focused regression tests for the home page mobile hero readability and loading fixes."""
import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
INDEX = (REPO / "index.html").read_text(encoding="utf-8")


class MobileHeroFixes(unittest.TestCase):
    def test_cst_logo_has_explicit_dimensions(self):
        m = re.search(r'<img\b[^>]*src="cst-logo\.png"[^>]*>', INDEX)
        self.assertIsNotNone(m, "cst-logo.png img tag missing")
        tag = m.group(0)
        self.assertRegex(tag, r'\bwidth="\d+"')
        self.assertRegex(tag, r'\bheight="\d+"')

    def test_day_label_mobile_override_follows_base_rule(self):
        base = INDEX.find(".am-day .am-day-lbl{")
        mobile = INDEX.find("@media(max-width:480px){.am-days-row{gap:4px}.am-day{padding:7px 1px 8px}.am-day .am-day-lbl{")
        self.assertGreater(base, 0, "base .am-day .am-day-lbl rule missing")
        self.assertGreater(mobile, base, "mobile .am-day-lbl override must follow the base rule")

    def test_main_grid_stacks_on_phones(self):
        self.assertIn("@media(max-width:599px){.am-main-grid{grid-template-columns:1fr;gap:10px}}", INDEX)

    def test_map_change_button_touch_target(self):
        m = re.search(r"\.am-map-chg\{[^}]*min-height:(\d+)px", INDEX)
        self.assertIsNotNone(m, ".am-map-chg min-height missing")
        self.assertGreaterEqual(int(m.group(1)), 36)

    def test_satellite_image_uses_same_origin_without_tint(self):
        self.assertIn("url.indexOf('https://b4u.fish/sat/')===0", INDEX)
        self.assertIn("url.slice('https://b4u.fish'.length)", INDEX)
        # No CSS filter / tint / overlay applied to the real Sentinel-2 image.
        m = re.search(r"\.am-map-canvas \.am-map-img\{([^}]*)\}", INDEX)
        self.assertIsNotNone(m)
        self.assertNotIn("filter", m.group(1))
        self.assertNotIn("mix-blend-mode", m.group(1))

    def test_no_free_7_days_copy_on_public_pages(self):
        pages = [REPO / "index.html", *sorted((REPO / "lake" / "az").rglob("index.html"))]
        for p in pages:
            txt = p.read_text(encoding="utf-8")
            self.assertIsNone(re.search(r"(?i)free\s+7\s+days", txt), f"found free 7 days copy in {p}")


if __name__ == "__main__":
    unittest.main()
