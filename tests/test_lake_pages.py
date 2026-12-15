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
                                ("lake-airnow", refresh.guide_airnow_html(slug, name)),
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


if __name__ == "__main__":
    unittest.main()
