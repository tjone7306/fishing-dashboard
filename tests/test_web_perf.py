"""Static performance, caching, and tap-target guards for b4u.fish (Dec 15 2026).

Stdlib only, no network. Protects the performance and accessibility wins from x-web-perf across
the homepage, all seven lake guides, help/legal pages, web pass pages, pv.js, and sw.js.
"""
import os
import re
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import site_audit  # noqa: E402

REPO = site_audit.REPO


def read(rel):
    return (REPO / rel).read_text(encoding="utf-8")


def pages():
    return [p.as_posix() for p in site_audit.html_pages(REPO) if not p.name.startswith("google")]


def static_imports(js_rel):
    """Relative './foo.js' static ES imports in a JS module."""
    src = read(js_rel)
    return sorted(set(re.findall(r"""from\s+['"](\./[^'"]+\.js)['"]""", src)))


class WebPerfGuards(unittest.TestCase):
    def test_homepage_no_static_firebase_import(self):
        home = read("index.html")
        self.assertNotRegex(
            home,
            r'import\s+\{[^}]*\}\s+from\s+["\']https://www\.gstatic\.com/firebasejs/',
            "Firebase SDK must be dynamically imported after load+idle, not statically imported",
        )
        self.assertIn("requestIdleCallback(countVisit", home)
        self.assertIn("if(!sid||localStorage.getItem(_vk)) return;", home)
        self.assertIn('import(FB+"firebase-app.js")', home)

    def test_homepage_hero_and_graph_fire_on_bs_data_parse(self):
        home = read("index.html")
        # Fired as the first statement of the script right after #bs-data (not on the line next to it: refresh.py
        # rewrites the #bs-data line several times a day and an adjacent edit conflicts with every refresh commit).
        i = home.index('<script id="bs-data"')
        nxt = home[home.index("</script>", i) + len("</script>"):]
        self.assertTrue(nxt.startswith("\n<script>\ndocument.dispatchEvent(new Event('b4u:data'));"), nxt[:120])
        self.assertGreaterEqual(home.count("addEventListener('b4u:data'"), 2, "hero dial + hourly graph listen for b4u:data")
        # Stale hardcoded summer placeholder numbers must not flash before #bs-data renders.
        hero = home[home.index('<div class="hx-hero"'):home.index('<script id="airnow-js">')]
        for stale in ("100°", "78°", "108° · 5 PM", "Lo 82°", "Crescent 1%"):
            self.assertNotIn(stale, hero, f"stale placeholder {stale!r} in hero markup")

    def test_homepage_reserves_dynamic_layout_space_for_cls(self):
        home = read("index.html")
        for needle in (
            "#fcst-7day{min-height:215px}",
            "@media (max-width:760px){#fcst-7day{min-height:433px}}",
            "@media (max-width:420px){#fcst-7day{min-height:634px}}",
            ".hx-now-d{min-height:2.6em}",
            ".sort-bar{min-height:44px}",
            ".hx-line-space .hx-copy::after{",
            ".hx-line-space .hx-copy:has(> .hx-hl + *)::after{content:none}",
            '<script id="hx-line-space">',
        ):
            self.assertIn(needle, home)
        # 7-day grid seeds synchronously from embedded #bs-data and re-decorates when live weather arrives.
        self.assertIn("var _seed = readBsByDay();", home)
        self.assertIn("document.addEventListener('fcst7day-ready', decorateOutlookTiles);", home)
        self.assertIn("document.addEventListener('fcst7day-fallback', decorateOutlookTiles);", home)
        # showLive() must populate #fcst-7day BEFORE dispatching fcst7day-ready so badges & click handlers attach to live tiles.
        self.assertRegex(home, r"function showLive\(d\)\{\s*window\.__fcst7day = d;\s*renderDaily\(d\.daily\);")
        # decorateOutlookTiles() must compute bestRank/bestIdx before skipping already-decorated tiles (idempotent .pick).
        dec_body = home[home.index("function decorateOutlookTiles()"):home.index("function watchOutlook()")]
        self.assertLess(dec_body.index("if(r > bestRank)"), dec_body.index("if(tile.querySelector('.fcst-bs')) return;"))

    def test_homepage_preloads_weather_and_gate_module_graph(self):
        home = read("index.html")
        head = home[:home.index("</head>")]
        self.assertIn('<link rel="preconnect" href="https://tjone7306.github.io" crossorigin/>', head)
        self.assertIn('<script id="b4u-wx-preload">', head)
        self.assertIn("window.__b4uWxP || fetch(WX_URL", home)
        for dep in static_imports("paid/js/gate.js"):
            name = dep.lstrip("./")
            self.assertIn(
                f'<link rel="modulepreload" href="/paid/js/{name}">',
                home,
                f"index.html missing modulepreload for gate.js import {name}",
            )

    def test_lake_pages_prioritize_lcp_map_image(self):
        for slug in site_audit.LAKE_SLUGS:
            rel = f"lake/az/{slug}/index.html"
            html = read(rel)
            m = re.search(r'<img\b[^>]*src="map\.svg"[^>]*>', html)
            self.assertIsNotNone(m, f"{rel}: missing map.svg <img>")
            tag = m.group(0)
            self.assertIn('fetchpriority="high"', tag, f"{rel}: LCP map.svg lacks fetchpriority=high")
            self.assertNotIn('loading="lazy"', tag, f"{rel}: LCP map.svg must never be lazy-loaded")
            self.assertRegex(tag, r'\bwidth="\d+"', rel)
            self.assertRegex(tag, r'\bheight="\d+"', rel)

    def test_pageviews_beacon_is_deferred_and_low_priority(self):
        for rel in pages():
            html = read(rel)
            if "/pv.js" not in html:
                continue
            self.assertIn(
                '<script src="/pv.js" defer fetchpriority="low"></script>',
                html,
                f"{rel}: /pv.js tag must be defer + fetchpriority=low",
            )
        self.assertIn('<script src="/pv.js" defer fetchpriority="low"></script>', read("scripts/refresh.py"))
        pv = read("pv.js")
        self.assertIn('addEventListener("load", schedule', pv)
        self.assertIn('addEventListener("pagehide"', pv)
        self.assertIn('priority: "low"', pv)

    def test_no_render_blocking_external_scripts_in_head(self):
        bad = []
        for rel in pages():
            html = read(rel)
            head = html[:html.find("</head>")] if "</head>" in html else ""
            for tag in re.findall(r"<script\b[^>]*\bsrc=[^>]*>", head, flags=re.I):
                if not re.search(r'\b(defer|async)\b|type=["\']module["\']', tag, flags=re.I):
                    bad.append(f"{rel}: {tag}")
        self.assertEqual(bad, [], "\n".join(bad))

    def test_below_fold_and_embedded_images_are_sized_and_lazy(self):
        home = read("index.html")
        for needle in ("icon-limitlock-104.png", "mzstatic.com", "wixstatic.com"):
            m = re.search(r"<img\b[^>]*" + re.escape(needle) + r"[^>]*>", home)
            self.assertIsNotNone(m, f"missing expected image {needle}")
            tag = m.group(0)
            self.assertIn('loading="lazy"', tag, tag)
            self.assertIn('decoding="async"', tag, tag)
            self.assertRegex(tag, r'\bwidth="\d+"', tag)
            self.assertRegex(tag, r'\bheight="\d+"', tag)
        ath = read("add-to-home/index.html")
        for tag in re.findall(r"<img\b[^>]*>", ath):
            self.assertIn('loading="lazy"', tag, f"add-to-home img should be lazy: {tag}")
            self.assertRegex(tag, r'\bwidth="\d+"', tag)
            self.assertRegex(tag, r'\bheight="\d+"', tag)
        bubble = read("cst-sale-bubble.js")
        self.assertRegex(bubble, r'<img\b[^>]*cst-logo\.png[^>]*width="36"[^>]*height="36"')

    def test_paid_pages_modulepreload_and_lazy_threejs(self):
        viewer = read("paid/js/viewer.js")
        self.assertNotRegex(
            viewer,
            r"import\s*\{[\s\S]*?\}\s*from\s*['\"]\.\./vendor/three-lite\.min\.js['\"]",
            "viewer.js must dynamically import three-lite.min.js only after entitlement passes",
        )
        self.assertIn("import('../vendor/three-lite.min.js')", viewer)
        # Entitlement check happens before dynamic three-lite import.
        self.assertLess(viewer.index("refreshPass()"), viewer.index("import('../vendor/three-lite.min.js')"))

        for html_rel, entry_js in (
            ("paid/pass.html", "paid/js/pass-page.js"),
            ("paid/bite.html", "paid/js/bite-page.js"),
            ("paid/3d.html", "paid/js/viewer.js"),
        ):
            html = read(html_rel)
            for dep in static_imports(entry_js):
                self.assertIn(
                    f'<link rel="modulepreload" href="{dep.replace("./", "./js/")}">',
                    html,
                    f"{html_rel}: missing modulepreload for {entry_js} import {dep}",
                )
        # pass.html reserves space for the 3 features populated from premium.json.
        self.assertIn("#features { min-height:96px; }", read("paid/pass.html"))

    def test_service_worker_freshness_and_cache_safety(self):
        sw = read("sw.js")
        self.assertRegex(sw, r"const CACHE = 'b4u-fish-v[6-9]\d*'")
        # Daily lake maps and daily JSON/GPX use networkFirst + HTTP revalidation (no-cache).
        self.assertIn(r"/\/map\.svg$/", sw)
        self.assertIn("cache: 'no-cache'", sw)
        self.assertIn("networkFirst(e, req, null, true)", sw)
        # Never caches SW script, deploy hash, cache-busted ?t=, partial 206, or non-200/opaque responses.
        self.assertIn("u.pathname === '/sw.js'", sw)
        self.assertIn("u.searchParams.has('t')", sw)
        self.assertIn("req.headers.has('range')", sw)
        self.assertIn("r.status === 200 && r.type === 'basic'", sw)
        self.assertIn("e.waitUntil(p)", sw)
        # Satellite images use a bounded cache.
        self.assertIn("SAT_CACHE", sw)
        self.assertIn("trimCache(", sw)

    def test_remaining_tap_targets_are_44px(self):
        d3 = read("paid/3d.html")
        self.assertIn("@media (pointer:coarse), (max-width:768px)", d3)
        self.assertIn(".pbar select, .pbar button { min-height:44px; min-width:44px; }", d3)
        self.assertIn("#lock .card a:not(.btn)", d3)
        self.assertIn("min-height:44px", d3)
        self.assertIn('<p class="muted navlinks">Privacy: <a href="../privacy/">privacy policy</a>.</p>', read("paid/terms.html"))
        home = read("index.html")
        self.assertRegex(home, r"\.fcst-detail-close\{[^}]*min-width:44px[^}]*min-height:44px")
        for btn in re.findall(r'<button class="fcst-detail-close"[^>]*>', home):
            self.assertIn('type="button"', btn, btn)
        self.assertIn("min-height:44px", read("paid/js/gate.js"))
        self.assertIn("min-height:44px", read("paid/js/anglers.js"))


if __name__ == "__main__":
    unittest.main()
