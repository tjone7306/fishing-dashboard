#!/usr/bin/env python3
"""Dock Talk "what's working" reports: short, current fishing tips per lake, researched from public
social media posts (YouTube today; X is a planned, disabled second source). docs/SOCIAL-REPORTS.md.

Run from the repo root:
  python3 scripts/social_reports.py                 # writes data/social_reports.json (schema v1)
  python3 scripts/social_reports.py --force         # ignore the once-a-day freshness skip
  python3 scripts/social_reports.py --validate FILE # exit 1 if FILE is not valid schema v1

Pipeline, per lake (the 7 site lakes, keyed like lakes.json: pleasant, roosevelt, ...):
  1. Sources: YouTube Data API v3 search.list (publishedAfter = now - 14 days, relevanceLanguage en,
     q "<lake name> Arizona bass fishing"), then videos.list for full descriptions. Captions are skipped:
     the official captions.download needs OAuth as the video owner, so they are not obtainable here.
  2. Lake matching (deterministic, before any AI): the post must name the lake, carry an Arizona marker
     where the name is shared with lakes elsewhere (Canyon Lake TX, Lake Roosevelt WA, Lake Pleasant NY),
     and must not be about another state. Posts older than 14 days are dropped.
  3. Summarizer (pluggable; env SOCIAL_LLM_PROVIDER, default "openai" = any OpenAI-compatible
     chat-completions API with env OPENAI_API_KEY): 1-3 short tips per lake in our own words.
  4. Checks on every tip (the AI is never trusted): source must be one of the posts we sent for that
     lake (creator/url/date come from the API, never from the AI), confidence not low, a clear technique,
     <= 140 chars, no quotes/links/handles, no water temperature, and no 8-word run shared with the
     source text (no copying).

Env (all optional; nothing set = exit 0 and write nothing):
  YOUTUBE_API_KEY            YouTube Data API v3 key. Unset: exit 0, write nothing.
  OPENAI_API_KEY             Summarizer key (provider "openai"). Unset: exit 0, write nothing.
  OPENAI_API_BASE            Default https://api.openai.com (any OpenAI-compatible endpoint).
  SOCIAL_LLM_PROVIDER        "openai" (default) or "none" (write nothing).
  SOCIAL_LLM_MODEL           Default gpt-4o-mini.
  SOCIAL_REPORTS_MIN_HOURS   Skip if the existing file is younger than this (default 20): one run a day.
  SOCIAL_X_ENABLED           "true" turns on the X adapter (a stub today; needs X_BEARER_TOKEN too).

Never fails the caller: network, quota or AI errors are logged and the script exits 0. A lake whose
sources or summary failed keeps its previous tips that are still inside the 14-day window; if every lake
failed nothing is written. Secrets are never printed (keys are scrubbed from every logged message).
"""
from __future__ import annotations

import argparse
import contextlib
import html
import http.client
import json
import math
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "social_reports.json"
SCHEMA = 1
WINDOW_DAYS = 14
MAX_TIPS = 3
MAX_TIPS_PER_SOURCE = 2
MAX_TEXT = 140
MIN_TEXT = 15
MIN_CONFIDENCE = 0.7
NGRAM = 8
MAX_RESULTS = 15
# The workflow step is killed after 5 minutes (and then nothing is written). Stop starting new lakes after
# TIME_BUDGET_S so a slow API costs only the remaining lakes: they keep their previous fresh tips.
# Worst case = TIME_BUDGET_S + one lake (3 calls x HTTP_TIMEOUT_S) = 260 s.
TIME_BUDGET_S = 200
HTTP_TIMEOUT_S = 20
UA = "b4u.fish-social-reports (github.com/tjone7306/fishing-dashboard)"

# The 7 site lakes. key = lakes.json `key` (also refresh.py LAKES7); page = lake/az/<page>/ slug.
# needs_az: the name is shared with a well-known lake in another state, so an Arizona marker is required.
LAKES = {
    "pleasant": {"name": "Lake Pleasant", "page": "lake-pleasant", "aliases": ["lake pleasant"],
                 "needs_az": True, "conflicts": ["new york", "adirondack", "speculator", "hamilton county",
                                                 "olympic peninsula", "clallam"]},
    "roosevelt": {"name": "Roosevelt Lake", "page": "roosevelt", "aliases": ["roosevelt lake", "lake roosevelt"],
                  "needs_az": True, "conflicts": ["washington", "fdr", "franklin d", "spokane", "coulee",
                                                  "kettle falls", "columbia river"]},
    "apache": {"name": "Apache Lake", "page": "apache", "aliases": ["apache lake", "lake apache"], "needs_az": False,
               "conflicts": []},
    "canyon": {"name": "Canyon Lake", "page": "canyon", "aliases": ["canyon lake"], "needs_az": True,
               "conflicts": ["new braunfels", "guadalupe", "comal", "hill country", "california", "lake elsinore"]},
    "saguaro": {"name": "Saguaro Lake", "page": "saguaro", "aliases": ["saguaro lake", "lake saguaro"],
                "needs_az": False, "conflicts": []},
    "bartlett": {"name": "Bartlett Lake", "page": "bartlett", "aliases": ["bartlett lake", "lake bartlett"],
                 "needs_az": False, "conflicts": []},
    "alamo": {"name": "Alamo Lake", "page": "alamo", "aliases": ["alamo lake", "lake alamo"], "needs_az": False,
              "conflicts": []},
}
LAKE_KEYS = list(LAKES)
PAGE_TO_KEY = {v["page"]: k for k, v in LAKES.items()}

AZ_WORDS = {"arizona", "az", "phoenix", "mesa", "scottsdale", "peoria", "tempe", "chandler", "gilbert",
            "maricopa", "tonto", "wickenburg", "globe", "payson"}
AZ_PHRASES = ["salt river", "apache junction", "tortilla flat", "verde river", "bill williams", "carefree",
              "cave creek", "azfish", "azbass", "arizonafish", "arizonabass", "gila county", "tonto basin",
              "scorpion bay", "waddell", "mormon flat", "stewart mountain", "butcher jones", "superstition"]
OTHER_STATE_WORDS = {"texas", "tx", "washington", "york", "ny", "minnesota", "california", "oklahoma",
                     "hampshire", "nh", "michigan", "florida", "georgia", "missouri", "tennessee"}

PLATFORMS = {"youtube": ("www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"),
             "x": ("x.com", "twitter.com")}
PLATFORM_LABEL = {"youtube": "YouTube", "x": "X"}

# Product rule (Tim): never mention water temperature anywhere. Any tip that talks about temperature is
# dropped outright (on the site "temperature" means air temperature, which tips have no business stating).
# Wording that states the water's warmth without the word ("cold water", "as the water warms up") counts too.
_WARMTH = r"(?:warm|cool|cold|chill|heat)\w*|hot|hotter|hottest|frigid|icy"
BANNED_RE = re.compile(
    r"(?i)\btemps?\b|\btemperatures?\b|[°º]|\bdegrees?\b|\bdeg\b|\b\d{2}\s*f\b|thermocline|\bthermometer"
    rf"|\b(?:{_WARMTH})\s+(?:\w+\s+)?waters?\b|\bwaters?\s+(?:\w+\s+)?(?:{_WARMTH})\b"
)
# A tip must name a technique: bait/lure, depth, structure, time of day, retrieve or presentation.
TECHNIQUE_RE = re.compile(
    r"(?i)\b(lure|bait|jig|jigs|jigging|worm|worms|crank|crankbait|crankbaits|spinner|spinnerbait|spinnerbaits|"
    r"swimbait|swimbaits|topwater|popper|frog|drop[- ]?shot|ned|neko|wacky|texas[- ]rig|carolina[- ]rig|"
    r"shaky|tube|tubes|grub|grubs|jerkbait|jerkbaits|minnow|minnows|shad|chatterbait|bladed|spoon|spoons|"
    r"plastic|plastics|craw|creature|blade|underspin|alabama|umbrella|nightcrawler|nightcrawlers|chicken liver|"
    r"stink bait|cut bait|dough|powerbait|live bait|hair jig|fly|flies|"
    r"feet|foot|ft|deep|deeper|shallow|shallows|depth|ledge|ledges|point|points|bank|banks|cove|coves|flat|flats|"
    r"brush|brush pile|brushpile|rock|rocks|rocky|boulder|boulders|bluff|bluffs|wall|walls|cliff|cliffs|"
    r"channel|creek|weed|weeds|grass|vegetation|tule|tules|timber|trees|dock|docks|marina|bridge|riprap|"
    r"drop[- ]?off|hump|humps|island|islands|mouth|backs?|pocket|pockets|"
    r"morning|dawn|sunrise|evening|dusk|sunset|night|midday|afternoon|early|late|first light|low light|"
    r"slow|slowly|fast|retrieve|drag|dragging|hop|hopping|pitch|pitching|flip|flipping|cast|casting|troll|"
    r"trolling|vertical|suspend|suspended|schooling|boils|bottom|finesse|reaction|color|green pumpkin|"
    r"chartreuse|white|black|watermelon|electronics|sonar|livescope|forward[- ]facing)\b")
QUOTE_RE = re.compile(r"[\"“”«»]|(?:^|\s)'|'(?:\s|$)")
LINK_RE = re.compile(r"(?i)https?://|www\.|\.com\b|@\w|#\w")
CONFIDENCE_WORDS = {"high": 0.9, "medium": 0.7, "med": 0.7, "low": 0.3}


# ----------------------------------------------------------------------------- small helpers

def log(msg, secrets=()):
    for s in secrets:
        if s:
            msg = msg.replace(s, "***")
    print(f"social_reports: {msg}", file=sys.stderr)


def parse_time(s):
    """ISO-8601 (with Z or offset) -> aware UTC datetime, else None."""
    if not isinstance(s, str) or not s.strip():
        return None
    t = s.strip().replace("Z", "+00:00").replace("z", "+00:00")
    try:
        d = datetime.fromisoformat(t)
    except ValueError:
        return None
    if d.tzinfo is None:
        return None
    return d.astimezone(timezone.utc)


def iso(d):
    return d.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def words(text):
    return re.findall(r"[a-z0-9]+", (text or "").lower().replace("'", "").replace("’", ""))


def norm(text):
    return " ".join(words(text))


def shares_ngram(tip, source_text, n=NGRAM):
    """True if `tip` shares any run of `n` consecutive words with `source_text` (the no-copy rule)."""
    tw, sw = words(tip), words(source_text)
    if len(tw) < n or len(sw) < n:
        return False
    grams = {tuple(sw[i:i + n]) for i in range(len(sw) - n + 1)}
    return any(tuple(tw[i:i + n]) in grams for i in range(len(tw) - n + 1))


def url_ok(platform, url):
    if not isinstance(platform, str) or platform not in PLATFORMS or not isinstance(url, str):
        return False
    try:
        u = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    return u.scheme == "https" and (u.hostname or "").lower() in PLATFORMS[platform] and not u.username


# ----------------------------------------------------------------------------- source items + adapters

@dataclass
class SourceItem:
    """One public post from any platform, normalized. `ref` is what the summarizer cites."""
    platform: str
    item_id: str
    url: str
    creator: str
    title: str
    text: str
    published: datetime
    captions: str = ""

    @property
    def ref(self):
        return f"{self.platform}:{self.item_id}"

    @property
    def source_text(self):
        return "\n".join(x for x in (self.title, self.text, self.captions) if x)


class SourceError(Exception):
    pass


class SourceAdapter:
    """Interface for a social source. Implementations return recent public posts for one lake."""
    platform = ""

    def enabled(self, env):
        raise NotImplementedError

    def search(self, lake_key, since, now):
        """Return [SourceItem] published at/after `since`. Raise SourceError on API failure."""
        raise NotImplementedError


class Http:
    """Tiny JSON-over-HTTP client. Tests replace it with a fake; nothing here runs in tests."""

    def __init__(self, secrets=(), timeout=HTTP_TIMEOUT_S):
        self.secrets = tuple(s for s in secrets if s)
        self.timeout = timeout

    def _open(self, req):
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            body = ""
            try:
                body = e.read().decode("utf-8", "replace")[:300]
            except Exception:  # noqa: BLE001
                pass
            raise SourceError(self.scrub(f"HTTP {e.code}: {body}")) from None
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, ValueError, OSError) as e:
            raise SourceError(self.scrub(f"{type(e).__name__}: {e}")) from None

    def scrub(self, msg):
        for s in self.secrets:
            msg = msg.replace(s, "***")
        return msg

    def get_json(self, url, params):
        q = urllib.parse.urlencode(params)
        return self._open(urllib.request.Request(f"{url}?{q}", headers={"User-Agent": UA,
                                                                       "Accept": "application/json"}))

    def post_json(self, url, body, headers):
        h = {"User-Agent": UA, "Content-Type": "application/json", "Accept": "application/json"}
        h.update(headers)
        return self._open(urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=h,
                                                 method="POST"))


class YouTubeAdapter(SourceAdapter):
    platform = "youtube"
    API = "https://www.googleapis.com/youtube/v3"

    def __init__(self, http, api_key):
        self.http, self.key = http, api_key

    def enabled(self, env):
        return bool((env.get("YOUTUBE_API_KEY") or "").strip())

    @staticmethod
    def query(lake_key):
        return f"{LAKES[lake_key]['name']} Arizona bass fishing"

    def search(self, lake_key, since, now):
        res = self.http.get_json(f"{self.API}/search", {
            "part": "snippet", "type": "video", "q": self.query(lake_key), "publishedAfter": iso(since),
            "relevanceLanguage": "en", "regionCode": "US", "maxResults": MAX_RESULTS, "safeSearch": "moderate",
            "key": self.key})
        ids = []
        found = res.get("items") if isinstance(res, dict) else None
        for it in found if isinstance(found, list) else []:
            ident = it.get("id") if isinstance(it, dict) else None
            vid = ident.get("videoId") if isinstance(ident, dict) else None
            if isinstance(vid, str) and re.fullmatch(r"[A-Za-z0-9_-]{6,20}", vid) and vid not in ids:
                ids.append(vid)
        if not ids:
            return []
        # search.list snippets carry a truncated description; videos.list (1 unit) returns the full one.
        det = self.http.get_json(f"{self.API}/videos", {"part": "snippet", "id": ",".join(ids), "key": self.key})
        return parse_videos(det, since, now)


def parse_videos(doc, since, now):
    """videos.list response -> [SourceItem] inside [since, now + 1 h]. Malformed entries are skipped."""
    out = []
    found = doc.get("items") if isinstance(doc, dict) else None
    for it in found if isinstance(found, list) else []:
        if not isinstance(it, dict):
            continue
        vid, sn = it.get("id"), it.get("snippet")
        if not isinstance(sn, dict):
            continue
        if not (isinstance(vid, str) and re.fullmatch(r"[A-Za-z0-9_-]{6,20}", vid)):
            continue
        pub = parse_time(sn.get("publishedAt"))
        if pub is None or pub < since or pub > now + timedelta(hours=1):
            continue
        lang = str(sn.get("defaultAudioLanguage") or sn.get("defaultLanguage") or "en").lower()
        if not lang.startswith("en"):
            continue
        creator = html.unescape(str(sn.get("channelTitle") or "")).strip()
        title = html.unescape(str(sn.get("title") or "")).strip()
        if not creator or not title:
            continue
        out.append(SourceItem("youtube", vid, f"https://www.youtube.com/watch?v={vid}", creator[:100], title,
                              html.unescape(str(sn.get("description") or "")), pub, captions=""))
    return out


class XAdapter(SourceAdapter):
    """Planned second source: X (Twitter) recent search. DISABLED by default and a stub today.

    The X API is paid (Basic tier or higher for recent search). To finish it: call
    GET https://api.x.com/2/tweets/search/recent with query '"<lake name>" (bass OR fishing) -is:retweet lang:en',
    start_time = since, tweet.fields=created_at,author_id, expansions=author_id, user.fields=username,name,
    and map each post to SourceItem("x", id, "https://x.com/<username>/status/<id>", "@<username>", "", text,
    created_at). Everything after that (lake matching, summarizer, checks, schema) is shared."""
    platform = "x"

    def __init__(self, http=None, token=None):
        self.http, self.token = http, token

    def enabled(self, env):
        return env.get("SOCIAL_X_ENABLED") == "true" and bool((env.get("X_BEARER_TOKEN") or "").strip())

    def search(self, lake_key, since, now):
        log("X adapter is a stub (not implemented yet); no X posts used")
        return []


# ----------------------------------------------------------------------------- lake matching

def lake_match(lake_key, item):
    """True if the post is clearly about this Arizona lake (deterministic pre-filter before any AI)."""
    lake = LAKES[lake_key]
    blob = norm(f"{item.title}\n{item.text}\n{item.captions}")
    head = norm(item.title)
    padded = f" {blob} "
    if not any(f" {a} " in padded for a in lake["aliases"]):
        return False
    # If the title names a different Arizona lake (and not this one), reject cross-lake description footers.
    head_padded = f" {head} "
    if not any(f" {a} " in head_padded for a in lake["aliases"]):
        if any(any(f" {a} " in head_padded for a in other["aliases"])
               for k, other in LAKES.items() if k != lake_key):
            return False
    toks = set(blob.split())
    joined = blob.replace(" ", "")
    az = bool(toks & AZ_WORDS) or any(f" {p} " in padded for p in AZ_PHRASES) or \
        any(p.replace(" ", "") in joined for p in ("azfish", "azbass", "arizonafish", "arizonabass"))
    if any(f" {c} " in padded for c in lake["conflicts"]) and not az:
        return False
    if (set(head.split()) & OTHER_STATE_WORDS) and not az:
        return False
    if lake["needs_az"] and not az:
        return False
    return True


# ----------------------------------------------------------------------------- summarizer (pluggable)

SYSTEM_PROMPT = (
    "You extract current, practical fishing tips for one Arizona lake from public social media posts. "
    "Rules: write every tip in your own fresh words; never quote or copy phrases from the posts. "
    "Each tip is one sentence of at most 140 characters and must name a clear technique: bait or lure, "
    "depth (in feet/ft, never metric), structure, time of day or retrieve. Only use posts clearly about "
    "this exact lake. Never mention water temperature or any temperature. No names, handles, links, "
    "hashtags or quotes. Give 0 to 3 tips; give none rather than guess. Reply with JSON only: "
    '{"tips":[{"text":"...","species":"largemouth bass","technique":"lure|depth|structure|time|retrieve",'
    '"ref":"<ref of the post the tip comes from>","about_this_lake":true,"confidence":"high|medium|low"}]}'
)


class Summarizer:
    """Interface: summarize(lake_key, items, now) -> list of raw tip dicts (checked later)."""

    def summarize(self, lake_key, items, now):
        raise NotImplementedError


class OpenAICompatSummarizer(Summarizer):
    def __init__(self, http, api_key, base="https://api.openai.com", model="gpt-4o-mini"):
        self.http, self.key, self.base, self.model = http, api_key, base.rstrip("/"), model

    def _endpoint(self):
        if self.base.endswith("/chat/completions"):
            return self.base
        if self.base.endswith(("/v1", "/openai")):
            return f"{self.base}/chat/completions"
        return f"{self.base}/v1/chat/completions"

    def summarize(self, lake_key, items, now):
        res = self.http.post_json(self._endpoint(), {
            "model": self.model, "temperature": 0.2, "max_tokens": 600,
            "response_format": {"type": "json_object"},
            "messages": [{"role": "system", "content": SYSTEM_PROMPT},
                         {"role": "user", "content": json.dumps(build_prompt(lake_key, items, now))}],
        }, {"Authorization": f"Bearer {self.key}"})
        try:
            content = res["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            raise SourceError("summarizer reply has no content") from None
        return parse_llm_tips(content)


def build_prompt(lake_key, items, now):
    return {"lake": LAKES[lake_key]["name"] + ", Arizona", "today": now.date().isoformat(),
            "posts": [{"ref": i.ref, "platform": i.platform, "published": iso(i.published), "title": i.title[:200],
                       "text": i.text[:1500], "captions": i.captions[:3000]} for i in items]}


def parse_llm_tips(content):
    """Summarizer reply (string or dict) -> list of tip dicts. Tolerates ```json fences."""
    if isinstance(content, str):
        s = content.strip()
        s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s)
        try:
            content = json.loads(s)
        except ValueError:
            raise SourceError("summarizer reply is not JSON") from None
    tips = content.get("tips") if isinstance(content, dict) else content
    return [t for t in (tips or []) if isinstance(t, dict)] if isinstance(tips, list) else []


# ----------------------------------------------------------------------------- tip checks

def confidence(v):
    if isinstance(v, bool):
        return 0.0
    if isinstance(v, (int, float)):
        # Only a 0-1 score counts: NaN, infinity, a percent or a 1-10 score is not trusted (= dropped).
        return float(v) if math.isfinite(v) and 0 <= v <= 1 else 0.0
    if isinstance(v, str):
        return CONFIDENCE_WORDS.get(v.strip().lower(), 0.0)
    return 0.0


def clean_text(t):
    """Whitespace-collapsed string; anything that is not a string (list, dict, number) becomes ""."""
    return re.sub(r"\s+", " ", t).strip() if isinstance(t, str) else ""


def tip_problem(text, species, item):
    """Why a tip must be dropped, or None if it passes every content check."""
    if not (MIN_TEXT <= len(text) <= MAX_TEXT):
        return "length"
    if BANNED_RE.search(text):
        return "temperature"
    if QUOTE_RE.search(text):
        return "quote marks"
    if LINK_RE.search(text):
        return "link/handle"
    if not TECHNIQUE_RE.search(text):
        return "no clear technique"
    if not species or len(species) > 40 or BANNED_RE.search(species) or LINK_RE.search(species):
        return "species"
    if shares_ngram(text, item.source_text):
        return "copies source text"
    return None


def select_tips(lake_key, raw_tips, items, now):
    """Apply every check to the summarizer's raw tips; return schema tips (<= 3, best first)."""
    by_ref = {i.ref: i for i in items}
    since = now - timedelta(days=WINDOW_DAYS)
    candidates = []
    for t in raw_tips:
        ref = t.get("ref") or t.get("video_id")
        item = by_ref.get(ref) if isinstance(ref, str) else None
        if item is None:
            continue  # cites a post we did not send for this lake
        if t.get("about_this_lake") is not True or not lake_match(lake_key, item):
            continue
        if not (since <= item.published <= now + timedelta(hours=1)):
            continue
        conf = confidence(t.get("confidence"))
        if conf < MIN_CONFIDENCE:
            continue
        if not clean_text(t.get("technique")):
            continue
        text = clean_text(t.get("text"))
        species = clean_text(t.get("species")).lower()
        why = tip_problem(text, species, item)
        if not why and any(it is not item and shares_ngram(text, it.source_text) for it in items):
            why = "copies source text"
        if why:
            log(f"{lake_key}: dropped a tip ({why})")
            continue
        candidates.append((conf, item.published, item.ref, {"text": text, "species": species, "source": {
            "platform": item.platform, "creator": item.creator, "url": item.url, "published": iso(item.published)}}))
    candidates.sort(key=lambda x: (-x[0], -x[1].timestamp()))
    kept, seen, per_src = [], set(), {}
    for conf, pub, ref, tip in candidates:
        key = norm(tip["text"])
        if key in seen or per_src.get(ref, 0) >= MAX_TIPS_PER_SOURCE:
            continue
        seen.add(key)
        per_src[ref] = per_src.get(ref, 0) + 1
        kept.append(tip)
        if len(kept) >= MAX_TIPS:
            break
    return sorted(kept, key=lambda t: t["source"]["published"], reverse=True)


# ----------------------------------------------------------------------------- schema

def validate(doc):
    """Schema v1 errors ([] = valid)."""
    errs = []
    if not isinstance(doc, dict):
        return ["document is not an object"]
    if set(doc) != {"schema", "generated", "lakes"}:
        errs.append(f"top-level keys must be schema, generated, lakes (got {sorted(doc)})")
    if type(doc.get("schema")) is not int or doc["schema"] != SCHEMA:
        errs.append("schema must be 1")
    if parse_time(doc.get("generated")) is None:
        errs.append("generated must be an ISO-8601 time with a zone")
    lakes = doc.get("lakes")
    if not isinstance(lakes, dict):
        return errs + ["lakes must be an object"]
    for slug, lake in lakes.items():
        where = f"lakes.{slug}"
        if slug not in LAKES:
            errs.append(f"{where}: unknown lake slug")
        if not isinstance(lake, dict) or set(lake) != {"tips"} or not isinstance(lake.get("tips"), list):
            errs.append(f"{where}: must be {{\"tips\": [...]}}")
            continue
        if len(lake["tips"]) > MAX_TIPS:
            errs.append(f"{where}: more than {MAX_TIPS} tips")
        for n, tip in enumerate(lake["tips"]):
            w = f"{where}.tips[{n}]"
            if not isinstance(tip, dict) or set(tip) != {"text", "species", "source"}:
                errs.append(f"{w}: keys must be text, species, source")
                continue
            if not isinstance(tip["text"], str) or not (1 <= len(tip["text"].strip()) and len(tip["text"]) <= MAX_TEXT):
                errs.append(f"{w}.text: string of 1-{MAX_TEXT} chars")
            elif BANNED_RE.search(tip["text"]):
                errs.append(f"{w}.text: mentions temperature")
            if not isinstance(tip["species"], str) or not (1 <= len(tip["species"].strip()) and len(tip["species"]) <= 40):
                errs.append(f"{w}.species: string of 1-40 chars")
            elif BANNED_RE.search(tip["species"]):
                errs.append(f"{w}.species: mentions temperature")
            src = tip["source"]
            if not isinstance(src, dict) or set(src) != {"platform", "creator", "url", "published"}:
                errs.append(f"{w}.source: keys must be platform, creator, url, published")
                continue
            if not isinstance(src["platform"], str) or src["platform"] not in PLATFORMS:
                errs.append(f"{w}.source.platform: one of {sorted(PLATFORMS)}")
            if not isinstance(src["creator"], str) or not (1 <= len(src["creator"].strip()) <= 100):
                errs.append(f"{w}.source.creator: string of 1-100 chars")
            if not url_ok(src["platform"], src["url"]):
                errs.append(f"{w}.source.url: https link on the platform's own site")
            if parse_time(src["published"]) is None:
                errs.append(f"{w}.source.published: ISO-8601 time with a zone")
    return errs


def fresh_tips(tips, now):
    """Tips whose source is inside the 14-day window (used for carry-over and by the page hook)."""
    since = now - timedelta(days=WINDOW_DAYS)
    out = []
    for t in tips or []:
        p = parse_time(((t or {}).get("source") or {}).get("published"))
        if p is not None and since <= p <= now + timedelta(hours=1):
            out.append(t)
    return out


# ----------------------------------------------------------------------------- run

def load_previous(path):
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return doc if not validate(doc) else None


def build_report(adapters, summarizer, now, previous=None, secrets=(), budget_s=TIME_BUDGET_S,
                 clock=time.monotonic):
    """Returns (doc, ok_lakes). doc is None when every lake failed (write nothing)."""
    since = now - timedelta(days=WINDOW_DAYS)
    prev_lakes = (previous or {}).get("lakes") or {}
    lakes, ok = {}, 0
    started = clock()
    for key in LAKE_KEYS:
        try:
            if clock() - started > budget_s:
                raise SourceError("time budget used up")
            items = []
            for ad in adapters:
                items += [i for i in ad.search(key, since, now) if lake_match(key, i)]
            raw = summarizer.summarize(key, items, now) if items else []
            lakes[key] = {"tips": select_tips(key, raw, items, now)}
            ok += 1
            log(f"{key}: {len(items)} matching post(s), {len(lakes[key]['tips'])} tip(s)")
        except Exception as e:  # noqa: BLE001 - one lake's failure never sinks the others
            carried = fresh_tips((prev_lakes.get(key) or {}).get("tips"), now)
            lakes[key] = {"tips": carried}
            log(f"{key}: source/summary failed ({type(e).__name__}: {e}); kept {len(carried)} previous tip(s)",
                secrets)
    if ok == 0:
        return None, 0
    return {"schema": SCHEMA, "generated": iso(now), "lakes": lakes}, ok


def write_atomic(path, doc):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".social_reports.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)  # never leave a half-written temp file next to the data file
        raise


def make_summarizer(env, http):
    provider = (env.get("SOCIAL_LLM_PROVIDER") or "openai").strip().lower()
    if provider == "openai":
        api_key = (env.get("OPENAI_API_KEY") or "").strip()
        if not api_key:
            return None, "OPENAI_API_KEY not set"
        return OpenAICompatSummarizer(
            http, api_key,
            (env.get("OPENAI_API_BASE") or "").strip() or "https://api.openai.com",
            (env.get("SOCIAL_LLM_MODEL") or "").strip() or "gpt-4o-mini",
        ), None
    return None, f"summarizer provider {provider!r} writes nothing"


def run(env, out=OUT, now=None, force=False, http=None, summarizer=None, adapters=None):
    """Exit code (always 0). `http`, `summarizer` and `adapters` are injectable for tests."""
    now = now or datetime.now(timezone.utc)
    yt_key = (env.get("YOUTUBE_API_KEY") or "").strip()
    secrets = [(env.get(k) or "").strip() for k in ("YOUTUBE_API_KEY", "OPENAI_API_KEY", "X_BEARER_TOKEN")]
    if not yt_key:
        log("YOUTUBE_API_KEY not set; nothing written")
        return 0
    previous = load_previous(out)
    if previous and not force:
        age_h = (now - parse_time(previous["generated"])).total_seconds() / 3600
        try:
            min_h = float(env.get("SOCIAL_REPORTS_MIN_HOURS") or 20)
        except ValueError:
            min_h = 20.0
        if 0 <= age_h < min_h:
            log(f"existing report is {age_h:.1f} h old (< {min_h:g} h); skipping")
            return 0
    http = http or Http(secrets)
    if summarizer is None:
        summarizer, why = make_summarizer(env, http)
        if summarizer is None:
            log(f"{why}; nothing written")
            return 0
    if adapters is None:
        adapters = [YouTubeAdapter(http, yt_key)]
        x = XAdapter(http, (env.get("X_BEARER_TOKEN") or "").strip())
        if x.enabled(env):
            adapters.append(x)
    try:
        doc, ok = build_report(adapters, summarizer, now, previous, secrets)
    except Exception as e:  # noqa: BLE001 - never fail the workflow
        log(f"unexpected error {type(e).__name__}: {e}; nothing written", secrets)
        return 0
    if doc is None:
        log("every lake failed; nothing written")
        return 0
    errs = validate(doc)
    if errs:
        log(f"built report is invalid ({errs[:3]}); nothing written", secrets)
        return 0
    try:
        write_atomic(out, doc)
    except OSError as e:
        log(f"could not write {out} ({type(e).__name__}: {e}); nothing written", secrets)
        return 0
    log(f"wrote {out} ({sum(len(v['tips']) for v in doc['lakes'].values())} tips, {ok}/{len(LAKES)} lakes fresh)")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default=str(OUT))
    ap.add_argument("--force", action="store_true", help="ignore the once-a-day freshness skip")
    ap.add_argument("--validate", metavar="FILE", help="check FILE against schema v1 and exit")
    a = ap.parse_args(argv)
    if a.validate:
        try:
            doc = json.loads(Path(a.validate).read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            print(f"invalid: {e}")
            return 1
        errs = validate(doc)
        print("valid" if not errs else "invalid:\n  " + "\n  ".join(errs))
        return 1 if errs else 0
    try:
        return run(dict(os.environ), out=a.out, force=a.force)
    except Exception as e:  # noqa: BLE001 - whatever happens, the daily refresh must not fail because of us
        env = os.environ
        log(f"unexpected error {type(e).__name__}: {e}; ignored",
            [(env.get(k) or "").strip() for k in ("YOUTUBE_API_KEY", "OPENAI_API_KEY", "X_BEARER_TOKEN")])
        return 0


if __name__ == "__main__":
    sys.exit(main())
