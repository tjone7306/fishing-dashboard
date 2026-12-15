"""No broken internal links, images, scripts, stylesheets, anchors, manifest icons or sitemap URLs
in the published pages (tests/site_audit.py; static, no network)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import site_audit  # noqa: E402

# Known and out of scope for the public-site checks: the paid tier pages (paid/) are owned by the
# paid-tier work. Listed here so a NEW broken link still fails; remove an entry when it is fixed.
KNOWN = {
    ("paid/3d.html", "./pass.html#signin"),   # pass.html has no id="signin" (link still opens the page)
    # Views of the marketplace page, opened by paid/js/market.js from the hash (docs/SOCIAL-MARKET.md), not element ids.
    ("paid/market.html", "#browse"), ("paid/market.html", "#new"), ("paid/market.html", "#mine"),
}


class SiteLinks(unittest.TestCase):
    def test_no_broken_internal_references(self):
        issues = [i for i in site_audit.link_issues() if (i[0], i[2]) not in KNOWN]
        self.assertEqual(issues, [], "\n" + "\n".join(" | ".join(map(str, i)) for i in issues))

    def test_known_list_is_current(self):
        found = {(i[0], i[2]) for i in site_audit.link_issues()}
        self.assertEqual(KNOWN - found, set(), "fixed: remove from KNOWN")

    def test_audit_sees_the_real_pages(self):
        pages = {p.as_posix() for p in site_audit.html_pages(site_audit.REPO)}
        for need in site_audit.INDEXABLE:
            self.assertIn(need, pages)
        refs = site_audit.load(site_audit.REPO, "index.html").refs
        self.assertGreater(len(refs), 30)

    def test_detects_a_broken_link(self):
        """The checker itself works: a page with a bad href, a bad image and a bad anchor is caught."""
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "a").mkdir()
            (root / "index.html").write_text(
                '<html><body><a href="/a/">ok</a><a href="/a/#top">ok</a><a href="/a/#nope">x</a>'
                '<a href="missing/">x</a><img src="nope.png" alt=""><a href="https://b4u.fish/gone/">x</a>'
                '<a href="https://example.com/">external</a></body></html>', encoding="utf-8")
            (root / "a" / "index.html").write_text('<html><body><h1 id="top">A</h1></body></html>', encoding="utf-8")
            bad = sorted(i[2] for i in site_audit.link_issues(root))
        self.assertEqual(bad, ["/a/#nope", "https://b4u.fish/gone/", "missing/", "nope.png"])


if __name__ == "__main__":
    unittest.main()
