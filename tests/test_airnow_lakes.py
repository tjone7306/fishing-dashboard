"""The "Air now" box follows the selected lake on the homepage, and is on every lake page.

Runs the real airnow.js in node against a small stand-in page whose box is the one parsed out of the
real index.html / lake/az/<slug>/index.html (no browser, no network; skipped without node). The
stand-in weather.json gives every lake its own station, reading and forecast, so a label or number
borrowed from another lake fails. Age rules and label formats: tests/test_airnow.py.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import unittest
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, str(ROOT / "scripts"))
import refresh  # noqa: E402

NODE = shutil.which("node")
NOW = datetime.fromisoformat("2026-12-15T07:05:00-07:00")
FULL_NAME = {slug: name for slug, name, _ in refresh.GUIDE_NAV}
LAKES = {key: FULL_NAME[refresh.GUIDE[key]] for key in refresh.LAKES7}  # weather.json key -> full name
BOX_RE = re.compile(r'<(div|li) class="hx-now"([^>]*)>(.*?)</\1>', re.S)


def reading(i):
    """The i-th lake's (observed temp, forecast temp): all 14 numbers differ."""
    return 30 + i, 60 + i


def weather(obs_age_min=20, skip=()):
    lakes = []
    for i, key in enumerate(LAKES):
        if key in skip:
            continue
        obs, fc = reading(i)
        lakes.append({
            "key": key, "station": {"id": f"ST{i}", "name": f"{key.upper()} STATION", "distance_mi": 10.0 + i},
            "observed": {"time": (NOW - timedelta(minutes=obs_age_min)).isoformat(), "temp_f": obs, "sky": "Overcast"},
            "hourly": [{"time": f"2026-12-15T{h:02d}:00:00-07:00", "temp_f": fc, "short": "Sunny"}
                       for h in (6, 7, 8, 9)]})
    return {"generated_at": NOW.isoformat(), "lakes": lakes}


def observed(key):
    i = list(LAKES).index(key)
    return [f"Air now near {LAKES[key]}", f"{reading(i)[0]}°",
            f"6:45 AM · {key.capitalize()} Station stn, {10 + i} mi", "forecast: sunny"]


def forecast(key, hour="7 AM"):
    i = list(LAKES).index(key)
    return [f"Air now near {LAKES[key]}", f"{reading(i)[1]}°", f"forecast, {hour}", "forecast: sunny"]


def dash(key):
    return [f"Air now near {LAKES[key]}", "—", "", ""]


HARNESS = r"""
const fs=require('fs'),vm=require('vm');
const o=JSON.parse(fs.readFileSync(0,'utf8'));
let now=o.now; const RealDate=Date;
class FakeDate extends RealDate{constructor(...a){a.length?super(...a):super(now);} static now(){return now;}}
const on={},ticks=[],store=Object.assign({},o.saved||{});
const listen=(t,f)=>{(on[t]=on[t]||[]).push(f);};
const fire=(t,e)=>(on[t]||[]).forEach(f=>f(e||{}));
const kids={}; o.classes.forEach(c=>{kids['.'+c]={textContent:c==='hx-now-k'?o.label:c==='hx-now-t'?'—':''};});
const attrs=Object.assign({},o.attrs);
const box={getAttribute:n=>n in attrs?attrs[n]:null,setAttribute:(n,v)=>{attrs[n]=v;},
  hasAttribute:n=>n in attrs,querySelector:s=>kids[s]||null};
const location={hash:o.hash||''}; let fetches=0;
const answer=()=>{fetches++;return o.doc?Promise.resolve({ok:true,json:()=>Promise.resolve(o.doc)}):Promise.reject(new Error('offline'));};
const window={addEventListener:listen};
if(o.shared){window.__b4uWxDoc=answer().then(r=>r.json());window.__b4uWxDoc.catch(()=>{});}
const ctx={window,location,console,Promise,JSON,Math,String,Object,Array,isNaN,isFinite,Date:FakeDate,fetch:answer,
  history:{state:null,replaceState:(s,t,u)=>{location.hash=u;}},
  setInterval:f=>{ticks.push(f);},localStorage:{getItem:k=>k in store?store[k]:null,setItem:(k,v)=>{store[k]=v;}},
  document:{querySelector:()=>box,addEventListener:listen}};
const shown=()=>['hx-now-k','hx-now-t','hx-now-lbl','hx-now-sky'].map(c=>kids['.'+c].textContent.replace(/ /g,' '));
const card=k=>({open:true,getAttribute:n=>n==='data-lake'?k:null});
const settle=()=>new Promise(r=>setImmediate(r));
(async()=>{
  const out=[]; vm.runInNewContext(fs.readFileSync(o.js,'utf8'),ctx);
  out.push(shown()); await settle(); await settle(); out.push(shown());
  for(const [act,v] of o.steps||[]){
    if(act==='hash'){location.hash=v;fire('hashchange');}
    if(act==='tap')fire('click',{target:{closest:()=>({parentElement:card(v)})}});
    if(act==='open')fire('toggle',{target:card(v)});
    if(act==='minutes'){now+=v*60000;ticks.forEach(f=>f());}
    out.push(shown());
  }
  process.stdout.write(JSON.stringify({out,fetches,store,hash:location.hash}));
})();
"""


def page_box(rel):
    """The one Air now box of a page: (attributes, inner html)."""
    found = BOX_RE.findall((ROOT / rel).read_text(encoding="utf-8"))
    assert len(found) == 1, f"{rel}: {len(found)} Air now boxes"
    _, attrs, inner = found[0]
    return {a: v for a, v in re.findall(r'([a-z-]+)(?:="([^"]*)")?', attrs)}, inner


def run(rel, **opts):
    """Load a page's box with airnow.js; out[0] = before the data, out[1] = loaded, then one per step."""
    attrs, inner = page_box(rel)
    opts = {"js": str(ROOT / "airnow.js"), "now": int(NOW.timestamp() * 1000), "attrs": attrs,
            "classes": re.findall(r'class="(hx-now-(?:k|t|lbl|sky))"', inner),
            "label": re.search(r'class="hx-now-k">([^<]*)<', inner).group(1), **opts}
    r = subprocess.run([NODE, "-e", HARNESS], input=json.dumps(opts), capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


@unittest.skipUnless(NODE, "node not installed")
class HomeFollowsSelectedLake(unittest.TestCase):
    def home(self, **opts):
        return run("index.html", shared=True, **{"doc": weather(), **opts})

    def test_no_hash_shows_the_default_lake(self):
        r = self.home()
        self.assertEqual(r["out"], [dash("saguaro"), observed("saguaro")])
        self.assertEqual(r["fetches"], 1)  # shares the 7-Day Outlook request

    def test_hash_on_load_each_lake(self):
        for key in LAKES:
            with self.subTest(lake=key):
                # The label is right before the data arrives too, with a dash (not another lake's number).
                self.assertEqual(self.home(hash=f"#lake-{key}")["out"], [dash(key), observed(key)])

    def test_lake_change_by_hash_each_lake(self):
        r = self.home(steps=[["hash", f"#lake-{k}"] for k in LAKES])
        self.assertEqual(r["out"][2:], [observed(k) for k in LAKES])

    def test_lake_change_by_card(self):
        r = self.home(steps=[["tap", "roosevelt"], ["open", "bartlett"], ["tap", "alamo"]])
        self.assertEqual(r["out"][2:], [observed("roosevelt"), observed("bartlett"), observed("alamo")])
        self.assertEqual(r["hash"], "#lake-alamo")  # so Back from the lake page shows the lake again

    def test_other_hashes(self):
        for h in ("#apps", "#lake-links", "#lake-constructor", "#lake-"):
            self.assertEqual(self.home(hash=h)["out"][1], observed("saguaro"), h)
        r = self.home(hash="#lake-apache", steps=[["hash", "#apps"], ["hash", ""]])
        self.assertEqual(r["out"][1:], [observed("apache"), observed("apache"), observed("saguaro")])

    def test_stale_reading_uses_the_selected_lakes_forecast(self):
        r = self.home(doc=weather(obs_age_min=91), steps=[["hash", f"#lake-{k}"] for k in LAKES])
        self.assertEqual(r["out"][2:], [forecast(k) for k in LAKES])

    def test_lake_missing_from_the_feed_is_a_dash(self):
        r = self.home(doc=weather(skip=("canyon",)), steps=[["hash", "#lake-canyon"], ["hash", "#lake-apache"]])
        self.assertEqual(r["out"][2:], [dash("canyon"), observed("apache")])

    def test_reading_ages_out_while_the_page_stays_open(self):
        r = self.home(hash="#lake-pleasant", steps=[["minutes", 70], ["minutes", 1], ["minutes", 300]])
        self.assertEqual(r["out"][2:], [observed("pleasant"), forecast("pleasant", "8 AM"), dash("pleasant")])

    def test_offline_uses_the_same_lakes_saved_copy(self):
        saved = self.home()["store"]
        steps = [["hash", f"#lake-{k}"] for k in LAKES]
        self.assertEqual(self.home(doc=None, saved=saved, steps=steps)["out"][2:], [observed(k) for k in LAKES])
        later = int((NOW + timedelta(minutes=80)).timestamp() * 1000)
        self.assertEqual(self.home(doc=None, saved=saved, now=later, steps=steps)["out"][2:],
                         [forecast(k, "8 AM") for k in LAKES])
        self.assertEqual(self.home(doc=None, steps=steps)["out"][2:], [dash(k) for k in LAKES])


@unittest.skipUnless(NODE, "node not installed")
class LakePageBox(unittest.TestCase):
    def test_each_page_shows_its_own_lake(self):
        for key in LAKES:
            with self.subTest(lake=key):
                rel = f"lake/az/{refresh.GUIDE[key]}/index.html"
                r = run(rel, doc=weather())
                self.assertEqual(r["out"], [dash(key), observed(key)])  # time + station label
                self.assertEqual(r["fetches"], 1)
                self.assertEqual(run(rel, doc=weather(obs_age_min=91))["out"][1], forecast(key))
                self.assertEqual(run(rel, doc=None)["out"][1], dash(key))
                # A lake page is about one lake: a hash does not change it.
                self.assertEqual(run(rel, doc=weather(), hash="#lake-pleasant")["out"][1], observed(key))


class Markup(unittest.TestCase):
    def test_lake_names_agree_with_the_generator(self):
        js = (ROOT / "airnow.js").read_text(encoding="utf-8")
        block = re.search(r"var LAKE_NAMES = \{(.*?)\};", js, re.S).group(1)
        self.assertEqual(dict(re.findall(r"(\w+): '([^']+)'", block)), LAKES)

    def test_homepage_cards_have_the_hash_ids(self):
        home = (ROOT / "index.html").read_text(encoding="utf-8")
        for key in LAKES:
            self.assertRegex(home, rf'<details [^>]*data-lake="{key}"[^>]* id="lake-{key}"')
        self.assertEqual(home.count('src="/airnow.js"'), 1)
        self.assertIn("window.__b4uWxDoc = fetch(WX_URL", home)

    def test_lake_page_box_is_next_to_the_forecast_hi_lo(self):
        for key, name in LAKES.items():
            text = (ROOT / "lake/az" / refresh.GUIDE[key] / "index.html").read_text(encoding="utf-8")
            self.assertRegex(text, r'<!--/lake-airnow-->\s*<li><span class="k">Local forecast hi / lo</span>', key)
            self.assertEqual(text.count('src="/airnow.js"'), 1, key)
            self.assertIn(f"Air now near {name}<", text)

    def test_generator_puts_the_box_back(self):
        """A refresh re-renders the block from scratch, whatever is between its markers."""
        for key, name in LAKES.items():
            text = (ROOT / "lake/az" / refresh.GUIDE[key] / "index.html").read_text(encoding="utf-8")
            emptied, found = refresh.set_block(text, "lake-airnow", "")
            self.assertTrue(found and 'id="lake-airnow"' not in emptied, key)
            again, _ = refresh.set_block(emptied, "lake-airnow", refresh.guide_airnow_html(refresh.GUIDE[key], name))
            self.assertEqual(again, text, key)

    def test_never_mentions_water_temperature(self):
        files = ["airnow.js", "index.html"] + [f"lake/az/{s}/index.html" for s in refresh.GUIDE.values()]
        for rel in files:
            self.assertNotRegex((ROOT / rel).read_text(encoding="utf-8").lower(), r"water[ -]temp", rel)


if __name__ == "__main__":
    unittest.main()
