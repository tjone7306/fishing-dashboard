#!/usr/bin/env python3
"""Static audit of the published b4u.fish pages. Stdlib only, no network.

Used by tests/test_site_links.py, tests/test_site_meta.py and tests/test_lake_pages.py, and runnable
by hand for a report:

    python3 tests/site_audit.py            # audit the repo root (same file set build_site.sh publishes)
    python3 tests/site_audit.py _site      # audit a built artifact
    python3 tests/site_audit.py --json     # machine-readable

What it checks
  links   every href / src / srcset / poster / data-gpx in every published HTML page, the web manifest
          icons, and every sitemap <loc>: the local file must exist, and a #fragment must match an id
          (or <a name>) in the target page. https://b4u.fish/... URLs are resolved to local files.
  meta    indexable pages: lang, charset, viewport, title, description, canonical, Open Graph and
          Twitter tags, og:image file, JSON-LD that parses, exactly one <h1>, no skipped heading
          levels, alt text on every <img>, labelled form controls.
  lakes   lake/az/<slug>/index.html pages share one structure (see lake_issues()).
"""
from __future__ import annotations

import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

REPO = Path(__file__).resolve().parent.parent
SITE = "https://b4u.fish"

# Mirrors the rsync --exclude list in scripts/build_site.sh (what is NOT published).
EXCLUDE_DIRS = {".git", ".github", "scripts", "docs", "netlify", "worker", "tools", "tests", "ops",
                "node_modules", "_site", "__pycache__", ".gen-dump", ".wrangler"}
EXCLUDE_PATHS = {"paid/test", "paid/topo"}

# Pages search engines should index: path -> canonical URL. Everything else (paid/, satellite/ test
# page, Search Console file) is either noindex or not a content page.
LAKE_SLUGS = ["lake-pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo"]
INDEXABLE = {"index.html": f"{SITE}/", "lake/az/index.html": f"{SITE}/lake/az/",
             "privacy/index.html": f"{SITE}/privacy/"}
INDEXABLE.update({f"lake/az/{s}/index.html": f"{SITE}/lake/az/{s}/" for s in LAKE_SLUGS})
# Help pages: "Use b4u.fish like an app" and the B4UFish iPhone widgets.
INDEXABLE.update({"add-to-home/index.html": f"{SITE}/add-to-home/", "widgets/index.html": f"{SITE}/widgets/"})

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
        "track", "wbr"}


class Page(HTMLParser):
    """One parsed HTML page: the bits the audits need."""

    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.text = text
        self.refs = []          # (attr, url, tag, line)
        self.ids = set()
        self.html_lang = None
        self.meta = {}          # name/property -> content (first wins)
        self.meta_dupes = []
        self.charset = None
        self.title = None
        self.canonical = []
        self.headings = []      # (level, text)
        self.imgs = []          # attrs dict
        self.jsonld = []        # raw text
        self.controls = []      # (tag, attrs dict, labelled bool)
        self.label_for = set()
        self.landmarks = []
        self.links_text = []    # (href, text, attrs)
        self._stack = []
        self._cap = None        # (kind, buffer)
        self._in_label = 0
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        a = {k: (v if v is not None else "") for k, v in attrs}
        line = self.getpos()[0]
        if "id" in a:
            self.ids.add(a["id"])
        if tag == "a" and a.get("name"):
            self.ids.add(a["name"])
        if tag == "html":
            self.html_lang = a.get("lang")
        for attr in ("href", "src", "poster", "data-gpx"):
            if a.get(attr):
                rel = a.get("rel", "")
                if tag == "link" and rel in ("preconnect", "dns-prefetch"):
                    continue
                self.refs.append((attr, a[attr], tag, line))
        if a.get("srcset"):
            for part in a["srcset"].split(","):
                u = part.strip().split(" ")[0]
                if u:
                    self.refs.append(("srcset", u, tag, line))
        if tag == "meta":
            if "charset" in a:
                self.charset = a["charset"]
            key = a.get("name") or a.get("property")
            if key:
                if key in self.meta:
                    self.meta_dupes.append(key)
                else:
                    self.meta[key] = a.get("content", "")
        if tag == "link" and a.get("rel") == "canonical":
            self.canonical.append(a.get("href", ""))
        if tag == "img":
            self.imgs.append(a)
        if tag in ("main", "nav", "header", "footer"):
            self.landmarks.append(tag)
        if tag == "label":
            self._in_label += 1
            if a.get("for"):
                self.label_for.add(a["for"])
        if tag in ("input", "select", "textarea") and a.get("type") not in ("hidden", "submit", "button"):
            labelled = bool(a.get("aria-label") or a.get("aria-labelledby") or a.get("title")) or self._in_label > 0
            self.controls.append((tag, a, labelled))
        if tag == "title" and self.title is None:
            self._cap = ("title", [])
        elif re.fullmatch(r"h[1-6]", tag):
            self._cap = (tag, [])
        elif tag == "script" and a.get("type") == "application/ld+json":
            self._cap = ("jsonld", [])
        elif tag == "a" and self._cap is None:
            self._cap = ("a", [], a)
        elif tag == "button" and self._cap is None:
            self._cap = ("button", [], a)
        if tag == "img" and self._cap and self._cap[0] in ("a", "button") and a.get("alt"):
            self._cap[1].append(a["alt"])
        if tag == "svg" and self._cap and self._cap[0] in ("a", "button") and a.get("aria-label"):
            self._cap[1].append(a["aria-label"])

    def handle_endtag(self, tag):
        if tag == "label" and self._in_label:
            self._in_label -= 1
        if not self._cap:
            return
        kind = self._cap[0]
        text = re.sub(r"\s+", " ", "".join(self._cap[1])).strip()
        if kind == "title" and tag == "title":
            self.title = text
        elif kind == tag and re.fullmatch(r"h[1-6]", tag):
            self.headings.append((int(tag[1]), text))
        elif kind == "jsonld" and tag == "script":
            self.jsonld.append("".join(self._cap[1]))
        elif kind == "a" and tag == "a":
            self.links_text.append(("a", text, self._cap[2]))
        elif kind == "button" and tag == "button":
            self.links_text.append(("button", text, self._cap[2]))
        else:
            return
        self._cap = None

    def handle_data(self, data):
        if self._cap:
            self._cap[1].append(data)


def published_files(root: Path):
    out = []
    for p in sorted(root.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(root)
        parts = rel.parts
        if any(part in EXCLUDE_DIRS for part in parts[:-1]) or parts[0] in EXCLUDE_DIRS:
            continue
        s = rel.as_posix()
        if any(s == e or s.startswith(e + "/") for e in EXCLUDE_PATHS):
            continue
        if s.endswith((".md", ".py")) or p.name in (".DS_Store", "netlify.toml", ".gitignore",
                                                   "premium.config.json", "package.json",
                                                   "package-lock.json") or p.name.startswith(".env"):
            continue
        out.append(rel)
    return out


def html_pages(root: Path):
    return [p for p in published_files(root) if p.suffix == ".html"]


_PAGES: dict = {}


def load(root: Path, rel) -> Page:
    key = (str(root), str(rel))
    if key not in _PAGES:
        _PAGES[key] = Page((root / rel).read_text(encoding="utf-8"))
    return _PAGES[key]


def resolve(root: Path, page_rel: Path, url: str):
    """-> (kind, target_rel|None, fragment). kind: 'external', 'skip', 'internal'."""
    url = url.strip()
    if not url or url.startswith(("mailto:", "tel:", "javascript:", "data:", "blob:", "sms:", "about:")):
        return "skip", None, ""
    sp = urlsplit(url)
    if sp.scheme in ("http", "https") or url.startswith("//"):
        if sp.netloc.lower() not in ("b4u.fish", "www.b4u.fish"):
            return "external", None, sp.fragment
        path = sp.path or "/"
    elif sp.scheme:
        return "skip", None, ""
    else:
        path = sp.path
    path = unquote(path)
    if path.startswith("/"):
        target = Path(path.lstrip("/"))
    elif path == "":
        target = page_rel            # same-page "#frag" or "?query"
    else:
        target = page_rel.parent / path
    # normalise .. without touching the filesystem
    parts = []
    for part in target.parts:
        if part == "..":
            if parts:
                parts.pop()
        elif part != ".":
            parts.append(part)
    target = Path(*parts) if parts else Path(".")
    if path.endswith("/") or (root / target).is_dir() or str(target) == ".":
        target = target / "index.html"
    return "internal", target, sp.fragment


# Internal URLs that exist only on the live host (Netlify function / Worker routes), not as files.
LIVE_ONLY = ("geo",)


def link_issues(root: Path = REPO):
    """[(page, line, url, problem)] for every broken internal reference."""
    issues = []
    pages = html_pages(root)
    for rel in pages:
        pg = load(root, rel)
        for attr, url, tag, line in pg.refs:
            kind, target, frag = resolve(root, rel, url)
            if kind != "internal":
                continue
            if target.as_posix() in LIVE_ONLY:
                continue
            if not (root / target).is_file():
                issues.append((rel.as_posix(), line, url, f"missing file {target.as_posix()}"))
                continue
            if frag and target.suffix == ".html" and tag == "a":
                if unquote(frag) not in load(root, target).ids:
                    issues.append((rel.as_posix(), line, url, f"no element with id '{frag}' in {target.as_posix()}"))
    # manifest icons + start_url
    man = root / "manifest.webmanifest"
    if man.is_file():
        try:
            m = json.loads(man.read_text(encoding="utf-8"))
            for ic in m.get("icons", []):
                if not (root / ic.get("src", "")).is_file():
                    issues.append(("manifest.webmanifest", 0, ic.get("src"), "missing icon file"))
        except ValueError as e:
            issues.append(("manifest.webmanifest", 0, "", f"invalid JSON: {e}"))
    # sitemap <loc> -> local page
    for loc in sitemap_locs(root):
        kind, target, _ = resolve(root, Path("sitemap.xml"), loc)
        if kind != "internal" or not (root / target).is_file():
            issues.append(("sitemap.xml", 0, loc, "sitemap URL has no local page"))
    return issues


def external_links(root: Path = REPO):
    """{url: [pages]} of every external http(s) link (for an optional, polite live check)."""
    out = {}
    for rel in html_pages(root):
        for attr, url, tag, line in load(root, rel).refs:
            if resolve(root, rel, url)[0] == "external":
                out.setdefault(url, []).append(rel.as_posix())
    return out


def sitemap_locs(root: Path = REPO):
    sm = root / "sitemap.xml"
    if not sm.is_file():
        return []
    return re.findall(r"<loc>([^<]+)</loc>", sm.read_text(encoding="utf-8"))


def jsonld_issues(pg: Page):
    out = []
    for raw in pg.jsonld:
        try:
            d = json.loads(raw)
        except ValueError as e:
            out.append(f"JSON-LD does not parse: {e}")
            continue
        nodes = d.get("@graph", [d]) if isinstance(d, dict) else d
        if isinstance(d, dict) and d.get("@context") not in ("https://schema.org", "http://schema.org"):
            out.append("JSON-LD @context is not schema.org")
        for n in nodes:
            if not isinstance(n, dict) or not n.get("@type"):
                out.append("JSON-LD node without @type")
                continue
            t = n["@type"]
            if t == "FAQPage":
                for q in n.get("mainEntity", []):
                    if not (q.get("@type") == "Question" and q.get("name")
                            and (q.get("acceptedAnswer") or {}).get("text")):
                        out.append("FAQPage question without name/answer text")
            if t == "BreadcrumbList":
                pos = [i.get("position") for i in n.get("itemListElement", [])]
                if pos != list(range(1, len(pos) + 1)):
                    out.append(f"BreadcrumbList positions are {pos}")
                for i in n.get("itemListElement", []):
                    if not (i.get("name") and str(i.get("item", "")).startswith(SITE)):
                        out.append("BreadcrumbList item without name/item URL")
    return out


def meta_issues(root: Path = REPO):
    """[(page, problem)] for the indexable pages."""
    issues = []
    titles, descs = {}, {}
    for rel_s, canon in INDEXABLE.items():
        if not (root / rel_s).is_file():
            issues.append((rel_s, "indexable page is missing"))
            continue
        pg = load(root, Path(rel_s))
        add = lambda msg: issues.append((rel_s, msg))  # noqa: E731
        if not re.match(r"\s*<!doctype html>", pg.text, re.I):
            add("no <!DOCTYPE html>")
        if pg.html_lang != "en":
            add(f"<html lang> is {pg.html_lang!r}")
        if (pg.charset or "").lower() != "utf-8":
            add("no <meta charset=utf-8>")
        if "width=device-width" not in pg.meta.get("viewport", ""):
            add("no responsive viewport meta")
        if re.search(r"user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b", pg.meta.get("viewport", "")):
            add("viewport blocks pinch zoom")
        t = pg.title or ""
        if not 15 <= len(t) <= 65:
            add(f"title length {len(t)} (want 15-65): {t!r}")
        d = pg.meta.get("description", "")
        if not 70 <= len(d) <= 165:
            add(f"meta description length {len(d)} (want 70-165)")
        titles.setdefault(t, []).append(rel_s)
        descs.setdefault(d, []).append(rel_s)
        if pg.canonical != [canon]:
            add(f"canonical is {pg.canonical}, want {canon}")
        for key in ("og:type", "og:site_name", "og:title", "og:description", "og:url", "og:image",
                    "og:image:width", "og:image:height", "og:image:alt",
                    "twitter:card", "twitter:title", "twitter:description", "twitter:image",
                    "twitter:image:alt"):
            if not pg.meta.get(key):
                add(f"missing {key}")
        if pg.meta.get("og:url") and pg.meta["og:url"] != canon:
            add(f"og:url {pg.meta['og:url']} differs from canonical")
        for key in ("og:image", "twitter:image"):
            u = pg.meta.get(key)
            if u:
                kind, target, _ = resolve(root, Path(rel_s), u)
                if kind != "internal" or not (root / target).is_file():
                    add(f"{key} file not found: {u}")
        for key in sorted(set(pg.meta_dupes)):
            add(f"duplicate meta {key}")
        if "noindex" in pg.meta.get("robots", ""):
            add("indexable page has robots noindex")
        if not pg.jsonld:
            add("no JSON-LD structured data")
        for msg in jsonld_issues(pg):
            add(msg)
        h1 = [t for lvl, t in pg.headings if lvl == 1]
        if len(h1) != 1:
            add(f"{len(h1)} <h1> elements (want 1)")
        prev = 0
        for lvl, text in pg.headings:
            if prev and lvl > prev + 1:
                add(f"heading level skips from h{prev} to h{lvl} at {text!r}")
            prev = lvl
        for im in pg.imgs:
            if "alt" not in im:
                add(f"<img> without alt: {im.get('src', '')[:60]}")
            if not (im.get("width") and im.get("height")):
                add(f"<img> without width/height (layout shift): {im.get('src', '')[:60]}")
        for tag, a, labelled in pg.controls:
            if not labelled and a.get("id") not in pg.label_for:
                add(f"<{tag}> without a label: id={a.get('id')!r} name={a.get('name')!r}")
        for kind, text, a in pg.links_text:
            if not text and not a.get("aria-label") and not a.get("title") and not a.get("aria-hidden"):
                add(f"<{kind}> with no accessible name: {(a.get('href') or a.get('id') or a.get('class') or '')[:60]}")
        if "main" not in pg.landmarks:
            add("no <main> landmark")
    for t, pages in titles.items():
        if len(pages) > 1:
            issues.append((pages[0], f"title shared by {len(pages)} pages: {t!r}"))
    for d, pages in descs.items():
        if d and len(pages) > 1:
            issues.append((pages[0], f"description shared by {len(pages)} pages"))
    # sitemap <-> indexable pages
    locs = sitemap_locs(root)
    for canon in INDEXABLE.values():
        if canon not in locs:
            issues.append(("sitemap.xml", f"indexable page not in sitemap: {canon}"))
    for loc in locs:
        if loc not in INDEXABLE.values():
            issues.append(("sitemap.xml", f"sitemap lists a page that is not indexable: {loc}"))
    if len(locs) != len(set(locs)):
        issues.append(("sitemap.xml", "duplicate <loc>"))
    robots = root / "robots.txt"
    rt = robots.read_text(encoding="utf-8") if robots.is_file() else ""
    if f"Sitemap: {SITE}/sitemap.xml" not in rt:
        issues.append(("robots.txt", "no Sitemap: line"))
    if not re.search(r"(?mi)^user-agent:\s*\*", rt):
        issues.append(("robots.txt", "no User-agent: * group"))
    if re.search(r"(?mi)^disallow:\s*/\s*$", rt):
        issues.append(("robots.txt", "Disallow: / blocks the whole site"))
    return issues


# ---------------------------------------------------------------- lake pages
LAKE_H2 = ["About {name}", "Fish species", "Best times & seasonal patterns", "Getting there",
           "Frequently asked questions", "Other Arizona lakes"]
LAKE_H3 = ["Spring (Feb–Apr)", "Summer (May–Sep)", "Fall & winter (Oct–Jan)"]
LAKE_LIVE = ["elev", "pct", "stor", "trend", "bite", "wx", "asof"]  # alamo adds "cons" after pct
LAKE_LIVE_LABELS = {"elev": "Water level", "pct": "Percent full", "cons": "Vs USACE target",
                    "stor": "Storage", "trend": "7-day change", "bite": "Phoenix-area bite", "wx": "Local forecast hi / lo",
                    "asof": "Data as of"}
LAKE_BLOCKS = ["app-teaser", "upcoming-tournaments", "b4u-pageviews", "lake-crumb", "lake-siblings",
               "lake-footer-nav"]
METRIC_RE = re.compile(r"\b\d[\d,.]*\s?(?:km|kilometers?|kilometres?|meters?|metres?|°\s?C|hectares?|"
                       r"km/h|kph|m³|liters?|litres?|hPa|mb)\b", re.I)


def _style(text):
    m = re.search(r"<style>(.*?)</style>", text, re.S)
    return m.group(1) if m else ""


def lake_seo_issues(pg, slug, name):
    """Today's numbers in the static page: meta description, live FAQ (visible == JSON-LD), per-lake link."""
    out = []
    text = pg.text
    desc = pg.meta.get("description", "")
    if not re.search(rf"^{re.escape(name)} water level today: [\d,]+\.\d\d ft, \d+% full, \d+\.\d ft (below|above) full", desc):
        out.append(f"meta description does not carry today's level numbers: {desc!r}")
    if "Updated" not in desc and "updated" not in desc:
        out.append("meta description has no update date")
    live_faq = {k: (q, ans) for k, q, ans in re.findall(
        r'<details data-live-faq="([a-z]+)"[^>]*><summary>([^<]*)</summary><p>([^<]*)</p></details>', text)}
    if set(live_faq) != {"level", "full"}:
        out.append(f"live FAQ entries are {sorted(live_faq)}, want level + full")
        return out
    import html as _h
    q_level, a_level = (_h.unescape(x) for x in live_faq["level"])
    q_full, a_full = (_h.unescape(x) for x in live_faq["full"])
    if q_level != f"What is the water level at {name} today?":
        out.append(f"level FAQ question is {q_level!r}")
    if q_full != f"How full is {name} right now?":
        out.append(f"how-full FAQ question is {q_full!r}")
    if not re.search(r"As of [A-Z][a-z]{2} \d{1,2}, \d{4}, .+ is at [\d,]+\.\d\d ft, \d+% full.*\d+\.\d ft (below|above) ", a_level):
        out.append(f"level FAQ answer lacks date / elevation / % full / ft below full: {a_level!r}")
    if not re.search(r"\d+% full", a_full) or "ft" not in a_full:
        out.append(f"how-full FAQ answer lacks numbers: {a_full!r}")
    jl = {}
    for raw in pg.jsonld:
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        for n in d.get("@graph", [d]):
            if n.get("@type") == "FAQPage":
                jl = {e["name"]: e["acceptedAnswer"]["text"] for e in n.get("mainEntity", [])}
    for q, a in ((q_level, a_level), (q_full, a_full)):
        if jl.get(q) != a:
            out.append(f"JSON-LD answer for {q!r} differs from the visible answer")
    if f'href="{SITE}/#lake-' not in text or f'<a class="btn" href="{SITE}/#lake-{LAKE_KEY[slug]}">' not in text:
        out.append("'View live' button does not link to this lake's homepage anchor")
    if slug == "canyon" and re.search(r"\bis open\b", text.split("Frequently asked questions")[1]):
        out.append("Canyon FAQ says something is open while the lake is closed")
    return out


LAKE_KEY = {"lake-pleasant": "pleasant", "roosevelt": "roosevelt", "apache": "apache", "canyon": "canyon",
            "saguaro": "saguaro", "bartlett": "bartlett", "alamo": "alamo"}


def lake_issues(root: Path = REPO):
    """[(page, problem)]: every lake guide must share structure, labels, units, nav and footer."""
    issues = []
    styles = {}
    for slug in LAKE_SLUGS:
        rel = Path(f"lake/az/{slug}/index.html")
        if not (root / rel).is_file():
            issues.append((rel.as_posix(), "page missing"))
            continue
        pg = load(root, rel)
        text = pg.text
        add = lambda msg, rel=rel: issues.append((rel.as_posix(), msg))  # noqa: E731
        h1 = next((t for lvl, t in pg.headings if lvl == 1), "")
        m = re.fullmatch(r"(.+) Fishing Report & Water Level", h1)
        if not m:
            add(f"h1 is not '<Lake> Fishing Report & Water Level': {h1!r}")
            continue
        name = m.group(1)
        if pg.title != f"{h1} — b4u.fish":
            add(f"title {pg.title!r} does not match the h1")
        want_h2 = [h.format(name=name) for h in LAKE_H2]
        got_h2 = [t for lvl, t in pg.headings if lvl == 2]
        if got_h2 != want_h2:
            add(f"h2 sections are {got_h2}, want {want_h2}")
        got_h3 = [t for lvl, t in pg.headings if lvl == 3]
        if got_h3 != LAKE_H3:
            add(f"seasonal h3s are {got_h3}")
        live = re.findall(r'<span class="k">([^<]*)</span><span class="v" data-live="([a-z]+)">([^<]*)</span>', text)
        keys = [k for _, k, _ in live]
        want = LAKE_LIVE[:2] + (["cons"] if slug == "alamo" else []) + LAKE_LIVE[2:]
        if keys != want:
            add(f"live stats rows are {keys}, want {want}")
        for label, k, val in live:
            if LAKE_LIVE_LABELS.get(k) != label:
                add(f"live row {k} is labelled {label!r}, want {LAKE_LIVE_LABELS.get(k)!r}")
            if not val.strip():
                add(f"live row {k} is empty")
        vals = {k: v for _, k, v in live}
        if "elev" in vals and not re.match(r"[\d,]+\.\d\d ft \(", vals["elev"]):
            add(f"water level not in feet: {vals['elev']!r}")
        if "stor" in vals and not re.fullmatch(r"[\d,]+ AF", vals["stor"]):
            add(f"storage not in acre-feet: {vals['stor']!r}")
        if "trend" in vals and not re.fullmatch(r"(Up|Down) \d+\.\d\d ft over the last 7 days|Steady over the last 7 days \([+\u2212]\d+\.\d\d ft\)", vals["trend"]):
            add(f"7-day change row has an unexpected form: {vals['trend']!r}")
        if "bite" in vals and not re.fullmatch(r"Bite score \d{1,3} · [A-Za-z' ]+", vals["bite"]):
            add(f"bite row is not 'Bite score N · Word': {vals['bite']!r}")
        if "asof" in vals and not re.fullmatch(r"(CAP|SRP/DWR|USACE)(?: daily report)?, [A-Z][a-z]{2} \d{1,2}(?:, \d{1,2}:\d\d [AP]M MST| \(\d+ days? old\))?", vals["asof"]):
            add(f"'Data as of' row has an unexpected form: {vals['asof']!r}")
        if "wx" in vals and not re.fullmatch(r"-?\d+° / -?\d+°", vals["wx"]):
            add(f"hi/lo not in °F form: {vals['wx']!r}")
        body = re.sub(r"<(script|style)[\s\S]*?</\1>", "", text)
        mm = METRIC_RE.search(re.sub(r"<[^>]+>", " ", body))
        if mm:
            add(f"metric unit in page text: {mm.group(0)!r}")
        for b in LAKE_BLOCKS:
            if text.count(f"<!--{b}-->") != 1 or text.count(f"<!--/{b}-->") != 1:
                add(f"marker block <!--{b}--> not present exactly once")
        crumb = re.search(r'<nav class="crumb"[^>]*>(.*?)</nav>', text, re.S)
        want_crumb = (f'<a href="{SITE}/">b4u.fish</a> › <a href="{SITE}/lake/az/">Arizona Lakes</a> › '
                      f'<span aria-current="page">{name}</span>')
        if not crumb or re.sub(r"<!--/?lake-crumb-->", "", crumb.group(1)).strip() != want_crumb:
            add("breadcrumb nav differs from the shared form (home link › Arizona Lakes link › lake)")
        if crumb and 'aria-label="Breadcrumb"' not in crumb.group(0):
            add("breadcrumb nav has no aria-label")
        sib = re.search(r'<(?:div|nav) class="siblings"[^>]*>(.*?)</(?:div|nav)>', text, re.S)
        hrefs = re.findall(r'href="([^"]+)"', sib.group(1)) if sib else []
        want_sib = [f"{SITE}/lake/az/{s}/" for s in LAKE_SLUGS if s != slug] + [f"{SITE}/lake/az/"]
        if hrefs != want_sib:
            add(f"'Other lakes' links are {hrefs}, want the other six lakes in site order + the lake index")
        foot = re.search(r"<footer>(.*?)</footer>", text, re.S)
        if not foot:
            add("no <footer>")
        else:
            for need in (f'href="{SITE}/"', f'href="{SITE}/lake/az/"', f'href="{SITE}/privacy/"'):
                if need not in foot.group(1):
                    add(f"footer lacks {need}")
            if not re.search(r"always confirm (road and )?park status before you go", foot.group(1)):
                add("footer lacks the 'always confirm park status before you go' line")
        if not re.search(r'<img src="map\.svg" alt="[^"]{20,}" width="\d+" height="\d+"', text):
            add("map image lacks alt text or width/height")
        if not (root / rel.parent / "map.svg").is_file():
            add("map.svg missing")
        types = []
        for raw in pg.jsonld:
            try:
                d = json.loads(raw)
            except ValueError:
                continue
            types += [n.get("@type") for n in d.get("@graph", [d])]
            for n in d.get("@graph", [d]):
                if n.get("@type") == "FAQPage":
                    vis = len(re.findall(r"<details[^>]*>\s*<summary", text))
                    if len(n.get("mainEntity", [])) != vis:
                        add(f"FAQ JSON-LD has {len(n.get('mainEntity', []))} questions, page shows {vis}")
        add_seo = lake_seo_issues(pg, slug, name)
        for msg in add_seo:
            add(msg)
        if types != ["WebPage", "LakeBodyOfWater", "BreadcrumbList", "FAQPage"]:
            add(f"JSON-LD node types are {types}")
        styles[slug] = re.sub(r"\n  \.lk-note[^\n]*", "", _style(text))
    if len(set(styles.values())) > 1:
        base = styles.get("roosevelt")
        for slug, st in styles.items():
            if st != base:
                issues.append((f"lake/az/{slug}/index.html", "page CSS differs from the other lake pages"))
    # the lake index lists every lake, in site order
    hub = root / "lake/az/index.html"
    if hub.is_file():
        hrefs = re.findall(r'<li><a href="([^"]+)"', hub.read_text(encoding="utf-8"))
        hub_text = hub.read_text(encoding="utf-8")
        hub_text_lists = re.sub(r"<!--lake-hub-table-->.*?<!--/lake-hub-table-->", "", hub_text, flags=re.S)
        hrefs = re.findall(r'<li><a href="([^"]+)"', hub_text_lists)
        if hrefs != [f"{SITE}/lake/az/{s}/" for s in LAKE_SLUGS]:
            issues.append(("lake/az/index.html", f"lake list is {hrefs}"))
        tbl = re.search(r"<!--lake-hub-table-->(.*?)<!--/lake-hub-table-->", hub_text, re.S)
        rows = re.findall(r'<tr><td><a href="([^"]+)">([^<]+)</a>[^<]*</td><td>(\d+)%\*?</td><td>([\d,]+\.\d\d) ft</td>'
                          r'<td>([\d.]+ ft|—)(?: above)?</td><td>([+\u2212]\d+\.\d\d ft|—)</td></tr>', tbl.group(1) if tbl else "")
        if [r[0] for r in rows] != [f"{SITE}/lake/az/{s}/" for s in LAKE_SLUGS]:
            issues.append(("lake/az/index.html", "water-level table is missing or does not list all 7 lakes in site order"))
        if "<h1>Arizona Lake Water Levels Today</h1>" not in hub_text:
            issues.append(("lake/az/index.html", "h1 is not 'Arizona Lake Water Levels Today'"))
    return issues


def sizes(root: Path = REPO):
    files = published_files(root)
    by_ext = {}
    for rel in files:
        by_ext.setdefault(rel.suffix or rel.name, [0, 0])
        by_ext[rel.suffix or rel.name][0] += 1
        by_ext[rel.suffix or rel.name][1] += (root / rel).stat().st_size
    return by_ext


def main(argv):
    as_json = "--json" in argv
    args = [a for a in argv if not a.startswith("--")]
    root = Path(args[0]).resolve() if args else REPO
    rep = {"root": str(root), "html_pages": len(html_pages(root)),
           "links": link_issues(root), "meta": meta_issues(root), "lakes": lake_issues(root)}
    if as_json:
        print(json.dumps(rep, indent=1, ensure_ascii=False))
        return 0
    print(f"audited {rep['html_pages']} HTML pages under {root}")
    for name in ("links", "meta", "lakes"):
        print(f"\n== {name}: {len(rep[name])} issue(s)")
        for row in rep[name]:
            print("  " + " | ".join(str(x) for x in row))
    return 1 if any(rep[n] for n in ("links", "meta", "lakes")) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
