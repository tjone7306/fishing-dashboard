"""Search and share metadata on every published page (scripts/seo.py; static, no network).

Guards: titles / descriptions unique and the right length, canonical = og:url = sitemap <loc>, share tags
that agree with the page, JSON-LD whose @id references resolve and whose facts match lakes.json,
tournaments.json and the visible page, sitemap and robots agreeing with the files build_site.sh
publishes, heading order, lake-to-lake links, no water-temperature copy, and a generator that is
idempotent, upgrades an old page, and refuses to publish app-only content."""
import copy
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from collections import Counter
from datetime import date, datetime
from pathlib import Path

ROOT = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "tests"))
import seo  # noqa: E402
import site_audit  # noqa: E402

SITE = seo.SITE
WATER_TEMP = re.compile(
    r"water[\s-]*temp|(?:warm|cool|cold)(?:er|ing)?[\s-]+water|water\s+(?:is\s+|gets\s+)?(?:warm|cool|cold)|"
    r"warming (?:pocket|shallow|flat)|surface temp", re.I)


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


def graph(rel):
    """{@type: [nodes]} of a page's JSON-LD."""
    out = {}
    for raw in site_audit.Page(read(rel)).jsonld:
        d = json.loads(raw)
        for n in d.get("@graph", [d]):
            out.setdefault(n["@type"], []).append(n)
    return out


def walk(node):
    if isinstance(node, dict):
        yield node
        for v in node.values():
            yield from walk(v)
    elif isinstance(node, list):
        for v in node:
            yield from walk(v)


def visible(html):
    html = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", html)
    return seo.text_of(re.sub(r"<[^>]+>", " ", html))


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pages = {rel: site_audit.Page(read(rel)) for rel in site_audit.INDEXABLE}
        cls.doc = json.loads(read("lakes.json"))
        cls.lakes = {lk["key"]: lk for lk in cls.doc["lakes"]}
        cls.events = [e for e in json.loads(read("tournaments.json"))["events"]
                      if (e.get("date_end") or e["date_start"]) >= cls.doc["generated_at"][:10]]

    def each_lake(self):
        for lk in seo.LAKES:
            rel = f"lake/az/{lk['slug']}/index.html"
            with self.subTest(lake=lk["slug"]):
                yield lk, rel, self.pages[rel]


class HeadTags(Base):
    def test_titles_and_descriptions_are_unique_everywhere(self):
        """Every published HTML page, the noindex ones included."""
        titles, descs = Counter(), Counter()
        for rel in site_audit.html_pages(ROOT):
            if rel.as_posix().startswith("google"):
                continue
            pg = site_audit.Page(read(rel))
            self.assertTrue(pg.title, f"{rel}: no title")
            titles[pg.title] += 1
            if pg.meta.get("description"):
                descs[pg.meta["description"]] += 1
        self.assertEqual([t for t, n in titles.items() if n > 1], [])
        self.assertEqual([d for d, n in descs.items() if n > 1], [])

    def test_lengths(self):
        for rel, pg in self.pages.items():
            with self.subTest(page=rel):
                self.assertLessEqual(len(pg.title), 65)
                self.assertTrue(70 <= len(pg.meta["description"]) <= 160, len(pg.meta["description"]))

    def test_one_canonical_url_everywhere(self):
        for rel, canon in site_audit.INDEXABLE.items():
            pg = self.pages[rel]
            with self.subTest(page=rel):
                self.assertEqual(pg.canonical, [canon])
                self.assertEqual(pg.meta["og:url"], canon)
                webpage = next(n for t, ns in graph(rel).items() if t in ("WebPage", "CollectionPage") for n in ns)
                self.assertEqual(webpage["url"], canon)

    def test_share_tags_agree_with_the_generated_pages(self):
        owned = ["index.html", "lake/az/index.html"] + [f"lake/az/{lk['slug']}/index.html" for lk in seo.LAKES]
        for rel in owned:
            m = self.pages[rel].meta
            with self.subTest(page=rel):
                self.assertEqual(self.pages[rel].title, m["og:title"] + " — b4u.fish")
                self.assertEqual(m["twitter:title"], m["og:title"])
                self.assertEqual({m["description"], m["og:description"], m["twitter:description"]}, {m["description"]})
                self.assertEqual(m["twitter:card"], "summary_large_image")

    def test_share_image_size_is_true(self):
        raw = (ROOT / "og-b4u-v2.png").read_bytes()
        w, h = int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
        for rel, pg in self.pages.items():
            self.assertEqual((pg.meta["og:image:width"], pg.meta["og:image:height"]), (str(w), str(h)), rel)

    def test_each_lake_page_names_its_lake(self):
        for lk, _rel, pg in self.each_lake():
            self.assertTrue(pg.title.startswith(lk["name"]))
            self.assertTrue(pg.meta["description"].startswith(lk["name"]))
            others = [o["name"] for o in seo.LAKES if o is not lk]
            self.assertFalse([o for o in others if o in pg.title + pg.meta["description"]])


class StructuredData(Base):
    def test_id_references_resolve_and_ids_are_unique(self):
        for rel in self.pages:
            nodes = [n for ns in graph(rel).values() for n in ns]
            ids = [n["@id"] for n in nodes if "@id" in n]
            with self.subTest(page=rel):
                self.assertEqual(len(ids), len(set(ids)))
                refs = {n["@id"] for top in nodes for n in walk(top) if set(n) == {"@id"}}
                self.assertEqual(refs - set(ids), set())

    def test_own_urls_point_at_published_files(self):
        for rel in self.pages:
            for ns in graph(rel).values():
                for n in walk(ns):
                    for k in ("url", "image", "item"):
                        u = n.get(k)
                        if isinstance(u, str) and u.startswith(SITE):
                            kind, target, _ = site_audit.resolve(ROOT, Path(rel), u)
                            self.assertTrue(kind == "internal" and (ROOT / target).is_file(), f"{rel}: {u}")

    def test_dates_are_iso(self):
        for rel in self.pages:
            for ns in graph(rel).values():
                for n in walk(ns):
                    if "dateModified" in n:
                        self.assertIsNotNone(datetime.fromisoformat(n["dateModified"]).tzinfo, rel)
                    for k in ("startDate", "endDate"):
                        if k in n:
                            date.fromisoformat(n[k])

    def test_lake_geo_is_the_right_lake(self):
        for lk, rel, _pg in self.each_lake():
            node = graph(rel)["LakeBodyOfWater"][0]
            geo, src = node["geo"], self.lakes[lk["key"]]
            self.assertEqual(geo["@type"], "GeoCoordinates")
            self.assertAlmostEqual(geo["latitude"], src["lat"], delta=0.05)
            self.assertAlmostEqual(geo["longitude"], src["lon"], delta=0.05)
            self.assertEqual(node["address"]["addressRegion"], "AZ")
            self.assertIn(node["containedInPlace"]["name"], visible(read(rel)))

    def test_lake_numbers_match_lakes_json_and_the_page(self):
        for lk, rel, _pg in self.each_lake():
            props = {p["name"]: p["value"] for p in graph(rel)["LakeBodyOfWater"][0]["additionalProperty"]}
            src = self.lakes[lk["key"]]
            self.assertEqual(props, {"Full pool elevation": src["full_pool_ft"], "Water level": src["elevation_ft"],
                                     "Percent full": src["percent_full"], "Storage": src["storage_af"]})
            page = read(rel)
            self.assertTrue(seo.live_row(page, "elev").startswith(f"{src['elevation_ft']:,.2f} ft"))
            self.assertTrue(seo.live_row(page, "pct").startswith(f"{src['percent_full']}%"))
            self.assertEqual(seo.live_row(page, "stor"), f"{src['storage_af']:,} AF")

    def test_breadcrumb_matches_the_visible_trail(self):
        for rel in self.pages:
            if rel == "index.html":
                continue
            crumb = re.search(r'<nav class="crumb"[^>]*>(.*?)</nav>', read(rel), re.S).group(1)
            items = graph(rel)["BreadcrumbList"][0]["itemListElement"]
            with self.subTest(page=rel):
                self.assertEqual([i["name"] for i in items], [p.strip() for p in seo.text_of(crumb).split("›")])
                self.assertEqual(items[-1]["item"], site_audit.INDEXABLE[rel])

    def test_faq_markup_is_the_visible_text(self):
        for _lk, rel, _pg in self.each_lake():
            got = [(q["name"], q["acceptedAnswer"]["text"]) for q in graph(rel)["FAQPage"][0]["mainEntity"]]
            self.assertEqual(got, seo.visible_faq(read(rel)))
            self.assertGreaterEqual(len(got), 3)

    def test_events_are_the_listed_tournaments(self):
        for lk, rel, _pg in self.each_lake():
            want = [e for e in self.events if e["lake"] == lk["key"]]
            got = graph(rel).get("SportsEvent", [])
            self.assertEqual([(g["name"], g["startDate"]) for g in got], [(e["name"], e["date_start"]) for e in want])
            shown = visible(re.search(r"<!--upcoming-tournaments-->.*?<!--/upcoming-tournaments-->", read(rel), re.S).group(0))
            for g in got:
                self.assertIn(g["name"], shown)
                self.assertLessEqual(g["startDate"], g["endDate"])
                self.assertEqual(g["location"]["name"], lk["name"])
                self.assertTrue(g["organizer"]["name"])

    def test_internal_tournament_notes_never_reach_a_page(self):
        notes = [e["source_url_internal"] for e in self.events if e.get("source_url_internal")]
        for rel in self.pages:
            for note in notes:
                self.assertNotIn(note[:40], read(rel), rel)

    def test_lists_cover_every_lake_in_site_order(self):
        want = [f"{SITE}/lake/az/{s}/" for s in site_audit.LAKE_SLUGS]
        for rel in ("index.html", "lake/az/index.html"):
            node = graph(rel)["ItemList"][0]
            self.assertEqual([i["url"] for i in node["itemListElement"]], want)
            self.assertEqual([i["position"] for i in node["itemListElement"]], list(range(1, 8)))
            self.assertEqual(node["numberOfItems"], 7)

    def test_site_name_and_publisher(self):
        home = graph("index.html")
        self.assertEqual(home["WebSite"][0]["name"], "b4u.fish")
        self.assertEqual(home["WebSite"][0]["publisher"], {"@id": home["Organization"][0]["@id"]})


class SitemapAndRobots(Base):
    NS = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}

    def rows(self):
        out = {}
        for u in ET.fromstring(read("sitemap.xml")).findall("s:url", self.NS):
            out[u.findtext("s:loc", None, self.NS)] = u.findtext("s:lastmod", None, self.NS)
        return out

    def test_sitemap_is_the_published_indexable_pages(self):
        want = set()
        for rel in site_audit.html_pages(ROOT):
            s = rel.as_posix()
            if s.startswith("google") or "noindex" in site_audit.Page(read(rel)).meta.get("robots", ""):
                continue
            want.add(SITE + "/" + re.sub(r"index\.html$", "", s))
        self.assertEqual(set(self.rows()), want)
        self.assertEqual(want, set(site_audit.INDEXABLE.values()))

    def test_lastmod_is_the_pages_own_date_or_absent(self):
        rel_for = {v: k for k, v in site_audit.INDEXABLE.items()}
        stamped = {SITE + path for path, _p, _f, st in seo.SITEMAP if st}
        for loc, lastmod in self.rows().items():
            with self.subTest(loc=loc):
                if loc in stamped:
                    self.assertEqual(lastmod, seo.date_modified(read(rel_for[loc]), None))
                else:
                    self.assertIsNone(lastmod, "a static page must not claim a daily change")

    def test_robots_lets_crawlers_in(self):
        rt = read("robots.txt")
        self.assertIn(f"Sitemap: {SITE}/sitemap.xml", rt)
        rules = [p for p in re.findall(r"(?mi)^disallow:\s*(\S+)", rt)]
        for loc in self.rows():
            self.assertFalse([r for r in rules if loc[len(SITE):].startswith(r)], loc)
        # a noindex page must stay crawlable, or the crawler never sees the noindex
        for rel in site_audit.html_pages(ROOT):
            self.assertFalse([r for r in rules if ("/" + rel.as_posix()).startswith(r)], rel)

    def test_404_page(self):
        pg = site_audit.Page(read("404.html"))
        self.assertIn("noindex", pg.meta["robots"])
        self.assertEqual(pg.canonical, [])
        hrefs = [u for a, u, _t, _l in pg.refs if a == "href"]
        # served at any depth, so every link has to be root-relative
        self.assertEqual([u for u in hrefs if not u.startswith("/")], [])
        for s in site_audit.LAKE_SLUGS:
            self.assertIn(f"/lake/az/{s}/", hrefs)


class PageContent(Base):
    def test_heading_order_on_every_published_page(self):
        for rel, pg in self.pages.items():
            with self.subTest(page=rel):
                levels = [lvl for lvl, _ in pg.headings]
                self.assertEqual(levels[0], 1)
                self.assertEqual(levels.count(1), 1)
                self.assertTrue(all(b <= a + 1 for a, b in zip(levels, levels[1:])), levels)
                self.assertTrue(all(t for _, t in pg.headings))

    def test_every_lake_links_to_every_other_lake(self):
        for lk, _rel, pg in self.each_lake():
            hrefs = {u for a, u, t, _ in pg.refs if a == "href" and t == "a"}
            for o in seo.LAKES:
                if o is not lk:
                    self.assertIn(seo.lake_url(o), hrefs)
            self.assertIn(f"{SITE}/lake/az/", hrefs)
            self.assertIn(f"{SITE}/#lake-{lk['key']}", hrefs)

    def test_homepage_cards_have_real_links(self):
        home = read("index.html")
        for lk in seo.LAKES:
            card = re.search(rf'<details[^>]*data-lake="{lk["key"]}".*?</details>', home, re.S).group(0)
            links = re.findall(r'<span class="lk-name"><a class="lk-link" href="([^"]+)"[^>]*>([^<]+)</a>', card)
            self.assertEqual(links, [(f"/lake/az/{lk['slug']}/", re.search(r'data-label="([^"]+)"', card).group(1))])

    def test_report_line_matches_the_live_rows(self):
        for lk, rel, _pg in self.each_lake():
            page, src = read(rel), self.lakes[lk["key"]]
            text = seo.text_of(re.search(r"<!--lake-report-->(.*?)<!--/lake-report-->", page, re.S).group(1))
            self.assertIn(seo.long_date(src["data_as_of"]), text)
            self.assertIn(seo.live_row(page, "elev").split(" (")[0], text)
            self.assertIn(f"{src['percent_full']}%", text)
            self.assertIn(f"bite rating: {seo.live_row(page, 'bite')}.", text)
            hi, lo = re.findall(r"-?\d+", seo.live_row(page, "wx"))
            self.assertIn(f"Forecast air temperature: high {hi}°F, low {lo}°F.", text)
            self.assertNotRegex(text, r"\b(None|nan|NA)\b")

    def test_no_water_temperature_copy(self):
        for rel in site_audit.html_pages(ROOT):
            text = visible(read(rel)) + " " + json.dumps(graph(rel.as_posix()), ensure_ascii=False)
            self.assertIsNone(WATER_TEMP.search(text), f"{rel}: {WATER_TEMP.search(text)}")
        self.assertIsNone(WATER_TEMP.search(read("guides.json")))

    def test_static_hero_is_todays(self):
        home = read("index.html")
        bs = json.loads(re.search(r'<script id="bs-data" type="application/json">(.*?)</script>', home, re.S).group(1))
        today = next(d for d in bs["by_day"] if d["is_today"])
        self.assertIn(f'<b id="hero-hi">{today["high_f"]}°</b>', home)
        self.assertIn(f'<b id="hero-lo">{today["low_f"]}°</b>', home)
        self.assertIn(f'id="hero-tier">{today["verdict"]}<', home)
        temps = [h["temp"] for h in bs["today_hourly"]]
        svg = re.search(r'<svg class="hour-graph".*?</svg>', home, re.S).group(0)
        self.assertIn(f">{max(temps)}° · ", svg)
        self.assertIn(f">Lo {min(temps)}°<", svg)
        self.assertEqual(svg.count("<polyline"), 1)


class Generator(Base):
    def test_committed_pages_are_generator_output(self):
        self.assertEqual(seo.apply_site(ROOT, check=True), [], "run: python3 scripts/seo.py")

    def site_copy(self, tmp):
        for name in ("index.html", "lakes.json", "tournaments.json", "sitemap.xml"):
            shutil.copy(ROOT / name, tmp / name)
        shutil.copytree(ROOT / "lake" / "az", tmp / "lake" / "az", ignore=shutil.ignore_patterns("_maps", "*.svg"))
        return tmp

    def test_upgrades_an_old_page_and_is_idempotent(self):
        """A page from before scripts/seo.py (or main's side of a merge conflict) comes out the same."""
        with tempfile.TemporaryDirectory() as d:
            tmp = self.site_copy(Path(d))
            rel = "lake/az/roosevelt/index.html"
            new = read(rel)
            old = re.sub(r"<h2[^>]*>Roosevelt Lake water level today</h2>(\s*)<!--lake-report-->.*?<!--/lake-report-->",
                         r"<strong>Today's live conditions</strong>\1<p>Old intro sentence.</p>", new, flags=re.S)
            old = re.sub(r"<h2[^>]*>Upcoming tournaments</h2>", "<strong>Upcoming tournaments</strong>", old)
            old = old.replace("https://b4u.fish/#lake-roosevelt", "https://b4u.fish/")
            old = old.replace("Cooler days pull bait shallow and fire up", "Cooling water pulls bait shallow and fires up")
            old = re.sub(r"<title>.*?</title>", "<title>Old</title>", old)
            self.assertNotEqual(old, new)
            (tmp / rel).write_text(old, encoding="utf-8")
            self.assertEqual(seo.apply_site(tmp), [rel])
            self.assertEqual((tmp / rel).read_text(encoding="utf-8"), new)
            self.assertEqual(seo.apply_site(tmp), [])

    def test_guard_stops_before_any_write(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = self.site_copy(Path(d))
            (tmp / "sitemap.xml").write_text("old", encoding="utf-8")
            with self.assertRaises(seo.SeoError):
                seo.apply_site(tmp, guard=lambda html: ["flow numbers"])
            self.assertEqual((tmp / "sitemap.xml").read_text(encoding="utf-8"), "old")

    def test_report_wording(self):
        lk = seo.LAKES[0]
        page = ('<span class="v" data-live="bite">Good</span><span class="v" data-live="wx">65° / 49°</span>')
        base = dict(elevation_ft=1702.0, percent_full=100, full_pool_ft=1702.0, below_full_ft=0.0,
                    data_as_of="2026-12-05", stale=False)
        say = lambda **kw: seo.report_text(lk, {**base, **kw}, page, [])  # noqa: E731
        self.assertIn("right at its 1,702 ft full pool", say())
        self.assertIn("2.5 ft above its 1,702 ft full pool", say(below_full_ft=-2.5, elevation_ft=1704.5))
        self.assertIn("Lake Pleasant was at", say(stale=True))
        self.assertNotIn("tournament", say())
        self.assertEqual(say(elevation_ft=None), "")
        self.assertNotIn("None", seo.report_html(lk, {**base, "elevation_ft": None}, page, []))
        self.assertIn("<b>Sat, Dec 5, 2026:</b>", seo.report_html(lk, base, page, []))

    def test_missing_values_are_left_out_of_structured_data(self):
        node = seo.lake_place(seo.LAKES[0], {"percent_full": None, "elevation_ft": 1700.5})
        self.assertEqual([p["name"] for p in node["additionalProperty"]], ["Water level"])
        self.assertNotIn("additionalProperty", seo.lake_place(seo.LAKES[0], {}))

    def test_script_cannot_be_closed_by_data(self):
        page = '<script type="application/ld+json">{}</script>'
        out = seo.set_jsonld(page, [{"@type": "Thing", "name": "</script><b>x"}])
        self.assertEqual(out.count("</script>"), 1)
        self.assertEqual(json.loads(site_audit.Page(out).jsonld[0])["@graph"][0]["name"], "</script><b>x")

    def test_hero_with_gaps(self):
        day = dict(is_today=True, high_f=None, low_f=41, wind_dir="SW", wind_mph=6, cloud_pct_avg=None,
                   moon_phase="Waning Gibbous", moon_illum_pct=80, tier="good", verdict="Good")
        v = seo.hero_values({"by_day": [day]})
        self.assertEqual((v["hero-hi"], v["hero-sky"], v["hero-wind"], v["hero-moon-ic"], v["hero-moon"]),
                         ("NA", "NA", "SW 6", "🌖", "Gibbous 80%"))
        self.assertEqual(seo.hero_values({}), {})
        self.assertIsNone(seo.hero_graph({"today_hourly": [{"h": 6, "temp": 50}]}))

    def test_render_does_not_change_its_inputs(self):
        lk, data = seo.LAKES[1], self.lakes["roosevelt"]
        before = copy.deepcopy((lk, data, self.events))
        seo.render_lake(read("lake/az/roosevelt/index.html"), lk, data, self.events, self.doc["generated_at"])
        self.assertEqual((lk, data, self.events), before)


if __name__ == "__main__":
    unittest.main()
