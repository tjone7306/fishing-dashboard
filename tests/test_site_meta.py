"""SEO / accessibility basics on every indexable page (tests/site_audit.py; static, no network):
lang, charset, viewport, title and description length, canonical, Open Graph + Twitter tags, og:image
file, JSON-LD that parses, one <h1>, no skipped heading levels, <img> alt + size, labelled controls,
a <main> landmark, and sitemap.xml / robots.txt agreeing with the real pages."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import site_audit  # noqa: E402


class SiteMeta(unittest.TestCase):
    def test_indexable_pages_have_required_meta(self):
        issues = site_audit.meta_issues()
        self.assertEqual(issues, [], "\n" + "\n".join(" | ".join(i) for i in issues))

    def test_sitemap_lists_exactly_the_indexable_pages(self):
        self.assertEqual(sorted(site_audit.sitemap_locs()), sorted(site_audit.INDEXABLE.values()))

    def test_non_content_pages_are_noindex(self):
        """Published pages that are not in the sitemap must not be indexed (paid tier, test pages)."""
        for rel in site_audit.html_pages(site_audit.REPO):
            s = rel.as_posix()
            if s in site_audit.INDEXABLE or s.startswith("google"):
                continue
            pg = site_audit.load(site_audit.REPO, rel)
            self.assertIn("noindex", pg.meta.get("robots", ""), f"{s} is published, not in the sitemap, and indexable")

    def test_homepage_head_has_no_render_blocking_third_party_css(self):
        pg = site_audit.load(site_audit.REPO, "index.html")
        head = pg.text[:pg.text.index("</head>")]
        import re
        blocking = [t for t in re.findall(r"<link[^>]+rel=\"stylesheet\"[^>]*>", head)
                    if "media=\"print\"" not in t and "href=\"http" in t]
        blocking = [t for t in blocking if not re.search(r"<noscript>[^<]*" + re.escape(t), head)]
        self.assertEqual(blocking, [])

    def test_habitat_map_reads_levels_with_thousands_separators(self):
        """The refresh writes data-surface="2,133.07"; a bare parseFloat() read that as 2 ft, which
        marked every fish-structure site as dry."""
        import re
        home = (site_audit.REPO / "index.html").read_text(encoding="utf-8")
        surfaces = re.findall(r'data-surface="([^"]*)"', home)
        self.assertGreaterEqual(len(surfaces), 5)
        self.assertTrue(any("," in v for v in surfaces))
        self.assertNotIn("parseFloat(hab.dataset.surface)", home)
        self.assertIn("String(hab.dataset.surface || '').replace(/,/g, '')", home)
        for v in surfaces:
            self.assertGreater(float(v.replace(",", "")), 1000, v)

    def test_service_worker_only_caches_good_responses(self):
        sw = (site_audit.REPO / "sw.js").read_text(encoding="utf-8")
        self.assertIn("r.status === 200", sw)
        self.assertRegex(sw, r"const CACHE = 'b4u-fish-v\d+'")


if __name__ == "__main__":
    unittest.main()
