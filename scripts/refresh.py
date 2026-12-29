#!/usr/bin/env python3
"""b4u.fish deterministic refresh (port of the Cowork `lake-report-v2` skill).

Run from the repo root:  python3 scripts/refresh.py
Fetches CAP (Lake Pleasant), SRP/DWR daily report, USACE (Alamo), NWS (Phoenix +
per-lake gridpoints), KPHX METAR, USNO moon/sun and the NWS weather.json feed (b4ufish-data); patches
index.html, lake/az/*/index.html, lake/az/*/map.svg, lakes.json and sitemap.xml lastmod in place. Also keeps the Google Search Console verification file and homepage meta tag, and re-asserts the homepage fishing-and-boat toolkit section.
Re-asserts the homepage footer Privacy link and lists /privacy/ in the sitemap (privacy/index.html is never touched).

HARD RULES (same as the skill):
  * Never fabricate. If a lake's source fails, that lake keeps its last good values
    and is flagged stale in lakes.json. If the core weather feeds fail, or every lake
    source fails, or any integrity check fails, exit non-zero and write nothing.
  * Never touch layout/markup beyond the value spans the skill names.
  * The website is the free tier: levels, basic weather, tournaments and the bite score
    (0-100 number + one-word rating; the number is public since Tim's Dec 13 2026 review).
    Bite score factors, solunar and best windows, pressure, wind + wind-blown
    bank, flows, ramps, satellite and clarity are app-only (lakes.json). integrity() aborts
    if any of that reaches a rendered page (see PUBLIC_FORBIDDEN).
Writes the commit message to .refresh_commit_msg (repo root, gitignored by the
workflow) and prints a summary.
"""
from __future__ import annotations

import json, math, os, re, subprocess, sys, time, tempfile, shutil
import urllib.request, urllib.error
from datetime import datetime, timedelta, timezone, date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
import emit_lakes_json as emitter  # noqa: E402

MST = timezone(timedelta(hours=-7))  # Phoenix: no DST
UA = "b4u.fish-refresh (github.com/tjone7306/fishing-dashboard; tjones7306@yahoo.com)"
NOW = datetime.now(MST)
TODAY = NOW.date()

FULL_POOL = {"pleasant": 1702.0, "roosevelt": 2151.0, "apache": 1914.0, "canyon": 1660.0,
             "saguaro": 1529.0, "bartlett": 1798.0, "alamo": 1160.4}  # alamo = ALAMO_CONSERVATION_FT
# Alamo is a USACE flood-control reservoir. Its full pool is the top of conservation /
# bottom of flood: 1,160.4 ft NGVD29, 321,716 AF — the "Top of Conservation" / "Bottom of
# Flood" values on the USACE Los Angeles District water-data page
# (https://water.usace.army.mil/overview/spl/locations/alamo). The Mar 2022 pertinent-data
# table lists conservation storage as 304,169 AF; we do not use that figure.
# percent_full = storage ÷ 321,716 AF × 100 (not clamped; >100 only in the flood pool) and
# below_full_ft = 1,160.4 − elevation. 1,125.0 ft (138,979 AF) is the USACE *target*
# operating elevation, not full pool. It is kept only for operational context: the status
# pill (Above/Near/Below target) and percent_of_target_raw (storage ÷ 138,979 AF, unclamped).
ALAMO_TARGET_FT = 1125.0
ALAMO_TARGET_AF = 138979
ALAMO_CONSERVATION_FT = 1160.4
ALAMO_CONSERVATION_AF = 321716
assert FULL_POOL["alamo"] == ALAMO_CONSERVATION_FT
ALAMO_CARD_SUB = "Target pool 1,125 ft (USACE) · Alamo Dam · Largemouth bass, crappie, catfish"
SRP_ROWS = {"roosevelt": "Roosevelt Lake", "apache": "Apache Lake", "canyon": "Canyon Lake",
            "saguaro": "Saguaro Lake", "horseshoe": "Horseshoe Lake", "bartlett": "Bartlett Lake"}
GUIDE = {"pleasant": "lake-pleasant", "roosevelt": "roosevelt", "apache": "apache", "canyon": "canyon",
         "saguaro": "saguaro", "bartlett": "bartlett", "alamo": "alamo"}
LAKES7 = ["pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo"]

# Visitor-facing level notes, one per lake (see docs/lakes-json.md `level_note`). Edit here, not in the
# HTML: every refresh re-renders the <!--level-tag--> / <!--level-note--> blocks on the homepage card and
# the lake guide, and emits `level_note` in lakes.json, so a refresh can never wipe a note. A note is
# hidden automatically once the lake is back to `hide_at_pct` percent full. Remove the entry when the
# situation is over.
LEVEL_NOTES = {
    "canyon": {
        "tag": "Lowered for dam work",
        "text": ("Lowered for Mormon Flat Dam maintenance (SRP's once-every-20-years drawdown, began Sept. 16, 2026). "
                 "Low level is expected. The lake and all boat ramps are closed to the public; reopening is targeted "
                 "for mid-January 2027 after refill (the Forest Service closure order runs through Feb. 28, 2027)."),
        "source_label": "SRP",
        "source_url": "https://www.srpnet.com/grid-water-management/water-management/lakes/canyon-lake-drawdown-project",
        "hide_at_pct": 95,
        "review_after": "2027-01-31",
    },
}


def active_level_note(key, pct=None):
    n = LEVEL_NOTES.get(key)
    if not n:
        return None
    if isinstance(pct, (int, float)) and pct >= n.get("hide_at_pct", 101):
        return None
    if n.get("review_after") and TODAY.isoformat() > n["review_after"]:
        log(f"WARN level note for {key} is past review_after {n['review_after']}; confirm it still applies")
    return n


def _esc(t):
    return t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def set_block(s, name, content):
    """Replace <!--name-->...<!--/name--> with content. Returns (new_s, found)."""
    pat = rf"<!--{name}-->.*?<!--/{name}-->"
    if not re.search(pat, s, re.S):
        return s, False
    return re.sub(pat, lambda m: f"<!--{name}-->{content}<!--/{name}-->", s, count=1, flags=re.S), True


def apply_card_note(h, key, pct):
    a, b = card_span(h, key)
    c = h[a:b]
    n = active_level_note(key, pct)
    tag = (f'<span class="lk-tag" title="{_esc(n["text"])}">{_esc(n["tag"])}</span>' if n else "")
    body = (f'<div class="lk-note" data-level-note="{key}"><b>Note:</b> {_esc(n["text"])} '
            f'<a href="{_esc(n["source_url"])}" target="_blank" rel="noopener noreferrer">Source: {_esc(n["source_label"])} \u2192</a></div>' if n else "")
    c, f1 = set_block(c, "level-tag", tag)
    c, f2_ = set_block(c, "level-note", body)
    if n and not (f1 and f2_):
        log(f"WARN level note markers missing on {key} card; note not shown")
    return h[:a] + c + h[b:]


def apply_guide_note(key, pct):
    p = ROOT / "lake" / "az" / GUIDE[key] / "index.html"
    g = p.read_text(encoding="utf-8")
    n = active_level_note(key, pct)
    body = (f'<div class="card lk-note" data-level-note="{key}"><strong>{_esc(n["tag"])}</strong>'
            f'<p>{_esc(n["text"])} <a href="{_esc(n["source_url"])}" target="_blank" rel="noopener noreferrer">Source: {_esc(n["source_label"])} \u2192</a></p></div>' if n else "")
    g2, found = set_block(g, "level-note", body)
    if not found:
        if not n:
            return
        m = re.search(r'<p class="lead">.*?</p>', g, re.S)
        if not m:
            log(f"WARN no insertion point for level note in {key} guide")
            return
        g2 = g[:m.end()] + f"\n\n  <!--level-note-->{body}<!--/level-note-->" + g[m.end():]
    if g2 != g:
        p.write_text(g2, encoding="utf-8")
MINUS = "\u2212"
LOG: list[str] = []


def log(msg):
    LOG.append(msg)
    print(msg, flush=True)


class Abort(Exception):
    pass


# ---------------------------------------------------------------- fetch
def fetch(url, accept=None, tries=4, timeout=30):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, **({"Accept": accept} if accept else {})})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(min(60, 5 * (2 ** i)))
    raise RuntimeError(f"fetch failed after {tries} tries: {url} ({last})")


def fetch_json(url, **kw):
    return json.loads(fetch(url, **kw))


# ---------------------------------------------------------------- per-lake 7-day forecast (app-only)
# lakes.json `daily`, built from the shared NWS feed weather.json (tjone7306/b4ufish-data, GitHub Pages;
# schema in that repo's docs/weather-json.md) and mapped into the legacy DAILY_KEYS array shape so
# older app builds keep working. See docs/lakes-json.md for the field mapping.
WEATHER_JSON_URL = "https://tjone7306.github.io/b4ufish-data/weather.json"
WX_UA = "b4u.fish-refresh"  # generic client name (GitHub Pages needs no contact)
DIR16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
# NWS shortForecast phrase -> nearest WMO weather_code (first match wins within one phrase part;
# for "A then B" the larger code of the parts is used). docs/lakes-json.md documents this table.
NWS_WMO = (
    (r"thunder|t-storm", 95),
    (r"freezing rain|freezing drizzle|sleet|ice pellets", 66),
    (r"snow shower|flurr", 85), (r"heavy snow|blizzard", 75), (r"snow", 73),
    (r"heavy rain", 65), (r"rain shower|showers", 80), (r"drizzle", 51), (r"light rain", 61), (r"rain", 63),
    (r"fog", 45),
    (r"partly sunny|partly cloudy", 2), (r"mostly sunny|mostly clear", 1),
    (r"cloudy|overcast", 3), (r"haze|smoke|dust", 3), (r"sunny|clear|fair", 0),
)


def nws_to_wmo(short, sky_pct=None):
    """Nearest WMO weather_code for an NWS shortForecast. 'Slight Chance' precip parts count as
    partly cloudy (2). Unmatched text falls back to sky cover %, else None."""
    codes = []
    for part in re.split(r"\bthen\b", (short or "").lower()):
        part = part.strip()
        if not part:
            continue
        if "slight chance" in part:
            codes.append(2)
            continue
        for pat, code in NWS_WMO:
            if re.search(pat, part):
                codes.append(code)
                break
    if codes:
        return max(codes)
    if isinstance(sky_pct, (int, float)):
        return 0 if sky_pct <= 12 else 1 if sky_pct <= 37 else 2 if sky_pct <= 62 else 3
    return None


def fetch_weather_json(tries=3, timeout=20):
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(WEATHER_JSON_URL, headers={"User-Agent": WX_UA})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                d = json.loads(r.read().decode("utf-8"))
            if d.get("schema_version") != 1 or not isinstance(d.get("lakes"), list):
                raise ValueError("unexpected weather.json shape")
            return d
        except Exception as e:  # noqa: BLE001
            last = e
            if i + 1 < tries:
                time.sleep(3 * (i + 1))
    raise RuntimeError(f"weather.json failed after {tries} tries ({last})")


def daily_from_weather(wlake):
    """weather.json lake block -> legacy `daily` dict (DAILY_KEYS order, 7 days from TODAY). Raises
    if fewer than 5 of the 7 days are present."""
    by_date = {d.get("date"): d for d in (wlake or {}).get("daily") or [] if isinstance(d, dict)}
    days = [(TODAY + timedelta(days=k)).isoformat() for k in range(emitter.DAILY_DAYS)]
    if sum(1 for ds in days if ds in by_date) < 5:
        raise ValueError("weather.json daily does not cover this week")
    out = {kk: [] for kk in emitter.DAILY_KEYS}
    for ds in days:
        d = by_date.get(ds) or {}
        wd = d.get("wind_dir")
        out["time"].append(ds)
        out["temperature_2m_max"].append(d.get("hi_f"))
        out["temperature_2m_min"].append(d.get("lo_f"))
        out["wind_speed_10m_max"].append(d.get("wind_mph_max"))
        out["wind_direction_10m_dominant"].append(int(DIR16.index(wd) * 22.5) if wd in DIR16 else None)
        out["weather_code"].append(nws_to_wmo(d.get("short"), d.get("sky_pct_avg")) if d else None)
        out["precipitation_probability_max"].append(d.get("precip_pct"))
    if not emitter.daily_ok(out):
        raise ValueError("mapped daily failed shape check")
    return out


WEATHER_DOC = None  # the weather.json document lake_dailies() fetched (reused by write_bite_statewide)


def lake_dailies(doc, prev_doc):
    """{key: daily|None} for every lake. Never raises: on failure reuse the previous lakes.json block
    if it is well-formed and its last date is today or later (Phoenix), else None."""
    global WEATHER_DOC
    prev = {lk.get("key"): lk.get("daily") for lk in (prev_doc or {}).get("lakes", []) if isinstance(lk, dict)}
    wx, wx_err = {}, None
    try:
        WEATHER_DOC = fetch_weather_json()
        wx = {lk.get("key"): lk for lk in WEATHER_DOC["lakes"] if isinstance(lk, dict)}
    except Exception as e:  # noqa: BLE001
        wx_err = e
    out = {}
    for lk in doc["lakes"]:
        k = lk.get("key")
        try:
            if wx_err:
                raise wx_err
            out[k] = daily_from_weather(wx.get(k))
        except Exception as e:  # noqa: BLE001
            p = prev.get(k)
            keep = False
            try:
                keep = emitter.daily_ok(p) and date.fromisoformat(p["time"][-1]) >= TODAY
            except Exception:  # noqa: BLE001
                keep = False
            out[k] = p if keep else None
            log(f"WARN daily forecast {k}: {e} ({'kept previous block' if keep else 'null'})")
    return out


# ---------------------------------------------------------------- helpers
def f2(x):
    return f"{x:,.2f}"


def fint(x):
    return f"{int(round(x)):,}"


def tier(p):
    return "good" if p >= 70 else ("warn" if p >= 50 else "bad")


def pill(p):
    return ("good", "Near full") if p >= 85 else (("warn", "Below avg") if p >= 50 else ("bad", "Low"))


def below_txt(below, nd=2):
    # below > 0 -> "−12.34" ; below < 0 (above full) -> "+4.42"
    return (MINUS if below >= 0 else "+") + f"{abs(below):.{nd}f}"


def alamo_status(below_target):
    """Pill/status for Alamo, from feet below the 1,125 ft USACE target (ALAMO_TARGET_FT −
    elevation). Operational only; never uses the word 'full'. Do not pass the
    conservation-based `below`."""
    below = below_target
    if below <= -0.5:
        return "good", "Above target"
    if below <= 2:
        return "good", "Near target"
    if below < 15:
        return "warn", "Below target"
    return "bad", "Low"


def alamo_rel_txt(below_target, nd=1):
    """Uncapped feet relative to the 1,125 ft USACE target. Pass below_target only."""
    below = below_target
    if below < 0:
        return f"+{abs(below):.{nd}f} ft above target"
    if abs(below) < 0.05:
        return "at target"
    return f"{below_txt(below, nd)} ft below target"


def alamo_full_txt(below, nd=1):
    """Feet relative to full pool (top of conservation, 1,160.4 ft). Pass the conservation
    `below` (ALAMO_CONSERVATION_FT − elevation). Above full means the lake is in the flood pool."""
    if below < 0:
        return f"+{abs(below):.{nd}f} ft above full"
    if abs(below) < 0.05:
        return "at full"
    return f"{below_txt(below, nd)} ft below full"


def alamo_cons_txt(below_target):
    """Operational context line (card .lk-cons and guide): feet vs the 1,125 ft USACE target.
    The headline percent is already the conservation percent, so it is not repeated here."""
    return f"{alamo_rel_txt(below_target, 1)} pool (1,125 ft USACE)"


def ensure_alamo_cons_css(h):
    if ".lk-cons{" in h:
        return h
    needle = "  .lk-note b{color:var(--warn)}.lk-note a{color:var(--accent);white-space:nowrap}\n"
    css = ("  .lk-cons{margin:2px 0 8px;font-size:.8rem;line-height:1.4;color:var(--muted)}\n"
           "  .lk-cons b{font-weight:600;color:#c9d6e2}\n")
    if needle in h:
        return h.replace(needle, needle + css, 1)
    log("WARN could not insert .lk-cons CSS")
    return h


def apply_alamo_card_copy(c, v):
    """Keep Alamo's target-pool label and operational (vs 1,125 ft target) line on every refresh."""
    c = sub1(r'<div class="card-sub">[^<]*</div>',
             f'<div class="card-sub">{ALAMO_CARD_SUB}</div>', c, "alamo card-sub")
    cons = (f'<div class="lk-cons" data-alamo-cons>{alamo_cons_txt(v["below_target"])}</div>')
    block = f"<!--alamo-cons-->{cons}<!--/alamo-cons-->"
    if "<!--alamo-cons-->" in c:
        c = re.sub(r"<!--alamo-cons-->.*?<!--/alamo-cons-->", block, c, count=1, flags=re.S)
    else:
        c = sub1(r'(<div class="card-sub">[^<]*</div>)',
                 lambda m: m.group(1) + "\n        " + block, c, "alamo cons insert")
    return c


# ---------------------------------------------------------------- public site vs app-only data
# The website shows levels, basic weather, tournaments and the bite score (0-100 number + one-word
# rating; Tim, Dec 13 2026: the home dial shows the number). Everything
# else this script computes (bite score factors, solunar/best windows, pressure, wind
# + wind-blown bank, flows, ramps, satellite, clarity) is app-only: it still goes to lakes.json,
# but never into the rendered pages or their embedded data blocks.
B4UFISH_APP_STORE_URL = "https://apps.apple.com/us/app/b4ufish/id6842168114"
APP_TEASER_PREFIX = "Wind-blown banks, satellite views, best times and ramp status are in the free "
APP_TEASER_LINK_TEXT = "B4UFish iPhone app"
APP_TEASER_SUFFIX = "."
APP_TEASER_TEXT = f"{APP_TEASER_PREFIX}{APP_TEASER_LINK_TEXT}{APP_TEASER_SUFFIX}"
PUBLIC_DAY_KEYS = ("date", "label", "is_today", "high_f", "low_f", "wind_dir", "wind_mph",
                   "cloud_pct_avg", "moon_phase", "moon_illum_pct", "score", "tier", "verdict")
# Never allowed in a rendered page (integrity() aborts the refresh, so nothing is written).
# Dec 18 2026: b4u.fish switched to a free, ad-supported model, and the public lake view adopted
# the app's Build 56 merged layout (web/appmatch-1218). Inflow/outflow, the lake map and its
# satellite layer are now part of the public UI, so they are no longer in this list. Solunar,
# barometer, wind-blown bank text and bite-factor breakdown stay app-only — those are mentioned
# in the app teaser but never rendered on the site.
PUBLIC_FORBIDDEN = (
    (r"\bbank</", "wind-blown bank text"), (r"(?i)solunar", "solunar"),
    (r"(?i)barometer|baro_now|hero-baro|fcst-baro", "barometer"),
    (r"data-snap-cfs|data-flow-row|data-flow=", "flow numbers"),
    (r'<span class="k">Ramps</span>', "Ramps row"), (r"data-wind=", "wind row"),
    (r'class="bsf"', "bite score factor breakdown"),
    # b4u.fish is free + ad-supported (Dec 18 2026): the paid gate hook and the "Web pass · free
    # trial" footer link must never reach a public page. These guards also protect against a future
    # refresh or an accidental edit reintroducing the upsell.
    (r"<!--\s*b4u-paid-hook\s*-->", "paid gate hook comment"),
    (r'/paid/js/gate\.js', "paid gate.js script"),
    (r'href="/paid/pass\.html"', "web pass footer link"),
    (r'(?i)\bfree\s+trial\b', "free trial copy"),
    (r'(?i)\bweb\s+pass\b', "web pass copy"),
    (r'(?i)\b7\s*days?\s+free\b', "7 days free copy"),
    (r'(?i)\btry\s+free\b', "try free copy"),
)
PUBLIC_BS_KEYS = ("generated", "version", "today_date", "today_hourly", "by_day")
PUBLIC_HOUR_KEYS = ("h", "temp")


def public_bs(bs):
    """Minimal bs-data for the page: bite score (number + word) + basic weather. No factors, no windows,
    no pressure, no hourly wind/cloud. The full `bs` is kept for lakes.json (fishing_today)."""
    return {
        "generated": bs["generated"], "version": bs["version"], "today_date": bs["today_date"],
        "today_hourly": [{k: e[k] for k in PUBLIC_HOUR_KEYS} for e in bs["today_hourly"]],
        "by_day": [{k: d.get(k) for k in PUBLIC_DAY_KEYS} for d in bs["by_day"]],
    }


def public_forbidden_hits(html):
    """Names of app-only content found in a rendered page ([] = clean). The app teaser itself
    names the app-only features, so it is skipped."""
    html = re.sub(r"<!--app-teaser-->.*?<!--/app-teaser-->", "", html, flags=re.S)
    hits = [name for pat, name in PUBLIC_FORBIDDEN if re.search(pat, html)]
    m = re.search(r'<script id="bs-data" type="application/json">(.*?)</script>', html, re.S)
    if m:
        try:
            d = json.loads(m.group(1))
        except ValueError:
            return hits + ["bs-data unreadable"]
        if (set(d) - set(PUBLIC_BS_KEYS)
                or any(set(e) - set(PUBLIC_HOUR_KEYS) for e in d.get("today_hourly") or [])
                or any(set(r) - set(PUBLIC_DAY_KEYS) for r in d.get("by_day") or [])):
            hits.append("app-only bs-data keys")
    return hits


def app_teaser_html(kind):
    body = (f'{_esc(APP_TEASER_PREFIX)}'
            f'<a href="{_esc(B4UFISH_APP_STORE_URL)}" target="_blank" rel="noopener noreferrer">'
            f'{_esc(APP_TEASER_LINK_TEXT)}</a>'
            f'{_esc(APP_TEASER_SUFFIX)}')
    if kind == "card":  # homepage, above the lake cards (existing .note style)
        return f'<div class="note" data-app-teaser style="margin:0 0 12px">{body}</div>'
    return (f'<p class="note" data-app-teaser style="margin:8px 0 0;font-size:.82rem;color:var(--muted)">'
            f'{body}</p>')  # guide live card (guides have no .note CSS)


def ensure_app_teasers(h):
    """Re-render the app teaser on the homepage (returned) and every lake guide (written)."""
    h, found = set_block(h, "app-teaser", app_teaser_html("card"))
    if not found:
        raise Abort("patch target not found: app-teaser (homepage)")
    for slug in GUIDE.values():
        p = ROOT / "lake" / "az" / slug / "index.html"
        g = p.read_text(encoding="utf-8")
        g2, found = set_block(g, "app-teaser", app_teaser_html("guide"))
        if not found:
            raise Abort(f"patch target not found: app-teaser ({slug} guide)")
        if g2 != g:
            p.write_text(g2, encoding="utf-8")
    return h


def hm12(dt):
    return dt.strftime("%I:%M %p").lstrip("0")


def age_class(days):
    return "fresh" if days <= 0 else ("ok" if days == 1 else ("warn" if days == 2 else "bad"))


def sub1(pattern, repl, s, what, flags=re.S):
    new, n = re.subn(pattern, repl, s, count=1, flags=flags)
    if n != 1:
        raise Abort(f"patch target not found: {what}")
    return new


def num(s):
    s = s.strip().replace(",", "")
    if s.lower() in ("n/r", "na", "", "-"):
        return None
    try:
        return float(s)
    except ValueError:
        return None


# ---------------------------------------------------------------- sources
def get_cap():
    d = fetch_json("https://azr-prod-rsg-dmz-app-waterqualityweb.azurewebsites.net/api/opslakepleasant")
    rt = datetime.fromisoformat(d["RecordTime"]).replace(tzinfo=MST)
    elev = float(d["LP_Elev"])
    v = dict(elev=elev, pct=round(float(d["LP_PercentFull"])), stor=float(d["LP_Volume"]),
             below=FULL_POOL["pleasant"] - elev, cfs_in=round(float(d["PP_Flow"])),
             cfs_out=round(float(d["RiverOutletFlow"])), acres=round(float(d["LP_SurfaceArea"])), asof=rt)
    if not (1500 < elev < 1710 and 0 <= v["pct"] <= 100):
        raise RuntimeError(f"CAP values out of range: {d}")
    return v


def strip_tags(s):
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "|", s))


SRP_URL = "https://streamflow.watershedconnection.com/dwr"


def get_srp():
    return parse_srp(fetch(SRP_URL))


def get_srp_history(day):
    """The SRP daily report for an earlier date (the page's own date picker link). Used only for the
    7-day level change; callers must treat any failure as 'no history'."""
    return parse_srp(fetch(f"{SRP_URL}?reportDate={day.year}-{day.month}-{day.day}", tries=2, timeout=20))


def parse_srp(html):
    m = re.search(r"var reportDate\s*=\s*'(\d{2}) (\d{2}), (\d{4})'", html)
    if not m:
        raise RuntimeError("SRP reportDate not found")
    rdate = date(int(m.group(3)), int(m.group(1)), int(m.group(2)))
    tables = re.findall(r"<table[\s\S]*?</table>", html, re.I)
    if len(tables) < 2:
        raise RuntimeError("SRP tables not found")
    lakes = {}
    for row in re.findall(r"<tr[^>]*>([\s\S]*?)</tr>", tables[0]):
        cells = [re.sub(r"<[^>]+>", "", c).strip() for c in re.findall(r"<t[dh][^>]*>([\s\S]*?)</t[dh]>", row)]
        if not cells:
            continue
        label = cells[0]
        for key, name in SRP_ROWS.items():
            if label.startswith(name) and len(cells) >= 7:
                pct, elev, stor, rem_el = num(cells[1]), num(cells[2]), num(cells[3]), num(cells[4])
                chg = num(cells[6])
                if None in (pct, elev, stor):
                    raise RuntimeError(f"SRP row incomplete: {cells}")
                lakes[key] = dict(pct=int(pct), elev=elev, stor=stor,
                                  below=(rem_el if rem_el is not None else (FULL_POOL.get(key, elev) - elev)),
                                  chg=chg)
        if label.startswith("Total Reservoir System"):
            lakes["_total"] = dict(pct=num(cells[1]), stor=num(cells[3]) if num(cells[3]) else num(cells[2]),
                                   raw=cells)
        if label.startswith("Total system year ago"):
            lakes["_yearago"] = dict(pct=num(cells[1]))
    missing = [k for k in SRP_ROWS if k not in lakes]
    if missing:
        raise RuntimeError(f"SRP rows missing: {missing}")
    # flows table: rows "name | today | normal | yesterday avg | %"
    flows = {}
    for row in re.findall(r"<tr[^>]*>([\s\S]*?)</tr>", tables[1]):
        cells = [re.sub(r"<[^>]+>", "", c).strip() for c in re.findall(r"<t[dh][^>]*>([\s\S]*?)</t[dh]>", row)]
        cells = [c for c in cells if c != ""]
        if len(cells) >= 2:
            flows[cells[0]] = dict(today=num(cells[1]), yday=num(cells[3]) if len(cells) > 3 else None)
    # total storage: parse the "Total Reservoir System" row robustly from text
    txt = strip_tags(tables[0])
    mt = re.search(r"Total Reservoir System \|[ |]*(\d+)\|[ |]*([\d,]+) \|[ |]*([\d,]+) \|[ |]*(-?[\d,]+)", txt)
    total = None
    if mt:
        total = dict(pct=int(mt.group(1)), stor=float(mt.group(2).replace(",", "")),
                     chg=float(mt.group(4).replace(",", "")))
    my = re.search(r"Total system year ago \|[ |]*(\d+)", txt)
    return dict(date=rdate, lakes=lakes, flows=flows, total=total,
                yearago=int(my.group(1)) if my else None)


def flow(srp, prefix, field="today"):
    for k, v in srp["flows"].items():
        if k.startswith(prefix):
            return v.get(field)
    return None


def get_usace():
    end = datetime.now(timezone.utc)
    beg = end - timedelta(days=9)  # 9 days: the same series also feeds the 7-day level change
    z = lambda d: d.strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731
    base = "https://water.usace.army.mil/cda/reporting/providers/SPL/timeseries?name={}&begin={}&end={}"
    docs = {}
    def last(name):
        d = docs[name] = fetch_json(base.format(name, z(beg), z(end)))
        vals = [v for v in d.get("values", []) if v and v[1] is not None]
        if not vals:
            raise RuntimeError(f"USACE {name}: no values")
        return vals[-1]
    e = last("Alamo.Elev.Inst.1Hour.0.GOES-rev")
    s = last("Alamo.Stor.Inst.1Hour.0.GOES-rev")
    try:  # hourly elevation history for level_change_7d_ft; never affects the values above
        import level_trend  # noqa: E402
        hist = level_trend.usace_points(docs["Alamo.Elev.Inst.1Hour.0.GOES-rev"])
    except Exception:  # noqa: BLE001
        hist = []
    elev, stor = float(e[1]), float(s[1])
    ts = datetime.fromisoformat(e[0].replace("Z", "+00:00")).astimezone(MST)
    if not (1000 < elev < 1270):
        raise RuntimeError("USACE elev out of range")
    # Full pool = top of conservation (1,160.4 ft / 321,716 AF). Not clamped: >100 only when
    # storage is really above conservation (flood pool).
    pct_cons = round(stor / ALAMO_CONSERVATION_AF * 100)
    pct_raw = round(stor / ALAMO_TARGET_AF * 100)  # operational context only, unclamped
    return dict(elev=elev, stor=stor,
                pct=pct_cons, pct_cons=pct_cons, pct_raw=pct_raw,
                below=ALAMO_CONSERVATION_FT - elev,        # ft below full (conservation)
                below_target=ALAMO_TARGET_FT - elev,       # ft below 1,125 ft target (status)
                asof=ts, hist=hist)


def nws_local(office, gx, gy):
    d = fetch_json(f"https://api.weather.gov/gridpoints/{office}/{gx},{gy}/forecast", accept="application/geo+json")
    per = d["properties"]["periods"][:3]
    hi = next((p["temperature"] for p in per if p.get("isDaytime")), None)
    lo = next((p["temperature"] for p in per if not p.get("isDaytime")), None)
    if hi is None or lo is None:
        raise RuntimeError("no hi/lo")
    return f"{hi}° / {lo}°"


# ---------------------------------------------------------------- weather / solunar
DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]


def deg2dir(d):
    return DIRS[int((d % 360) / 22.5 + 0.5) % 16]


def parse_metar(raw):
    obs = []
    for line in raw.splitlines():
        m = re.search(r"KPHX (\d{2})(\d{2})(\d{2})Z", line)
        if not m:
            continue
        dd, hh, mm = int(m.group(1)), int(m.group(2)), int(m.group(3))
        now = datetime.now(timezone.utc)
        t = now.replace(day=1, hour=hh, minute=mm, second=0, microsecond=0)
        # resolve day within the last 2 days
        for back in range(0, 3):
            cand = (now - timedelta(days=back))
            if cand.day == dd:
                t = cand.replace(hour=hh, minute=mm, second=0, microsecond=0)
                break
        o = {"t": t.astimezone(MST)}
        a = re.search(r" A(\d{4})", line)
        if a:
            o["alt"] = int(a.group(1)) / 100
        tt = re.search(r" (M?\d{2})/(M?\d{2}) ", line)
        if tt:
            c = int(tt.group(1).replace("M", "-"))
            o["temp"] = round(c * 9 / 5 + 32)
        w = re.search(r" (\d{3}|VRB)(\d{2,3})(G\d{2,3})?KT", line)
        if w:
            o["wind_mph"] = round(int(w.group(2)) * 1.15078)
            o["wind_dir"] = deg2dir(int(w.group(1))) if w.group(1) != "VRB" else "VRB"
        obs.append(o)
    obs.sort(key=lambda o: o["t"])
    return obs


def baro(obs):
    alts = [o for o in obs if "alt" in o]
    if not alts:
        raise RuntimeError("no METAR altimeter")
    now = alts[-1]
    def near(hours):
        target = now["t"] - timedelta(hours=hours)
        return min(alts, key=lambda o: abs((o["t"] - target).total_seconds()))
    t6 = round(now["alt"] - near(6)["alt"], 2)
    t24 = round(now["alt"] - near(24)["alt"], 2)
    return dict(now_inhg=now["alt"], trend_6h_inhg=t6, trend_24h_inhg=t24, trend_label=trend_label(t6))


def trend_label(t):
    if t <= -0.05:
        return "falling-fast"
    if t < -0.01:
        return "falling"
    if t <= 0.01:
        return "stable"
    if t <= 0.05:
        return "rising"
    return "rising-fast"


def usno(day):
    d = fetch_json(f"https://aa.usno.navy.mil/api/rstt/oneday?date={day.isoformat()}&coords=33.45,-112.07&tz=-7")
    p = d["properties"]["data"]
    sun = {x["phen"]: x["time"] for x in p.get("sundata", [])}
    moon = {x["phen"]: x["time"] for x in p.get("moondata", [])}
    illum = p.get("fracillum") or "0%"
    return dict(sunrise=sun.get("Rise"), sunset=sun.get("Set"), moonrise=moon.get("Rise"),
                moonset=moon.get("Set"), upper=moon.get("Upper Transit"), phase=p.get("curphase"),
                illum=int(str(illum).rstrip("%")))


def tmin(s):
    if not s:
        return None
    h, m = s.split(":")
    return int(h) * 60 + int(m)


def mfmt(mins):
    mins %= 1440
    return f"{mins // 60:02d}:{mins % 60:02d}"


def ampm(mins):
    mins %= 1440
    return hm12(datetime(2000, 1, 1, mins // 60, mins % 60))


SYNODIC = 29.530588853
NEW_REF = datetime(2000, 1, 6, 18, 14, tzinfo=timezone.utc)


def moon_age(day):
    t = datetime(day.year, day.month, day.day, 12, tzinfo=MST)
    return ((t - NEW_REF).total_seconds() / 86400) % SYNODIC


def phase_pts(day):
    a = moon_age(day)
    d_new = min(a, SYNODIC - a)
    d_full = abs(a - SYNODIC / 2)
    d_q = min(abs(a - SYNODIC / 4), abs(a - 3 * SYNODIC / 4))
    if min(d_new, d_full) <= 2:
        return 10
    if min(d_new, d_full) <= 4:
        return 8
    if d_q <= 2:
        return 4
    return 6


def windows(u):
    out = []
    if u["moon_upper"] is not None:
        out.append(("major", u["moon_upper"] - 60, u["moon_upper"] + 60, "overhead"))
    if u["moon_lower"] is not None:
        out.append(("major", u["moon_lower"] - 60, u["moon_lower"] + 60, "underfoot"))
    if u["moonrise"] is not None:
        out.append(("minor", u["moonrise"] - 60, u["moonrise"] + 60, "moonrise"))
    if u["moonset"] is not None:
        out.append(("minor", u["moonset"] - 60, u["moonset"] + 60, "moonset"))
    return out


def fishable(m):
    return m is not None and 300 <= (m % 1440) <= 1320


def near_dawn_dusk(lo, hi, sr, ss):
    for x in (sr, ss):
        if x is not None and lo <= x + 90 and hi >= x - 90:
            return True
    return False


def score_day(day):
    """Skill Step 3c, implemented deterministically."""
    # Pressure (25)
    t6 = day["_t6"]
    if t6 <= -0.05:
        p = 18
    elif t6 < -0.01:
        p = 15
    elif t6 <= 0.01:
        p = 9
    elif t6 <= 0.05:
        p = 5
    else:
        p = 0
    p += {"pre-front": 7, "stable": 3, "post-front": -5}.get(day["front_phase"], 0)
    p = max(0, min(25, p))
    # Moon & solunar (20)
    sr, ss = tmin(day["sunrise"]), tmin(day["sunset"])
    up, lo = tmin(day["moon_upper"]), tmin(day["moon_lower"])
    f_up, f_lo = fishable(up), fishable(lo)
    dd = any(near_dawn_dusk(x - 60, x + 60, sr, ss) for x in (up, lo) if x is not None and fishable(x))
    if f_up and f_lo and dd:
        tp = 10
    elif f_up or f_lo:
        tp = 6
    else:
        tp = 2
    mo = min(20, phase_pts(day["_date"]) + tp)
    # Wind (15)
    wd, ws = day["wind_dir"], day["wind_mph"]
    dirp = 6 if wd in ("WSW", "SW", "SSW", "W", "S") else 4 if wd in ("SE", "NW", "SSE", "WNW", "NNW") else 2 if wd in ("N", "NNE") else -1 if wd in ("NE", "E", "ESE", "ENE") else 2
    spd = 9 if 6 <= ws <= 15 else 6 if (4 <= ws <= 5 or 16 <= ws <= 20) else 3 if ws <= 3 else 0
    wi = max(0, min(15, dirp + spd))
    # Cloud (15)
    c = day["cloud_pct_avg"]
    cl = 9 if c >= 60 else 7 if c >= 30 else 5 if c >= 10 else 3
    wins = windows({"moon_upper": up, "moon_lower": lo, "moonrise": tmin(day["moonrise"]), "moonset": tmin(day["moonset"])})
    if any(near_dawn_dusk(a, b, sr, ss) for _, a, b, _ in wins):
        cl += 5
    cl = min(15, cl)
    # Water temp (15)
    w = (day["high_f"] + day["low_f"]) / 2 - 8
    wt = 12 if 65 <= w <= 78 else 9 if (55 <= w < 65 or 78 < w <= 85) else 5 if (45 <= w < 55 or 85 < w <= 90) else 2
    m = day["_date"].month
    wt += 3 if m in (3, 4, 5, 9, 10, 11) else -1
    wt = max(0, min(15, wt))
    # Stability (10)
    t24 = abs(day["_t24"])
    st = 7 if t24 < 0.03 else 5 if t24 < 0.08 else 2
    score = max(0, min(100, p + mo + wi + cl + wt + st))
    tr = "peak" if score >= 85 else "good" if score >= 70 else "fair" if score >= 55 else "tough" if score >= 35 else "skip"
    verdict = {"peak": "Drop everything", "good": "Solid bite", "fair": "Workable", "tough": "Tough day", "skip": "Save the gas"}[tr]
    # best window: fishable windows, prefer major, prefer dawn/dusk overlap, then earliest
    cand = [(k, a, b, lbl) for k, a, b, lbl in wins if fishable((a + b) // 2)]
    cand.sort(key=lambda x: (x[0] != "major", not near_dawn_dusk(x[1], x[2], sr, ss), x[1] % 1440))
    best = f"{ampm(cand[0][1])} – {ampm(cand[0][2])}" if cand else None
    bits = [f"{day['press_label'].replace('-', ' ').capitalize()} pressure ({day['press_context']})"]
    if cand:
        bits.append(f"{(day['moon_phase'] or 'moon').lower()} {cand[0][3]} window" + (" near dawn/dusk" if near_dawn_dusk(cand[0][1], cand[0][2], sr, ss) else ""))
    if day["high_f"] >= 100:
        bits.append(f"hot ({day['high_f']}°)")
    elif day["high_f"] <= 55:
        bits.append(f"cold ({day['high_f']}°)")
    return dict(score=score, tier=tr, verdict=verdict, best_window=best, reason="; ".join(bits[:1]) + (" + ".join([""] + bits[1:]) if len(bits) > 1 else ""))


def build_bs(old_bs):
    fc = fetch_json("https://api.weather.gov/gridpoints/PSR/165,59/forecast", accept="application/geo+json")["properties"]["periods"]
    hr = fetch_json("https://api.weather.gov/gridpoints/PSR/165,59/forecast/hourly", accept="application/geo+json")["properties"]["periods"]
    grid = fetch_json("https://api.weather.gov/gridpoints/PSR/165,59", accept="application/geo+json")["properties"]
    obs = parse_metar(fetch("https://aviationweather.gov/api/data/metar?ids=KPHX&format=raw&hours=30"))
    bn = baro(obs)
    # sky cover per local hour
    sky = {}
    for v in grid["skyCover"]["values"]:
        start, dur = v["validTime"].split("/")
        t0 = datetime.fromisoformat(start).astimezone(MST)
        hrs = int(re.search(r"(\d+)H", dur).group(1)) if "H" in dur else 1
        days = int(re.search(r"P(\d+)D", dur).group(1)) if "D" in dur.split("T")[0] else 0
        for k in range(days * 24 + hrs):
            tt = t0 + timedelta(hours=k)
            sky[(tt.date(), tt.hour)] = v["value"]
    # Forecast-day pressure trends: NWS publishes no pressure forecast and weather.json carries only the
    # last 24 h of observed pressure (observed_history), so there is nothing to compare for future days.
    # `press` stays empty and forecast days report a stable trend (t6/t24 = 0). Today uses KPHX (baro).
    press = {}
    # today hourly 6..23
    hourly_fc = {}
    for p in hr:
        t = datetime.fromisoformat(p["startTime"]).astimezone(MST)
        ws = re.findall(r"\d+", p.get("windSpeed") or "0")
        hourly_fc[(t.date(), t.hour)] = dict(temp=p["temperature"], wind_mph=int(ws[-1]) if ws else 0, wind_dir=p.get("windDirection") or "")
    today_hourly = []
    for h in range(6, 24):
        o = None
        if h < NOW.hour or (h == NOW.hour and NOW.minute >= 50):
            same = [x for x in obs if x["t"].date() == TODAY and x["t"].hour == h and "temp" in x]
            if same:
                o = same[-1]
        if o is not None:
            e = dict(h=h, temp=o["temp"], wind_mph=o.get("wind_mph", 0), wind_dir=o.get("wind_dir", ""))
        elif (TODAY, h) in hourly_fc:
            f = hourly_fc[(TODAY, h)]
            e = dict(h=h, temp=f["temp"], wind_mph=f["wind_mph"], wind_dir=f["wind_dir"])
        else:
            # earlier than any obs and not forecast: nearest observed hour today
            near = [x for x in obs if x["t"].date() == TODAY and "temp" in x]
            if not near:
                raise RuntimeError(f"no hourly data for h={h}")
            o = min(near, key=lambda x: abs(x["t"].hour - h))
            e = dict(h=h, temp=o["temp"], wind_mph=o.get("wind_mph", 0), wind_dir=o.get("wind_dir", ""))
        e["cloud_pct"] = sky.get((TODAY, h), 0)
        today_hourly.append(e)
    # daily
    by_day = []
    usn = {}
    for k in range(-1, 8):
        dd = TODAY + timedelta(days=k)
        try:
            usn[dd] = usno(dd)
        except Exception as ex:  # noqa: BLE001
            if 0 <= k <= 6:
                raise
            log(f"WARN USNO {dd}: {ex}")
    for k in range(7):
        dd = TODAY + timedelta(days=k)
        day_p = next((p for p in fc if p["isDaytime"] and datetime.fromisoformat(p["startTime"]).date() == dd), None)
        night_p = next((p for p in fc if not p["isDaytime"] and datetime.fromisoformat(p["startTime"]).date() == dd), None)
        temps = [v["temp"] for (d0, h), v in hourly_fc.items() if d0 == dd]
        if dd == TODAY:
            temps += [x["temp"] for x in obs if x["t"].date() == TODAY and "temp" in x]
        hi = day_p["temperature"] if day_p else (max(temps) if temps else None)
        lo = night_p["temperature"] if night_p else (min(temps) if temps else None)
        if hi is None or lo is None:
            raise RuntimeError(f"no hi/lo for {dd}")
        src = day_p or night_p
        ws = re.findall(r"\d+", (src or {}).get("windSpeed") or "0")
        wmph = round(sum(map(int, ws)) / len(ws)) if ws else 0
        clouds = [sky[(dd, h)] for h in range(6, 19) if (dd, h) in sky]
        u = usn[dd]
        up = tmin(u["upper"])
        if up is None:  # transit crosses day boundary: derive from neighbours
            nb = usn.get(dd - timedelta(days=1)) or usn.get(dd + timedelta(days=1))
            up = (tmin(nb["upper"]) + (50 if nb is usn.get(dd - timedelta(days=1)) else -50)) if nb and nb["upper"] else None
        lower = (up + 745) % 1440 if up is not None else None
        # pressure trend
        if dd == TODAY:
            t6, t24 = bn["trend_6h_inhg"], bn["trend_24h_inhg"]
        else:
            def pat(hh, d0=dd):
                return press.get(datetime(d0.year, d0.month, d0.day, hh))
            a, b, c = pat(6), pat(12), (press.get(datetime((dd - timedelta(days=1)).year, (dd - timedelta(days=1)).month, (dd - timedelta(days=1)).day, 12)))
            t6 = round(b - a, 2) if a and b else 0.0
            t24 = round(b - c, 2) if b and c else 0.0
            t6 = round(t24 / 4, 3)  # 6h-equivalent rate of the day-over-day change (avoids diurnal swing)
        front = "pre-front" if t24 <= -0.08 else "post-front" if t24 >= 0.08 else "stable"
        ctx = {"pre-front": "falling ahead of a front", "post-front": "rising behind a front", "stable": "no front"}[front]
        row = dict(date=dd.isoformat(), label=dd.strftime("%a"), is_today=(k == 0), high_f=hi, low_f=lo,
                   wind_dir=(src or {}).get("windDirection") or "", wind_mph=wmph,
                   cloud_pct_avg=round(sum(clouds) / len(clouds)) if clouds else 0,
                   narrative=(day_p or night_p or {}).get("shortForecast", ""),
                   moon_phase=u["phase"], moon_illum_pct=u["illum"],
                   moon_upper=mfmt(up) if up is not None else None, moon_lower=mfmt(lower) if lower is not None else None,
                   moonrise=u["moonrise"], moonset=u["moonset"], sunrise=u["sunrise"], sunset=u["sunset"],
                   press_label=trend_label(t6), press_context=ctx, front_phase=front)
        row.update(score_day({**row, "_t6": t6, "_t24": t24, "_date": dd}))
        by_day.append(row)
    return dict(generated=NOW.isoformat(timespec="seconds"), version=2, today_date=TODAY.isoformat(),
                baro_now=bn, today_hourly=today_hourly, by_day=by_day)


# ---------------------------------------------------------------- patching
def card_span(h, key):
    m = re.search(rf'<details class="card lake-card compact" data-lake="{key}".*?</details>', h, re.S)
    if not m:
        raise Abort(f"card {key} missing")
    return m.start(), m.end()


def patch_card(h, key, v, asof_text, asof_cls, wx):
    a, b = card_span(h, key)
    c = h[a:b]
    if v is not None:
        if key == "alamo":
            pc, pt = alamo_status(v["below_target"])  # operational status vs 1,125 ft target
            rel = alamo_full_txt(v["below"], 1)       # ft vs full pool (1,160.4 ft)
            bar_w = max(0, min(100, int(v["pct"])))   # conservation %, width clamped
            pct_cls = pc  # unchanged: color class follows the status pill, as before
        else:
            pc, pt = pill(v["pct"])
            rel = below_txt(v["below"], 2)
            bar_w = v["pct"]
            pct_cls = tier(v["pct"])
        c = sub1(r'<span class="pill [a-z]+">[^<]*</span>', f'<span class="pill {pc}">{pt}</span>', c, f"{key} pill")
        c = sub1(r'<span class="lk-pct [a-z]+">[^<]*</span>', f'<span class="lk-pct {pct_cls}">{v["pct"]}%</span>', c, f"{key} pct")
        c = sub1(r'<span class="lk-elev"><b>[^<]*</b> ft · [^<]*</span>',
                 f'<span class="lk-elev"><b>{f2(v["elev"])}</b> ft · {rel}</span>', c, f"{key} elev")
        c = sub1(r'<div class="bar"><i class="[a-z]+" style="width:\d+%"></i></div>',
                 f'<div class="bar"><i class="{pct_cls}" style="width:{bar_w}%"></i></div>', c, f"{key} bar")
        c = sub1(r'(<span class="k">Storage</span><span class="v">)[^<]*(</span>)', rf'\g<1>{fint(v["stor"])} AF\g<2>', c, f"{key} storage")
        # Inflow/outflow (cfs) are app-only: they go to lakes.json `flows` (see main), never the card.
        if 'data-surface="' in c:
            c = sub1(r'data-surface="[^"]*"', f'data-surface="{f2(v["elev"])}"', c, f"{key} surface")
        if key == "alamo":
            c = apply_alamo_card_copy(c, v)
    if asof_text:
        c = sub1(r'<span class="lk-asof [a-z]+" (data-asof-source="[a-z]+")>[^<]*</span>',
                 rf'<span class="lk-asof {asof_cls}" \g<1>>{asof_text}</span>', c, f"{key} asof")
    if wx:
        c = sub1(r'(<span class="v" data-wx-local>)[^<]*(</span>)', rf'\g<1>{wx}\g<2>', c, f"{key} wx")
    return h[:a] + c + h[b:]


def patch_summary(h, srp, prev_html):
    t = srp["total"]
    if not t:
        log("WARN SRP totals not parsed; ws-summary unchanged")
        return h
    s = h.find('<div class="ws-summary">')
    e = h.find("</div>\n  </div>", s)
    blk = h[s:e]
    stor_m = t["stor"] / 1e6
    chg = t["chg"]
    blk = sub1(r'(<div class="k">System storage</div>\s*<div class="v">)[\d.]+M', rf'\g<1>{stor_m:.2f}M', blk, "sys storage")
    blk = sub1(r'<div class="delta[^"]*">[^<]*AF vs yesterday</div>',
               f'<div class="delta {"up" if chg >= 0 else "down"}">{"+" if chg >= 0 else MINUS}{fint(abs(chg))} AF vs yesterday</div>', blk, "sys storage delta")
    ya = srp["yearago"]
    col = "var(--good)" if t["pct"] >= 70 else ("var(--warn)" if t["pct"] >= 50 else "var(--bad)")
    dtxt = (f'vs year ago {"+" if t["pct"] - ya >= 0 else MINUS}{abs(t["pct"] - ya)}%' if ya is not None else "vs year ago NA")
    blk = sub1(r'(<div class="k">System fill</div><div class="v" style="color:)[^"]*(">)\d+%(</div><div class="delta">)[^<]*(</div>)',
               rf'\g<1>{col}\g<2>{t["pct"]}%\g<3>{dtxt}\g<4>', blk, "sys fill")
    # Total inflow / release (cfs) are app-only (lakes.json); the homepage shows storage and fill only.
    return h[:s] + blk + h[e:]



def _tourney_ramp(raw):
    """Confirmed ramp only. Unconfirmed or missing ramps display as TBA."""
    if raw is None or str(raw).strip() == "":
        return "TBA"
    t = str(raw).strip()
    if re.search(r"\b(tbd|tba|to be announced)\b", t, re.I):
        return "TBA"
    return t


def _tourney_key(slug):
    return {"lake-pleasant": "pleasant"}.get(slug, slug)


def load_tournaments():
    path = ROOT / "tournaments.json"
    if not path.exists():
        log("WARN tournaments.json missing; homepage badges and guide lines unchanged")
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        events, meta = raw, {}
    else:
        events, meta = raw.get("events") or [], raw
    out = []
    for ev in events:
        if not isinstance(ev, dict):
            continue
        start = ev.get("date_start") or ev.get("date")
        if not start:
            continue
        try:
            start_d = date.fromisoformat(str(start)[:10])
            end_d = date.fromisoformat(str(ev.get("date_end") or start)[:10])
        except ValueError:
            log(f"WARN skip tournament with bad date: {ev.get('name')}")
            continue
        key = _tourney_key(ev.get("lake") or ev.get("lake_slug") or "")
        if key not in LAKES7:
            continue
        if not ev.get("organizer"):
            log(f"WARN skip tournament missing organizer: {ev.get('name')}")
            continue
        out.append({
            "lake": key,
            "date_start": start_d.isoformat(),
            "date_end": end_d.isoformat(),
            "name": ev.get("name") or ev.get("series") or ev["organizer"],
            "series": ev.get("series") or ev["organizer"],
            "organizer": ev["organizer"],
            "launch_ramp": ev.get("launch_ramp"),
            "source_url": ev.get("source_url"),
            "source_url_internal": ev.get("source_url_internal"),
        })
    out.sort(key=lambda e: (e["date_start"], e["date_end"], e["lake"], e["name"]))
    return out, meta, path


def upcoming_tournaments(events):
    return [e for e in events if date.fromisoformat(e["date_end"]) >= TODAY]


def _badge_item(ev):
    item = {
        "date": ev["date_start"],
        "series": ev["series"],
        "name": ev["name"],
        "organizer": ev["organizer"],
        "ramp": _tourney_ramp(ev.get("launch_ramp")),
    }
    if ev["date_end"] != ev["date_start"]:
        a = date.fromisoformat(ev["date_start"])
        b = date.fromisoformat(ev["date_end"])
        item["multiday"] = f"{a.day}\u2013{b.day}"
    return item


def _fmt_tourney_date(ev):
    a = date.fromisoformat(ev["date_start"])
    b = date.fromisoformat(ev["date_end"])
    if a == b:
        return a.strftime("%a, %b ") + str(a.day) + a.strftime(", %Y")
    if a.year == b.year and a.month == b.month:
        return a.strftime("%a, %b ") + f"{a.day}\u2013{b.day}" + a.strftime(", %Y")
    return (a.strftime("%a, %b ") + str(a.day) + a.strftime(", %Y")
            + " \u2013 " + b.strftime("%a, %b ") + str(b.day) + b.strftime(", %Y"))


def guide_tournaments_html(events):
    if not events:
        return ""
    items = []
    for ev in events:
        ramp = _tourney_ramp(ev.get("launch_ramp"))
        label = ev["name"]
        org = ev["organizer"]
        # If the name already includes the club, don't repeat it.
        if org.lower() not in label.lower() and ev["series"].lower() not in label.lower():
            label = f"{org} \u2014 {label}"
        items.append(
            f'<li><span class="k">{_esc(_fmt_tourney_date(ev))}</span>'
            f'<span class="v">{_esc(label)} \u00b7 Ramp {_esc(ramp)}</span></li>'
        )
    return (
        '<div class="card" data-upcoming-tournaments>'
        "<strong>Upcoming tournaments</strong>"
        # "tourneys": on narrow phones the guide CSS stacks the date above the event name
        f'<ul class="facts tourneys" style="margin:10px 0 0">{"".join(items)}</ul>'
        "</div>"
    )


def apply_guide_tournaments(key, events):
    p = ROOT / "lake" / "az" / GUIDE[key] / "index.html"
    g = p.read_text(encoding="utf-8")
    body = guide_tournaments_html(events)
    g2, found = set_block(g, "upcoming-tournaments", body)
    if not found:
        m = re.search(
            r'(<div class="card live">.*?<a class="btn"[^>]*>.*?</a>\s*</div>)(\s*)(<h2>)',
            g,
            re.S,
        )
        if not m:
            if body:
                log(f"WARN no insertion point for upcoming tournaments in {key} guide")
            return
        g2 = g[:m.end(1)] + "\n\n  <!--upcoming-tournaments-->" + body + "<!--/upcoming-tournaments-->" + m.group(2) + m.group(3) + g[m.end():]
    if g2 != g:
        p.write_text(g2, encoding="utf-8")


def apply_tournaments(h):
    """Load tournaments.json, prune past events, fill homepage badges and guide lists."""
    loaded = load_tournaments()
    if not loaded:
        return h
    events, _meta, path = loaded
    upcoming = upcoming_tournaments(events)
    doc = {
        "generated": NOW.isoformat(timespec="seconds"),
        "today": TODAY.isoformat(),
        "schema_version": 1,
        "events": upcoming,
    }
    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    log(f"tournaments: {len(upcoming)} upcoming (pruned {len(events) - len(upcoming)} past)")

    by_lake = {k: [] for k in LAKES7}
    sources = []
    seen_src = set()
    for ev in upcoming:
        by_lake[ev["lake"]].append(_badge_item(ev))
        src = ev.get("organizer")
        if src and src not in seen_src:
            seen_src.add(src)
            sources.append(src)
    tj = {
        "generated": NOW.isoformat(timespec="seconds"),
        "today": TODAY.isoformat(),
        "sources": sources,
        "by_lake": by_lake,
    }
    h = sub1(
        r'(<script id="tournaments-data" type="application/json">).*?(</script>)',
        lambda m: m.group(1) + json.dumps(tj, ensure_ascii=False) + m.group(2),
        h,
        "tournaments",
    )
    for k in LAKES7:
        apply_guide_tournaments(k, by_lake[k] and upcoming and [e for e in upcoming if e["lake"] == k])
    return h


def patch_guide(key, vals_txt):
    p = ROOT / "lake" / "az" / GUIDE[key] / "index.html"
    g = p.read_text(encoding="utf-8")
    for k, txt in vals_txt.items():
        if txt is None:
            continue
        g = sub1(rf'(<span class="v" data-live="{k}">)[^<]*(</span>)', lambda m: m.group(1) + txt + m.group(2), g, f"guide {key} {k}")
    p.write_text(g, encoding="utf-8")


def relabel_alamo_guide():
    """Text-only: row labels must match the conservation-based percent and the target-based
    context line. Idempotent; logs (never aborts) if a label is not found."""
    p = ROOT / "lake" / "az" / GUIDE["alamo"] / "index.html"
    g = p.read_text(encoding="utf-8")
    g2 = g
    for live, label in (("pct", "Percent full"), ("cons", "Vs USACE target")):
        g2, n = re.subn(rf'(<span class="k">)[^<]*(</span><span class="v" data-live="{live}">)',
                        rf"\g<1>{label}\g<2>", g2, count=1)
        if not n:
            log(f"WARN alamo guide: label for data-live={live} not found")
    if g2 != g:
        p.write_text(g2, encoding="utf-8")



# ---------------------------------------------------------------- SEO: today's numbers in static HTML
# Lake guides, the lake hub and the homepage hero carry today's real values in the static markup
# (meta description, FAQ answers, 7-day line, bite score, hub table, hero), rewritten on every refresh
# from this run's lakes.json document. Never fabricated: a value that is missing this run (e.g. the
# 7-day change) leaves the previous text in place.
LAKE_FULL_NAME = {"pleasant": "Lake Pleasant", "roosevelt": "Roosevelt Lake", "apache": "Apache Lake",
                  "canyon": "Canyon Lake", "saguaro": "Saguaro Lake", "bartlett": "Bartlett Lake",
                  "alamo": "Alamo Lake"}
SOURCE_NAME = {"cap": "CAP", "srp": "SRP/DWR", "usace": "the US Army Corps of Engineers"}
SOURCE_SHORT = {"cap": "CAP", "srp": "SRP/DWR", "usace": "USACE"}
DESC_MIN, DESC_MAX = 70, 165


def _num_ok(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _levels_ok(lk):
    return all(_num_ok(lk.get(k)) for k in ("elevation_ft", "percent_full", "below_full_ft"))


def mon_day(d):
    return f'{d.strftime("%b")} {d.day}'


def trend_line(lk):
    """'Up 1.01 ft over the last 7 days' (None when this run has no 7-day change)."""
    ch, tr = lk.get("level_change_7d_ft"), lk.get("level_trend_7d")
    if not _num_ok(ch) or tr not in ("rising", "falling", "steady"):
        return None
    if tr == "steady":
        return f"Steady over the last 7 days ({ch:+.2f} ft)".replace("-", MINUS)
    return f'{"Up" if tr == "rising" else "Down"} {abs(ch):.2f} ft over the last 7 days'


def trend_short(lk):
    """'up 1.0 ft this week' / 'steady this week' for the meta description (None when unknown)."""
    ch, tr = lk.get("level_change_7d_ft"), lk.get("level_trend_7d")
    if not _num_ok(ch) or tr not in ("rising", "falling", "steady"):
        return None
    if tr == "steady":
        return "steady this week"
    return f'{"up" if tr == "rising" else "down"} {abs(ch):.1f} ft this week'


def data_asof_text(lk):
    """Tidy 'Data as of' value: 'SRP/DWR daily report, Dec 20 (1 day old)' or 'CAP, Dec 21, 5:46 AM MST'."""
    src = SOURCE_SHORT.get(lk.get("data_source"), "Source")
    raw = lk.get("data_as_of") or ""
    try:
        if len(raw) == 10:
            d = date.fromisoformat(raw)
            age = (TODAY - d).days
            tail = "" if age <= 0 else f' ({age} day{"" if age == 1 else "s"} old)'
            return f"{src} daily report, {mon_day(d)}{tail}"
        t = datetime.fromisoformat(raw).astimezone(MST)
        return f"{src}, {mon_day(t)}, {hm12(t)} MST"
    except ValueError:
        return None


def data_asof_date(lk):
    try:
        d = date.fromisoformat((lk.get("data_as_of") or "")[:10])
        return f"{mon_day(d)}, {d.year}"
    except ValueError:
        return None


def lake_meta_description(key, lk):
    """70-165 chars with today's real numbers; None when the level numbers are missing."""
    if not _levels_ok(lk):
        return None
    below = lk["below_full_ft"]
    core = (f'{LAKE_FULL_NAME[key]} water level today: {f2(lk["elevation_ft"])} ft, {lk["percent_full"]}% full, '
            f'{abs(below):.1f} ft {"below" if below >= 0 else "above"} full')
    tail = ("Lake closed for the dam drawdown" if key == "canyon" and lk.get("level_note")
            else "Fishing report, bite and forecast")
    for tr in (trend_short(lk), None):
        d = core + (f", {tr}" if tr else "") + f". {tail}, updated {mon_day(NOW)}."
        if DESC_MIN <= len(d) <= DESC_MAX:
            return d
    return None


def lake_level_answer(key, lk):
    """FAQ answer: elevation, % full, ft below full, 7-day change and date."""
    if not _levels_ok(lk):
        return None
    name, below = LAKE_FULL_NAME[key], lk["below_full_ft"]
    when = data_asof_date(lk) or f"{mon_day(NOW)}, {NOW.year}"
    pool = "conservation pool" if key == "alamo" else "full pool"
    full_txt = f'{lk["full_pool_ft"]:,.1f}'.removesuffix(".0")
    a = (f'As of {when}, {name} is at {f2(lk["elevation_ft"])} ft, {lk["percent_full"]}% full'
         f'{" of conservation pool" if key == "alamo" else ""}, {abs(below):.1f} ft '
         f'{"below" if below >= 0 else "above"} {pool} ({full_txt} ft at full).')
    tl = trend_line(lk)
    if tl:
        a += f" {tl}."
    if key == "alamo" and _num_ok(lk.get("target_pool_ft")):
        d = lk["elevation_ft"] - lk["target_pool_ft"]
        a += f' That is {abs(d):.1f} ft {"above" if d >= 0 else "below"} the {fint(lk["target_pool_ft"])} ft USACE target pool.'
    if key == "canyon" and lk.get("level_note"):
        a += " The lake is low and closed to the public for the SRP dam drawdown."
    return a + f' Source: {SOURCE_NAME.get(lk.get("data_source"), "official gauges")}.'


def lake_full_answer(key, lk):
    if not _levels_ok(lk):
        return None
    when = data_asof_date(lk) or f"{mon_day(NOW)}, {NOW.year}"
    stor = f': {fint(lk["storage_af"])} acre-feet in storage' if _num_ok(lk.get("storage_af")) else ""
    below = lk["below_full_ft"]
    a = (f'{LAKE_FULL_NAME[key]} is {lk["percent_full"]}% full{" of conservation pool" if key == "alamo" else ""} '
         f'as of {when}{stor}, at {f2(lk["elevation_ft"])} ft ({abs(below):.1f} ft '
         f'{"below" if below >= 0 else "above"} full).')
    tl = trend_line(lk)
    return a + (f" {tl}." if tl else "")


def _json_text(t):
    return json.dumps(t, ensure_ascii=False)[1:-1].replace("</", "<\\/")


def patch_guide_seo(doc, today_row):
    """Late pass on each lake guide, after the 7-day trend exists: meta description, 7-day row, bite
    score + word, tidy 'Data as of', live FAQ answers (visible + JSON-LD) and the per-lake dashboard link."""
    score, word = today_row.get("score"), today_row.get("verdict")
    for lk in doc["lakes"]:
        key = lk["key"]
        if key not in GUIDE or lk.get("elevation_ft") is None:
            continue
        p = ROOT / "lake" / "az" / GUIDE[key] / "index.html"
        g = g0 = p.read_text(encoding="utf-8")

        def live(g, k, txt):
            if txt is None:
                return g
            return sub1(rf'(<span class="v" data-live="{k}">)[^<]*(</span>)',
                        lambda m: m.group(1) + _esc(txt) + m.group(2), g, f"guide {key} {k}")
        if _num_ok(score) and word:
            g = live(g, "bite", f"Bite score {int(round(score))} · {word}")
        g = live(g, "trend", trend_line(lk))
        g = live(g, "asof", data_asof_text(lk))
        d = lake_meta_description(key, lk)
        if d:
            g = sub1(r'(<meta name="description" content=")[^"]*(" />)',
                     lambda m: m.group(1) + _esc(d) + m.group(2), g, f"guide {key} meta description")
        for kind, ans in (("level", lake_level_answer(key, lk)), ("full", lake_full_answer(key, lk))):
            if not ans:
                continue
            g = sub1(rf'(<details data-live-faq="{kind}"[^>]*><summary>[^<]*</summary><p>)[^<]*(</p></details>)',
                     lambda m: m.group(1) + _esc(ans) + m.group(2), g, f"guide {key} faq {kind}")
            q = "What is the water level at" if kind == "level" else "How full is"
            g = sub1(rf'("name": "{q} [^"]*",\s*"acceptedAnswer": \{{ "@type": "Answer", "text": ")(?:[^"\\]|\\.)*(" \}} \}})',
                     lambda m: m.group(1) + _json_text(ans) + m.group(2), g, f"guide {key} faq jsonld {kind}")
        g = re.sub(r'(<a class="btn" href=")https://b4u\.fish/[^"]*(">View live )', rf"\g<1>{SITE_URL}/#lake-{key}\g<2>", g, count=1)
        if g != g0:
            p.write_text(g, encoding="utf-8")


def hub_table_html(doc):
    by_key = {lk["key"]: lk for lk in doc["lakes"]}
    rows = []
    for key in LAKES7:
        lk = by_key.get(key)
        if not lk or lk.get("elevation_ft") is None:
            continue
        below, ch = lk.get("below_full_ft"), lk.get("level_change_7d_ft")
        below_t = "—" if not _num_ok(below) else f'{abs(below):.1f} ft' + ("" if below >= 0 else " above")
        ch_t = "—" if not _num_ok(ch) else f"{ch:+.2f} ft".replace("-", MINUS)
        note = " (closed)" if key == "canyon" and lk.get("level_note") else ""
        rows.append(f'<tr><td><a href="{SITE_URL}/lake/az/{GUIDE[key]}/">{_esc(LAKE_FULL_NAME[key])}</a>{note}</td>'
                    f'<td>{lk["percent_full"]}%{"*" if key == "alamo" else ""}</td><td>{f2(lk["elevation_ft"])} ft</td>'
                    f'<td>{below_t}</td><td>{ch_t}</td></tr>')
    return ('<div class="lvl-wrap"><table class="lvl"><caption>Water levels today, '
            f'{_esc(mon_day(NOW))}, {NOW.year}</caption>'
            '<thead><tr><th scope="col">Lake</th><th scope="col">% full</th><th scope="col">Elevation</th>'
            '<th scope="col">Below full</th><th scope="col">7-day change</th></tr></thead><tbody>'
            + "".join(rows) + '</tbody></table>'
            '<p class="note">*Alamo is measured against its 1,160.4 ft conservation pool. Levels come from '
            'CAP, SRP/DWR and the US Army Corps of Engineers.</p></div>')


def patch_hub_table(doc):
    p = ROOT / "lake" / "az" / "index.html"
    g = p.read_text(encoding="utf-8")
    g2, found = set_block(g, "lake-hub-table", hub_table_html(doc))
    if not found:
        raise Abort("patch target not found: lake-hub-table (lake hub)")
    if g2 != g:
        p.write_text(g2, encoding="utf-8")


HERO_HEADLINES = {"peak": ("It\u2019s on", "drop everything"), "good": ("Solid bite", "get out there"),
                  "fair": ("Workable day", "pick your window"), "tough": ("Tough day", "grind it out"),
                  "skip": ("Slow bite", "save the gas")}


def patch_home_hero(h, today_row):
    """Static hero: today's bite score, word and weather (the page script still refreshes them live)."""
    tier, hl = today_row.get("tier"), HERO_HEADLINES.get(today_row.get("tier"))
    if hl is None or not _num_ok(today_row.get("score")):
        log("WARN homepage hero: no tier/score this run; hero keeps its last text")
        return h
    word = today_row.get("verdict") or ""
    h = sub1(r'(<span id="hero-hl1">)[^<]*(</span>)', lambda m: m.group(1) + _esc(hl[0] + " \u2014") + m.group(2), h, "hero hl1")
    h = sub1(r'(<span id="hero-hl2">)[^<]*(</span>)', lambda m: m.group(1) + _esc(hl[1]) + m.group(2), h, "hero hl2")
    h = sub1(r'(<div class="hx-num" id="hero-num"[^>]*>)[^<]*(</div>)',
             lambda m: m.group(1) + str(int(round(today_row["score"]))) + m.group(2), h, "hero score")
    h = sub1(r'(<div class="hx-tier" id="hero-tier">)[^<]*(</div>)', lambda m: m.group(1) + _esc(word) + m.group(2), h, "hero tier")
    h = sub1(r'(<span class="am-verdict-pill" id="am-verdict-pill" data-tier=")[^"]*(">)[^<]*(</span>)',
             lambda m: m.group(1) + tier + m.group(2) + _esc(word.upper()) + m.group(3), h, "hero pill")
    for hid, val in (("hero-hi", today_row.get("high_f")), ("hero-lo", today_row.get("low_f"))):
        if _num_ok(val):
            h = sub1(rf'(<b id="{hid}">)[^<]*(</b>)', lambda m, v=val: m.group(1) + f"{int(round(v))}\u00b0" + m.group(2), h, hid)
    wd, wm = today_row.get("wind_dir"), today_row.get("wind_mph")
    if wd and _num_ok(wm):
        h = sub1(r'(<b id="hero-wind">)[^<]*(</b>)', lambda m: m.group(1) + f"{wd} {int(round(wm))}" + m.group(2), h, "hero wind")
    if _num_ok(today_row.get("cloud_pct_avg")):
        h = sub1(r'(<b id="hero-sky">)[^<]*(</b>)',
                 lambda m: m.group(1) + f'{int(round(today_row["cloud_pct_avg"]))}%' + m.group(2), h, "hero sky")
    return h


# Shared navigation on the lake guides (lake/az/<slug>/index.html): breadcrumb, "Other Arizona
# lakes" links and footer links. Rendered from this one table on every refresh, so the seven guides
# cannot drift apart and a new lake only has to be added here. (slug, full name, short link label)
GUIDE_NAV = [
    ("lake-pleasant", "Lake Pleasant", "Lake Pleasant"),
    ("roosevelt", "Roosevelt Lake", "Roosevelt"),
    ("apache", "Apache Lake", "Apache"),
    ("canyon", "Canyon Lake", "Canyon"),
    ("saguaro", "Saguaro Lake", "Saguaro"),
    ("bartlett", "Bartlett Lake", "Bartlett"),
    ("alamo", "Alamo Lake", "Alamo"),
]
SITE_URL = "https://b4u.fish"
assert [s for s, _, _ in GUIDE_NAV] == [GUIDE[k] for k in LAKES7]


def guide_crumb_html(name):
    return (f'<a href="{SITE_URL}/">b4u.fish</a> › <a href="{SITE_URL}/lake/az/">Arizona Lakes</a> › '
            f'<span aria-current="page">{_esc(name)}</span>')


def guide_siblings_html(slug):
    links = [f'    <a href="{SITE_URL}/lake/az/{s}/">{_esc(label)}</a>\n' for s, _, label in GUIDE_NAV if s != slug]
    links.append(f'    <a href="{SITE_URL}/lake/az/">All Arizona lakes</a>\n')
    return "\n" + "".join(links) + "  "


def guide_footer_nav_html():
    return (f'<p class="foot-nav"><a href="{SITE_URL}/">Live dashboard</a> '
            f'<a href="{SITE_URL}/lake/az/">All Arizona lakes</a> '
            f'<a href="{SITE_URL}/add-to-home/">Add to Home Screen</a> '
            f'<a href="{SITE_URL}/privacy/">Privacy</a></p>')


def _sync_map_size(g, slug):
    """Keep the map <img> width/height equal to map.svg's viewBox (reserves the space before the
    image loads; the generator can change the SVG's height)."""
    svg = ROOT / "lake" / "az" / slug / "map.svg"
    if not svg.is_file():
        return g
    m = re.search(r'viewBox="0 0 ([\d.]+) ([\d.]+)"', svg.read_text(encoding="utf-8")[:400])
    if not m:
        return g
    w, hgt = int(round(float(m.group(1)))), int(round(float(m.group(2))))
    return re.sub(r'(<img src="map\.svg" alt="[^"]*")(?: width="\d+" height="\d+")?',
                  rf'\g<1> width="{w}" height="{hgt}"', g, count=1)


def ensure_guide_chrome():
    """Re-render the shared breadcrumb / sibling links / footer links on every lake guide and sync
    the map image size. Best effort: a missing marker only logs a warning, it never aborts."""
    for slug, name, _label in GUIDE_NAV:
        p = ROOT / "lake" / "az" / slug / "index.html"
        try:
            g = p.read_text(encoding="utf-8")
            g2 = g
            for block, body in (("lake-crumb", guide_crumb_html(name)),
                                ("lake-siblings", guide_siblings_html(slug)),
                                ("lake-footer-nav", guide_footer_nav_html())):
                g2, found = set_block(g2, block, body)
                if not found:
                    log(f"WARN {slug} guide: <!--{block}--> marker not found; shared nav not refreshed")
            g2 = _sync_map_size(g2, slug)
            if g2 != g:
                p.write_text(g2, encoding="utf-8")
        except Exception as e:  # noqa: BLE001
            log(f"WARN {slug} guide: shared nav not refreshed: {e}")


PAGEVIEWS_BEACON = (
    "<!--b4u-pageviews-->"
    '<script src="/pv.js" defer></script>'
    "<!--/b4u-pageviews-->"
)


def ensure_pageviews_beacon_in(html):
    """Keep the cookieless pageview beacon on a page. Does not touch the standguard beacon."""
    if "<!--b4u-pageviews-->" in html:
        return re.sub(
            r"<!--b4u-pageviews-->.*?<!--/b4u-pageviews-->",
            PAGEVIEWS_BEACON,
            html,
            count=1,
            flags=re.S,
        )
    if "</body>" in html:
        return html.replace("</body>", PAGEVIEWS_BEACON + "\n</body>", 1)
    return html


def ensure_all_pageviews_beacons():
    pages = [ROOT / "index.html", ROOT / "lake" / "az" / "index.html"]
    pages += sorted((ROOT / "lake" / "az").glob("*/index.html"))
    for path in pages:
        if not path.is_file():
            continue
        g = path.read_text(encoding="utf-8")
        g2 = ensure_pageviews_beacon_in(g)
        if g2 != g:
            path.write_text(g2, encoding="utf-8")
            log(f"pageviews beacon: updated {path.relative_to(ROOT)}")


# Footer sponsor pill (sponsor.js + sponsors.json): an empty slot as the last thing inside each page's
# last <footer>. Footer only; the script fills it in the browser.
SPONSOR_SLOT = (
    "<!--b4u-sponsor-->"
    '<div class="b4u-sponsor-slot" data-b4u-sponsor></div><script src="/sponsor.js" defer></script>'
    "<!--/b4u-sponsor-->"
)


def ensure_sponsor_footer_in(html):
    """Keep one sponsor slot at the end of the page's last footer. No footer: page left alone."""
    html = re.sub(r"<!--b4u-sponsor-->.*?<!--/b4u-sponsor-->\n?", "", html, flags=re.S)
    end = html.rfind("</footer>")
    if end < 0:
        return html
    return html[:end] + SPONSOR_SLOT + "\n" + html[end:]


def ensure_all_sponsor_footers():
    pages = [ROOT / "index.html", ROOT / "lake" / "az" / "index.html"]
    pages += sorted((ROOT / "lake" / "az").glob("*/index.html"))
    pages += [ROOT / "add-to-home" / "index.html", ROOT / "widgets" / "index.html",
              ROOT / "privacy" / "index.html", ROOT / "satellite" / "index.html",
              ROOT / "404.html"]
    for path in pages:
        if not path.is_file():
            continue
        g = path.read_text(encoding="utf-8")
        g2 = ensure_sponsor_footer_in(g)
        if g2 != g:
            path.write_text(g2, encoding="utf-8")
            log(f"sponsor footer: updated {path.relative_to(ROOT)}")


SITEMAP_URLS = [
    ("https://b4u.fish/", "1.0"),
    ("https://b4u.fish/lake/az/", "0.8"),
    ("https://b4u.fish/lake/az/lake-pleasant/", "0.8"),
    ("https://b4u.fish/lake/az/roosevelt/", "0.8"),
    ("https://b4u.fish/lake/az/apache/", "0.8"),
    ("https://b4u.fish/lake/az/canyon/", "0.8"),
    ("https://b4u.fish/lake/az/saguaro/", "0.8"),
    ("https://b4u.fish/lake/az/bartlett/", "0.8"),
    ("https://b4u.fish/lake/az/alamo/", "0.8"),
    ("https://b4u.fish/add-to-home/", "0.5"),
    ("https://b4u.fish/widgets/", "0.5"),
    ("https://b4u.fish/privacy/", "0.3"),
]


def write_sitemap():
    lastmod = NOW.isoformat(timespec="seconds")
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ]
    for loc, pri in SITEMAP_URLS:
        parts.append(
            f"<url><loc>{loc}</loc><lastmod>{lastmod}</lastmod>"
            f"<changefreq>daily</changefreq><priority>{pri}</priority></url>"
        )
    parts.append("</urlset>")
    (ROOT / "sitemap.xml").write_text("\n".join(parts) + "\n", encoding="utf-8")


def _stamp_date_modified(html, iso):
    if not re.search(r'"dateModified"\s*:\s*"', html):
        return html
    return re.sub(r'"dateModified"\s*:\s*"[^"]*"', f'"dateModified":"{iso}"', html)


def update_seo_freshness():
    """Refresh sitemap lastmod and JSON-LD dateModified. Does not change visible markup or beacons."""
    iso = NOW.isoformat(timespec="seconds")
    write_sitemap()
    pages = [ROOT / "index.html", ROOT / "lake" / "az" / "index.html"]
    pages += sorted((ROOT / "lake" / "az").glob("*/index.html"))
    for path in pages:
        if not path.is_file():
            continue
        g = path.read_text(encoding="utf-8")
        g2 = _stamp_date_modified(g, iso)
        if g2 != g:
            path.write_text(g2, encoding="utf-8")



GSC_VERIFICATION_FILE = "googled43ffc228b61c489.html"
GSC_VERIFICATION_BODY = "google-site-verification: googled43ffc228b61c489.html"
GSC_VERIFICATION_META = '<meta name="google-site-verification" content="7B8jMB2j6RdzXT-umzRv661rqqlalCKa4fd1nXQDavI" />'


def ensure_gsc_meta(html):
    """Keep the Search Console meta tag in the homepage head. No visual change."""
    if re.search(r'<meta\s+[^>]*name=["\']google-site-verification["\']', html, re.I):
        return html
    needle = '<meta charset="UTF-8" />\n'
    if needle in html:
        return html.replace(needle, needle + GSC_VERIFICATION_META + '\n', 1)
    if '<head>' in html:
        return html.replace('<head>', '<head>\n' + GSC_VERIFICATION_META, 1)
    return html


def ensure_search_console_verification():
    """Restore the Search Console HTML file and homepage meta tag if a refresh dropped them."""
    path = ROOT / GSC_VERIFICATION_FILE
    desired = GSC_VERIFICATION_BODY.encode("utf-8")
    if not path.is_file() or path.read_bytes() != desired:
        path.write_bytes(desired)
        log(f"search console: restored {GSC_VERIFICATION_FILE}")
    idx = ROOT / "index.html"
    if not idx.is_file():
        return
    html = idx.read_text(encoding="utf-8")
    html2 = ensure_gsc_meta(html)
    if html2 != html:
        idx.write_text(html2, encoding="utf-8")
        log("search console: restored homepage verification meta tag")



# Fishing & boat toolkit on the homepage (B4UFish, LimitLock, Live BMS). Re-asserted every
# refresh so a future run cannot wipe the section. Descriptions must stay free of app-only
# terms (see PUBLIC_FORBIDDEN). All three apps link to their live App Store listings.
APPS_TOOLKIT_HTML = """\
<style>
  .apps-toolkit{margin-top:28px}
  .apps-toolkit-lead{color:var(--muted);font-size:.9rem;margin:0 0 14px;max-width:42rem;line-height:1.5;text-transform:none;letter-spacing:0;font-weight:400}
  .atk-grid{display:grid;gap:12px}
  @media(min-width:720px){.atk-grid{grid-template-columns:repeat(3,1fr);gap:16px}}
  .atk-card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:16px 16px 18px;display:flex;flex-direction:column;gap:8px}
  .atk-head{display:flex;align-items:center;gap:12px}
  .atk-icon{width:52px;height:52px;border-radius:12px;flex-shrink:0;box-shadow:0 4px 12px rgba(0,0,0,.35)}
  .atk-name{margin:0;font-size:1.05rem;font-weight:700;color:var(--text)}
  .atk-desc{margin:0;color:var(--muted);font-size:.88rem;line-height:1.45;flex:1}
  .atk-cta{display:inline-flex;align-items:center;gap:10px;align-self:flex-start;margin-top:6px;background:#000;color:#fff;border:1px solid rgba(255,255,255,.22);padding:8px 14px;border-radius:10px;text-decoration:none;font-weight:700;transition:transform .12s ease,border-color .12s ease}
  .atk-cta:hover,.atk-cta:focus{transform:translateY(-1px);border-color:rgba(255,255,255,.5);color:#fff;text-decoration:none}
  .atk-cta svg{width:18px;height:21px;fill:#fff}
  .atk-cta .small{font-size:.69rem;opacity:.85;line-height:1;letter-spacing:.3px}
  .atk-cta .big{font-size:.95rem;font-weight:800;line-height:1.1;margin-top:1px}
</style>
<section class="apps-toolkit" id="apps" aria-labelledby="apps-toolkit-title">
  <h2 id="apps-toolkit-title">Fishing &amp; boat toolkit</h2>
  <p class="apps-toolkit-lead">Apps for the lake, the livewell, and the batteries that get you there.</p>
  <div class="atk-grid">
    <article class="atk-card">
      <div class="atk-head">
        <img class="atk-icon" src="icon-b4u-192.png" alt="" width="52" height="52" loading="lazy" decoding="async">
        <h3 class="atk-name">B4UFish</h3>
      </div>
      <p class="atk-desc">Phoenix-area lake levels, weather, and bite conditions.</p>
      <a class="atk-cta" href="https://apps.apple.com/us/app/b4ufish/id6842168114" target="_blank" rel="noopener noreferrer" aria-label="Download B4UFish on the App Store">
        <svg viewBox="0 0 24 28" aria-hidden="true"><path d="M17.5 14.7c0-2.8 2.3-4.2 2.4-4.3-1.3-1.9-3.4-2.2-4.1-2.2-1.7-.2-3.4 1-4.3 1-.9 0-2.3-1-3.8-.9-1.9 0-3.8 1.1-4.8 2.9-2 3.5-.5 8.7 1.5 11.6 1 1.4 2.2 3 3.7 2.9 1.5-.1 2-.9 3.8-.9 1.8 0 2.3.9 3.8.9 1.6 0 2.6-1.4 3.6-2.9 1.1-1.6 1.6-3.3 1.6-3.4-.1 0-3.1-1.1-3.4-4.7zM14.8 5.8c.8-1 1.3-2.4 1.2-3.8-1.2.1-2.6.8-3.5 1.8-.7.9-1.4 2.3-1.2 3.7 1.3.1 2.7-.7 3.5-1.7z"/></svg>
        <div>
          <div class="small">Download on the</div>
          <div class="big">App Store</div>
        </div>
      </a>
    </article>
    <article class="atk-card">
      <div class="atk-head">
        <img class="atk-icon" src="icon-limitlock-104.png" alt="" width="52" height="52" loading="lazy" decoding="async">
        <h3 class="atk-name">LimitLock</h3>
      </div>
      <p class="atk-desc">Bass tournament culling &mdash; log catches and see which fish to cull.</p>
      <a class="atk-cta" href="https://apps.apple.com/us/app/limitlock-fish-culling/id6761737681" target="_blank" rel="noopener noreferrer" aria-label="Download LimitLock on the App Store">
        <svg viewBox="0 0 24 28" aria-hidden="true"><path d="M17.5 14.7c0-2.8 2.3-4.2 2.4-4.3-1.3-1.9-3.4-2.2-4.1-2.2-1.7-.2-3.4 1-4.3 1-.9 0-2.3-1-3.8-.9-1.9 0-3.8 1.1-4.8 2.9-2 3.5-.5 8.7 1.5 11.6 1 1.4 2.2 3 3.7 2.9 1.5-.1 2-.9 3.8-.9 1.8 0 2.3.9 3.8.9 1.6 0 2.6-1.4 3.6-2.9 1.1-1.6 1.6-3.3 1.6-3.4-.1 0-3.1-1.1-3.4-4.7zM14.8 5.8c.8-1 1.3-2.4 1.2-3.8-1.2.1-2.6.8-3.5 1.8-.7.9-1.4 2.3-1.2 3.7 1.3.1 2.7-.7 3.5-1.7z"/></svg>
        <div>
          <div class="small">Download on the</div>
          <div class="big">App Store</div>
        </div>
      </a>
    </article>
    <article class="atk-card">
      <div class="atk-head">
        <img class="atk-icon" src="https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/05/3e/e3/053ee3e5-9158-864c-ccd4-f507d5cd87de/AppIcon-0-0-1x_U007epad-0-1-85-220.png/192x192bb.png" alt="" width="52" height="52" loading="lazy" decoding="async">
        <h3 class="atk-name">Live BMS</h3>
      </div>
      <p class="atk-desc">Monitor boat and lithium batteries on iPhone and Apple Watch.</p>
      <a class="atk-cta" href="https://apps.apple.com/us/app/live-bms-battery-monitor/id6790271833" target="_blank" rel="noopener noreferrer" aria-label="Download Live BMS on the App Store">
        <svg viewBox="0 0 24 28" aria-hidden="true"><path d="M17.5 14.7c0-2.8 2.3-4.2 2.4-4.3-1.3-1.9-3.4-2.2-4.1-2.2-1.7-.2-3.4 1-4.3 1-.9 0-2.3-1-3.8-.9-1.9 0-3.8 1.1-4.8 2.9-2 3.5-.5 8.7 1.5 11.6 1 1.4 2.2 3 3.7 2.9 1.5-.1 2-.9 3.8-.9 1.8 0 2.3.9 3.8.9 1.6 0 2.6-1.4 3.6-2.9 1.1-1.6 1.6-3.3 1.6-3.4-.1 0-3.1-1.1-3.4-4.7zM14.8 5.8c.8-1 1.3-2.4 1.2-3.8-1.2.1-2.6.8-3.5 1.8-.7.9-1.4 2.3-1.2 3.7 1.3.1 2.7-.7 3.5-1.7z"/></svg>
        <div>
          <div class="small">Download on the</div>
          <div class="big">App Store</div>
        </div>
      </a>
    </article>
  </div>
</section>"""


def ensure_apps_toolkit(h):
    """Keep <!--apps-toolkit-->...<!--/apps-toolkit--> on the homepage."""
    h2, found = set_block(h, "apps-toolkit", APPS_TOOLKIT_HTML)
    if found:
        return h2
    pat = r"<!-- LIMITLOCK CROSS-PROMO BANNER -->\s*<section class=\"ll-banner\">.*?</section>"
    if re.search(pat, h, re.S):
        h = re.sub(pat, "<!--apps-toolkit-->" + APPS_TOOLKIT_HTML + "<!--/apps-toolkit-->", h, count=1, flags=re.S)
        log("apps toolkit: replaced LimitLock banner")
        return h
    needle = "<!-- BUY AZ FISHING LICENSE -->"
    if needle in h:
        h = h.replace(needle, "<!--apps-toolkit-->" + APPS_TOOLKIT_HTML + "<!--/apps-toolkit-->\n\n  " + needle, 1)
        log("apps toolkit: inserted before license CTA")
        return h
    raise Abort("patch target not found: apps-toolkit")


# Privacy policy link in the homepage #lake-links footer. The page itself (privacy/index.html)
# is static and never touched by this script.
PRIVACY_FOOTER_HTML = ('  <span style="margin:0 4px">·</span>\n'
                       '  <a href="/privacy/" style="color:var(--muted);text-decoration:none;white-space:nowrap">Privacy</a>\n')


def ensure_privacy_footer(h):
    """Keep the Privacy link inside <footer id="lake-links">."""
    m = re.search(r'<footer id="lake-links"[^>]*>.*?</footer>', h, re.S)
    if not m:
        raise Abort("patch target not found: lake-links footer")
    if 'href="/privacy/"' in m.group(0):
        return h
    end = m.end() - len("</footer>")
    log("privacy footer: restored homepage Privacy link")
    return h[:end] + PRIVACY_FOOTER_HTML + h[end:]


def integrity(h):
    checks = [
        (h.count("<!DOCTYPE") == 1, "one DOCTYPE"), (h.count("</html>") == 1, "one </html>"),
        (100_000 <= len(h.encode()) <= 260_000, "size"), ('id="bs-data"' in h, "bs-data"),
        ("function decorateOutlookTiles" in h, "decorateOutlookTiles"),
        (h.count("<!--app-teaser-->") == 1, "app teaser"),
        (h.count("<!--apps-toolkit-->") == 1 and h.count("<!--/apps-toolkit-->") == 1, "apps-toolkit"),
        ("B4UFish" in h and "LimitLock" in h and "Live BMS" in h, "toolkit apps"),
        ("https://apps.apple.com/us/app/limitlock-fish-culling/id6761737681" in h, "LimitLock store URL"),
        ("https://apps.apple.com/us/app/live-bms-battery-monitor/id6790271833" in h, "Live BMS store URL"),
        (B4UFISH_APP_STORE_URL in h, "B4UFish App Store link"),
        (h.count("hourlyGraphV11") == 1, "hourlyGraphV11"), ('id="tournaments-data"' in h and 'class="lk-tourney"' in h or "lk-tourney" in h, "tournaments"),
        (h.count('id="lake-links"') == 1, "lake-links"),
        (bool(re.search(r'<a href="/privacy/"[^>]*>Privacy</a>', h)), "privacy link"),
        ("<!--b4u-pageviews-->" in h and "/pv.js" in h, "pageviews beacon"), (h.count('id="lake-nav"') == 1, "lake-nav"),
        (not re.search(r"\{\{[^}]*\}\}", h), "placeholders"),
    ]
    vis = re.sub(r"<script[\s\S]*?</script>", "", h)
    checks.append((not re.search(r"\b(NaN|undefined|None)\b", re.sub(r"<style[\s\S]*?</style>", "", vis)), "NaN/undefined/None"))
    for k in LAKES7:
        a, b = card_span(h, k)
        c = h[a:b]
        checks.append((len(re.findall(r'<span class="lk-asof [a-z]+" data-asof-source="[a-z]+">[^<]+</span>', c)) == 1, f"{k} asof"))
        checks.append((bool(re.search(r'data-wx-local>[^<]+<', c)), f"{k} wx"))
    for slug in GUIDE.values():
        checks.append((f'/lake/az/{slug}/' in h, f"footer link {slug}"))
    checks += [(False, f"app-only content on homepage: {x}") for x in public_forbidden_hits(h)]
    bad = [n for ok, n in checks if not ok]
    if bad:
        raise Abort("integrity failed: " + ", ".join(bad))


def public_pages_clean():
    """Lake hub + guides (already written this run) must carry no app-only content."""
    bad = []
    for p in [ROOT / "lake" / "az" / "index.html"] + [ROOT / "lake" / "az" / s / "index.html" for s in GUIDE.values()]:
        bad += [f"{p.relative_to(ROOT)}: {x}" for x in public_forbidden_hits(p.read_text(encoding="utf-8"))]
    if bad:
        raise Abort("app-only content on public pages: " + ", ".join(bad))


# ---------------------------------------------------------------- main
def write_bite_statewide(doc, bs):
    """Paid web tier: per-lake bite scores + hour-by-hour best times -> lake/az/bite-statewide.json
    (scripts/bite_statewide.py). score_day() here, fed with each lake's own weather.json block and sun/moon
    times computed for that lake's own lat/lon (scripts/sunmoon.py; this run's USNO Phoenix rows are only
    a cross-check). 15 lakes: the 7 in lakes.json plus bite_statewide.STATEWIDE_LAKES (weather.json has
    all 15; lakes.json is not changed). Best effort: never aborts the refresh; on any failure the previous
    file is kept. Lives under lake/az/ because the daily-refresh workflow already commits that path."""
    try:
        import bite_statewide  # noqa: E402  (stdlib only, no network)
        if WEATHER_DOC is None:
            raise RuntimeError("weather.json unavailable this run")
        sdoc = bite_statewide.build(WEATHER_DOC, bite_statewide.astro_from_by_day(bs["by_day"]), NOW, score_day,
                                    bite_statewide.all_lakes(doc),
                                    (doc.get("fishing_today") or {}).get("score"))
        bite_statewide.validate(sdoc)
        (ROOT / bite_statewide.OUT_REL).write_text(bite_statewide.dumps(sdoc), encoding="utf-8")
        log("bite-statewide.json updated: " + ", ".join(f"{r['key']} {r['score']}" for r in sdoc["ranking_today"]))
        for lk in sdoc["lakes"]:
            if lk["unavailable"]:
                log(f"WARN bite-statewide {lk['key']}: {lk['unavailable']}")
        ac = sdoc.get("astro_check") or {}
        if ac.get("max_diff_min", 0) > 3 or ac.get("missing"):
            log(f"WARN bite-statewide sun/moon vs USNO: {ac}")
    except Exception as e:  # noqa: BLE001
        log(f"WARN bite-statewide.json not written: {e}")


def main():
    idx = ROOT / "index.html"
    orig = idx.read_text(encoding="utf-8")
    h = orig
    h = ensure_pageviews_beacon_in(h)
    h = ensure_gsc_meta(h)
    failed = []
    vals = {}
    asof_iso = {}
    badges = {}

    try:
        cap = get_cap(); vals["pleasant"] = cap
        age = (NOW - cap["asof"]).total_seconds() / 60
        t = hm12(cap["asof"])
        txt, cls = ((f"live {t}", "fresh") if age < 30 else (f"updated {t}", "ok") if age < 120 else
                    (f"{int(age // 60)}h old · {t}", "warn") if age < 1440 else (f"{int(age // 1440)}d old · {t}", "bad"))
        badges["pleasant"] = (txt, cls); asof_iso["pleasant"] = cap["asof"].isoformat(timespec="seconds")
    except Exception as e:  # noqa: BLE001
        cap = None; failed.append("pleasant"); log(f"WARN CAP failed: {e}")
    try:
        srp = get_srp()
        days = (TODAY - srp["date"]).days
        ago = "today" if days == 0 else f"{days}d old"
        for k in ("roosevelt", "apache", "canyon", "saguaro", "bartlett"):
            vals[k] = dict(srp["lakes"][k])
            badges[k] = (f"data {srp['date'].month}/{srp['date'].day} · {ago}", age_class(days))
            asof_iso[k] = srp["date"].isoformat()
        horseshoe_rel = flow(srp, "Horseshoe")
        vals["roosevelt"].update(cfs_in=(lambda a, b: None if a is None or b is None else a + b)(flow(srp, "Salt River at Roosevelt"), flow(srp, "Tonto Creek")), cfs_out="SRP")
        vals["apache"].update(cfs_in="SRP", cfs_out="SRP")
        vals["canyon"].update(cfs_in="SRP", cfs_out="SRP")
        vals["saguaro"].update(cfs_in="SRP", cfs_out=flow(srp, "Saguaro Lake"))
        vals["bartlett"].update(cfs_in=horseshoe_rel if horseshoe_rel is not None else "NA", cfs_out=flow(srp, "Bartlett Lake"))
        for k in ("roosevelt", "bartlett"):
            if vals[k]["cfs_in"] is None:
                vals[k]["cfs_in"] = "NA"
        if vals["saguaro"]["cfs_out"] is None:
            vals["saguaro"]["cfs_out"] = "NA"
        if vals["bartlett"]["cfs_out"] is None:
            vals["bartlett"]["cfs_out"] = "NA"
    except Exception as e:  # noqa: BLE001
        srp = None; failed += ["roosevelt", "apache", "canyon", "saguaro", "bartlett"]; log(f"WARN SRP failed: {e}")
    # 7-day level change (lakes.json level_change_7d_ft / level_trend_7d, app-only): history points per
    # lake from the same sources. Best-effort: a failure here only leaves the two fields null.
    level_sources = {}
    if srp:
        try:
            import level_trend  # noqa: E402  (stdlib only)
            _day7 = srp["date"] - timedelta(days=level_trend.DAYS)
            level_sources.update(level_trend.srp_points(get_srp_history(_day7), _day7))
        except Exception as e:  # noqa: BLE001
            log(f"WARN level history SRP unavailable (snapshots used instead): {e}")
    try:
        al = get_usace(); level_sources["alamo"] = al.pop("hist", None)
        vals["alamo"] = dict(al, cfs_in="NA", cfs_out="NA")
        days = (TODAY - al["asof"].date()).days
        badges["alamo"] = ("USACE · today" if days == 0 else f"USACE · {al['asof'].month}/{al['asof'].day} · {days}d old", age_class(days))
        asof_iso["alamo"] = al["asof"].isoformat(timespec="seconds")
    except Exception as e:  # noqa: BLE001
        failed.append("alamo"); log(f"WARN USACE failed: {e}")
    if len(failed) == 7:
        raise Abort("every lake source failed")

    grids = json.loads((ROOT / "lake/az/_maps/nws_grids.json").read_text())
    wx = {}
    for k in LAKES7:
        g = grids[k]
        try:
            wx[k] = nws_local(g["office"], g["gx"], g["gy"])
        except Exception as e:  # noqa: BLE001
            wx[k] = None; log(f"WARN NWS local {k}: {e} (card keeps last value)")

    # Wind + wind-blown bank (additive; scripts/wind.py never raises, so wind can never fail the
    # refresh: a lake with no data gets null values, or its last good object if < 6 h old).
    winds, windmod = {}, None
    try:
        import wind as windmod  # noqa: E402  (stdlib only, ~1 NWS request per lake)
        try:
            _prev = json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))
            prev_wind = {lk.get("key"): lk.get("wind") for lk in _prev.get("lakes", [])}
        except (OSError, ValueError):
            prev_wind = {}
        pts = {}
        for k in LAKES7:
            m = re.search(rf'<details[^>]*\bdata-lake="{k}"[^>]*>', h)
            pts[k] = ((emitter.num(emitter.attr(m.group(0), "data-lat")), emitter.num(emitter.attr(m.group(0), "data-lon")))
                      if m else (None, None))
        winds = windmod.compute_all(pts, prev_wind, log=log)
    except Exception as e:  # noqa: BLE001
        log(f"WARN wind skipped: {e}")

    old_bs = emitter.script_json(h, "bs-data")
    bs = build_bs(old_bs)  # required: raises -> abort
    today_row = bs["by_day"][0]

    # header
    date_long  = f'{NOW.strftime("%A, %B ")}{NOW.day}, {NOW.year}'
    date_short = f'{NOW.strftime("%a %b ")}{NOW.day}'
    h = sub1(r'(<span class="date-long">)[^<]*(</span>)',  rf'\g<1>{date_long}\g<2>',  h, "date badge (long)")
    h = sub1(r'(<span class="date-short">)[^<]*(</span>)', rf'\g<1>{date_short}\g<2>', h, "date badge (short)")
    upd = f'{date_long} at {hm12(NOW)} MST'
    upd_short = f'{hm12(NOW)} MST'
    h = sub1(r'(<span class="updated-long">Last updated <b>)[^<]*(</b></span>)', rf'\g<1>{upd}\g<2>', h, "last updated (long)")
    h = sub1(r'(<span class="updated-short">Updated <b>)[^<]*(</b></span>)', rf'\g<1>{upd_short}\g<2>', h, "last updated (short)")
    # Page gets the minimal block only; the full `bs` feeds lakes.json (emitter.emit below).
    h = sub1(r'(<script id="bs-data" type="application/json">).*?(</script>)',
             lambda m: m.group(1) + json.dumps(public_bs(bs), ensure_ascii=False) + m.group(2), h, "bs-data")
    # tournaments: from tournaments.json (prunes past events, fills badges + guide lines)
    h = apply_tournaments(h)

    h = ensure_alamo_cons_css(h)
    for k in LAKES7:
        h = patch_card(h, k, vals.get(k), *(badges.get(k, (None, None))), wx.get(k))
        h = apply_card_note(h, k, vals[k]["pct"] if k in vals else None)
        # Wind (speed/direction/wind-blown bank) is app-only: lakes.json `wind`, never the card.
    if srp:
        h = patch_summary(h, srp, orig)  # system storage + fill only (flows are app-only)
    h = ensure_app_teasers(h)
    h = ensure_apps_toolkit(h)
    h = ensure_privacy_footer(h)
    h = patch_home_hero(h, today_row)  # static hero: today's real bite score, word and weather

    integrity(h)

    # guide pages: the word here is the early fallback; patch_guide_seo() (after the 7-day trend is
    # known) writes "Bite score N · Word" plus the meta description, FAQ answers and 7-day line.
    bite = today_row["verdict"]
    dstr = f'{NOW.strftime("%b")} {NOW.day}, {NOW.year}'
    guides_changed = []
    for k in LAKES7:
        v = vals.get(k)
        if v is None:
            continue
        if k == "alamo":
            gvals = {
                "elev": f'{f2(v["elev"])} ft ({alamo_full_txt(v["below"], 1)})',
                "pct": f'{v["pct"]}% of conservation pool',
                "cons": alamo_cons_txt(v["below_target"]),
                "stor": f'{fint(v["stor"])} AF', "bite": bite,
                "asof": f'{badges[k][0]} · {dstr}', "wx": wx.get(k),
            }
        else:
            gvals = {
                "elev": f'{f2(v["elev"])} ft ({below_txt(v["below"], 2)} ft vs full)',
                "pct": f'{v["pct"]}%', "stor": f'{fint(v["stor"])} AF', "bite": bite,
                "asof": f'{badges[k][0]} · {dstr}', "wx": wx.get(k),
            }
        patch_guide(k, gvals)
        if k == "alamo":
            relabel_alamo_guide()
        guides_changed.append(k)

    for k in LAKES7:
        apply_guide_note(k, vals[k]["pct"] if k in vals else None)
    public_pages_clean()

    # maps (optional, never blocks)
    try:
        import shapely  # noqa: F401
        levels = {}
        for k in LAKES7:
            v = vals.get(k)
            if v is None:
                continue
            # Fill width is clamped 0–100 so it cannot overflow (Alamo pct can exceed 100 only
            # in the flood pool). `below` is ft below full; for Alamo that is vs 1,160.4 ft.
            levels[k] = {"pct": max(0, min(100, int(v["pct"]))), "elev": f2(v["elev"]), "below": f'{v["below"]:.2f}', "stor_af": int(round(v["stor"]))}
            if k == "pleasant":
                levels[k]["acres"] = v["acres"]
        tmp = Path(tempfile.mkdtemp())
        (tmp / "levels.json").write_text(json.dumps(levels))
        geo = ROOT / "lake/az/_maps/geo"
        # generator needs every lake; restrict geometry dir to lakes we have values for
        g2 = tmp / "geo"; g2.mkdir(); (tmp / "maps").mkdir()
        for k in levels:
            shutil.copy(geo / f"{k}.json", g2 / f"{k}.json")
        r = subprocess.run([sys.executable, str(ROOT / "lake/az/_maps/gen_lake_maps.py"), str(g2), str(tmp / "levels.json"), str(tmp / "maps")],
                           capture_output=True, text=True, timeout=600)
        if r.returncode != 0:
            log(f"WARN map generator failed; maps unchanged: {r.stderr[-400:]}")
        else:
            for k in levels:
                src = tmp / "maps" / f"{k}.svg"
                if src.exists():
                    svg = src.read_text(encoding="utf-8")
                    if k == "alamo":
                        # gen_lake_maps.py still has Alamo's full_elev as "1,125" (the target);
                        # relabel to the real full pool, top of conservation (text only).
                        svg = svg.replace(" FT BELOW FULL (1,125 FT)", " FT BELOW FULL (1,160.4 FT)")
                        svg = svg.replace("FULL POOL 1,125 FT", "FULL POOL 1,160.4 FT")
                        # generator assumes below-full; only rewrite when Alamo is truly above
                        # 1,160.4 ft (conservation below < 0, i.e. in the flood pool).
                        if vals[k]["below"] < 0:
                            svg = re.sub(r"\u2212-([\d.,]+) FT BELOW FULL \(([\d.,]+) FT\)",
                                         r"+\1 FT ABOVE FULL / CONSERVATION POOL (\2 FT)", svg)
                    if "\u2212-" in svg:
                        log(f"WARN map {k}: unexpected negative label; map unchanged")
                        continue
                    (ROOT / "lake/az" / GUIDE[k] / "map.svg").write_text(svg, encoding="utf-8")
    except ImportError:
        log("WARN shapely not installed; maps unchanged")
    # Shared breadcrumb / sibling links / footer links + map image size (after the maps are written).
    ensure_guide_chrome()

    # lakes.json (stable contract; only additive fields). The page no longer carries the app-only
    # data, so the emitter gets it from this run: the full bite-score block and the card flows
    # (a failed source keeps its last good flows from the previous lakes.json, as the card used to).
    try:
        prev_doc = json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prev_doc = {}
    prev_flows = {lk.get("key"): lk.get("flows") or {} for lk in prev_doc.get("lakes", []) if isinstance(lk, dict)}
    flow_vals = {}
    for k in LAKES7:
        if k in vals:
            flow_vals[k] = {"in": vals[k].get("cfs_in"), "out": vals[k].get("cfs_out")}
        elif k in prev_flows:
            flow_vals[k] = {"in": prev_flows[k].get("inflow_cfs"), "out": prev_flows[k].get("outflow_cfs")}
    doc = emitter.emit(h, asof_iso, bs=bs, flows=flow_vals)
    for lk in doc["lakes"]:
        k = lk["key"]
        a, b = card_span(h, k)
        c = h[a:b]
        pm = re.search(r'<span class="pill [a-z]+">([^<]*)</span>', c)
        sm = re.search(r'<span class="k">Storage</span><span class="v">([^<]*) AF</span>', c)
        lk["full_pool_ft"] = FULL_POOL[k]
        lk["storage_af"] = int(sm.group(1).replace(",", "")) if sm else None
        lk["status"] = pm.group(1) if pm else None
        lk["source_ok"] = k not in failed
        _n = active_level_note(k, vals[k]["pct"] if k in vals else lk.get("percent_full"))
        lk["level_note"] = _n["text"] if _n else None
        if k == "alamo" and "alamo" in vals:
            a = vals["alamo"]
            lk["percent_full"] = a["pct"]  # storage ÷ 321,716 AF (conservation), not clamped
            lk["percent_of_target_raw"] = a["pct_raw"]  # storage ÷ 138,979 AF, unclamped
            lk["target_pool_ft"] = ALAMO_TARGET_FT
            lk["conservation_pool_ft"] = ALAMO_CONSERVATION_FT
            lk["pct_of_conservation"] = a["pct_cons"]
            lk["status"] = alamo_status(a["below_target"])[1]
        # keep last-good data_as_of for failed sources (badge-derived)
        stale = k in failed
        try:
            asof = lk.get("data_as_of") or ""
            if len(asof) == 10:
                stale = stale or (TODAY - date.fromisoformat(asof)).days >= 3
            elif asof:
                stale = stale or (NOW - datetime.fromisoformat(asof)).total_seconds() > 86400
        except ValueError:
            stale = True
        lk["stale"] = stale
        # flows (additive): same freshness as the lake's level data
        lk["flows"]["as_of"] = lk.get("data_as_of")
        lk["flows"]["stale"] = bool(stale or not lk["source_ok"])
        # Prefer this run's measured below (2-dp; the card text is 1-dp for Alamo). For Alamo
        # this is ft below full pool = 1,160.4 − elevation. Then require complete values.
        if k in vals:
            lk["below_full_ft"] = round(vals[k]["below"], 2)
        elif k == "alamo" and isinstance(lk.get("below_full_ft"), (int, float)):
            # Source failed: value was parsed from the card ("−30.9 ft below full"), which
            # emit_lakes_json reads as negative. Positive = below full.
            m_el = re.search(r'<span class="lk-elev">[^·]*·\s*([^<]*)</span>', c)
            if m_el and "below full" in m_el.group(1):
                lk["below_full_ft"] = abs(lk["below_full_ft"])
        # Guard: >100% only when the lake is really above full pool (e.g. Alamo in the flood
        # pool), never because it is above an operational target below full pool.
        if (k in vals and isinstance(lk.get("percent_full"), (int, float)) and lk["percent_full"] > 100
                and isinstance(lk.get("below_full_ft"), (int, float)) and lk["below_full_ft"] > 0.5):
            log(f"WARN {k}: percent_full {lk['percent_full']} > 100 but {lk['below_full_ft']} ft below full pool; check the full-pool basis")
        if lk["elevation_ft"] is None or lk["percent_full"] is None or lk["below_full_ft"] is None:
            raise Abort(f"lakes.json would be partial for {k}")
    # Additive objects appended after every existing field: wind (this run), satellite + clarity
    # (sat/status.json, committed by the satellite workflow; read only, never git-added here).
    emitter.add_extras(doc, winds, emitter.load_sat_status())
    # Per-lake 7-day forecast (NWS via weather.json, lake's own gridpoint), appended last. Never aborts.
    try:
        dailies = lake_dailies(doc, prev_doc)
    except Exception as e:  # noqa: BLE001
        dailies = {}; log(f"WARN daily forecast skipped: {e}")
    for lk in doc["lakes"]:
        lk["daily"] = dailies.get(lk["key"])
    # 7-day level change + trend (scripts/level_trend.py), appended after `daily`. Never aborts.
    level_hist, trends = None, {}
    try:
        import level_trend  # noqa: E402
        level_hist = level_trend.load_history(ROOT / level_trend.HISTORY_REL)
        trends = level_trend.compute_all(doc["lakes"], level_sources, level_hist, log=log)
    except Exception as e:  # noqa: BLE001
        log(f"WARN level trend skipped: {e}")
    for lk in doc["lakes"]:
        lk["level_change_7d_ft"], lk["level_trend_7d"] = trends.get(lk["key"], (None, None))
    doc["generated_at"] = NOW.isoformat(timespec="seconds")
    raw = (json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    emitter.validate(doc, raw)

    idx.write_text(h, encoding="utf-8")
    ensure_all_pageviews_beacons()
    ensure_all_sponsor_footers()
    update_seo_freshness()
    # Today's numbers in the static lake pages + hub table (needs the 7-day change computed above).
    patch_guide_seo(doc, today_row)
    patch_hub_table(doc)
    public_pages_clean()
    ensure_search_console_verification()
    (ROOT / "lakes.json").write_bytes(raw)
    # Rolling level snapshots for the next runs' 7-day change (Pleasant has no other history).
    try:
        if level_hist is not None and level_trend.record_all(level_hist, doc["lakes"], NOW):
            level_trend.save_history(ROOT / level_trend.HISTORY_REL, level_hist)
    except Exception as e:  # noqa: BLE001
        log(f"WARN level history not saved: {e}")
    write_bite_statewide(doc, bs)
    # guides.json: static guide copy for the app (docs/guides-json.md). Best-effort: a failure only
    # warns and leaves the previous guides.json; it never aborts the refresh. Writes only on change.
    try:
        import emit_guides_json  # noqa: E402
        g_changed, _ = emit_guides_json.emit()
        log(f"guides.json {'updated' if g_changed else 'unchanged'}")
    except Exception as e:  # noqa: BLE001
        log(f"WARN guides.json not emitted: {e}")
    # watershed.json: SRP Salt/Verde + CAP storage roll-up (docs/watershed-json.md). Best-effort like
    # guides.json; skipped entirely when SRP failed this run so the previous file is kept.
    if srp:
        try:
            import emit_watershed_json  # noqa: E402
            w_changed, _ = emit_watershed_json.emit(srp, cap, NOW)
            log(f"watershed.json {'updated' if w_changed else 'unchanged'}")
        except Exception as e:  # noqa: BLE001
            log(f"WARN watershed.json not emitted: {e}")
    else:
        log("WARN watershed.json not emitted: SRP unavailable; previous file kept")
    msg = f'daily refresh {NOW.strftime("%Y-%m-%d %H:%M")} MST'
    (ROOT / ".refresh_commit_msg").write_text(msg + "\n")
    log(f"OK {msg}; failed sources: {failed or 'none'}; guides: {guides_changed}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Abort as e:
        print(f"ABORT: {e}", file=sys.stderr)
        sys.exit(2)
