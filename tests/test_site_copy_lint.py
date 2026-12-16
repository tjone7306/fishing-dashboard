"""Copy lint for everything b4u.fish serves (Tim's standing rules, Dec 2026).

Fails when user-visible site text:
  * mentions water temperature in any wording ("temperature" on B4UFish always means AIR temperature), or
  * carries a layout-maker / tool credit ("by Claude", "by AntiGravity", "by B4U.FISH", "made with ...").

Scope: every tracked file the site publishes (HTML, JS, JSON, manifest, SVG, XML, TXT, GPX), skipping
developer-only folders (tests, docs, scripts, worker, ops, tools, .github, test pages under paid/test)
and large third-party data (paid/vendor, lake/az/_maps/geo). HTML comments and JS/CSS comments are
ignored because visitors never see them; script strings are checked because they become page text.
"""
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXTS = {".html", ".js", ".mjs", ".json", ".webmanifest", ".svg", ".xml", ".txt", ".gpx"}
SKIP_TOP = {"tests", "docs", "scripts", "worker", "ops", "tools", ".github", "netlify"}
SKIP_PARTS = ("paid/vendor/", "lake/az/_maps/geo/", "/test/", "node_modules/")

WATER_TEMP = [
    re.compile(r"\bwater[\s_-]*temp(?:erature)?s?\b", re.I),
    re.compile(r"\bwatertemp", re.I),
    re.compile(r"\b(?:surface|lake|sea)[\s_-]*temp(?:erature)?s?\b", re.I),
    re.compile(r"\btemp(?:erature)?s?\s+(?:of|in)\s+the\s+(?:water|lake)\b", re.I),
]
CREDIT = [
    re.compile(r"\b(?:made|designed|built|created|crafted|generated|layout|laid\s+out|powered)\s+(?:by|with)\s+"
               r"(?:claude|anti[\s-]?gravity|b4u\.?\s?fish|ai)\b", re.I),
    re.compile(r"\bby\s+(?:claude|anti[\s-]?gravity|b4u\.fish)\b", re.I),
    re.compile(r"\b(?:claude|anti[\s-]?gravity)\b", re.I),
]


def site_files():
    try:
        out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, check=True, capture_output=True).stdout
        names = [n for n in out.decode("utf-8").split("\0") if n]
    except (OSError, subprocess.CalledProcessError):
        names = [str(p.relative_to(ROOT)) for p in ROOT.rglob("*") if p.is_file()]
    keep = []
    for n in names:
        n = n.replace("\\", "/")
        if n.split("/", 1)[0] in SKIP_TOP or n.startswith("."):
            continue
        if any(s in "/" + n for s in SKIP_PARTS) or Path(n).suffix.lower() not in EXTS:
            continue
        if Path(n).name in ("CLAUDE.md", "RESULT.md"):
            continue
        keep.append(n)
    data = ROOT / "data" / "social_reports.json"  # published by Pages once the feature is on
    if data.exists() and "data/social_reports.json" not in keep:
        keep.append("data/social_reports.json")
    return sorted(keep)


def visible_text(name, text):
    """Drop comments visitors never see. Keeps string literals (they are rendered)."""
    text = re.sub(r"<!--.*?-->", " ", text, flags=re.S)
    if Path(name).suffix.lower() in (".html", ".js", ".mjs", ".svg"):
        text = re.sub(r"/\*.*?\*/", " ", text, flags=re.S)
        text = re.sub(r"(?m)^\s*//.*$", " ", text)
    return text


def problems(text):
    hits = []
    for kind, pats in (("water temperature", WATER_TEMP), ("layout-maker credit", CREDIT)):
        for p in pats:
            for m in p.finditer(text):
                lo, hi = max(0, m.start() - 40), m.end() + 40
                hits.append(f"{kind}: ...{text[lo:hi]!s}...".replace("\n", " "))
    return hits


class SiteCopyLint(unittest.TestCase):
    def test_scope_covers_the_public_site(self):
        files = site_files()
        for must in ("index.html", "lake/az/index.html", "lake/az/roosevelt/index.html", "privacy/index.html",
                     "widgets/index.html", "satellite/index.html", "lakes.json", "guides.json",
                     "manifest.webmanifest", "copperstate-sale.json", "sw.js"):
            self.assertIn(must, files)
        self.assertTrue(any(f.startswith("paid/js/") for f in files))
        self.assertFalse(any(f.startswith(("tests/", "docs/", "scripts/", "worker/")) for f in files))

    def test_no_water_temperature_or_maker_credit_in_site_text(self):
        bad = []
        for name in site_files():
            try:
                text = (ROOT / name).read_text(encoding="utf-8")
            except (UnicodeDecodeError, FileNotFoundError):
                continue
            bad += [f"{name}: {h}" for h in problems(visible_text(name, text))]
        self.assertEqual(bad, [], "Tim's rules: no water temperature, no layout-maker credits\n" + "\n".join(bad[:30]))

    def test_patterns_catch_known_bad_copy(self):
        for s in ("Water temp 58°", "water_temperature", "WaterTemp", "water-temps are dropping",
                  "Surface temp: 61", "lake temperature", "the temperature of the water",
                  "Layout by Claude", "by AntiGravity", "Made with Anti-Gravity", "Designed by B4U.FISH",
                  "Default (by B4U.FISH)", "Built with AI", "Claude"):
            self.assertTrue(problems(s), s)

    def test_patterns_allow_normal_copy(self):
        for s in ("Air temperature 72°", "Temperature", "temp_f", "Water level 1,912 ft", "Inflow 120 cfs",
                  "Outflow", "Default", "Bite score", "Hi 78° Lo 52°", "by the dam", "B4U.FISH",
                  "Clear water today", "water clarity", "made by hand", "Made in Arizona",
                  "Copperstate Tackle weekend sale"):
            self.assertEqual(problems(s), [], s)

    def test_comments_are_not_visible_text(self):
        self.assertEqual(problems(visible_text("a.html", "<!-- never water temperature --><p>Hi</p>")), [])
        self.assertEqual(problems(visible_text("a.js", "/* no water temp */\n  // by Claude\nvar a=1;")), [])
        self.assertTrue(problems(visible_text("a.js", "el.textContent = 'Water temp 60';")))


if __name__ == "__main__":
    unittest.main()
