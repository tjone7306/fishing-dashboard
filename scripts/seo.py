#!/usr/bin/env python3
"""Search and share metadata for the homepage, the lake index and the seven lake guides.

One place owns: <title>, meta description, canonical, Open Graph / Twitter tags, the JSON-LD graph, the
dated report line and headings on the lake guides, the crawlable lake links on the homepage cards, the
homepage hero values baked into the static HTML, and sitemap.xml.

scripts/refresh.py calls apply_site() at the end of every daily refresh (best effort: a failure only logs
a warning). It can also be run by hand:

    python3 scripts/seo.py            # rewrite the pages + sitemap.xml from lakes.json / tournaments.json
    python3 scripts/seo.py --check    # write nothing; exit 1 if a page differs from what this renders

No network, stdlib only, idempotent. It also upgrades an older copy of a page, so a merge conflict in a
lake page is solved by taking main's copy and running it again.

Sources: lakes.json (level, percent full, storage), tournaments.json (events), and the page itself
(visible FAQ, air temperature and bite rows), so the structured data cannot say something the page does not.
Public-site rules apply (refresh.PUBLIC_FORBIDDEN): no flows, wind-blown banks, ramp status or satellite,
and the bite on a lake page is the one-word rating only. Temperatures are always air temperature.
"""
import argparse
import html as htmllib
import json
import re
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = "https://b4u.fish"
OG_IMAGE = f"{SITE}/og-b4u-v2.png"
OG_ALT = "B4U.FISH — Phoenix-area lake fishing dashboard"
ORG_ID, WEBSITE_ID = f"{SITE}/#organization", f"{SITE}/#website"

# same_as: the Wikipedia article about the lake itself (None where the only article is about the park).
LAKES = [
    dict(key="pleasant", slug="lake-pleasant", name="Lake Pleasant", place="Lake Pleasant",
         county="Maricopa County", lat=33.866, lon=-112.272, same_as=None,
         desc="Lake Pleasant water level and percent full today, bite rating and air temperature, plus bass and "
              "striper seasons, tournaments and directions from Phoenix.",
         about="Reservoir northwest of Phoenix, Arizona, formed by New Waddell Dam and fed by Central Arizona "
               "Project (CAP) canal water. Popular for largemouth and smallmouth bass, white bass, striped bass, "
               "crappie, and catfish."),
    dict(key="roosevelt", slug="roosevelt", name="Roosevelt Lake", place="Theodore Roosevelt Lake",
         county="Gila County", lat=33.671, lon=-111.157,
         same_as="https://en.wikipedia.org/wiki/Theodore_Roosevelt_Lake",
         desc="Roosevelt Lake, AZ water level and percent full today, bite rating and air temperature, plus bass "
              "and crappie seasons, tournaments and the drive from Phoenix.",
         about="The largest lake on the Salt River chain, formed by Theodore Roosevelt Dam northeast of Phoenix, "
               "Arizona. Known for largemouth and smallmouth bass, crappie, and catfish."),
    dict(key="apache", slug="apache", name="Apache Lake", place="Apache Lake",
         county="Maricopa County", lat=33.578, lon=-111.243,
         same_as="https://en.wikipedia.org/wiki/Apache_Lake",
         desc="Apache Lake, AZ water level and percent full today, bite rating and air temperature, plus bass and "
              "walleye patterns, tournaments and the road in.",
         about="Remote Salt River reservoir between Roosevelt and Canyon lakes, formed by Horse Mesa Dam in the "
               "Superstition Wilderness area of Arizona. Known for largemouth and smallmouth bass, yellow bass, "
               "walleye, and catfish."),
    dict(key="canyon", slug="canyon", name="Canyon Lake", place="Canyon Lake",
         county="Maricopa County", lat=33.535, lon=-111.422,
         same_as="https://en.wikipedia.org/wiki/Canyon_Lake_(Arizona)",
         desc="Canyon Lake, AZ water level and percent full today, bite rating and air temperature, plus walleye, "
              "bass and trout seasons and the Apache Trail drive.",
         about="Scenic Salt River reservoir formed by Mormon Flat Dam along the Apache Trail northeast of Apache "
               "Junction, Arizona. Known for walleye, largemouth and yellow bass, and stocked rainbow trout."),
    dict(key="saguaro", slug="saguaro", name="Saguaro Lake", place="Saguaro Lake",
         county="Maricopa County", lat=33.570, lon=-111.535,
         same_as="https://en.wikipedia.org/wiki/Saguaro_Lake",
         desc="Saguaro Lake, AZ water level and percent full today, bite rating and air temperature, plus bass and "
              "crappie seasons, tournaments and directions from Mesa.",
         about="The closest Salt River lake to Phoenix, formed by Stewart Mountain Dam northeast of Mesa, Arizona. "
               "Known for largemouth and yellow bass, crappie, catfish, and sunfish."),
    dict(key="bartlett", slug="bartlett", name="Bartlett Lake", place="Bartlett Lake",
         county="Maricopa County", lat=33.819, lon=-111.633,
         same_as="https://en.wikipedia.org/wiki/Bartlett_Lake",
         desc="Bartlett Lake, AZ water level and percent full today, bite rating and air temperature, plus "
              "largemouth and catfish seasons, tournaments and directions.",
         about="Verde River reservoir northeast of Carefree, Arizona, formed by Bartlett Dam. One of the Phoenix "
               "area's top largemouth bass lakes, also holding flathead and channel catfish, crappie, and sunfish."),
    dict(key="alamo", slug="alamo", name="Alamo Lake", place="Alamo Lake",
         county="La Paz County", lat=34.234, lon=-113.578, same_as=None,
         desc="Alamo Lake, AZ water level and percent full today, bite rating and air temperature, plus largemouth "
              "and crappie seasons, tournaments and the Phoenix drive.",
         about="Remote reservoir on the Bill Williams River in western Arizona, formed by Alamo Dam (US Army Corps "
               "of Engineers). Widely regarded as one of Arizona's best largemouth bass and crappie fisheries."),
]

HOME_TITLE = "Phoenix Lake Levels Today & Fishing Dashboard"
HOME_DESC = ("Today's water levels and percent full for seven Phoenix-area lakes, plus the 7-day forecast, a daily "
             "bite rating and the bass tournament schedule. Free.")
HUB_TITLE = "Arizona Lake Fishing Guides: 7 Phoenix-Area Lakes"
HUB_DESC = ("Fishing guides and live water levels for seven Phoenix-area lakes: Pleasant, Roosevelt, Apache, Canyon, "
            "Saguaro, Bartlett and Alamo. Species and seasons.")

# The site publishes air temperature only, so guide copy never leans on how warm the lake is.
COPY_FIXES = {
    "lake-pleasant": [("Cooling water and a drawing-down lake concentrate",
                       "Shorter days and a drawing-down lake concentrate")],
    "roosevelt": [("Cooling water pulls bait shallow and fires up a reaction bite",
                   "Cooler days pull bait shallow and fire up a reaction bite")],
    "apache": [("cleared, warming pockets fish best", "clear, sunny pockets fish best"),
               ("Cooling water concentrates bait", "Shorter days concentrate bait")],
    "canyon": [("Cooling water sparks a bass bite", "Cooler weather sparks a bass bite")],
    "saguaro": [("Cooling water revives the bass bite", "Cooler weather revives the bass bite")],
    "bartlett": [("brushy shoreline and warm water make it", "brushy shoreline makes it"),
                 ("Cooling water keeps bass", "Mild fall weather keeps bass")],
    "alamo": [("a productive warm-water fishery", "a productive fishery"),
              ("Cooling water keeps bass", "Mild fall weather keeps bass")],
}

# sitemap: path, priority, changefreq, stamped. Pages whose data really changes each refresh carry lastmod;
# the static pages carry none (a made-up daily lastmod teaches crawlers to ignore all of them).
SITEMAP = ([("/", "1.0", "daily", True), ("/lake/az/", "0.8", "daily", True)]
           + [(f"/lake/az/{lk['slug']}/", "0.8", "daily", True) for lk in LAKES]
           + [("/add-to-home/", "0.5", "monthly", False), ("/widgets/", "0.5", "monthly", False),
              ("/privacy/", "0.3", "monthly", False)])


class SeoError(Exception):
    pass


# ---------------------------------------------------------------- small helpers
def esc(s):
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def text_of(fragment):
    """Visible text of an HTML fragment."""
    return re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def num(x, nd=None):
    """1702.0 -> '1,702'; 1678.37 -> '1,678.37'; nd forces the decimals."""
    if nd is not None:
        return f"{x:,.{nd}f}"
    return f"{x:,.2f}".rstrip("0").rstrip(".")


def long_date(iso):
    d = date.fromisoformat(str(iso)[:10])
    return f"{d:%a}, {d:%b} {d.day}, {d.year}"


def lake_url(lk):
    return f"{SITE}/lake/az/{lk['slug']}/"


def sub_once(pattern, repl, s, what):
    out, n = re.subn(pattern, repl if callable(repl) else (lambda m: repl), s, count=1, flags=re.S)
    if not n:
        raise SeoError(f"target not found: {what}")
    return out


def live_row(page, key):
    m = re.search(rf'<span class="v" data-live="{key}">([^<]*)</span>', page)
    return htmllib.unescape(m.group(1)).strip() if m else ""


# ---------------------------------------------------------------- head tags
def head_tags(title, desc, url, og_type):
    t, d = esc(title), esc(desc)
    return "\n".join([
        f'<link rel="canonical" href="{url}" />',
        f'<meta property="og:type" content="{og_type}" />',
        '<meta property="og:site_name" content="b4u.fish" />',
        '<meta property="og:locale" content="en_US" />',
        f'<meta property="og:title" content="{t}" />',
        f'<meta property="og:description" content="{d}" />',
        f'<meta property="og:url" content="{url}" />',
        f'<meta property="og:image" content="{OG_IMAGE}" />',
        '<meta property="og:image:width" content="1200" />',
        '<meta property="og:image:height" content="630" />',
        f'<meta property="og:image:alt" content="{OG_ALT}" />',
        '<meta name="twitter:card" content="summary_large_image" />',
        f'<meta name="twitter:title" content="{t}" />',
        f'<meta name="twitter:description" content="{d}" />',
        f'<meta name="twitter:image" content="{OG_IMAGE}" />',
        f'<meta name="twitter:image:alt" content="{OG_ALT}" />',
    ])


def set_head(page, title, desc, url, og_type):
    page = sub_once(r"<title>.*?</title>", f"<title>{esc(title)} — b4u.fish</title>", page, "title")
    page = sub_once(r'<meta name="description" content="[^"]*"\s*/?>',
                    f'<meta name="description" content="{esc(desc)}" />', page, "meta description")
    return sub_once(r'<link rel="canonical"[^>]*>\s*(?:<meta (?:property="og:|name="twitter:)[^>]*>\s*)+',
                    head_tags(title, desc, url, og_type) + "\n", page, "canonical + share tags")


def set_jsonld(page, nodes):
    """One node per line, so a daily diff shows what changed. '</' is escaped so no text can end the script."""
    body = ",\n".join(json.dumps(n, ensure_ascii=False, separators=(",", ":")) for n in nodes).replace("</", "<\\/")
    block = '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[\n' + body + "\n]}</script>"
    return sub_once(r'<script type="application/ld\+json">.*?</script>', block, page, "JSON-LD")


def date_modified(page, fallback):
    """The stamp already on the page (refresh.py restamps it each run)."""
    m = re.search(r'"dateModified"\s*:\s*"([^"]+)"', page)
    return m.group(1) if m else fallback


# ---------------------------------------------------------------- JSON-LD nodes
def breadcrumb(url, trail):
    return {"@type": "BreadcrumbList", "@id": f"{url}#breadcrumb",
            "itemListElement": [{"@type": "ListItem", "position": i, "name": n, "item": u}
                                for i, (n, u) in enumerate(trail, 1)]}


def web_page(kind, url, name, desc, modified, **extra):
    return {"@type": kind, "@id": f"{url}#webpage", "url": url, "name": name, "description": desc,
            "dateModified": modified, "inLanguage": "en-US", "isPartOf": {"@id": WEBSITE_ID}, **extra}


def lake_list(name):
    return {"@type": "ItemList", "name": name, "numberOfItems": len(LAKES),
            "itemListElement": [{"@type": "ListItem", "position": i, "name": lk["name"], "url": lake_url(lk)}
                                for i, lk in enumerate(LAKES, 1)]}


def website_nodes():
    """The site and its publisher. Repeated on every page so each page's @id references resolve."""
    return [
        {"@type": "Organization", "@id": ORG_ID, "name": "B4U.FISH", "url": f"{SITE}/",
         "logo": {"@type": "ImageObject", "url": f"{SITE}/icon-b4u-512.png", "width": 512, "height": 512}},
        {"@type": "WebSite", "@id": WEBSITE_ID, "name": "b4u.fish",
         "alternateName": ["B4U.FISH", "Phoenix Lakes Fishing Dashboard"], "url": f"{SITE}/",
         "inLanguage": "en-US", "publisher": {"@id": ORG_ID}},
    ]


def az_address():
    return {"@type": "PostalAddress", "addressRegion": "AZ", "addressCountry": "US"}


def lake_geo(lk):
    return {"@type": "GeoCoordinates", "latitude": lk["lat"], "longitude": lk["lon"]}


def lake_place(lk, data):
    url = lake_url(lk)
    node = {"@type": "LakeBodyOfWater", "@id": f"{url}#lake", "name": lk["place"], "description": lk["about"],
            "url": url, "image": f"{url}map.svg", "geo": lake_geo(lk), "address": az_address(),
            "containedInPlace": {"@type": "AdministrativeArea", "name": f"{lk['county']}, Arizona"}}
    if lk["place"] != lk["name"]:
        node["alternateName"] = lk["name"]
    if lk["same_as"]:
        node["sameAs"] = lk["same_as"]
    props = []
    for label, field, unit in (("Full pool elevation", "full_pool_ft", "ft"), ("Water level", "elevation_ft", "ft"),
                               ("Percent full", "percent_full", "%"), ("Storage", "storage_af", "acre-feet")):
        v = data.get(field)
        if isinstance(v, (int, float)):
            props.append({"@type": "PropertyValue", "name": label,
                          "value": int(v) if float(v).is_integer() else v, "unitText": unit})
    if props:
        node["additionalProperty"] = props
    return node


def lake_events(lk, events):
    """A SportsEvent per tournament listed on the page (same file, same order)."""
    out = []
    for ev in events:
        if ev.get("lake") != lk["key"]:
            continue
        node = {"@type": "SportsEvent", "name": ev["name"], "sport": "Bass fishing",
                "startDate": ev["date_start"], "endDate": ev.get("date_end") or ev["date_start"],
                "eventAttendanceMode": "https://schema.org/OfflineEventAttendanceMode",
                "location": {"@type": "Place", "name": lk["name"], "address": az_address(), "geo": lake_geo(lk)},
                "organizer": {"@type": "Organization", "name": ev["organizer"]}}
        if str(ev.get("source_url") or "").startswith("https://"):
            node["url"] = ev["source_url"]
        out.append(node)
    return out


def visible_faq(page):
    return [(text_of(q), text_of(a)) for q, a in
            re.findall(r"<details[^>]*>\s*<summary[^>]*>(.*?)</summary>(.*?)</details>", page, re.S)]


def faq_node(page, url):
    return {"@type": "FAQPage", "@id": f"{url}#faq",
            "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a}}
                           for q, a in visible_faq(page)]}


# ---------------------------------------------------------------- lake guides
def report_text(lk, data, page, events):
    """The dated, plain-English report line. Only facts the page already shows, so nothing new is public."""
    elev, pct, full = data.get("elevation_ft"), data.get("percent_full"), data.get("full_pool_ft")
    below = data.get("below_full_ft")
    if not all(isinstance(v, (int, float)) for v in (elev, pct, full, below)) or not data.get("data_as_of"):
        return ""
    of = "of conservation pool" if lk["key"] == "alamo" else "full"
    if abs(below) < 0.05:
        rel = f"right at its {num(full)} ft full pool"
    else:
        rel = f"{num(abs(below), 1)} ft {'below' if below > 0 else 'above'} its {num(full)} ft full pool"
    out = [f"{lk['name']} {'was' if data.get('stale') else 'is'} at {num(elev, 2)} ft, {pct}% {of} and {rel}."]
    wx = re.fullmatch(r"(-?\d+)° / (-?\d+)°", live_row(page, "wx"))
    if wx:
        out.append(f"Forecast air temperature: high {wx.group(1)}°F, low {wx.group(2)}°F.")
    bite = live_row(page, "bite")
    if bite:
        out.append(f"Phoenix-area bite rating: {bite}.")
    nxt = next((e for e in events if e.get("lake") == lk["key"]), None)
    if nxt:
        out.append(f"Next tournament: {nxt['series']}, {long_date(nxt['date_start'])}.")
    return " ".join(out)


def report_html(lk, data, page, events):
    body = report_text(lk, data, page, events)
    if not body:
        return f"<p><b>Today:</b> {esc(lk['name'])} water level, air temperature and daily bite rating.</p>"
    return f"<p><b>{long_date(data['data_as_of'])}:</b> {esc(body)}</p>"


H2_STYLE = 'style="margin:0 0 6px;font-size:1.05rem"'


def render_lake(page, lk, data, events, now_iso):
    url, name = lake_url(lk), lk["name"]
    title = f"{name} Water Level Today & Fishing Report"
    for old, new in COPY_FIXES.get(lk["slug"], []):
        page = page.replace(old, new)
    page = set_head(page, title, lk["desc"], url, "article")

    # live card: a real heading, then the dated report (replaces the "tracked on the dashboard" sentence)
    report = f"<!--lake-report-->{report_html(lk, data, page, events)}<!--/lake-report-->"
    if "<!--lake-report-->" in page:
        page = sub_once(r"<!--lake-report-->.*?<!--/lake-report-->", report, page, "lake report")
    else:
        page = sub_once(r'(<div class="card live">\s*)<strong>Today\'s live conditions</strong>(\s*)<p>.*?</p>',
                        lambda m: f'{m.group(1)}<h2 {H2_STYLE}>{esc(name)} water level today</h2>{m.group(2)}{report}',
                        page, "live card intro")
    page = page.replace("<strong>Upcoming tournaments</strong>", f"<h2 {H2_STYLE}>Upcoming tournaments</h2>")
    # the button opens this lake's card on the dashboard, not just the top of the page
    page = sub_once(r'<a class="btn" href="https://b4u\.fish/[^"]*">',
                    f'<a class="btn" href="{SITE}/#lake-{lk["key"]}">', page, "live card button")

    size = re.search(r'<img src="map\.svg"[^>]*? width="(\d+)" height="(\d+)"', page)
    image = {"@type": "ImageObject", "url": f"{url}map.svg", "caption": f"{name} structure map"}
    if size:
        image.update(width=int(size.group(1)), height=int(size.group(2)))
    nodes = [web_page("WebPage", url, title, lk["desc"], date_modified(page, now_iso),
                      about={"@id": f"{url}#lake"}, breadcrumb={"@id": f"{url}#breadcrumb"},
                      primaryImageOfPage=image),
             lake_place(lk, data),
             breadcrumb(url, [("b4u.fish", f"{SITE}/"), ("Arizona Lakes", f"{SITE}/lake/az/"), (name, url)]),
             faq_node(page, url)]
    return set_jsonld(page, nodes + website_nodes() + lake_events(lk, events))


# ---------------------------------------------------------------- lake index
def render_hub(page, now_iso):
    url = f"{SITE}/lake/az/"
    page = set_head(page, HUB_TITLE, HUB_DESC, url, "website")
    page = sub_once(r"<h1>.*?</h1>", "<h1>Arizona Lake Fishing Guides</h1>", page, "hub h1")
    nodes = [web_page("CollectionPage", url, HUB_TITLE, HUB_DESC, date_modified(page, now_iso),
                      breadcrumb={"@id": f"{url}#breadcrumb"}),
             breadcrumb(url, [("b4u.fish", f"{SITE}/"), ("Arizona Lakes", url)]),
             lake_list("Phoenix-area lake fishing guides")]
    return set_jsonld(page, nodes + website_nodes())


# ---------------------------------------------------------------- homepage
HERO_LINES = {"peak": ("It’s on", "drop everything"), "good": ("Solid bite", "get out there"),
              "fair": ("Workable day", "pick your window"), "tough": ("Tough day", "grind it out"),
              "skip": ("Slow bite", "save the gas")}


def short_phase(p):
    for pat, word in (("new", "New"), ("full", "Full"), ("gibbous", "Gibbous"), ("crescent", "Crescent"),
                      ("quarter", "Quarter")):
        if pat in (p or "").lower():
            return word
    return p or ""


def moon_emoji(p):
    low = (p or "").lower()
    if "new" in low:
        return "🌑"
    if "full" in low:
        return "🌕"
    for pat, waxing, waning in (("crescent", "🌒", "🌘"), ("quarter", "🌓", "🌗"), ("gibbous", "🌔", "🌖")):
        if pat in low:
            return waxing if "waxing" in low else waning
    return "🌙"


def hero_values(bs):
    """Same rules as the hero script in index.html, so the static HTML reads what the page will show."""
    days = bs.get("by_day") or []
    t = next((d for d in days if d.get("is_today")), days[0] if days else None)
    if not t:
        return {}

    def val(k, unit):
        return "NA" if t.get(k) is None else f"{t[k]}{unit}"

    line = HERO_LINES.get(t.get("tier"), HERO_LINES["fair"])
    wind = f"{t.get('wind_dir') or ''} {'' if t.get('wind_mph') is None else t['wind_mph']}".strip() or "NA"
    illum = "" if t.get("moon_illum_pct") is None else f"{t['moon_illum_pct']}%"
    return {"hero-hl1": f"{line[0]} —", "hero-hl2": line[1], "hero-tier": t.get("verdict") or t.get("tier") or "",
            "hero-hi": val("high_f", "°"), "hero-lo": val("low_f", "°"), "hero-wind": wind,
            "hero-sky": val("cloud_pct_avg", "%"), "hero-moon-ic": moon_emoji(t.get("moon_phase")),
            "hero-moon": f"{short_phase(t.get('moon_phase'))} {illum}".strip()}


def hour_label(h):
    return f"{h % 12 or 12} {'AM' if h < 12 else 'PM'}"


def hero_graph(bs):
    """Static fallback for the hourly graph (the page script redraws it). None if there is no curve."""
    hrs = [(o["h"], o["temp"]) for o in bs.get("today_hourly") or [] if o.get("temp") is not None]
    if len(hrs) < 2:
        return None
    lo, hi = min(hrs, key=lambda p: p[1]), max(hrs, key=lambda p: p[1])
    span = max(hi[1] - lo[1], 4)

    def x(h):
        return 56 + (h - 6) * 567.8 / 17

    def y(t):
        return 140 - (t - lo[1]) * 74 / span

    def label_x(h, half):
        return max(58 + half, min(632 - half, x(h)))

    pts = " ".join(f"{x(h):.1f},{y(t):.1f}" for h, t in hrs)
    rows = ['<line x1="56" y1="171.4" x2="624" y2="171.4" stroke="rgba(255,255,255,0.14)"/>',
            f'<polyline points="{pts}" fill="none" stroke="#ffe14d" stroke-width="6" stroke-linejoin="round" '
            'stroke-linecap="round"/>',
            f'<circle class="hg-dot hg-hi" cx="{x(hi[0]):.1f}" cy="{y(hi[1]):.1f}" r="7" stroke-width="2.5"/>',
            f'<text class="hg-lbl hg-hi-t" x="{label_x(hi[0], 80):.1f}" y="{y(hi[1]) - 16:.1f}" text-anchor="middle" '
            f'font-size="25">{round(hi[1])}° · {hour_label(hi[0])}</text>',
            f'<circle class="hg-dot hg-lo" cx="{x(lo[0]):.1f}" cy="{y(lo[1]):.1f}" r="6.5" stroke-width="2"/>',
            f'<text class="hg-lbl hg-lo-t" x="{label_x(lo[0], 38):.1f}" y="{y(lo[1]) + 27:.1f}" text-anchor="middle" '
            f'font-size="21">Lo {round(lo[1])}°</text>']
    for h, label in ((6, "6A"), (9, "9A"), (12, "Noon"), (15, "3P"), (18, "6P"), (21, "9P")):
        rows.append(f'<text x="{x(h):.0f}" y="198" text-anchor="middle" fill="#eaf1f8" font-size="17" '
                    f'font-weight="700">{label}</text>')
    rows.append('<text x="620" y="198" text-anchor="end" fill="#eaf1f8" font-size="17" font-weight="700">11P</text>')
    return "\n      " + "\n      ".join(rows) + "\n    "


def bake_hero(page):
    m = re.search(r'<script id="bs-data" type="application/json">(.*?)</script>', page, re.S)
    if not m:
        raise SeoError("target not found: bs-data")
    bs = json.loads(m.group(1))
    for el, value in hero_values(bs).items():
        page = sub_once(rf'(<(\w+)[^>]*\bid="{el}"[^>]*>)[^<]*(</\2>)',
                        lambda k, v=value: k.group(1) + esc(v) + k.group(3), page, el)
    graph = hero_graph(bs)
    if graph:
        page = sub_once(r'(<svg class="hour-graph"[^>]*>).*?(</svg>)',
                        lambda k: k.group(1) + graph + k.group(2), page, "hourly graph")
    return page


def link_cards(page):
    """The lake name on each homepage card is a real link. A tap on the card already goes to the same page
    by script; crawlers and no-JS visitors need the <a>. tabindex=-1 keeps the card's <summary> as the
    single keyboard stop."""
    for lk in LAKES:
        link = (f'<a class="lk-link" href="/lake/az/{lk["slug"]}/" tabindex="-1" style="color:inherit" '
                f'title="{lk["name"]} water level and fishing report">')
        page = sub_once(rf'(data-lake="{lk["key"]}" data-label="([^"]+)"(?:(?!</details>).)*?<span class="lk-name">)'
                        r'(?:<a class="lk-link"[^>]*>)?\2(?:</a>)?',
                        lambda m, a=link: f"{m.group(1)}{a}{m.group(2)}</a>", page, f"card name {lk['key']}")
    return page


def render_home(page, now_iso):
    url = f"{SITE}/"
    page = set_head(page, HOME_TITLE, HOME_DESC, url, "website")
    page = sub_once(r'<h1 class="hx-nm">[^<]*</h1>', '<h1 class="hx-nm">Phoenix Lake Levels</h1>', page, "home h1")
    page = link_cards(bake_hero(page))
    image = {"@type": "ImageObject", "url": OG_IMAGE, "width": 1200, "height": 630}
    nodes = website_nodes() + [web_page("WebPage", url, HOME_TITLE, HOME_DESC, date_modified(page, now_iso),
                                        primaryImageOfPage=image),
                               lake_list("Phoenix-area lakes")]
    return set_jsonld(page, nodes)


# ---------------------------------------------------------------- sitemap
def sitemap_xml(lastmod):
    rows = ['<?xml version="1.0" encoding="UTF-8"?>',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']
    for path, pri, freq, stamped in SITEMAP:
        stamp = f"<lastmod>{lastmod}</lastmod>" if stamped else ""
        rows.append(f"<url><loc>{SITE}{path}</loc>{stamp}<changefreq>{freq}</changefreq>"
                    f"<priority>{pri}</priority></url>")
    return "\n".join(rows + ["</urlset>"]) + "\n"


# ---------------------------------------------------------------- site
def render_site(root=ROOT):
    """{relative path: new text} for every file this script owns. Reads only."""
    root = Path(root)

    def read(rel):
        return (root / rel).read_text(encoding="utf-8")

    doc = json.loads(read("lakes.json"))
    now_iso = doc["generated_at"]
    data = {lk["key"]: lk for lk in doc["lakes"]}
    events = [e for e in json.loads(read("tournaments.json")).get("events", [])
              if (e.get("date_end") or e["date_start"]) >= now_iso[:10]]
    home = render_home(read("index.html"), now_iso)
    out = {"index.html": home, "lake/az/index.html": render_hub(read("lake/az/index.html"), now_iso)}
    for lk in LAKES:
        rel = f"lake/az/{lk['slug']}/index.html"
        out[rel] = render_lake(read(rel), lk, data[lk["key"]], events, now_iso)
    out["sitemap.xml"] = sitemap_xml(date_modified(home, now_iso))
    return out


def apply_site(root=ROOT, check=False, guard=None):
    """Render everything first, then write what changed. Returns the changed paths. guard(html) -> list of
    app-only terms found (refresh.public_forbidden_hits); any hit stops before a single file is written."""
    root = Path(root)
    changed = []
    pages = render_site(root)
    for rel, text in pages.items():
        hits = guard(text) if guard and rel.endswith(".html") else []
        if hits:
            raise SeoError(f"app-only content in {rel}: {', '.join(hits)}")
    for rel, text in pages.items():
        p = root / rel
        if not p.is_file() or p.read_text(encoding="utf-8") != text:
            changed.append(rel)
            if not check:
                p.write_text(text, encoding="utf-8")
    return changed


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true", help="write nothing; exit 1 if anything is out of date")
    ap.add_argument("--root", default=str(ROOT))
    a = ap.parse_args(argv)
    changed = apply_site(a.root, check=a.check)
    print(f"seo: {len(changed)} file(s) {'out of date' if a.check else 'updated'}"
          + "".join(f"\n  {c}" for c in changed))
    return 1 if a.check and changed else 0


if __name__ == "__main__":
    sys.exit(main())
