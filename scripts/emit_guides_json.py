#!/usr/bin/env python3
"""Emit guides.json (https://b4u.fish/guides.json) from the static lake guide copy.

Source: lake/az/<slug>/index.html (About, facts, Fish species, seasonal h3s, Getting there,
visible <details> FAQ) plus each lake card's "Open in Google Maps" href in the root index.html.
Static editorial content only: never bite score, live stats, tournaments or sun times.

Validates all 7 lakes before writing; on any failure raises and writes nothing. Only rewrites
guides.json when content (ignoring generated_at) changed. Stdlib only.

Usage: python3 scripts/emit_guides_json.py [--check]
  --check  validate and report whether guides.json is up to date; never writes (exit 1 if stale).
"""
import html
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "guides.json"
TZ = timezone(timedelta(hours=-7))  # Phoenix, no DST
SCHEMA_VERSION = 1

# key -> slug, same keys/order as lakes.json
LAKES = [
    ("pleasant", "lake-pleasant"),
    ("roosevelt", "roosevelt"),
    ("apache", "apache"),
    ("canyon", "canyon"),
    ("saguaro", "saguaro"),
    ("bartlett", "bartlett"),
    ("alamo", "alamo"),
]
EXTRA = {"alamo": {"recreation_pool_ft": 1070}}
WATER_KEYS = ("Water source", "River system", "River")


class GuideError(Exception):
    pass


def clean(s):
    """Strip tags, decode entities, collapse whitespace."""
    s = re.sub(r"<[^>]+>", " ", s or "")
    s = html.unescape(s)
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r"\s+([,.;:!?)])", r"\1", s)
    return re.sub(r"\(\s+", "(", s)


def section(page, h2_pattern):
    """Raw HTML between an <h2> matching h2_pattern and the next <h2>."""
    m = re.search(r"<h2>\s*" + h2_pattern + r"\s*</h2>(.*?)(?=<h2[\s>])", page, re.S | re.I)
    if not m:
        raise GuideError(f"section not found: {h2_pattern}")
    return m.group(1)


def sentences(text):
    return [s for s in re.split(r"(?<=[.!?])\s+(?=[A-Z(])", text) if s]


# A sentence counts as history only with a year or a construction verb ("historic"/"formed by" alone
# are descriptive, not history).
HIST_RE = re.compile(r"\b(1[89]\d\d|20\d\d)\b|\b(built|completed|enlarged|constructed)\b", re.I)
_Q = r"(?:about|roughly|around|approximately|figure|plan on roughly|plan on)"
_N = r"(?:an?|one|two|three|four|\d+(?:\.\d+)?(?:\s*[–-]\s*\d+(?:\.\d+)?)?)"
_U = r"(?:minutes?|mins?|hours?|hrs?)"
DRIVE_RE = re.compile(rf"\b{_Q}\s+{_N}(?:\s+{_U})?(?:\s+to\s+{_N})?\s+{_U}\b", re.I)
FEE_RE = re.compile(r"Tonto Pass|\bfees?\b", re.I)
ROAD_RE = re.compile(r"\b(?:SR|US|I)-\d+|Highway|Road\b|Trail\b|\broute\b", re.I)


def drive_time(text):
    ms = list(DRIVE_RE.finditer(text or ""))
    if not ms:
        return None
    for m in ms:  # prefer the overall figure ("... (about 2.5 hours) total")
        if re.match(r"\W{0,3}\s*total", text[m.end():m.end() + 12], re.I):
            return _trim(m.group(0))
    return _trim(ms[0].group(0))


def _trim(phrase):
    return re.sub(r"^(?:plan on|figure)\s+", "", phrase, flags=re.I)


def parse_page(key, slug, maps_url):
    page = (ROOT / "lake" / "az" / slug / "index.html").read_text(encoding="utf-8")
    m = re.search(r'<link rel="canonical" href="([^"]+)"', page)
    url = m.group(1) if m else f"https://b4u.fish/lake/az/{slug}/"

    m = re.search(r"<h2>\s*About (.*?)</h2>", page, re.S)
    if not m:
        raise GuideError(f"{key}: no About heading")
    name = clean(m.group(1))
    about_raw = section(page, r"About .*?")
    paras = [clean(p) for p in re.findall(r"<p[^>]*>(.*?)</p>", about_raw, re.S)]
    about_text = " ".join(p for p in paras if p)
    facts = [{"k": clean(k), "v": clean(v)} for k, v in re.findall(
        r'<li><span class="k">(.*?)</span><span class="v">(.*?)</span></li>', about_raw, re.S)]
    fmap = {f["k"]: f["v"] for f in facts}
    dam = fmap.get("Dam")
    river = next((fmap[k] for k in WATER_KEYS if fmap.get(k)), None)
    if len(paras) > 1:
        history = " ".join(paras[1:])
    else:
        history = next((s for s in sentences(about_text) if HIST_RE.search(s)), None)

    sp_raw = section(page, r"Fish species")
    species = []
    for li in re.findall(r"<li>(.*?)</li>", sp_raw, re.S):
        sm = re.match(r"\s*<strong>(.*?)</strong>\s*(.*)", li, re.S)
        if not sm:
            continue
        note = re.sub(r"^\s*(?:—|&mdash;|-|–)\s*", "", sm.group(2))
        species.append({"name": clean(sm.group(1)), "note": clean(note)})

    se_raw = section(page, r"Best times &amp; seasonal patterns")
    seasonal = {}
    for h3, body in re.findall(r"<h3>(.*?)</h3>\s*<p[^>]*>(.*?)</p>", se_raw, re.S):
        title = clean(h3)
        low = title.lower()
        slot = "spring" if low.startswith("spring") else "summer" if low.startswith("summer") \
            else "fall_winter" if low.startswith("fall") or low.startswith("winter") else None
        if slot and slot not in seasonal:
            seasonal[slot] = {"title": title, "text": clean(body)}

    gt_raw = section(page, r"Getting there")
    gm = re.search(r"<p[^>]*>(.*?)</p>", gt_raw, re.S)
    gt_text = clean(gm.group(1)) if gm else ""
    sents = sentences(gt_text)
    route = []
    for i, s in enumerate(sents):
        if i and (FEE_RE.search(s) or not ROAD_RE.search(s)):
            break
        route.append(s)
    getting_there = {
        "text": gt_text,
        "route": " ".join(route),
        "drive_time": drive_time(gt_text) or drive_time(about_text),
        "pass_or_fee": next((s for s in sents if FEE_RE.search(s)), None),
    }

    fq_raw = section(page, r"Frequently asked questions")
    # Live FAQ entries (today's numbers, written by refresh.py) are not static guide copy: the
    # "level" entry keeps its evergreen answer from data-static-answer, the "full" entry is left out.
    faq = []
    for attrs, q, a in re.findall(r"<details([^>]*)>\s*<summary[^>]*>(.*?)</summary>(.*?)</details>", fq_raw, re.S):
        live = re.search(r'data-live-faq="([a-z]+)"', attrs)
        if live:
            st = re.search(r'data-static-answer="([^"]*)"', attrs)
            if not st:
                continue
            a = html.unescape(st.group(1))
        faq.append({"q": clean(q), "a": clean(a)})

    lake = {
        "key": key, "name": name, "url": url,
        "about": {"text": about_text, "dam": dam, "river": river, "history": history, "facts": facts},
        "dam": dam,
        "species_summary": fmap.get("Top species"),
        "species": species,
        "seasonal": seasonal,
        "getting_there": getting_there,
        "faq": faq,
        "maps_url": maps_url,
    }
    lake.update(EXTRA.get(key, {}))
    return lake


def maps_urls():
    idx = (ROOT / "index.html").read_text(encoding="utf-8")
    out = {}
    for key, _ in LAKES:
        m = re.search(r'<details[^>]*data-lake="%s"[^>]*>(.*?)</details>' % key, idx, re.S)
        if not m:
            raise GuideError(f"{key}: lake card not found in index.html")
        a = re.search(r'<a[^>]*href="([^"]+)"[^>]*>\s*Open in Google Maps', m.group(1))
        if not a:
            raise GuideError(f"{key}: no 'Open in Google Maps' link in lake card")
        out[key] = html.unescape(a.group(1))
    return out


def validate(doc):
    lakes = doc.get("lakes") or []
    if [l.get("key") for l in lakes] != [k for k, _ in LAKES]:
        raise GuideError(f"lake keys/order wrong: {[l.get('key') for l in lakes]}")
    nullable = {"history", "drive_time", "pass_or_fee"}

    def check(obj, path):
        if isinstance(obj, dict):
            for k, v in obj.items():
                if v is None and k in nullable:
                    continue
                check(v, f"{path}.{k}")
        elif isinstance(obj, list):
            if not obj:
                raise GuideError(f"{path} is empty")
            for i, v in enumerate(obj):
                check(v, f"{path}[{i}]")
        elif obj is None or (isinstance(obj, str) and not obj.strip()):
            raise GuideError(f"{path} is empty")

    for l in lakes:
        check(l, l["key"])
        if set(l["seasonal"]) != {"spring", "summer", "fall_winter"}:
            raise GuideError(f"{l['key']}: seasonal has {sorted(l['seasonal'])}")
        if not l["maps_url"].startswith("https://www.google.com/maps/"):
            raise GuideError(f"{l['key']}: bad maps_url {l['maps_url']}")
        if not l["url"].startswith("https://b4u.fish/lake/az/"):
            raise GuideError(f"{l['key']}: bad url {l['url']}")
        if re.search(r"<|&(?:[a-z]+|#\d+);", json.dumps(l, ensure_ascii=False)):
            raise GuideError(f"{l['key']}: leftover markup/entity")
    if lakes[-1].get("recreation_pool_ft") != 1070:
        raise GuideError("alamo recreation_pool_ft missing")


def build():
    murls = maps_urls()
    doc = {
        "generated_at": datetime.now(TZ).isoformat(timespec="seconds"),
        "schema_version": SCHEMA_VERSION,
        "lakes": [parse_page(k, s, murls[k]) for k, s in LAKES],
    }
    validate(doc)
    return doc


def _content(doc):
    return {k: v for k, v in doc.items() if k != "generated_at"}


def emit(check=False):
    """Build + validate; write guides.json only if content changed. Returns (changed, doc)."""
    doc = build()
    try:
        prev = json.loads(OUT.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prev = None
    changed = prev is None or _content(prev) != _content(doc)
    if changed and not check:
        raw = json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n"
        tmp = OUT.with_suffix(".json.tmp")
        tmp.write_text(raw, encoding="utf-8")
        tmp.replace(OUT)
    return changed, doc


def main(argv):
    check = "--check" in argv
    changed, doc = emit(check=check)
    for l in doc["lakes"]:
        g = l["getting_there"]
        print(f"{l['key']:9} species={len(l['species'])} faq={len(l['faq'])} facts={len(l['about']['facts'])} "
              f"history={'yes' if l['about']['history'] else 'null'} drive_time={g['drive_time']!r} "
              f"pass_or_fee={'yes' if g['pass_or_fee'] else 'null'} maps={l['maps_url']}")
    if check:
        print("guides.json is " + ("STALE" if changed else "up to date"))
        return 1 if changed else 0
    print("guides.json " + ("written" if changed else "unchanged"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
