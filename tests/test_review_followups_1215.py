"""Follow-ups from the AGY web review (y-web-agy-review, Dec 15 2026).

Finding 5: the 7-day grid's phone space reservation must be dropped when no forecast renders.
All checks are offline (node runs the page's own 7-day script against a tiny fake DOM).
"""
import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")


def read(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


def seven_day_script():
    home = read("index.html")
    start = home.index("// --- 7-Day Outlook (National Weather Service")
    body_start = home.index("(function(){", start)
    end = home.index("\n})();", body_start) + len("\n})();")
    return home[body_start:end]


HARNESS = r"""
const SRC = require('fs').readFileSync(0, 'utf8');
const CFG = JSON.parse(process.argv[1]);
function mkEl(id){
  const cls = new Set();
  return {id, _html:'', textContent:'', style:{}, parentNode:null,
    classList:{add:c=>cls.add(c), remove:c=>cls.delete(c), contains:c=>cls.has(c), _set:cls},
    set innerHTML(v){ this._html = v; }, get innerHTML(){ return this._html; },
    querySelector(){ return {classList:{add(){}}}; }, querySelectorAll(){ return []; },
    insertBefore(){}, appendChild(){}, setAttribute(){}};
}
const els = {'fcst-7day': mkEl('fcst-7day'), 'fcst-pick-summary': mkEl('fcst-pick-summary')};
els['fcst-7day'].parentNode = mkEl('card');
if (CFG.bs) { els['bs-data'] = mkEl('bs-data'); els['bs-data'].textContent = JSON.stringify(CFG.bs); }
global.window = {};
global.document = {getElementById: id => els[id] || null, createElement: () => mkEl(''),
  dispatchEvent(){}, addEventListener(){}};
global.CustomEvent = function(){};
global.localStorage = {getItem: () => null, setItem(){}};
global.fetch = () => Promise.reject(new Error('offline (test fake)'));
eval(SRC);
setTimeout(() => {
  const g = els['fcst-7day'];
  process.stdout.write(JSON.stringify({none: g.classList.contains('fcst-none'), html: g.innerHTML}));
}, 50);
"""


class SevenDayEmptyStateTests(unittest.TestCase):
    def test_css_drops_reservation_when_no_forecast(self):
        home = read("index.html")
        css = home[home.index("#fcst-7day{min-height:215px}"):]
        css = css[:css.index("</style>")]
        # The release rule comes after the phone reservation and outranks it (id + class beats id).
        self.assertIn("#fcst-7day.fcst-none{min-height:0}", css)
        self.assertLess(css.index("@media (max-width:420px){#fcst-7day{min-height:634px}}"),
                        css.index("#fcst-7day.fcst-none{min-height:0}"))

    def test_show_nothing_marks_grid_and_renders_clear_it(self):
        src = seven_day_script()
        body = src[src.index("function showNothing(){"):]
        body = body[:body.index("\n  }\n")]
        self.assertIn("grid.classList.add('fcst-none')", body)
        for fn in ("function renderByDay(bd){", "function renderDaily(dly){"):
            f = src[src.index(fn):]
            f = f[:f.index("grid.innerHTML = html;")]
            self.assertIn("grid.classList.remove('fcst-none')", f, fn)

    def _run(self, cfg):
        if not NODE:
            self.skipTest("node not installed")
        out = subprocess.run([NODE, "-e", HARNESS, json.dumps(cfg)], input=seven_day_script(),
                             capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        return json.loads(out.stdout)

    def test_all_sources_down_releases_space(self):
        r = self._run({})
        self.assertTrue(r["none"], "grid must drop its reserved height when only the NWS link shows")
        self.assertIn("National Weather Service forecast", r["html"])

    def test_seeded_tiles_keep_reservation(self):
        days = [{"label": d, "high_f": 70 + i, "low_f": 50, "wind_mph": 5, "wind_dir": "N", "tier": "good"}
                for i, d in enumerate(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])]
        r = self._run({"bs": {"by_day": days}})
        self.assertFalse(r["none"])
        self.assertEqual(len(re.findall(r'class="fcst-tile"', r["html"])), 7)


if __name__ == "__main__":
    unittest.main()


class SatellitePageA11yTests(unittest.TestCase):
    """Finding 8: /satellite/ Leaflet zoom buttons were 30 px and the attribution link was 3.31:1."""

    def setUp(self):
        page = read("satellite/index.html")
        self.css = page[page.index("<style>"):page.index("</style>")]

    def test_zoom_buttons_are_44px(self):
        rule = re.search(r"\.leaflet-touch \.leaflet-bar a\.leaflet-control-zoom-out \{([^}]*)\}", self.css)
        self.assertIsNotNone(rule, "zoom button rule must also beat Leaflet's .leaflet-touch sizes")
        for decl in ("width: 44px", "height: 44px", "line-height: 44px"):
            self.assertIn(decl, rule.group(1))

    @staticmethod
    def _ratio(fg, bg):
        def lum(h):
            c = [int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)]
            c = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
        a, b = sorted((lum(fg), lum(bg)), reverse=True)
        return (a + 0.05) / (b + 0.05)

    def test_attribution_link_contrast_aa(self):
        self.assertIn(".leaflet-control-attribution { font-size: 12px;", self.css)
        self.assertIn("background: rgba(255,255,255,.92)", self.css)
        link = re.search(r"\.leaflet-control-attribution a \{ color: (#[0-9a-fA-F]{6}); \}", self.css).group(1)
        # Worst case: the .92 white panel over the page's darkest colour (#0b2a3a) blends to about #eaedef.
        self.assertGreaterEqual(self._ratio(link, "#eaedef"), 4.5)
