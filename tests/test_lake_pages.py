"""All seven lake guides share one structure (tests/site_audit.py lake_issues; static, no network):
same h1/title form, same h2 and h3 sections in the same order, same live-stat rows and labels in US
units (ft, AF, °F), no metric units, the shared breadcrumb / sibling links / footer links, a sized
map image with alt text, the same four JSON-LD nodes with FAQ counts matching the page, and the same
CSS. Also checks that the shared navigation in the pages is exactly what the refresh generator
renders, so the next daily refresh will not change it."""
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))
import refresh  # noqa: E402
import site_audit  # noqa: E402


class LakePages(unittest.TestCase):
    def test_lake_pages_are_consistent(self):
        issues = site_audit.lake_issues()
        self.assertEqual(issues, [], "\n" + "\n".join(" | ".join(i) for i in issues))

    def test_slug_lists_agree(self):
        self.assertEqual([s for s, _, _ in refresh.GUIDE_NAV], site_audit.LAKE_SLUGS)
        self.assertEqual([u for u, _ in refresh.SITEMAP_URLS], list(site_audit.INDEXABLE.values())[:2]
                         + [f"https://b4u.fish/lake/az/{s}/" for s in site_audit.LAKE_SLUGS]
                         + ["https://b4u.fish/add-to-home/", "https://b4u.fish/widgets/", "https://b4u.fish/privacy/"])

    def test_pages_match_generator_output(self):
        for slug, name, _ in refresh.GUIDE_NAV:
            text = (ROOT / "lake" / "az" / slug / "index.html").read_text(encoding="utf-8")
            for block, body in (("lake-crumb", refresh.guide_crumb_html(name)),
                                ("lake-siblings", refresh.guide_siblings_html(slug)),
                                ("lake-footer-nav", refresh.guide_footer_nav_html())):
                self.assertIn(f"<!--{block}-->{body}<!--/{block}-->", text, f"{slug}: {block}")
            self.assertEqual(refresh._sync_map_size(text, slug), text, f"{slug}: map image size")
            self.assertIn('<ul class="facts tourneys"', text, slug)

    def test_generated_nav_has_no_app_only_terms(self):
        html = "".join(refresh.guide_crumb_html(n) + refresh.guide_siblings_html(s) for s, n, _ in refresh.GUIDE_NAV)
        self.assertEqual(refresh.public_forbidden_hits(html + refresh.guide_footer_nav_html()), [])

    def test_homepage_toolkit_matches_generator(self):
        home = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn("<!--apps-toolkit-->" + refresh.APPS_TOOLKIT_HTML + "<!--/apps-toolkit-->", home)

    def test_homepage_static_seo(self):
        import re
        home = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn("<h1 ", home)
        self.assertEqual(re.findall(r"<h1[^>]*>([^<]*)</h1>", home), ["Phoenix Lake Levels &amp; Fishing Reports"])
        self.assertTrue(re.search(r"<title>Phoenix Lake Levels Today: [^<]+ \| b4u\.fish</title>", home))
        score = re.search(r'<div class="hx-num" id="hero-num"[^>]*>(\d{1,3})</div>', home)
        self.assertTrue(score, "hero bite score is not in the static HTML")
        self.assertNotRegex(home, r'id="hero-hi">\u2014')
        word = re.search(r'<div class="hx-tier" id="hero-tier">([^<]+)</div>', home).group(1)
        self.assertIn(word.upper(), re.search(r'id="am-verdict-pill"[^>]*>([^<]+)<', home).group(1))

    def test_hub_has_level_table_and_retitle(self):
        hub = (ROOT / "lake" / "az" / "index.html").read_text(encoding="utf-8")
        self.assertIn("<title>Arizona Lake Water Levels Today", hub)
        self.assertEqual(hub.count("<tr><td><a href="), 7)

    def test_404_links_all_lakes(self):
        page = (ROOT / "404.html").read_text(encoding="utf-8")
        for s in site_audit.LAKE_SLUGS:
            self.assertIn(f"https://b4u.fish/lake/az/{s}/", page)
        self.assertIn("noindex", page)

    def test_meta_description_generator(self):
        lk = dict(elevation_ft=1134.07, percent_full=54, below_full_ft=26.33, level_change_7d_ft=0.04,
                  level_trend_7d="steady")
        d = refresh.lake_meta_description("alamo", lk)
        self.assertTrue(70 <= len(d) <= 165, d)
        self.assertIn("1,134.07 ft, 54% full, 26.3 ft below full, steady this week", d)
        lk.update(level_change_7d_ft=None, level_trend_7d=None)
        self.assertNotIn("this week", refresh.lake_meta_description("alamo", lk))
        self.assertIsNone(refresh.lake_meta_description("alamo", dict(lk, elevation_ft=None)))


if __name__ == "__main__":
    unittest.main()
