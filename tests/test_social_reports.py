"""python3 -m unittest discover -s tests: scripts/social_reports.py + scripts/social_reports_hook.py
(docs/SOCIAL-REPORTS.md). Fixtures only: no network, no real keys, no live or paid API calls."""
import contextlib
import importlib.util
import io
import json
import pathlib
import re
import shutil
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "social"
sys.path.insert(0, str(ROOT / "scripts"))


def _load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sr = _load("social_reports", "social_reports.py")
sys.modules["social_reports"] = sr
hook = _load("social_reports_hook", "social_reports_hook.py")

NOW = datetime(2026, 12, 15, 20, 0, tzinfo=timezone.utc)
SINCE = NOW - timedelta(days=14)
FAKE_YT = "FAKE-yt-key-0000"
FAKE_AI = "FAKE-ai-key-1111"
ENV = {"YOUTUBE_API_KEY": FAKE_YT, "OPENAI_API_KEY": FAKE_AI}
PAGES = ["alamo", "apache", "bartlett", "canyon", "lake-pleasant", "roosevelt", "saguaro"]


def fixture(name):
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def item(title, text="", lake_days_ago=2, platform="youtube", vid="vid0000001", creator="Someone"):
    return sr.SourceItem(platform, vid, f"https://www.youtube.com/watch?v={vid}", creator, title, text,
                         NOW - timedelta(days=lake_days_ago))


class FakeHttp:
    """Stands in for the YouTube Data API and an OpenAI-compatible chat API, from fixtures."""

    def __init__(self, fail_lakes=(), llm_fail=False):
        self.calls = []
        self.fail_lakes = set(fail_lakes)
        self.llm_fail = llm_fail

    def get_json(self, url, params):
        self.calls.append(("GET", url, dict(params)))
        if url.endswith("/search"):
            if any(sr.LAKES[k]["name"] in params["q"] for k in self.fail_lakes):
                raise sr.SourceError("HTTP 403: quotaExceeded")
            return fixture("youtube_search.json") if "Saguaro" in params["q"] else {"items": []}
        if url.endswith("/videos"):
            ids = params["id"].split(",")
            doc = fixture("youtube_videos.json")
            doc["items"] = [i for i in doc["items"] if isinstance(i, dict) and i.get("id") in ids]
            return doc
        raise AssertionError(url)

    def post_json(self, url, body, headers):
        self.calls.append(("POST", url, body, headers))
        if self.llm_fail:
            raise sr.SourceError("HTTP 500")
        user = json.loads(body["messages"][1]["content"])
        reply = fixture("llm_saguaro.json") if user["lake"].startswith("Saguaro") else {"tips": []}
        return {"choices": [{"message": {"content": json.dumps(reply)}}]}


def run_quiet(*a, **kw):
    err = io.StringIO()
    with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
        rc = sr.run(*a, **kw)
    return rc, err.getvalue()


class Parsing(unittest.TestCase):
    def test_parse_videos_keeps_only_good_recent_english_videos(self):
        got = sr.parse_videos(fixture("youtube_videos.json"), SINCE, NOW)
        self.assertEqual([i.item_id for i in got], ["sag1AAAAAA1"])
        v = got[0]
        self.assertEqual(v.title, "Saguaro Lake December bass fishing & a surprise")  # entities unescaped
        self.assertEqual(v.creator, "Desert Bass Diaries")
        self.assertEqual(v.url, "https://www.youtube.com/watch?v=sag1AAAAAA1")
        self.assertEqual(v.published, datetime(2026, 12, 12, 15, 4, tzinfo=timezone.utc))
        self.assertEqual(v.captions, "")  # captions need OAuth: skipped

    def test_parse_videos_tolerates_junk(self):
        for doc in (None, {}, {"items": None}, {"items": ["x", 1, None, {"id": 5}]}):
            self.assertEqual(sr.parse_videos(doc, SINCE, NOW), [])

    def test_youtube_adapter_request_shape(self):
        http = FakeHttp()
        got = sr.YouTubeAdapter(http, FAKE_YT).search("saguaro", SINCE, NOW)
        self.assertEqual([i.item_id for i in got], ["sag1AAAAAA1"])
        method, url, params = http.calls[0]
        self.assertEqual(url, "https://www.googleapis.com/youtube/v3/search")
        self.assertEqual(params["q"], "Saguaro Lake Arizona bass fishing")
        self.assertEqual(params["publishedAfter"], "2026-12-01T20:00:00Z")
        self.assertEqual(params["relevanceLanguage"], "en")
        self.assertEqual(params["type"], "video")
        self.assertEqual(http.calls[1][2]["id"], "sag1AAAAAA1,sag2BBBBBB2,sag3FFFFFF3")  # deduped, no channel

    def test_parse_llm_reply_variants(self):
        self.assertEqual(sr.parse_llm_tips('```json\n{"tips":[{"text":"a"}]}\n```'), [{"text": "a"}])
        self.assertEqual(sr.parse_llm_tips({"tips": [1, {"text": "b"}]}), [{"text": "b"}])
        self.assertEqual(sr.parse_llm_tips({"nope": 1}), [])
        with self.assertRaises(sr.SourceError):
            sr.parse_llm_tips("not json")

    def test_openai_compatible_summarizer_request(self):
        http = FakeHttp()
        s = sr.OpenAICompatSummarizer(http, FAKE_AI, base="https://llm.example.test/", model="m1")
        items = sr.parse_videos(fixture("youtube_videos.json"), SINCE, NOW)
        tips = s.summarize("saguaro", items, NOW)
        self.assertEqual(len(tips), len(fixture("llm_saguaro.json")["tips"]))
        _, url, body, headers = http.calls[0]
        self.assertEqual(url, "https://llm.example.test/v1/chat/completions")
        self.assertEqual(body["model"], "m1")
        self.assertEqual(headers["Authorization"], "Bearer " + FAKE_AI)
        self.assertNotIn(FAKE_AI, json.dumps(body))
        self.assertNotIn(FAKE_YT, json.dumps(body))
        self.assertIn("own fresh words", body["messages"][0]["content"])
        self.assertIn("Never mention water temperature", body["messages"][0]["content"])

    def test_openai_compatible_base_url_variants(self):
        http = FakeHttp()
        cases = [
            ("https://api.openai.com", "https://api.openai.com/v1/chat/completions"),
            ("https://api.openai.com/", "https://api.openai.com/v1/chat/completions"),
            ("https://api.x.ai/v1", "https://api.x.ai/v1/chat/completions"),
            ("https://generativelanguage.googleapis.com/v1beta/openai",
             "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"),
            ("https://proxy.example.test/v1/chat/completions", "https://proxy.example.test/v1/chat/completions"),
        ]
        for base, want in cases:
            self.assertEqual(sr.OpenAICompatSummarizer(http, FAKE_AI, base=base)._endpoint(), want)


class Cutoff(unittest.TestCase):
    def test_fourteen_day_boundary_for_videos(self):
        def doc(ts):
            return {"items": [{"id": "abcdefgh1", "snippet": {"publishedAt": ts, "channelTitle": "C", "title": "T"}}]}
        self.assertEqual(len(sr.parse_videos(doc("2026-12-01T20:00:00Z"), SINCE, NOW)), 1)  # exactly 14 d
        self.assertEqual(len(sr.parse_videos(doc("2026-12-01T19:59:59Z"), SINCE, NOW)), 0)  # 14 d + 1 s
        self.assertEqual(len(sr.parse_videos(doc("2026-12-15T22:00:00Z"), SINCE, NOW)), 0)  # future
        self.assertEqual(len(sr.parse_videos(doc("2026-12-10"), SINCE, NOW)), 0)  # no zone

    def test_fresh_tips_drops_stale(self):
        tips = fixture("social_reports_valid.json")["lakes"]["saguaro"]["tips"]
        self.assertEqual([t["source"]["creator"] for t in sr.fresh_tips(tips, NOW)], ["Desert Bass <Diaries> & Co"])

    def test_select_tips_rejects_old_source_even_if_sent(self):
        old = item("Saguaro Lake bass", "Arizona", lake_days_ago=15, vid="oldoldold1")
        raw = [{"text": "Drag a drop shot slowly along bluff walls at first light for bass.", "species": "bass",
                "technique": "lure", "ref": old.ref, "about_this_lake": True, "confidence": "high"}]
        self.assertEqual(sr.select_tips("saguaro", raw, [old], NOW), [])


class LakeMatching(unittest.TestCase):
    def test_matches(self):
        cases = [
            ("saguaro", "Saguaro Lake bass fishing in December", "", True),
            ("saguaro", "Bass fishing vlog", "Launched at Saguaro Lake this morning.", True),
            ("saguaro", "Lake fishing", "great day on the water", False),             # lake not named
            ("canyon", "Canyon Lake striper trip", "New Braunfels, TX", False),        # Texas
            ("canyon", "Canyon Lake crappie", "Canyon Lake out of Mesa", True),
            ("canyon", "Canyon Lake bass", "", False),                                 # shared name, no AZ marker
            ("roosevelt", "Lake Roosevelt walleye", "Kettle Falls, Washington", False),
            ("roosevelt", "Roosevelt Lake bass", "Tonto Basin, Arizona", True),
            ("pleasant", "Lake Pleasant bass", "Adirondack fishing, Speculator NY", False),
            ("pleasant", "Lake Pleasant AZ bass", "", True),
            ("pleasant", "#azfishing Lake Pleasant stripers", "", True),
            ("bartlett", "Bartlett Lake Texas bass", "", False),                       # other state in title
            ("alamo", "Alamo Lake crappie limits", "", True),
            ("apache", "Apache Lake smallmouth", "", True),
            ("apache", "Lake Apache bass fishing", "", True),
            ("apache", "Saguaro Lake bass", "", False),                                # other lake
            ("saguaro", "Bartlett Lake December bass", "Check my Saguaro Lake playlist too!", False),  # cross-lake footer
            ("saguaro", "Bartlett Lake and Saguaro Lake bass", "Arizona trip", True),  # multi-lake title
            ("pleasant", "Lake Pleasant bass", "Launched at Scorpion Bay early", True),
        ]
        for lake, title, text, want in cases:
            self.assertEqual(sr.lake_match(lake, item(title, text)), want, (lake, title, text))

    def test_run_never_summarizes_off_lake_posts(self):
        tx = item("Canyon Lake Texas bass", "New Braunfels TX", vid="txtxtxtx01")

        class Adapter(sr.SourceAdapter):
            platform = "youtube"

            def enabled(self, env):
                return True

            def search(self, lake_key, since, now):
                return [tx] if lake_key == "canyon" else []

        seen = []

        class Summ(sr.Summarizer):
            def summarize(self, lake_key, items, now):
                seen.append((lake_key, items))
                return []

        doc, ok = sr.build_report([Adapter()], Summ(), NOW)
        self.assertEqual(ok, 7)
        self.assertEqual(seen, [])  # nothing matched, so the summarizer is never even called
        self.assertEqual(doc["lakes"]["canyon"], {"tips": []})


class NoCopy(unittest.TestCase):
    def test_eight_word_runs(self):
        src = "We spent the morning throwing a green pumpkin ned rig on the rocky points"
        self.assertTrue(sr.shares_ngram("they were throwing a green pumpkin ned rig on the rocks", src))  # 8 words
        self.assertFalse(sr.shares_ngram("throwing a green pumpkin ned rig on rocks", src))  # 7 words only
        self.assertTrue(sr.shares_ngram("THROWING a Green-Pumpkin ned rig, on the rocky!", src))  # case/punct
        self.assertFalse(sr.shares_ngram("short", src))

    def test_select_tips_full_fixture(self):
        items = sr.parse_videos(fixture("youtube_videos.json"), SINCE, NOW)
        with contextlib.redirect_stderr(io.StringIO()):
            tips = sr.select_tips("saguaro", fixture("llm_saguaro.json")["tips"], items, NOW)
        self.assertEqual([t["text"][:22] for t in tips], ["Green-pumpkin Ned rigs", "Go at first light and "])
        src = items[0].source_text
        for t in tips:
            self.assertFalse(sr.shares_ngram(t["text"], src), t["text"])
            self.assertLessEqual(len(t["text"]), 140)
            self.assertNotRegex(t["text"].lower(), r"temp|°|degree")
            # source fields come from the API, never from the summarizer
            self.assertEqual(t["source"], {"platform": "youtube", "creator": "Desert Bass Diaries",
                                           "url": "https://www.youtube.com/watch?v=sag1AAAAAA1",
                                           "published": "2026-12-12T15:04:00Z"})
        self.assertEqual(tips[0]["species"], "largemouth bass")

    def test_each_drop_reason(self):
        it = item("Saguaro Lake bass", "Arizona. throwing a green pumpkin ned rig on the rocky points near the marina")
        P = lambda text, species="bass": sr.tip_problem(text, species, it)  # noqa: E731
        self.assertIsNone(P("Ned rigs on rocky points near the marina in 15-20 ft are working."))
        self.assertEqual(P("throwing a green pumpkin ned rig on the rocky points"), "copies source text")
        self.assertEqual(P("Slow down when the water temperature drops; use a jig."), "temperature")
        self.assertEqual(P("Bass bite best near 60° water on a jig."), "temperature")
        self.assertEqual(P("Bass hold deep in 58F water on points with a jig."), "temperature")
        self.assertEqual(P("Bass move shallow at 62 deg on rocky points with a jig."), "temperature")
        self.assertEqual(P("Bass move shallow at 62º on rocky points with a jig."), "temperature")
        self.assertEqual(P('Use "the magic jig" on points.'), "quote marks")
        self.assertEqual(P("Watch https://youtu.be/x for the jig spot."), "link/handle")
        self.assertEqual(P("Ask @someone about the jig on points."), "link/handle")
        self.assertEqual(P("Fishing has been really good lately."), "no clear technique")
        self.assertEqual(P("Too short"), "length")
        self.assertEqual(P("x" * 141), "length")
        self.assertEqual(P("Ned rigs on rocky points in 15 ft are working well.", ""), "species")

    def test_tempe_is_not_temperature(self):
        it = item("Saguaro Lake bass", "Arizona")
        self.assertIsNone(sr.tip_problem("Anglers launching from Tempe side ramps do well on points with jigs.",
                                         "bass", it))

    def test_no_copy_checks_all_items_sent_for_lake(self):
        a = item("Saguaro Lake bass", "Arizona drop shot on deep points", vid="vidAAAAAAA1")
        b = item("Saguaro Lake report", "Arizona. throwing a green pumpkin ned rig on the rocky points near shore",
                 vid="vidBBBBBBB2")
        raw = [{"text": "Try throwing a green pumpkin ned rig on the rocky points today.", "species": "bass",
                "technique": "lure", "ref": a.ref, "about_this_lake": True, "confidence": "high"}]
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sr.select_tips("saguaro", raw, [a, b], NOW), [])

    def test_high_confidence_beats_medium_before_per_source_cap(self):
        a = item("Saguaro Lake bass", "Arizona fishing report", vid="vidAAAAAAA1")
        raw = [
            {"text": "Work a jig slowly around rocky main-lake points at dawn for bass.", "species": "bass",
             "technique": "lure", "ref": a.ref, "about_this_lake": True, "confidence": "medium"},
            {"text": "Try a shaky head worm along shallow cove flats in the afternoon.", "species": "bass",
             "technique": "lure", "ref": a.ref, "about_this_lake": True, "confidence": "medium"},
            {"text": "Drop-shot green pumpkin plastics along 20 ft bluff walls at first light.", "species": "bass",
             "technique": "lure", "ref": a.ref, "about_this_lake": True, "confidence": "high"},
        ]
        tips = sr.select_tips("saguaro", raw, [a], NOW)
        self.assertEqual(len(tips), 2)
        self.assertTrue(any("Drop-shot green pumpkin" in t["text"] for t in tips))


class Schema(unittest.TestCase):
    def test_valid_fixture(self):
        self.assertEqual(sr.validate(fixture("social_reports_valid.json")), [])

    def test_invalid_documents(self):
        good = fixture("social_reports_valid.json")
        tip = lambda d: d["lakes"]["saguaro"]["tips"][0]  # noqa: E731
        mutations = {
            "schema 2": lambda d: d.update(schema=2),
            "schema true": lambda d: d.update(schema=True),
            "extra key": lambda d: d.update(extra=1),
            "bad generated": lambda d: d.update(generated="yesterday"),
            "unknown lake": lambda d: d["lakes"].update(tahoe={"tips": []}),
            "lake not object": lambda d: d["lakes"].update(alamo=[]),
            "4 tips": lambda d: d["lakes"]["saguaro"]["tips"].extend([tip(d)] * 2),
            "long text": lambda d: tip(d).update(text="x" * 141),
            "blank text": lambda d: tip(d).update(text="   "),
            "temperature": lambda d: tip(d).update(text="Water temps are 55, use jigs."),
            "no species": lambda d: tip(d).update(species=""),
            "blank species": lambda d: tip(d).update(species="   "),
            "extra tip key": lambda d: tip(d).update(confidence=0.9),
            "facebook": lambda d: tip(d)["source"].update(platform="facebook"),
            "http url": lambda d: tip(d)["source"].update(url="http://www.youtube.com/watch?v=x"),
            "foreign host": lambda d: tip(d)["source"].update(url="https://evil.example/watch?v=x"),
            "x url on youtube": lambda d: tip(d)["source"].update(url="https://x.com/a/status/1"),
            "no creator": lambda d: tip(d)["source"].update(creator="  "),
            "bad published": lambda d: tip(d)["source"].update(published="Dec 12"),
        }
        for name, mut in mutations.items():
            d = json.loads(json.dumps(good))
            mut(d)
            self.assertNotEqual(sr.validate(d), [], name)

    def test_x_platform_accepted_by_schema(self):
        d = fixture("social_reports_valid.json")
        d["lakes"]["alamo"]["tips"][0]["source"].update(platform="x", creator="@alamo", url="https://x.com/alamo/status/1")
        self.assertEqual(sr.validate(d), [])

    def test_validate_cli(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(sr.main(["--validate", str(FIX / "social_reports_valid.json")]), 0)
            self.assertEqual(sr.main(["--validate", str(FIX / "llm_saguaro.json")]), 1)
            self.assertEqual(sr.main(["--validate", str(FIX / "missing.json")]), 1)


class EndToEnd(unittest.TestCase):
    def setUp(self):
        self.d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.d)
        self.out = self.d / "data" / "social_reports.json"

    def test_full_run_writes_valid_schema(self):
        http = FakeHttp()
        rc, err = run_quiet(ENV, out=self.out, now=NOW, http=http)
        self.assertEqual(rc, 0)
        doc = json.loads(self.out.read_text())
        self.assertEqual(sr.validate(doc), [])
        self.assertEqual(doc["generated"], "2026-12-15T20:00:00Z")
        self.assertEqual(list(doc["lakes"]), ["pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo"])
        self.assertEqual(len(doc["lakes"]["saguaro"]["tips"]), 2)
        self.assertTrue(all(doc["lakes"][k]["tips"] == [] for k in doc["lakes"] if k != "saguaro"))
        searches = [c for c in http.calls if c[0] == "GET" and c[1].endswith("/search")]
        self.assertEqual(len(searches), 7)  # one search.list per lake = 700 quota units
        self.assertNotIn(FAKE_YT, err)
        self.assertNotIn(FAKE_AI, err)

    def test_no_youtube_key_writes_nothing(self):
        for env in ({}, {"OPENAI_API_KEY": FAKE_AI}, {"YOUTUBE_API_KEY": ""}, {"YOUTUBE_API_KEY": "   "}):
            http = FakeHttp()
            rc, _ = run_quiet(env, out=self.out, now=NOW, http=http)
            self.assertEqual(rc, 0)
            self.assertFalse(self.out.exists())
            self.assertEqual(http.calls, [])

    def test_no_summarizer_key_writes_nothing(self):
        for env in ({"YOUTUBE_API_KEY": FAKE_YT}, {"YOUTUBE_API_KEY": FAKE_YT, "OPENAI_API_KEY": "  "},
                    dict(ENV, SOCIAL_LLM_PROVIDER="none")):
            http = FakeHttp()
            rc, _ = run_quiet(env, out=self.out, now=NOW, http=http)
            self.assertEqual(rc, 0)
            self.assertFalse(self.out.exists())
            self.assertEqual(http.calls, [])

    def test_once_a_day_skip_and_force(self):
        run_quiet(ENV, out=self.out, now=NOW, http=FakeHttp())
        http = FakeHttp()
        run_quiet(ENV, out=self.out, now=NOW + timedelta(hours=5), http=http)
        self.assertEqual(http.calls, [])
        run_quiet(ENV, out=self.out, now=NOW + timedelta(hours=5), http=http, force=True)
        self.assertNotEqual(http.calls, [])
        # Last write was at NOW + 5 h, so NOW + 21 h (16 h later) skips and NOW + 26 h (21 h later) runs.
        http_skip = FakeHttp()
        run_quiet(ENV, out=self.out, now=NOW + timedelta(hours=21), http=http_skip)
        self.assertEqual(http_skip.calls, [])
        http2 = FakeHttp()
        run_quiet(ENV, out=self.out, now=NOW + timedelta(hours=26), http=http2)
        self.assertNotEqual(http2.calls, [])

    def test_failed_lake_keeps_fresh_previous_tips(self):
        self.out.parent.mkdir(parents=True)
        prev = fixture("social_reports_valid.json")
        prev["generated"] = "2026-12-14T12:00:00Z"
        self.out.write_text(json.dumps(prev))
        rc, err = run_quiet(ENV, out=self.out, now=NOW, http=FakeHttp(fail_lakes=["alamo", "saguaro"]))
        self.assertEqual(rc, 0)
        doc = json.loads(self.out.read_text())
        self.assertEqual(sr.validate(doc), [])
        self.assertEqual(doc["lakes"]["alamo"], prev["lakes"]["alamo"])            # carried
        self.assertEqual(len(doc["lakes"]["saguaro"]["tips"]), 1)                   # stale one dropped
        self.assertEqual(doc["lakes"]["roosevelt"], {"tips": []})                   # fresh run: none now
        self.assertIn("quotaExceeded", err)

    def test_everything_failing_writes_nothing(self):
        self.out.parent.mkdir(parents=True)
        self.out.write_text(json.dumps(dict(fixture("social_reports_valid.json"), generated="2026-12-13T00:00:00Z")))
        before = self.out.read_bytes()
        rc, _ = run_quiet(ENV, out=self.out, now=NOW, http=FakeHttp(fail_lakes=list(sr.LAKES)))
        self.assertEqual(rc, 0)
        self.assertEqual(self.out.read_bytes(), before)

    def test_summarizer_failure_never_raises(self):
        rc, err = run_quiet(ENV, out=self.out, now=NOW, http=FakeHttp(llm_fail=True))
        self.assertEqual(rc, 0)
        doc = json.loads(self.out.read_text())  # the 6 lakes with no posts still succeeded
        self.assertEqual(doc["lakes"]["saguaro"], {"tips": []})

    def test_http_errors_are_scrubbed(self):
        h = sr.Http(secrets=[FAKE_YT])
        self.assertEqual(h.scrub(f"GET ...?key={FAKE_YT} failed"), "GET ...?key=*** failed")

    def test_x_adapter_disabled_by_default_and_stub(self):
        x = sr.XAdapter()
        self.assertFalse(x.enabled({}))
        self.assertFalse(x.enabled({"SOCIAL_X_ENABLED": "true"}))      # no token
        self.assertFalse(x.enabled({"X_BEARER_TOKEN": "t"}))            # not switched on
        self.assertTrue(x.enabled({"SOCIAL_X_ENABLED": "true", "X_BEARER_TOKEN": "t"}))
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(x.search("saguaro", SINCE, NOW), [])
        self.assertTrue(issubclass(sr.XAdapter, sr.SourceAdapter))
        self.assertTrue(issubclass(sr.YouTubeAdapter, sr.SourceAdapter))

    def test_lakes_match_the_site(self):
        refresh_src = (ROOT / "scripts" / "refresh.py").read_text(encoding="utf-8")
        m = re.search(r"^LAKES7 = (\[.*?\])", refresh_src, re.M)
        self.assertEqual(sr.LAKE_KEYS, json.loads(m.group(1).replace("'", '"')))
        self.assertEqual(sorted(sr.PAGE_TO_KEY), PAGES)
        keys = [l["key"] for l in json.loads((ROOT / "lakes.json").read_text())["lakes"]]
        self.assertEqual(sorted(keys), sorted(sr.LAKE_KEYS))


class Workflow(unittest.TestCase):
    def setUp(self):
        self.wf = (ROOT / ".github" / "workflows" / "daily-refresh.yml").read_text(encoding="utf-8")
        steps = re.split(r"\n      - ", self.wf)
        self.step = next(s for s in steps if s.startswith("name: Social reports"))
        self.names = [re.match(r"(?:name: )?(.*)", s).group(1) for s in steps]

    def test_gated_on_repo_variable_default_off(self):
        m = re.search(r"^        if: (.*)$", self.step, re.M)
        self.assertIsNotNone(m)
        self.assertIn("vars.SOCIAL_REPORTS_ENABLED == 'true'", m.group(1))
        self.assertIn("steps.guard.outputs.skip != 'true'", m.group(1))
        self.assertNotIn("||", m.group(1))  # no other way in
        self.assertNotIn("secrets.", m.group(1))  # GitHub Actions rejects secrets.* in step if:

    def test_never_fails_the_workflow(self):
        self.assertRegex(self.step, r"\n        continue-on-error: true\n")
        self.assertRegex(self.step, r"python3 scripts/social_reports\.py \|\| ")
        self.assertRegex(self.step, r"timeout-minutes: \d+")

    def test_keys_only_from_secrets(self):
        self.assertIn("YOUTUBE_API_KEY: ${{ secrets.YOUTUBE_API_KEY }}", self.step)
        self.assertIn("OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}", self.step)
        self.assertIn('if [ -z "${YOUTUBE_API_KEY:-}" ] || [ -z "${OPENAI_API_KEY:-}" ]; then', self.step)
        self.assertNotRegex(self.step, r"(?i)echo .*secrets\.")

    def test_runs_after_refresh_before_commit_and_is_committed(self):
        i = self.names.index(next(n for n in self.names if n.startswith("Social reports")))
        self.assertEqual(self.names[i - 1], "Refresh data (fails loudly, writes nothing on error)")
        self.assertEqual(self.names[i + 1], "Commit if changed")
        self.assertIn("if [ -e data/social_reports.json ]; then git add -A -- data/social_reports.json; fi", self.wf)

    def test_no_data_file_committed_while_off(self):
        self.assertFalse((ROOT / "data" / "social_reports.json").exists())


class PageHook(unittest.TestCase):
    def site(self, flag, data="social_reports_valid.json"):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        shutil.copytree(ROOT / "lake", d / "lake")
        (d / "paid" / "js").mkdir(parents=True)
        cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
        cfg = re.sub(r"^(\s*SHOW_SOCIAL_REPORTS\s*:\s*)\w+(\s*,)",
                     lambda m: m.group(1) + ("true" if flag else "false") + m.group(2), cfg, flags=re.M)
        (d / "paid" / "js" / "paid-config.js").write_text(cfg, encoding="utf-8")
        if data:
            (d / "data").mkdir()
            shutil.copy(FIX / data, d / "data" / "social_reports.json")
        return d

    def main(self, d, *extra):
        with contextlib.redirect_stdout(io.StringIO()):
            hook.main(["--site-dir", str(d), *extra], now=NOW)

    def page(self, d, slug):
        return (d / "lake" / "az" / slug / "index.html").read_text(encoding="utf-8")

    def test_shipped_flag_is_off(self):
        cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
        self.assertRegex(cfg, r"\n  SHOW_SOCIAL_REPORTS: false,\n")
        self.assertFalse(hook.flag_on(cfg))
        self.assertTrue(hook.flag_on("  SHOW_SOCIAL_REPORTS: true,\n"))
        for v in ["false", "'true'", "1", "TRUE"]:
            self.assertFalse(hook.flag_on(f"  SHOW_SOCIAL_REPORTS: {v},\n"), v)

    def test_repo_lake_pages_carry_no_block(self):
        for s in PAGES:
            self.assertNotIn("b4u-social-reports", self.page(ROOT, s))

    def test_flag_off_pages_byte_identical(self):
        d = self.site(False)
        before = {p: p.read_bytes() for p in hook.lake_pages(d)}
        self.assertEqual(len(before), 7)
        self.main(d)
        for p, b in before.items():
            self.assertEqual(p.read_bytes(), b, p)
            self.assertEqual(b, (ROOT / p.relative_to(d)).read_bytes())

    def test_flag_on_renders_credited_tips(self):
        d = self.site(True)
        self.main(d)
        h = self.page(d, "saguaro")
        self.assertEqual(h.count("<!--b4u-social-reports-->"), 1)
        self.assertIn("What&#x27;s working (from local anglers)", h)
        self.assertIn('href="https://www.youtube.com/watch?v=sag1AAAAAA1" target="_blank" rel="noopener noreferrer nofollow"', h)
        self.assertIn("Desert Bass &lt;Diaries&gt; &amp; Co on YouTube · Dec 12", h)  # escaped creator credit
        self.assertIn("(Largemouth bass)", h)
        self.assertNotIn("sag2BBBBBB2", h)  # 25 days old: not shown
        self.assertLess(h.index("data-social-reports"), h.index("<h2>About Saguaro Lake</h2>"))
        self.assertLess(h.index("data-upcoming-tournaments"), h.index("data-social-reports"))
        self.assertIn("youtu.be/alm1HHHHHH1", self.page(d, "alamo"))
        # Roosevelt's only tip names the inflow (app-only on the free site): no block at all
        self.assertNotIn("b4u-social-reports", self.page(d, "roosevelt"))
        for s in ("apache", "bartlett", "canyon", "lake-pleasant"):  # no tips: page untouched
            self.assertEqual(self.page(d, s), self.page(ROOT, s))

    def test_flag_on_idempotent_and_flag_off_restores(self):
        d = self.site(True)
        self.main(d)
        once = {s: self.page(d, s) for s in PAGES}
        self.main(d)
        self.assertEqual({s: self.page(d, s) for s in PAGES}, once)
        cfg = d / "paid" / "js" / "paid-config.js"
        cfg.write_text(cfg.read_text().replace("SHOW_SOCIAL_REPORTS: true,", "SHOW_SOCIAL_REPORTS: false,"))
        self.main(d)
        for p in hook.lake_pages(d):
            self.assertEqual(p.read_bytes(), (ROOT / p.relative_to(d)).read_bytes())

    def test_flag_on_without_valid_data_changes_nothing(self):
        for data in (None, "llm_saguaro.json"):
            d = self.site(True, data)
            self.main(d)
            for p in hook.lake_pages(d):
                self.assertEqual(p.read_bytes(), (ROOT / p.relative_to(d)).read_bytes())

    def test_force_on_preview(self):
        d = self.site(False)
        self.main(d, "--force-on")
        self.assertIn("data-social-reports", self.page(d, "saguaro"))

    def test_block_respects_product_rules(self):
        block = hook.render_block(fixture("social_reports_valid.json")["lakes"]["saguaro"]["tips"])
        low = block.lower()
        for bad in ("water temp", "temperature", "by claude", "by antigravity", "by b4u.fish", "<script", "video"):
            self.assertNotIn(bad, low)
        self.assertIn("min-height:44px", block)
        self.assertEqual(hook.render_block([]), "")

    def test_metric_tips_filtered_from_free_pages(self):
        doc = fixture("social_reports_valid.json")
        doc["lakes"]["saguaro"]["tips"][0]["text"] = "Work a Ned rig 5 meters deep on rocky points near the marina."
        self.assertEqual(hook.page_tips(doc, "saguaro", NOW), [])

    def test_flag_on_pages_pass_site_audit_lake_checks(self):
        sys.path.insert(0, str(ROOT / "tests"))
        import site_audit  # noqa: E402
        d = self.site(True)
        self.main(d)
        site_audit._PAGES.clear()
        self.assertEqual(site_audit.lake_issues(d), [])

    def test_build_site_runs_the_hook(self):
        sh = (ROOT / "scripts" / "build_site.sh").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/social_reports_hook.py --site-dir _site", sh)
        self.assertLess(sh.index("social_reports_hook.py"), sh.rindex("deployed-hash.txt"))


class Hardening(unittest.TestCase):
    """Dec 18 2026 review: junk from either API, odd summarizer replies and slow or failing runs."""

    GOOD = "Drop-shot green pumpkin plastics along 20 ft bluff walls at first light."

    def raw(self, it, **kw):
        t = {"text": self.GOOD, "species": "bass", "technique": "lure", "ref": it.ref, "about_this_lake": True,
             "confidence": "high"}
        t.update(kw)
        return [t]

    def select(self, **kw):
        it = item("Saguaro Lake bass", "Arizona fishing report")
        with contextlib.redirect_stderr(io.StringIO()):
            return sr.select_tips("saguaro", self.raw(it, **kw), [it], NOW)

    def test_good_tip_baseline(self):
        self.assertEqual(len(self.select()), 1)

    def test_only_a_zero_to_one_score_or_a_word_counts_as_confidence(self):
        for good in ("high", "medium", " High ", 0.7, 0.95, 1, 1.0):
            self.assertEqual(len(self.select(confidence=good)), 1, good)
        for bad in (float("nan"), float("inf"), 95, 7, -1, 0.69, "low", "sure", None, True, [0.9], {"v": 1}):
            self.assertEqual(self.select(confidence=bad), [], repr(bad))

    def test_non_string_fields_from_the_summarizer_are_dropped(self):
        for kw in ({"text": [self.GOOD]}, {"text": {"t": self.GOOD}}, {"text": 12345678901234567890},
                   {"species": ["largemouth bass"]}, {"species": {"a": 1}}, {"species": 7},
                   {"technique": ["lure"]}, {"technique": 1}, {"ref": ["youtube:vid0000001"]}, {"ref": 5},
                   {"about_this_lake": "true"}, {"about_this_lake": 1}):
            self.assertEqual(self.select(**kw), [], kw)

    def test_water_warmth_wording_is_dropped_like_the_word_itself(self):
        it = item("Saguaro Lake bass", "Arizona")
        for text in ("Bass hold deep in the cold water; drag a jig on main-lake points.",
                     "Fish shallow flats with a jig once the water warms up after lunch.",
                     "Throw a jerkbait over points now that the water has cooled off.",
                     "Slow-roll a swimbait in the warmer water at the backs of coves.",
                     "Cooling waters push shad to the points; throw a crankbait there.",
                     "Bass sit on the thermocline; drop-shot the deep points.",
                     "Surface temp is up, so throw topwater on rocky points."):
            self.assertEqual(sr.tip_problem(text, "bass", it), "temperature", text)
        for text in ("Fish clear water on rocky points with a drop shot at first light.",
                     "After a cold front, slow down and drag a jig on deep points.",
                     "Hot bite at dawn on topwater poppers around the marina docks.",
                     "Work shallow water along the tules with a white spinnerbait."):
            self.assertIsNone(sr.tip_problem(text, "bass", it), text)

    def test_junk_api_replies_never_raise(self):
        for doc in ([], "x", 5, {"items": "x"}, {"items": {"a": 1}}, {"items": [{"id": "abcdefgh1", "snippet": []}]},
                    {"items": [{"id": "abcdefgh1", "snippet": "s"}]},
                    {"items": [{"id": "abcdefgh1", "snippet": {"publishedAt": 5, "channelTitle": "C", "title": "T"}}]},
                    {"items": [{"id": "abcdefgh1", "snippet": {"publishedAt": "2026-12-12T15:04:00Z", "title": "T",
                                                               "channelTitle": "C", "defaultLanguage": 7}}]}):
            self.assertEqual(sr.parse_videos(doc, SINCE, NOW), [], doc)

        class Junk:
            def __init__(self, res):
                self.res = res

            def get_json(self, url, params):
                return self.res

        for res in (None, [], "x", {"items": "x"}, {"items": [None, 1, "a", {"id": "x"}, {"id": {"videoId": 5}}]}):
            self.assertEqual(sr.YouTubeAdapter(Junk(res), FAKE_YT).search("saguaro", SINCE, NOW), [], res)

    def test_schema_number_must_be_the_integer_one(self):
        for bad in (1.0, "1", None, [1], True, 0, 2):
            self.assertNotEqual(sr.validate(dict(fixture("social_reports_valid.json"), schema=bad)), [], repr(bad))

    def test_validate_never_raises_on_junk(self):
        good = fixture("social_reports_valid.json")
        junk = [None, 1, "x", [], {}, {"a": 1}, [[]], 1.5, True]
        for j in junk:
            self.assertNotEqual(sr.validate(j), [], repr(j))
            for path in ("lakes", "lakes.saguaro", "lakes.saguaro.tips", "lakes.saguaro.tips.0",
                         "lakes.saguaro.tips.0.text", "lakes.saguaro.tips.0.species", "lakes.saguaro.tips.0.source",
                         "lakes.saguaro.tips.0.source.platform", "lakes.saguaro.tips.0.source.creator",
                         "lakes.saguaro.tips.0.source.url", "lakes.saguaro.tips.0.source.published", "generated"):
                d = json.loads(json.dumps(good))
                node, parts = d, path.split(".")
                for part in parts[:-1]:
                    node = node[int(part)] if part.isdigit() else node[part]
                last = parts[-1]
                node[int(last) if last.isdigit() else last] = j
                errs = sr.validate(d)  # must answer, never raise, whatever sits anywhere in the file
                self.assertIsInstance(errs, list)
                if not isinstance(j, (str, dict, list)) or path.endswith(("source", "tips.0", "saguaro", "generated")):
                    self.assertNotEqual(errs, [], (path, j))

    def test_time_budget_stops_new_lakes_and_keeps_their_previous_tips(self):
        prev = fixture("social_reports_valid.json")
        ticks = iter([0, 0, 10, 500, 500, 500, 500, 500])  # start, then one reading per lake

        class Adapter(sr.SourceAdapter):
            platform = "youtube"
            seen = []

            def search(self, lake_key, since, now):
                self.seen.append(lake_key)
                return []

        with contextlib.redirect_stderr(io.StringIO()) as err:
            doc, ok = sr.build_report([Adapter()], sr.Summarizer(), NOW, prev, budget_s=200,
                                      clock=lambda: next(ticks))
        self.assertEqual(Adapter.seen, ["pleasant", "roosevelt"])  # the other 5 never called the API
        self.assertEqual(ok, 2)
        self.assertEqual(doc["lakes"]["alamo"], prev["lakes"]["alamo"])  # carried over, still fresh
        self.assertEqual(len(doc["lakes"]["saguaro"]["tips"]), 1)         # its stale tip is not carried
        self.assertEqual(sr.validate(doc), [])
        self.assertIn("time budget used up", err.getvalue())
        self.assertLess(sr.TIME_BUDGET_S + 3 * sr.HTTP_TIMEOUT_S, 5 * 60)  # inside the workflow's 5 minutes

    def test_unexpected_errors_are_scrubbed_and_one_lake_only(self):
        class Boom(sr.SourceAdapter):
            platform = "youtube"

            def search(self, lake_key, since, now):
                if lake_key == "canyon":
                    raise RuntimeError(f"bad url ...key={FAKE_YT}")
                return []

        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        rc, err = run_quiet(ENV, out=d / "data" / "social_reports.json", now=NOW, http=FakeHttp(), adapters=[Boom()])
        self.assertEqual(rc, 0)
        self.assertNotIn(FAKE_YT, err)
        self.assertIn("canyon: source/summary failed (RuntimeError", err)
        self.assertEqual(len(json.loads((d / "data" / "social_reports.json").read_text())["lakes"]), 7)

    def test_unwritable_output_exits_zero_and_leaves_no_temp_file(self):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        (d / "data").mkdir()
        out = d / "data" / "social_reports.json"
        out.mkdir()  # a directory where the file should go: os.replace fails
        rc, err = run_quiet(ENV, out=out, now=NOW, http=FakeHttp())
        self.assertEqual(rc, 0)
        self.assertIn("could not write", err)
        self.assertEqual([p.name for p in (d / "data").iterdir()], ["social_reports.json"])

    def test_cli_exits_zero_whatever_happens(self):
        real = sr.run
        self.addCleanup(setattr, sr, "run", real)

        def boom(*a, **kw):
            raise RuntimeError("boom")

        sr.run = boom
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(sr.main([]), 0)
        self.assertIn("unexpected error RuntimeError", err.getvalue())

    def test_hook_error_never_fails_the_site_build(self):
        real = hook._run
        self.addCleanup(setattr, hook, "_run", real)

        def boom(*a, **kw):
            raise RuntimeError("boom")

        hook._run = boom
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(hook.main(["--site-dir", "/nonexistent"]), 0)
        self.assertIn("skipped after an error", out.getvalue())


class FlagOffIdenticalToMain(unittest.TestCase):
    """With every flag off (what ships) the published site is main's site: the only publishable file this
    feature touches is paid/js/paid-config.js, and only to add the `SHOW_SOCIAL_REPORTS: false` line."""

    # scripts/build_site.sh never publishes these (its rsync excludes).
    UNPUBLISHED = (".github/", "scripts/", "docs/", "tests/", "worker/", "tools/", "ops/", "netlify/", "paid/test/",
                   "paid/topo/")

    def test_hook_with_shipped_flag_changes_no_file_in_the_site(self):
        d = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        shutil.copytree(ROOT / "lake", d / "lake")
        shutil.copytree(ROOT / "paid" / "js", d / "paid" / "js")
        for f in ROOT.glob("*.json"):
            shutil.copy(f, d / f.name)
        shutil.copy(ROOT / "index.html", d / "index.html")
        # Even a valid data file must change nothing while the flag is off.
        (d / "data").mkdir()
        shutil.copy(FIX / "social_reports_valid.json", d / "data" / "social_reports.json")
        snap = lambda: {str(p.relative_to(d)): p.read_bytes() for p in sorted(d.rglob("*")) if p.is_file()}  # noqa: E731
        before = snap()
        self.assertGreater(len(before), 20)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(hook.main(["--site-dir", str(d)], now=NOW), 0)
        self.assertEqual(snap(), before)
        self.assertIn("social reports hook: off, 0 lake page(s) changed", out.getvalue())

    def test_no_report_data_or_flag_is_on_in_the_repo(self):
        self.assertFalse((ROOT / "data").exists())  # no generated data file ships while the feature is off
        cfg = (ROOT / "paid" / "js" / "paid-config.js").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"SHOW_SOCIAL_REPORTS\s*:\s*(\w+)", cfg), ["false"])
        wf = (ROOT / ".github" / "workflows" / "daily-refresh.yml").read_text(encoding="utf-8")
        self.assertNotRegex(wf, r"(?m)^\s*SOCIAL_REPORTS_ENABLED\s*:")  # never set in the workflow itself

    def test_branch_changes_no_published_file_except_the_off_flag(self):
        import subprocess

        def git(*a):
            return subprocess.run(["git", "-C", str(ROOT), *a], capture_output=True, text=True, timeout=60)

        base = git("merge-base", "origin/main", "HEAD")
        if base.returncode != 0 or not base.stdout.strip():
            self.skipTest("no git checkout with origin/main here")
        base = base.stdout.strip()
        changed = [f for f in git("diff", "--name-only", base, "HEAD").stdout.split("\n") if f]
        published = [f for f in changed if not f.startswith(self.UNPUBLISHED) and not f.endswith((".md", ".py"))]
        self.assertLessEqual(set(published), {"paid/js/paid-config.js"}, published)
        if published:  # (empty once this branch is merged: then main itself is the baseline)
            diff = git("diff", "-U0", base, "HEAD", "--", "paid/js/paid-config.js").stdout
            added = [l[1:] for l in diff.split("\n") if l.startswith("+") and not l.startswith("+++")]
            removed = [l for l in diff.split("\n") if l.startswith("-") and not l.startswith("---")]
            self.assertEqual(removed, [])
            code = [l.strip() for l in added if l.strip() and not l.strip().startswith("//")]
            self.assertEqual(code, ["SHOW_SOCIAL_REPORTS: false,"])


if __name__ == "__main__":
    unittest.main()
