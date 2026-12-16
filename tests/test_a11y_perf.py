"""Accessibility and performance guards for every published page (docs/a11y-perf-audit.md, Dec 15 2026).
Static, stdlib only, no network. Complements tests/test_site_meta.py, which covers the indexable pages;
these checks also run on the noindex web pass pages under paid/.

  - no interactive element nested in another (<a><button>): two tab stops, announced twice, invalid HTML
  - no render-blocking Google Fonts stylesheet (load with media="print" + onload swap, <noscript> fallback)
  - every page has a <main> landmark and exactly one <h1> (the 3D view's is visually hidden)
  - aria-label on a <div>, <span> or <canvas> needs a role, or screen readers ignore it
  - every <img> has width and height (no layout shift while it loads)
  - JavaScript smooth scrolling respects prefers-reduced-motion
  - the bite page marks the chosen day and lake with aria-pressed and puts focus back after re-rendering
"""
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import site_audit  # noqa: E402

REPO = site_audit.REPO
PAID = ["paid/pass.html", "paid/bite.html", "paid/3d.html", "paid/terms.html"]


def pages():
    return [p.as_posix() for p in site_audit.html_pages(REPO) if not p.name.startswith("google")]


def text(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def strip_scripts(html):
    """Markup only: inline scripts, JSON blobs and HTML comments can contain tag-like strings."""
    html = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    return re.sub(r"<script\b[^>]*>.*?</script>", "", html, flags=re.S | re.I)


class A11yPerf(unittest.TestCase):
    def test_no_nested_interactive_elements(self):
        bad = []
        for rel in pages():
            html = strip_scripts(text(rel))
            for m in re.finditer(r"<a\b[^>]*>(.*?)</a>", html, flags=re.S | re.I):
                if re.search(r"<(button|a|select|input|textarea)\b", m.group(1), flags=re.I):
                    bad.append(f"{rel}: {m.group(0)[:90]}")
        self.assertEqual(bad, [], "\n".join(bad))

    def test_no_render_blocking_google_fonts(self):
        bad = []
        for rel in pages():
            html = text(rel)
            head = html[:html.find("</head>")] if "</head>" in html else html
            head = re.sub(r"<noscript>.*?</noscript>", "", head, flags=re.S | re.I)
            for tag in re.findall(r"<link\b[^>]*>", head, flags=re.I):
                if "fonts.googleapis.com/css" in tag and re.search(r'rel="?stylesheet', tag):
                    if 'media="print"' not in tag or "onload=" not in tag:
                        bad.append(f"{rel}: {tag[:100]}")
        self.assertEqual(bad, [], "\n".join(bad))

    def test_paid_pages_have_main_and_one_h1(self):
        for rel in PAID:
            html = strip_scripts(text(rel))
            self.assertEqual(len(re.findall(r"<main\b", html)), 1, rel)
            self.assertEqual(len(re.findall(r"<h1\b", html)), 1, rel)

    def test_aria_label_on_generic_elements_has_a_role(self):
        bad = []
        for rel in pages():
            for tag in re.findall(r"<(?:div|span|canvas)\b[^>]*\baria-label=[^>]*>", strip_scripts(text(rel)), flags=re.I):
                if not re.search(r"\brole=", tag):
                    bad.append(f"{rel}: {tag[:100]}")
        self.assertEqual(bad, [], "\n".join(bad))

    def test_images_reserve_their_size(self):
        bad = []
        for rel in pages():
            for tag in re.findall(r"<img\b[^>]*>", strip_scripts(text(rel)), flags=re.I):
                if not re.search(r"\ssrc=", tag):
                    continue  # src set by script (satellite viewer); its box is sized by CSS
                if not (re.search(r"\swidth=", tag) and re.search(r"\sheight=", tag)):
                    bad.append(f"{rel}: {tag[:100]}")
        self.assertEqual(bad, [], "\n".join(bad))

    def test_smooth_scroll_respects_reduced_motion(self):
        for rel in pages():
            html = text(rel)
            self.assertNotRegex(html, r"behavior:\s*'smooth'", f"{rel}: unconditional smooth scroll")
        self.assertIn("prefers-reduced-motion: reduce", text("index.html"))

    def test_homepage_toggles_report_their_state(self):
        home = text("index.html")
        self.assertIn("btn.setAttribute('aria-expanded', chips.classList.toggle('open') ? 'true' : 'false')", home)
        self.assertIn("tile.setAttribute('aria-expanded','true')", home)

    def test_bite_page_choices_are_announced_and_keep_focus(self):
        js = text("paid/js/bite-page.js")
        self.assertIn('aria-pressed="${d === DATE}"', js)
        self.assertIn('aria-pressed="${r.key === LAKE}"', js)
        self.assertIn("refocus('days', 'data-d', DATE)", js)
        self.assertIn("refocus('table', 'data-key', LAKE)", js)

    def test_paid_button_links_are_tall_enough(self):
        css = text("paid/css/paid.css")
        self.assertRegex(css, r"a\.btn \{[^}]*min-height: 44px")
        self.assertIn("min-height:44px", text("paid/js/gate.js"))


if __name__ == "__main__":
    unittest.main()
