"""Offline tests for scripts/satellite.py using saved STAC fixtures and synthetic rasters.

Runs both when numpy/rasterio/PIL/requests are installed AND in stdlib-only Python (such as
local dev without geo deps) by installing minimal pure-Python shims only for missing third-
party modules, then cleanly restoring sys.modules in tearDownModule. Zero network access;
all filesystem writes stay inside TemporaryDirectory().
"""
from __future__ import annotations

import datetime as dt
import importlib
import json
import math
import os
import statistics
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures" / "scripts"
sys.path.insert(0, str(ROOT / "scripts"))


# ------------------------------------------------------------------ stdlib fallback shims
class _MiniArray:
    """Tiny pure-Python 1D/2D/3D ndarray subset sufficient for satellite.py unit tests."""

    def __init__(self, data):
        self._data = data

    @property
    def shape(self):
        s, cur = [], self._data
        while isinstance(cur, list):
            s.append(len(cur))
            cur = cur[0] if cur else None
        return tuple(s)

    @property
    def ndim(self):
        return len(self.shape)

    @property
    def size(self):
        p = 1
        for d in self.shape:
            p *= d
        return p

    def _flat(self, x=None):
        x = self._data if x is None else x
        if not isinstance(x, list):
            return [x]
        out = []
        for el in x:
            out.extend(self._flat(el))
        return out

    def copy(self):
        def cp(x):
            return [cp(e) for e in x] if isinstance(x, list) else x
        return _MiniArray(cp(self._data))

    def astype(self, dt_name):
        fn = bool if dt_name is bool else (float if "float" in str(dt_name) else int)
        return self._map(fn)

    def _map(self, fn):
        def rec(x):
            return [rec(e) for e in x] if isinstance(x, list) else fn(x)
        return _MiniArray(rec(self._data))

    def _bin(self, other, op):
        odata = other._data if isinstance(other, _MiniArray) else other

        def rec(a, b):
            if isinstance(a, list):
                if isinstance(b, list):
                    return [rec(x, y) for x, y in zip(a, b)]
                return [rec(x, b) for x in a]
            return op(a, b)
        return _MiniArray(rec(self._data, odata))

    def __eq__(self, o): return self._bin(o, lambda a, b: a == b)
    def __ne__(self, o): return self._bin(o, lambda a, b: a != b)
    def __gt__(self, o): return self._bin(o, lambda a, b: (not (isinstance(a, float) and math.isnan(a))) and a > b)
    def __lt__(self, o): return self._bin(o, lambda a, b: (not (isinstance(a, float) and math.isnan(a))) and a < b)
    def __and__(self, o): return self._bin(o, lambda a, b: bool(a) and bool(b))
    def __add__(self, o): return self._bin(o, lambda a, b: a + b)
    def __sub__(self, o): return self._bin(o, lambda a, b: a - b)
    def __mul__(self, o): return self._bin(o, lambda a, b: a * b)
    def __truediv__(self, o): return self._bin(o, lambda a, b: a / b)

    def sum(self):
        return sum(self._flat())

    def all(self):
        return all(self._flat())

    def __getitem__(self, idx):
        if isinstance(idx, _MiniArray):
            return _MiniArray([a for a, m in zip(self._flat(), idx._flat()) if m])
        if isinstance(idx, tuple) and len(idx) == 2:
            r, c = idx
            if isinstance(r, slice) and isinstance(c, slice):
                return _MiniArray([row[c] for row in self._data[r]])
            if isinstance(r, slice) and isinstance(c, _MiniArray):
                return _MiniArray([self._data[b]._flat() for b in range(len(self._data))])  # unused path
        return _MiniArray(self._data[idx]) if isinstance(self._data[idx], list) else self._data[idx]

    def __setitem__(self, idx, val):
        if isinstance(idx, _MiniArray):
            # 2D boolean mask assignment: out[mask] = arr[mask]
            flat_v = val._flat() if isinstance(val, _MiniArray) else [val] * int(idx.sum())
            it = iter(flat_v)
            for i, row in enumerate(idx._data):
                for j, m in enumerate(row):
                    if m:
                        self._data[i][j] = next(it)
            return
        if isinstance(idx, tuple) and len(idx) == 2 and idx[0] == slice(None) and isinstance(idx[1], _MiniArray):
            # 3D band assignment: out[:, mask] = arr[:, mask]
            mask = idx[1]._data
            src = val._data if isinstance(val, _MiniArray) else val
            for b in range(len(self._data)):
                it = iter(src[b]) if isinstance(src[b], list) else iter(src)
                for i, row in enumerate(mask):
                    for j, m in enumerate(row):
                        if m:
                            self._data[b][i][j] = next(it)
            return
        raise NotImplementedError(idx)


def _install_shims():
    """Install minimal stubs for missing geo/HTTP deps; return dict of originals to restore."""
    saved = {}
    need = []
    for name in ("numpy", "rasterio", "PIL", "requests"):
        try:
            __import__(name)
        except ImportError:
            need.append(name)

    if "numpy" in need:
        np_mod = types.ModuleType("numpy")
        np_mod.ndarray = _MiniArray
        np_mod.nan = float("nan")
        np_mod.array = lambda d: _MiniArray(d)
        np_mod.full = lambda shape, val: _MiniArray([[val] * shape[1] for _ in range(shape[0])])
        np_mod.isin = lambda a, vals: a._map(lambda x: x in vals)
        np_mod.where = lambda cond, x, y: _MiniArray(
            [xv if c else yv for c, xv, yv in zip(cond._flat(),
                                                  x._flat() if isinstance(x, _MiniArray) else [x] * cond.size,
                                                  y._flat() if isinstance(y, _MiniArray) else [y] * cond.size)]
        )
        np_mod.isfinite = lambda a: a._map(lambda x: isinstance(x, (int, float)) and math.isfinite(x))
        np_mod.median = lambda a: statistics.median(a._flat())
        np_mod.nanmedian = lambda a: (
            statistics.median([v for v in a._flat() if math.isfinite(v)])
            if any(math.isfinite(v) for v in a._flat()) else float("nan")
        )

        def _pad(arr, width, constant_values=False):
            h, w = arr.shape
            top = [[constant_values] * (w + 2 * width) for _ in range(width)]
            mid = [[constant_values] * width + list(row) + [constant_values] * width for row in arr._data]
            return _MiniArray(top + mid + [list(r) for r in top])

        def _any_all(arr, axis=0, fn=any):
            h, w = len(arr._data[0]), len(arr._data[0][0])
            return _MiniArray([[fn(arr._data[b][i][j] for b in range(len(arr._data))) for j in range(w)]
                               for i in range(h)])

        np_mod.pad = _pad
        np_mod.any = lambda a, axis=0: _any_all(a, axis=axis, fn=any)
        np_mod.all = lambda a, axis=0: _any_all(a, axis=axis, fn=all)
        saved["numpy"] = sys.modules.get("numpy")
        sys.modules["numpy"] = np_mod

    if "rasterio" in need:
        rio = types.ModuleType("rasterio")
        rio_enums = types.ModuleType("rasterio.enums")
        rio_feats = types.ModuleType("rasterio.features")
        rio_trans = types.ModuleType("rasterio.transform")
        rio_vrt = types.ModuleType("rasterio.vrt")

        class Resampling:
            nearest = "nearest"
            average = "average"
            bilinear = "bilinear"

        rio_enums.Resampling = Resampling
        rio_trans.from_bounds = lambda w, s, e, n, width, height: (w, s, e, n, width, height)
        rio_feats.rasterize = lambda *a, **k: _MiniArray([[1]])
        rio_vrt.WarpedVRT = object
        rio.open = lambda *a, **k: (_ for _ in ()).throw(AssertionError("rasterio.open called offline"))
        for k, m in (("rasterio", rio), ("rasterio.enums", rio_enums), ("rasterio.features", rio_feats),
                     ("rasterio.transform", rio_trans), ("rasterio.vrt", rio_vrt)):
            saved[k] = sys.modules.get(k)
            sys.modules[k] = m

    if "PIL" in need:
        pil = types.ModuleType("PIL")
        img_mod = types.ModuleType("PIL.Image")

        class FakeImage:
            def __init__(self, size=(1024, 768)):
                self.size = size

            def resize(self, new_size, resample=None):
                return FakeImage(new_size)

            def save(self, buf, fmt, quality=80, **kw):
                # Synthetic JPEG size proportional to area * quality
                w, h = self.size
                n = int((w * h) * (quality / 80.0) * 0.25)
                buf.write(b"\xff\xd8" + b"0" * n + b"\xff\xd9")

        img_mod.Image = FakeImage
        img_mod.LANCZOS = "LANCZOS"
        img_mod.fromarray = lambda arr, mode="RGB": FakeImage((10, 10))
        pil.Image = img_mod
        for k, m in (("PIL", pil), ("PIL.Image", img_mod)):
            saved[k] = sys.modules.get(k)
            sys.modules[k] = m

    if "requests" in need:
        req = types.ModuleType("requests")

        class RequestException(Exception):
            pass

        req.RequestException = RequestException
        req.request = lambda *a, **k: (_ for _ in ()).throw(AssertionError("requests.request called offline"))
        req.get = lambda *a, **k: (_ for _ in ()).throw(AssertionError("requests.get called offline"))
        saved["requests"] = sys.modules.get("requests")
        sys.modules["requests"] = req

    return saved


_SAVED_MODULES = None
sat = None


def setUpModule():
    global _SAVED_MODULES, sat
    _SAVED_MODULES = _install_shims()
    if "satellite" in sys.modules:
        sat = importlib.reload(sys.modules["satellite"])
    else:
        import satellite as _sat  # noqa: E402
        sat = _sat


def tearDownModule():
    if _SAVED_MODULES:
        for k, orig in _SAVED_MODULES.items():
            if orig is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = orig
        sys.modules.pop("satellite", None)


def _load_json(name: str):
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def _make_grid_2d(h: int, w: int, val):
    return sat.np.array([[val for _ in range(w)] for _ in range(h)])


class SatelliteProviderAndGroupingTests(unittest.TestCase):
    def setUp(self):
        sat.PlanetaryComputer._token = None

    def test_earth_search_scene_ok_href_and_scale_offset(self):
        es = sat.EarthSearch()
        feats = _load_json("stac_earth_search.json")["features"]
        # 78.5% cloud -> False; 4.2% -> True; None cloud -> False
        self.assertFalse(es.scene_ok(feats[0]))
        self.assertTrue(es.scene_ok(feats[2]))
        self.assertFalse(es.scene_ok(feats[4]))

        # s3:// -> /vsis3/, https:// -> /vsicurl/
        self.assertTrue(es.href("s3://sentinel-cogs/x.tif").startswith("/vsis3/sentinel-cogs/"))
        self.assertTrue(es.href("https://example.invalid/x.tif").startswith("/vsicurl/https://"))

        # earthsearch:boa_offset_applied=true -> offset 0.0 (even though raster:bands has offset -0.1)
        self.assertEqual(es.scale_offset(feats[0], "red"), (1e-4, 0.0))
        # earthsearch:boa_offset_applied=false + baseline 05.11 (>=4.0) -> offset -0.1
        self.assertEqual(es.scale_offset(feats[3], "red"), (1e-4, -0.1))
        # baseline 03.01 (<4.0) -> offset 0.0
        self.assertEqual(es.scale_offset(feats[4], "red"), (1e-4, 0.0))

    def test_planetary_computer_token_caching_href_and_scale_offset(self):
        pc = sat.PlanetaryComputer()
        feats = _load_json("stac_planetary_computer.json")["features"]
        self.assertTrue(pc.scene_ok(feats[0]))
        # PC baseline >= 4.0 applies -0.1 BOA offset -> identical reflectance to Earth Search
        self.assertEqual(pc.scale_offset(feats[0], "red"), (1e-4, -0.1))

        with mock.patch.object(sat, "http_json", return_value={"token": "sig=fake"}) as m:
            h1 = pc.href("https://pc.example.invalid/B03.tif")
            h2 = pc.href("https://pc.example.invalid/B04.tif?existing=1")
            m.assert_called_once()  # token cached across calls
        self.assertEqual(h1, "/vsicurl/https://pc.example.invalid/B03.tif?sig=fake")
        self.assertEqual(h2, "/vsicurl/https://pc.example.invalid/B04.tif?existing=1&sig=fake")

    def test_group_scenes_deduplicates_tiles_by_updated_and_sorts_newest_first(self):
        feats = _load_json("stac_earth_search.json")["features"]
        groups = sat.group_scenes(feats)
        # 3 dates: 2026-12-14 (1 tile), 2026-12-12 (2 tiles: 12SUC newer rev _1 + 12SVC), 2026-12-09 (1 tile)
        self.assertEqual([g["date"] for g in groups], ["2026-12-14", "2026-12-12", "2026-12-09"])
        g12 = groups[1]
        self.assertEqual(len(g12["items"]), 2)
        ids12 = {it["id"] for it in g12["items"]}
        self.assertIn("S2B_12SUC_20261212_1_L2A", ids12)      # newer updated won over _0_L2A
        self.assertNotIn("S2B_12SUC_20261212_0_L2A", ids12)
        self.assertIn("S2B_12SVC_20261212_0_L2A", ids12)
        self.assertAlmostEqual(g12["cloud"], 4.2)  # min cloud across tiles

    def test_bbox_grid_and_check_shorelines_on_real_shorelines_json(self):
        b = sat.lake_bbox({"bbox": [-112.3, 33.8, -112.2, 33.9]})
        self.assertEqual(b, [-112.308, 33.792, -112.192, 33.908])
        # crop_bbox is used verbatim (no extra 8% margin)
        self.assertEqual(sat.lake_bbox({"bbox": [0, 0, 1, 1], "crop_bbox": [-114.5, 36.0, -114.3, 36.2]}),
                         [-114.5, 36.0, -114.3, 36.2])
        g_land = sat.Grid([-112.3, 33.8, -112.1, 33.9], long_edge=1024)
        self.assertEqual(g_land.width, 1024)
        self.assertLess(g_land.height, 1024)
        g_port = sat.Grid([-112.25, 33.8, -112.2, 34.0], long_edge=1024)
        self.assertEqual(g_port.height, 1024)
        self.assertLess(g_port.width, 1024)

        shores = json.loads((ROOT / "scripts" / "data" / "shorelines.json").read_text(encoding="utf-8"))["lakes"]
        with mock.patch.object(sat, "log"):
            self.assertEqual(sat.check_shorelines(shores), 0)


class SatelliteRasterAndClarityTests(unittest.TestCase):
    def test_erode_mosaic_and_scl_check(self):
        # 5x5 solid True eroded by 1 -> 3x3 True interior (9 px)
        m = _make_grid_2d(5, 5, True)
        self.assertEqual(int(sat.erode(m, 1).sum()), 9)
        self.assertEqual(int(sat.erode(m, 2).sum()), 1)

        # mosaic fills 0 pixels from second tile while preserving first tile's non-zero pixels
        es = sat.EarthSearch()
        t1 = _make_grid_2d(2, 2, 0)
        t1._data[0][0] = 6 if isinstance(t1, _MiniArray) else t1.__setitem__((0, 0), 6)
        if not isinstance(t1, _MiniArray):
            t1[0, 0] = 6
        t2 = _make_grid_2d(2, 2, 4)
        items = [{"assets": {"scl": {"href": "https://t1"}}}, {"assets": {"scl": {"href": "https://t2"}}}]
        with mock.patch.object(sat, "read_asset", side_effect=[t1, t2]):
            out = sat.mosaic(es, items, "scl", None, sat.Resampling.nearest)
        self.assertEqual(int((out == 6).sum()), 1)
        self.assertEqual(int((out == 4).sum()), 3)

        # scl_check: 4x5 = 20 pixels: 2 nodata (10%), 3 cloud (3/18 = 16.67%), 15 water
        rows = [[6, 6, 6, 6, 6], [6, 6, 6, 6, 6], [6, 6, 6, 6, 6], [0, 0, 3, 8, 9]]
        scl_arr = sat.np.array(rows)
        with mock.patch.object(sat, "mosaic", return_value=scl_arr):
            cloud_pct, nodata_pct = sat.scl_check(es, {"items": items[:1]}, None)
        self.assertAlmostEqual(nodata_pct, 10.0, places=2)
        self.assertAlmostEqual(cloud_pct, 3 / 18 * 100, places=2)

    def _run_clarity(self, *, red_dn, green_dn, nir_dn, scl_val=6, size=24, cloud_frac=0.0, boa_applied=True):
        es = sat.EarthSearch()
        scl = [[scl_val] * size for _ in range(size)]
        n_cloud = int(size * size * cloud_frac)
        for k in range(n_cloud):
            scl[k // size][k % size] = 8
        mask = _make_grid_2d(size, size, True)
        bands = {
            "scl": sat.np.array(scl),
            "red": _make_grid_2d(size, size, red_dn),
            "green": _make_grid_2d(size, size, green_dn),
            "nir": _make_grid_2d(size, size, nir_dn),
        }
        item = {
            "id": "S2A_TEST",
            "properties": {"s2:processing_baseline": "05.11", "earthsearch:boa_offset_applied": boa_applied},
            "assets": {k: {"href": f"https://{k}", "raster:bands": [{"scale": 1e-4}]} for k in es.keys.values()},
        }
        with mock.patch.object(sat, "lake_mask", return_value=mask), \
             mock.patch.object(sat, "mosaic", side_effect=lambda prov, items, key, grid, res: bands[key]):
            return sat.clarity(es, {"items": [item]}, None, [], "2026-12-15")

    def test_clarity_classifications_and_rejection_guards(self):
        # 24x24 eroded by 2 -> 20x20 = 400 >= MIN_WATER_PX (300)
        # Clear: red=0.01, green=0.03 -> NDTI = -0.02/0.04 = -0.50 <= -0.20
        c_clear = self._run_clarity(red_dn=100, green_dn=300, nir_dn=50)
        self.assertTrue(c_clear["reliable"])
        self.assertEqual(c_clear["status"], "clear")
        self.assertAlmostEqual(c_clear["ndti"], -0.5, places=3)

        # Stained: red=0.02, green=0.02 -> NDTI = 0.0 (-0.20 < 0.0 <= 0.10)
        c_stained = self._run_clarity(red_dn=200, green_dn=200, nir_dn=50)
        self.assertTrue(c_stained["reliable"])
        self.assertEqual(c_stained["status"], "stained")

        # Muddy: red=0.03, green=0.02 -> NDTI = +0.20 > 0.10
        c_muddy = self._run_clarity(red_dn=300, green_dn=200, nir_dn=50)
        self.assertTrue(c_muddy["reliable"])
        self.assertEqual(c_muddy["status"], "muddy")

        # Glint: NIR > 0.05 (600 * 1e-4 = 0.06) -> unreliable "glint"
        c_glint = self._run_clarity(red_dn=100, green_dn=300, nir_dn=600)
        self.assertFalse(c_glint["reliable"])
        self.assertEqual(c_glint["reason"], "glint")
        self.assertIsNone(c_glint["status"])

        # Low signal: green < 0.005 (30 * 1e-4 = 0.003)
        c_low = self._run_clarity(red_dn=30, green_dn=30, nir_dn=20)
        self.assertFalse(c_low["reliable"])
        self.assertEqual(c_low["reason"], "low signal")

        # All-NaN NIR (nir_dn=0 masked to NaN) -> guarded, never emits NaN!
        c_nan_nir = self._run_clarity(red_dn=100, green_dn=300, nir_dn=0)
        self.assertFalse(c_nan_nir["reliable"])
        self.assertEqual(c_nan_nir["reason"], "low signal")
        self.assertIsNone(c_nan_nir["nir_median"])

        # Cloud-covered lake (>20% clouds)
        c_clouds = self._run_clarity(red_dn=100, green_dn=300, nir_dn=50, cloud_frac=0.3)
        self.assertFalse(c_clouds["reliable"])
        self.assertEqual(c_clouds["reason"], "clouds")

        # Too few water pixels (10x10 eroded by 2 -> 6x6 = 36 < 300)
        c_few = self._run_clarity(red_dn=100, green_dn=300, nir_dn=50, size=10)
        self.assertFalse(c_few["reliable"])
        self.assertEqual(c_few["reason"], "too few water pixels")

    def test_encode_capped_steps_down_quality_and_edge_when_needed(self):
        # Mock _jpeg to return deterministic sizes based on (long_edge, quality)
        class DummyIm:
            def __init__(self, size):
                self.size = size

            def resize(self, sz, _f):
                return DummyIm(sz)

        # Case 1: fits at q74 at full 1024px
        with mock.patch.object(sat, "_jpeg", side_effect=lambda im, q: b"x" * (180_000 if q <= 74 else 210_000)):
            data, q, edge = sat.encode_capped(DummyIm((1024, 768)))
        self.assertEqual((len(data), q, edge), (180_000, 74, 1024))

        # Case 2: even q60 at 1024px is too big -> downscales to 896px
        with mock.patch.object(sat, "_jpeg",
                               side_effect=lambda im, q: b"x" * (170_000 if max(im.size) <= 896 and q <= 78 else 220_000)):
            data2, q2, edge2 = sat.encode_capped(DummyIm((1024, 768)))
        self.assertEqual((len(data2), q2, edge2), (170_000, 78, 896))


class SatelliteOutageCleanupAndStalenessTests(unittest.TestCase):
    def test_process_lake_provider_fallback_and_total_outage_keeps_last_good(self):
        shores = json.loads((ROOT / "scripts" / "data" / "shorelines.json").read_text(encoding="utf-8"))["lakes"]
        pc_feats = _load_json("stac_planetary_computer.json")["features"]
        today = dt.date(2026, 12, 15)
        prev_good = {
            "latest_url": "https://b4u.fish/sat/pleasant/2026-12-09.jpg",
            "latest_date": "2026-12-09", "cloud_pct": 1, "scene_id": "S2A_OLD",
            "source": "earth-search", "sensed_at": "2026-12-09T18:24:53Z",
            "credit": "Contains modified Copernicus Sentinel data 2026",
            "history": [{"url": "https://b4u.fish/sat/pleasant/2026-12-09.jpg", "date": "2026-12-09", "cloud_pct": 1}],
            "clarity": {"status": "clear", "ndti": -0.375, "date": "2026-12-09", "reliable": True, "reason": None},
        }
        good_clarity = {"status": "clear", "ndti": -0.4, "date": "2026-12-13", "reliable": True,
                        "reason": None, "water_px": 500, "nir_median": 0.01}

        with tempfile.TemporaryDirectory() as td:
            sat_dir = Path(td)
            (sat_dir / "pleasant").mkdir()
            (sat_dir / "pleasant" / "2026-12-09.jpg").write_bytes(b"old-jpg")

            # 1) EarthSearch fails -> PlanetaryComputer succeeds and writes new image
            def fake_render(prov, g, grid, out_path):
                out_path.write_bytes(b"new-jpg")

            with mock.patch.object(sat, "SAT", sat_dir), \
                 mock.patch.object(sat.EarthSearch, "search", side_effect=RuntimeError("ES 503")), \
                 mock.patch.object(sat.PlanetaryComputer, "search", return_value=pc_feats), \
                 mock.patch.object(sat, "scl_check", return_value=(3.0, 0.0)), \
                 mock.patch.object(sat, "render", side_effect=fake_render), \
                 mock.patch.object(sat, "clarity", return_value=good_clarity), \
                 mock.patch.object(sat, "log"):
                st = sat.process_lake("pleasant", shores["pleasant"], prev_good, today, write_images=True)
            self.assertEqual(st["source"], "planetary-computer")
            self.assertEqual(st["latest_date"], "2026-12-13")
            self.assertEqual(st["age_days"], 2)
            self.assertTrue((sat_dir / "pleasant" / "2026-12-13.jpg").exists())

            # 2) BOTH providers fail -> keeps last good image & clarity with its real date, sets note
            (sat_dir / "pleasant" / "2026-12-13.jpg").unlink()
            with mock.patch.object(sat, "SAT", sat_dir), \
                 mock.patch.object(sat.EarthSearch, "search", side_effect=RuntimeError("ES down")), \
                 mock.patch.object(sat.PlanetaryComputer, "search", side_effect=RuntimeError("PC down")), \
                 mock.patch.object(sat, "log"):
                st_outage = sat.process_lake("pleasant", shores["pleasant"], prev_good, today, write_images=True)
            self.assertEqual(st_outage["latest_date"], "2026-12-09")
            self.assertEqual(st_outage["clarity"], prev_good["clarity"])
            self.assertTrue(st_outage["note"].startswith("imagery sources unavailable"))
            self.assertEqual(sat.stale_cause(st_outage, no_run=False), "sources unavailable")

            # 3) Total outage with NO previous image -> nulls, reliable=False (never invents)
            (sat_dir / "pleasant" / "2026-12-09.jpg").unlink()
            with mock.patch.object(sat, "SAT", sat_dir), \
                 mock.patch.object(sat.EarthSearch, "search", side_effect=RuntimeError("ES down")), \
                 mock.patch.object(sat.PlanetaryComputer, "search", side_effect=RuntimeError("PC down")), \
                 mock.patch.object(sat, "log"):
                st_empty = sat.process_lake("pleasant", shores["pleasant"], {}, today, write_images=True)
            self.assertIsNone(st_empty["latest_date"])
            self.assertIsNone(st_empty["latest_url"])
            self.assertFalse(st_empty["clarity"]["reliable"])

    def test_cleanup_removes_only_files_older_than_keep_days(self):
        with tempfile.TemporaryDirectory() as td:
            sat_dir = Path(td)
            pdir = sat_dir / "pleasant"
            pdir.mkdir()
            (pdir / "2026-11-10.jpg").write_bytes(b"old")    # 35d old -> deleted
            (pdir / "2026-11-15.jpg").write_bytes(b"edge")   # 30d old (== cutoff) -> kept
            (pdir / "2026-12-14.jpg").write_bytes(b"fresh")  # 1d old -> kept
            (pdir / "notes.jpg").write_bytes(b"non-date")    # ignored
            with mock.patch.object(sat, "SAT", sat_dir):
                removed = sat.cleanup(dt.date(2026, 12, 15))
            self.assertEqual(removed, ["pleasant/2026-11-10.jpg"])
            self.assertFalse((pdir / "2026-11-10.jpg").exists())
            self.assertTrue((pdir / "2026-11-15.jpg").exists())
            self.assertTrue((pdir / "notes.jpg").exists())

    def test_skipped_list_stale_cause_and_previous_run_fallback(self):
        sk = sat.skipped_list(
            catalog=["2026-12-14", "2026-12-13", "2026-12-12", "2026-12-09"],
            latest="2026-12-09",
            image_dates={"2026-12-09"},
            evals={"2026-12-13": ["clouds", "empty data", "clouds"]},
            tile_ok={"2026-12-13", "2026-12-12"},
        )
        self.assertEqual(sk, [
            {"date": "2026-12-14", "reason": "clouds"},             # not in tile_ok
            {"date": "2026-12-13", "reason": "clouds+empty data"},  # merged unique reasons
            {"date": "2026-12-12", "reason": "not processed"},      # in tile_ok, never evaluated
        ])
        # stale_cause priority: newest skipped > no_run > sources unavailable > no newer scene
        self.assertEqual(sat.stale_cause({"skipped": sk}, no_run=True), "clouds")
        self.assertEqual(sat.stale_cause({"skipped": []}, no_run=True), "no run")
        self.assertEqual(sat.stale_cause({"skipped": [], "note": "imagery sources unavailable: err"}, no_run=False),
                         "sources unavailable")
        self.assertEqual(sat.stale_cause({"skipped": []}, no_run=False), "no newer scene in catalog")

        # previous_run falls back to sat/status.json when GH_TOKEN is absent
        run_started = dt.datetime(2026, 12, 15, 19, 41, tzinfo=dt.timezone.utc)
        with mock.patch.dict(os.environ, {}, clear=True):
            prev_at, this_at, basis = sat.previous_run(run_started, {"generated_at": "2026-12-13T12:41:00-07:00"})
        self.assertEqual(basis, "status.json")
        self.assertEqual(this_at, run_started)
        self.assertEqual(prev_at, dt.datetime(2026, 12, 13, 19, 41, tzinfo=dt.timezone.utc))

        # staleness_report warns on >26h run gap and >10d stale app lake
        logs = []
        lakes = {"pleasant": {"latest_date": "2026-12-01", "age_days": 14, "newest_scene_date": "2026-12-14",
                              "skipped": [{"date": "2026-12-14", "reason": "clouds"}]}}
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(sat, "log", side_effect=logs.append):
            sat.staleness_report(lakes, ["pleasant"], {"generated_at": "2026-12-13T12:41:00-07:00"}, run_started)
        self.assertTrue(any("::warning title=Satellite run gap::" in m for m in logs))
        self.assertTrue(any("::warning title=Stale satellite::pleasant" in m for m in logs))

    def test_backfill_idempotency_and_main_isolates_per_lake_failures(self):
        shores = json.loads((ROOT / "scripts" / "data" / "shorelines.json").read_text(encoding="utf-8"))["lakes"]
        es_feats = _load_json("stac_earth_search.json")["features"]
        today = dt.date(2026, 12, 15)
        good_clarity = {"status": "stained", "ndti": 0.02, "date": "2026-12-12", "reliable": True,
                        "reason": None, "water_px": 450, "nir_median": 0.01}

        with tempfile.TemporaryDirectory() as td:
            sat_dir = Path(td)
            # Idempotency: 2026-12-12 already on disk -> render() NOT called again
            (sat_dir / "pleasant").mkdir()
            (sat_dir / "pleasant" / "2026-12-12.jpg").write_bytes(b"existing")
            prev = {"latest_date": "2026-12-12", "latest_url": sat.url_for("pleasant", "2026-12-12"),
                    "cloud_pct": 1, "scene_id": "S2B_OLD", "source": "earth-search",
                    "sensed_at": "2026-12-12T18:24:53Z",
                    "credit": "Contains modified Copernicus Sentinel data 2026",
                    "history": [{"url": sat.url_for("pleasant", "2026-12-12"), "date": "2026-12-12", "cloud_pct": 1}],
                    "clarity": {"status": "stained", "ndti": 0.02, "date": "2026-12-12", "reliable": True, "reason": None}}
            with mock.patch.object(sat, "SAT", sat_dir), \
                 mock.patch.object(sat.EarthSearch, "search", return_value=es_feats), \
                 mock.patch.object(sat, "render") as m_render, \
                 mock.patch.object(sat, "log"):
                st = sat.process_lake("pleasant", shores["pleasant"], prev, today, write_images=True)
            m_render.assert_not_called()
            self.assertEqual(st["latest_date"], "2026-12-12")
            # 2026-12-14 had 78.5% whole-tile cloud -> appears in skipped as "clouds"
            self.assertEqual(st["skipped"], [{"date": "2026-12-14", "reason": "clouds"}])

            # main(): one lake crashing does not block the other; status.json written cleanly
            status_path = sat_dir / "status.json"
            def fake_process(key, *a, **k):
                if key == "roosevelt":
                    raise RuntimeError("boom")
                return {**prev, "bbox": sat.lake_bbox(shores[key]), "checked_at": None,
                        "age_days": 3, "newest_scene_date": "2026-12-14", "skipped": [], "note": None}

            with mock.patch.object(sat, "SAT", sat_dir), \
                 mock.patch.object(sat, "STATUS", status_path), \
                 mock.patch.object(sat, "process_lake", side_effect=fake_process), \
                 mock.patch.dict(os.environ, {}, clear=True), \
                 mock.patch.object(sat, "log"):
                rc = sat.main(["--lakes", "pleasant,roosevelt"])
            self.assertEqual(rc, 0)
            written = json.loads(status_path.read_text(encoding="utf-8"))
            self.assertEqual(written["lakes"]["pleasant"]["latest_date"], "2026-12-12")
            self.assertIsNotNone(written["lakes"]["pleasant"]["checked_at"])
            self.assertIsNone(written["lakes"]["roosevelt"]["latest_date"])
            self.assertFalse(written["lakes"]["roosevelt"]["clarity"]["reliable"])
            self.assertNotIn("source_error", written["lakes"]["roosevelt"])


if __name__ == "__main__":
    unittest.main()
