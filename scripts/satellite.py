#!/usr/bin/env python3
"""Daily Sentinel-2 lake images + water-clarity heuristic -> sat/ (run by .github/workflows/satellite.yml).

Run from the repo root:  python3 scripts/satellite.py [--lakes pleasant,alamo] [--no-write-images]
Needs: pip install rasterio numpy pillow requests

Sources (no accounts, no keys):
  * PRIMARY  Element84 Earth Search STAC  https://earth-search.aws.element84.com/v1  (sentinel-2-l2a,
    public COGs on AWS S3)
  * FALLBACK Microsoft Planetary Computer STAC with its anonymous SAS token.
Only the lake crop is read from each COG (rasterio windowed /vsicurl reads through a WarpedVRT onto a
fixed EPSG:4326 grid), so a lake on two MGRS tiles is simply mosaicked: tiles are pasted in order of
coverage and later tiles only fill pixels the earlier ones left empty.

Per lake: bbox = shoreline bbox (scripts/data/shorelines.json) + 8% margin, or the lake's `crop_bbox`
verbatim when it has one (Mead/Powell/Mohave: a fishing-area crop; `ring` is then only the water inside it). Search the last 20 days
(30 when the lake has no images yet = backfill, capped at 8), scene eo:cloud_cover < 60, newest first.
For each candidate date the crop-local cloud fraction (SCL 3 shadow, 8/9/10 cloud/cirrus, over the
crop's valid pixels) and nodata fraction (SCL 0) are computed; the newest scene with cloud <= 20 % and
nodata < 5 % wins. Output: sat/<lake>/<YYYY-MM-DD>.jpg (date = scene sensing date in UTC; Sentinel-2
passes Arizona ~18:00 UTC = ~11 AM MST, so it is also the America/Phoenix date), covering exactly
`bbox` in lon/lat (equirectangular). Size cap 190 000 bytes per JPEG: encoded at long edge 1024 px with
quality 82, 78, ... 60 until it fits; if q60 is still too big the image is downscaled to a long edge of
896, then 768 px and the quality ladder is retried (the last attempt is kept even if it is still over).
Files older than 30 days are deleted.
Idempotent: dates already on disk are never re-rendered.

Clarity (heuristic, see docs/lakes-json.md), computed from the raw band COGs, never from the JPEG: NDTI = (Red - Green) / (Red + Green), median over WATER
pixels only (SCL == 6, inside the lake polygon, eroded by one 20 m SCL pixel to drop the shoreline),
needs >= 300 pixels and a lake that is not cloud-covered, and is rejected for sun glint when the median
NIR reflectance over water exceeds 0.05. Reflectance = DN * scale + offset, where the -0.1 offset of
processing baseline >= 04.00 (BOA_ADD_OFFSET -1000) is applied only if the provider has not already
applied it (Earth Search sets earthsearch:boa_offset_applied = true; Planetary Computer does not).

Writes sat/status.json (the only file lakes.json reads). Never invents values: a lake with no usable
scene keeps its last good image (with its real date) or gets nulls plus a `note`.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", ".tif,.TIF,.tiff")
os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "4")
os.environ.setdefault("GDAL_HTTP_RETRY_DELAY", "2")
os.environ.setdefault("GDAL_HTTP_TIMEOUT", "60")
os.environ.setdefault("VSI_CACHE", "TRUE")
os.environ.setdefault("AWS_NO_SIGN_REQUEST", "YES")

import numpy as np  # noqa: E402
import rasterio  # noqa: E402
import requests  # noqa: E402
from PIL import Image  # noqa: E402
from rasterio.enums import Resampling  # noqa: E402
from rasterio.features import rasterize  # noqa: E402
from rasterio.transform import from_bounds  # noqa: E402
from rasterio.vrt import WarpedVRT  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SAT = ROOT / "sat"
STATUS = SAT / "status.json"
SHORELINES = ROOT / "scripts" / "data" / "shorelines.json"
PUBLIC_BASE = "https://b4u.fish/sat"
UA = "b4u.fish lake dashboard (https://b4u.fish)"
LAKES = ("pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo",
         # statewide lakes (images only; not in lakes.json). mead/powell/mohave are cropped, see crop_bbox.
         "horseshoe", "mead", "powell", "mohave", "lyman", "sancarlos", "havasu", "cragin")

EARTH_SEARCH = "https://earth-search.aws.element84.com/v1/search"
PC_SEARCH = "https://planetarycomputer.microsoft.com/api/stac/v1/search"
PC_TOKEN = "https://planetarycomputer.microsoft.com/api/sas/v1/token/sentinel-2-l2a"
COLLECTION = "sentinel-2-l2a"

# ---- scene selection
BBOX_MARGIN = 0.08          # fraction of the shoreline bbox added on every side
SEARCH_DAYS = 20
BACKFILL_DAYS = 30
BACKFILL_CAP = 8
KEEP_DAYS = 30
SCENE_CLOUD_MAX = 60        # STAC eo:cloud_cover (whole tile), %
LOCAL_CLOUD_MAX = 20        # crop-local SCL cloud + shadow + cirrus, %
NODATA_MAX = 5              # crop-local nodata, %
HISTORY_MAX = 8
SKIPPED_MAX = 6             # staleness report: newest N skipped acquisitions kept per lake (lakes.json size)

# ---- staleness report (end of run; warnings only, never a failed run)
APP_LAKES = ("pleasant", "roosevelt", "apache", "canyon", "saguaro", "bartlett", "alamo")
STALE_DAYS = 10             # app lake whose newest image is older than this -> ::warning::
PHX = timezone(timedelta(hours=-7))  # America/Phoenix: UTC-7 all year (no DST)
RUN_GAP_HOURS = 26          # previous satellite run longer ago than this -> ::warning:: (cause "no run")
WORKFLOW_FILE = "satellite.yml"
SCL_NODATA, SCL_SHADOW, SCL_WATER = 0, 3, 6
SCL_CLOUD = (3, 8, 9, 10)   # cloud shadow, cloud medium/high probability, thin cirrus
SCL_SNOW = 11

# ---- rendering
LONG_EDGE = 1024
JPEG_MAX_BYTES = 190_000                        # size cap per saved JPEG
JPEG_QUALITIES = tuple(range(82, 59, -4))       # 82, 78, 74, 70, 66, 62  (+ floor 60 below)
JPEG_QUALITY_FLOOR = 60
DOWNSCALE_EDGES = (896, 768)                    # tried in order when q60 at the current size is still too big

# ---- clarity heuristic (NDTI = (Red - Green) / (Red + Green), median over clean water pixels).
# Calibrated 2026-12-02 on every passing Nov 2026 scene of all 7 lakes (Earth Search L2A). Medians seen:
#   Pleasant -0.35..-0.56, Saguaro -0.30..-0.70 (clear, blue-green)      | Apache -0.40 when it has signal
#   Canyon 0.02..0.14 (drawn down), Roosevelt 0.03..0.16, Alamo 0.06..0.15, Bartlett 0.19..0.24 (turbid)
# Breakpoints sit in the empty gap between the two clusters and split the turbid cluster at 0.10.
NDTI_CLEAR_MAX = -0.20      # ndti <= this            -> "clear"
NDTI_STAINED_MAX = 0.10     # CLEAR_MAX < ndti <= this -> "stained"; above -> "muddy"
MIN_WATER_PX = 300
GLINT_NIR_MAX = 0.05        # median NIR (B08) reflectance over water above this -> "glint"
MIN_GREEN = 0.005           # median green reflectance below this -> "low signal" (over-corrected dark water,
                            # e.g. Apache's shaded canyon often comes back as red = green = 0.0001; NDTI is
                            # then meaningless 0/0 noise, so no status is published)
LAKE_CLOUD_MAX = 0.20       # cloud/shadow share of the lake polygon above this -> "clouds"

# ---- analysis grid
ANALYSIS_M = 10.0


def log(msg: str) -> None:
    print(msg, flush=True)


def http_json(method: str, url: str, **kw) -> dict:
    last = None
    for i in range(3):
        try:
            r = requests.request(method, url, headers={"User-Agent": UA}, timeout=60, **kw)
            if r.status_code == 200:
                return r.json()
            last = f"HTTP {r.status_code} {r.text[:200]}"
        except requests.RequestException as e:
            last = str(e)
        time.sleep(3 * (i + 1))
    raise RuntimeError(f"{url}: {last}")


# ---------------------------------------------------------------- providers
def _baseline_ge4(props: dict) -> bool:
    try:
        return float(props.get("s2:processing_baseline") or 0) >= 4.0
    except ValueError:
        return False


class EarthSearch:
    name = "earth-search"
    keys = {"visual": "visual", "red": "red", "green": "green", "nir": "nir", "scl": "scl"}

    def search(self, bbox, start, end) -> list[dict]:
        # No server-side eo:cloud_cover filter: the full catalog is needed for the staleness report
        # (newest_scene_date / skipped). scene_ok() applies the same "< SCENE_CLOUD_MAX" filter in code
        # (an item without eo:cloud_cover is dropped, as the server-side `lt` query did).
        body = {"collections": [COLLECTION], "bbox": bbox, "limit": 100,
                "datetime": f"{start:%Y-%m-%dT00:00:00Z}/{end:%Y-%m-%dT23:59:59Z}"}
        return http_json("POST", EARTH_SEARCH, json=body).get("features", [])

    def scene_ok(self, item: dict) -> bool:
        cc = item["properties"].get("eo:cloud_cover")
        return cc is not None and float(cc) < SCENE_CLOUD_MAX

    def href(self, h: str) -> str:
        if h.startswith("s3://"):
            return "/vsis3/" + h[5:]
        return "/vsicurl/" + h

    def scale_offset(self, item: dict, key: str) -> tuple[float, float]:
        props = item["properties"]
        rb = (item["assets"][self.keys[key]].get("raster:bands") or [{}])[0]
        scale = float(rb.get("scale", 1e-4))
        if props.get("earthsearch:boa_offset_applied") is True:
            return scale, 0.0  # DN already harmonized to the pre-04.00 scale (verified: clear water NIR DN ~1)
        if "offset" in rb:
            return scale, float(rb["offset"])
        return scale, (-0.1 if _baseline_ge4(props) else 0.0)


class PlanetaryComputer(EarthSearch):
    name = "planetary-computer"
    keys = {"visual": "visual", "red": "B04", "green": "B03", "nir": "B08", "scl": "SCL"}
    _token = None

    def search(self, bbox, start, end) -> list[dict]:
        body = {"collections": [COLLECTION], "bbox": bbox, "limit": 100,
                "datetime": f"{start:%Y-%m-%dT00:00:00Z}/{end:%Y-%m-%dT23:59:59Z}"}
        return http_json("POST", PC_SEARCH, json=body).get("features", [])

    def scene_ok(self, item: dict) -> bool:
        return (item["properties"].get("eo:cloud_cover") or 0) < SCENE_CLOUD_MAX

    def href(self, h: str) -> str:
        if PlanetaryComputer._token is None:
            PlanetaryComputer._token = http_json("GET", PC_TOKEN)["token"]
        return "/vsicurl/" + h + ("&" if "?" in h else "?") + PlanetaryComputer._token

    def scale_offset(self, item: dict, key: str) -> tuple[float, float]:
        # PC serves the ESA product as-is: BOA_ADD_OFFSET (-1000 DN) not applied for baseline >= 04.00.
        return 1e-4, (-0.1 if _baseline_ge4(item["properties"]) else 0.0)


PROVIDERS = (EarthSearch(), PlanetaryComputer())


def tile_of(item: dict) -> str:
    p = item["properties"]
    return str(p.get("s2:mgrs_tile") or p.get("grid:code") or p.get("mgrs:grid_square") or item["id"])


def group_scenes(items: list[dict]) -> list[dict]:
    """Group STAC items into acquisitions: same UTC date + platform (one datatake). One item per tile
    (the most recently processed). Newest first."""
    groups: dict[tuple, dict] = {}
    for it in items:
        p = it["properties"]
        dt = datetime.fromisoformat(p["datetime"].replace("Z", "+00:00"))
        k = (dt.date().isoformat(), (p.get("platform") or "").lower())
        g = groups.setdefault(k, {"date": k[0], "datetime": dt, "tiles": {}})
        t = tile_of(it)
        old = g["tiles"].get(t)
        stamp = str(p.get("updated") or p.get("s2:generation_time") or it["id"])
        if old is None or stamp > str(old["properties"].get("updated") or old["properties"].get("s2:generation_time") or old["id"]):
            g["tiles"][t] = it
        g["datetime"] = max(g["datetime"], dt)
    out = sorted(groups.values(), key=lambda g: g["datetime"], reverse=True)
    for g in out:
        g["items"] = list(g["tiles"].values())
        g["cloud"] = min(float(i["properties"].get("eo:cloud_cover") or 0) for i in g["items"])
    return out


# ---------------------------------------------------------------- grids & reads
class Grid:
    def __init__(self, bbox, res_m=None, long_edge=None):
        w, s, e, n = bbox
        lat0 = (s + n) / 2
        wm = (e - w) * 111320 * math.cos(math.radians(lat0))
        hm = (n - s) * 110574
        if long_edge:
            if wm >= hm:
                self.width, self.height = long_edge, max(1, round(long_edge * hm / wm))
            else:
                self.width, self.height = max(1, round(long_edge * wm / hm)), long_edge
        else:
            self.width, self.height = max(1, math.ceil(wm / res_m)), max(1, math.ceil(hm / res_m))
        self.bbox = bbox
        self.transform = from_bounds(w, s, e, n, self.width, self.height)
        self.pixel_m = wm / self.width


def read_asset(href: str, grid: Grid, resampling: Resampling, bands=None) -> np.ndarray:
    with rasterio.open(href) as src:
        with WarpedVRT(src, crs="EPSG:4326", transform=grid.transform, width=grid.width,
                       height=grid.height, resampling=resampling, src_nodata=0, nodata=0) as vrt:
            return vrt.read(bands) if bands else vrt.read(1)


def mosaic(provider, items, key: str, grid: Grid, resampling: Resampling, bands=None) -> np.ndarray:
    """Read one asset from every tile onto the grid; later tiles only fill pixels still empty (0)."""
    out = None
    for it in items:
        arr = read_asset(provider.href(it["assets"][provider.keys[key]]["href"]), grid, resampling, bands)
        if out is None:
            out = arr
        else:
            empty = (out == 0) if out.ndim == 2 else np.all(out == 0, axis=0)
            if out.ndim == 2:
                out[empty] = arr[empty]
            else:
                out[:, empty] = arr[:, empty]
        filled = (out != 0) if out.ndim == 2 else np.any(out != 0, axis=0)
        if filled.all():
            break
    return out


def lake_mask(ring, grid: Grid) -> np.ndarray:
    geom = {"type": "Polygon", "coordinates": [ring]}
    return rasterize([(geom, 1)], out_shape=(grid.height, grid.width), transform=grid.transform,
                     fill=0, dtype="uint8").astype(bool)


def erode(m: np.ndarray, px: int) -> np.ndarray:
    out = m.copy()
    for _ in range(px):
        p = np.pad(out, 1, constant_values=False)
        out = (p[1:-1, 1:-1] & p[:-2, 1:-1] & p[2:, 1:-1] & p[1:-1, :-2] & p[1:-1, 2:]
               & p[:-2, :-2] & p[:-2, 2:] & p[2:, :-2] & p[2:, 2:])
    return out


# ---------------------------------------------------------------- per scene
def scl_check(provider, group, grid20: Grid) -> tuple[float, float]:
    scl = mosaic(provider, group["items"], "scl", grid20, Resampling.nearest)
    total = scl.size
    nodata = float((scl == SCL_NODATA).sum()) / total
    valid = scl != SCL_NODATA
    cloud = float(np.isin(scl, SCL_CLOUD).sum()) / max(1, int(valid.sum()))
    return cloud * 100, nodata * 100


def clarity(provider, group, grid10: Grid, ring, date_s: str) -> dict:
    res = {"status": None, "ndti": None, "date": date_s, "reliable": False, "reason": None, "water_px": 0,
           "nir_median": None}
    it0 = group["items"][0]
    scl = mosaic(provider, group["items"], "scl", grid10, Resampling.nearest)
    lake = lake_mask(ring, grid10) & (scl != SCL_NODATA)
    if lake.sum() == 0:
        res["reason"] = "no lake pixels"
        return res
    lake_cloud = float(np.isin(scl[lake], SCL_CLOUD).sum()) / float(lake.sum())
    water = erode((scl == SCL_WATER) & lake, 2)  # 2 px at 10 m = one 20 m SCL pixel of shoreline buffer
    n = int(water.sum())
    res["water_px"] = n
    if lake_cloud > LAKE_CLOUD_MAX:
        res["reason"] = "clouds"
        return res
    if n < MIN_WATER_PX:
        res["reason"] = "too few water pixels"
        return res
    vals = {}
    for k in ("red", "green", "nir"):
        dn = mosaic(provider, group["items"], k, grid10, Resampling.nearest).astype("float64")
        sc, off = provider.scale_offset(it0, k)
        v = dn[water]
        good = v > 0
        vals[k] = np.where(good, v * sc + off, np.nan)
    ok = np.isfinite(vals["red"]) & np.isfinite(vals["green"]) & ((vals["red"] + vals["green"]) > 0)
    if ok.sum() < MIN_WATER_PX:
        res["reason"] = "too few water pixels"
        return res
    nir_vals = vals["nir"][ok]
    nir_good = nir_vals[np.isfinite(nir_vals)]
    if nir_good.size == 0:
        res["reason"] = "low signal"
        return res
    nir_med = float(np.median(nir_good))
    res["nir_median"] = round(nir_med, 4)
    if nir_med > GLINT_NIR_MAX:
        res["reason"] = "glint"
        return res
    r, g = vals["red"][ok], vals["green"][ok]
    res["red_median"], res["green_median"] = round(float(np.median(r)), 4), round(float(np.median(g)), 4)
    if res["green_median"] < MIN_GREEN:
        res["reason"] = "low signal"
        return res
    ndti = float(np.median((r - g) / (r + g)))
    res["ndti"] = round(ndti, 3)
    res["status"] = "clear" if ndti <= NDTI_CLEAR_MAX else "stained" if ndti <= NDTI_STAINED_MAX else "muddy"
    res["reliable"] = True
    return res


def render(provider, group, grid: Grid, out_path: Path) -> None:
    res = Resampling.average if grid.pixel_m > 12 else Resampling.bilinear
    rgb = mosaic(provider, group["items"], "visual", grid, res, bands=[1, 2, 3]).astype("float32")
    valid = np.any(rgb > 0, axis=0)
    if valid.sum() > 100:
        lo, hi = np.percentile(rgb[:, valid], [0.5, 99.5])
        if hi - lo > 20 and (hi - lo) < 230:  # light linear stretch only when the scene is flat
            rgb = (rgb - lo) * (245.0 / (hi - lo)) + 5
    img = np.clip(rgb, 0, 255).astype("uint8").transpose(1, 2, 0)
    data, q, edge = encode_capped(Image.fromarray(img, "RGB"))
    log(f"      wrote {out_path.name}: {len(data)} bytes, q{q}, long edge {edge}px")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".tmp.jpg")
    tmp.write_bytes(data)
    tmp.replace(out_path)


def _jpeg(im: Image.Image, quality: int) -> bytes:
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=quality, optimize=True, progressive=True)
    return buf.getvalue()


def encode_capped(im: Image.Image) -> tuple[bytes, int, int]:
    """JPEG-encode under JPEG_MAX_BYTES: quality 82 -> 60 in steps of 4 (floor 60) at full size, then the
    same ladder at each DOWNSCALE_EDGES long edge. Resizing the whole image keeps it covering exactly the
    same bbox. Returns (bytes, quality, long_edge); the last attempt is returned if nothing fits."""
    qualities = list(JPEG_QUALITIES) + ([JPEG_QUALITY_FLOOR] if JPEG_QUALITIES[-1] != JPEG_QUALITY_FLOOR else [])
    w, h = im.size
    edges = [max(w, h)] + [e for e in DOWNSCALE_EDGES if e < max(w, h)]
    data, q, edge = b"", qualities[0], edges[0]
    for edge in edges:
        cur = im
        if edge != max(w, h):
            f = edge / max(w, h)
            cur = im.resize((max(1, round(w * f)), max(1, round(h * f))), Image.LANCZOS)
        for q in qualities:
            data = _jpeg(cur, q)
            if len(data) <= JPEG_MAX_BYTES:
                return data, q, edge
    return data, q, edge


# ---------------------------------------------------------------- per lake
def lake_bbox(lake: dict) -> list[float]:
    if lake.get("crop_bbox"):  # explicit image frame for reservoirs too long to show whole (build_shorelines.CROPS)
        return [round(v, 5) for v in lake["crop_bbox"]]
    w, s, e, n = lake["bbox"]
    dx, dy = (e - w) * BBOX_MARGIN, (n - s) * BBOX_MARGIN
    return [round(w - dx, 5), round(s - dy, 5), round(e + dx, 5), round(n + dy, 5)]


def existing_dates(key: str) -> list[str]:
    d = SAT / key
    if not d.is_dir():
        return []
    out = []
    for p in d.glob("*.jpg"):
        try:
            date.fromisoformat(p.stem)
            out.append(p.stem)
        except ValueError:
            continue
    return sorted(out, reverse=True)


def url_for(key: str, d: str) -> str:
    return f"{PUBLIC_BASE}/{key}/{d}.jpg"


def process_lake(key: str, lake: dict, prev: dict, today: date, write_images: bool,
                 phx_today: date | None = None) -> dict:
    bbox = lake_bbox(lake)
    have = existing_dates(key)
    backfill = not have
    start = today - timedelta(days=BACKFILL_DAYS if backfill else SEARCH_DAYS)
    newest_have = have[0] if have else ""
    grid20 = Grid(bbox, res_m=20)
    grid10 = Grid(bbox, res_m=ANALYSIS_M)
    gridr = Grid(bbox, long_edge=LONG_EDGE)
    hist = {h["date"]: h for h in (prev.get("history") or []) if h.get("date") in have}
    new_entries = []
    errors = []
    used = None
    catalog = None   # every acquisition date in the search window (any cloud), from the provider used
    evals = {}       # date -> [reason, ...] for acquisitions evaluated and rejected (staleness report)
    tile_ok = set()  # dates with at least one acquisition passing the whole-tile cloud filter
    for provider in PROVIDERS:
        cur = None
        try:
            items = provider.search(bbox, start, today)
            catalog = sorted({g["date"] for g in group_scenes(items)}, reverse=True)
            evals = {}
            groups = group_scenes([it for it in items if provider.scene_ok(it)])
            tile_ok = {g["date"] for g in groups}
            log(f"  {key}: {provider.name}: {len(groups)} acquisitions since {start} (scene cloud < {SCENE_CLOUD_MAX}%), "
                f"{len(catalog)} dates in catalog (any cloud), newest {catalog[0] if catalog else None}")
            seen_dates = set()
            for g in groups:
                if g["date"] <= newest_have:
                    break  # everything older is already on disk (or was rejected before)
                if g["date"] in seen_dates:
                    continue  # second overpass the same day: one image per date, newest passing wins
                cur = g["date"]
                cloud, nodata = scl_check(provider, g, grid20)
                ok = cloud <= LOCAL_CLOUD_MAX and nodata < NODATA_MAX
                log(f"    {g['date']} {g['items'][0]['id']} tiles={len(g['items'])} scene={g['cloud']:.0f}% "
                    f"local_cloud={cloud:.1f}% nodata={nodata:.1f}% -> {'OK' if ok else 'skip'}")
                if not ok:
                    evals.setdefault(g["date"], []).append("clouds" if cloud > LOCAL_CLOUD_MAX else "empty data")
                    cur = None
                    continue
                seen_dates.add(g["date"])
                out = SAT / key / f"{g['date']}.jpg"
                if write_images and not out.exists():
                    render(provider, g, gridr, out)
                cl = clarity(provider, g, grid10, lake["ring"], g["date"])
                log(f"      clarity {cl['status']} ndti={cl['ndti']} red={cl.get('red_median')} green={cl.get('green_median')} "
                    f"nir={cl['nir_median']} water_px={cl['water_px']} reason={cl['reason']}")
                new_entries.append({"date": g["date"], "cloud_pct": int(round(cloud)), "scene_id": g["items"][0]["id"],
                                    "scene_ids": [i["id"] for i in g["items"]], "sensed_at": g["datetime"].strftime("%Y-%m-%dT%H:%M:%SZ"),
                                    "source": provider.name, "clarity": cl})
                cur = None
                if not backfill or len(new_entries) >= BACKFILL_CAP:
                    break
            used = provider.name
            break
        except Exception as e:  # noqa: BLE001  (network / COG read problems -> try the fallback provider)
            errors.append(f"{provider.name}: {e}")
            log(f"  {key}: {provider.name} failed: {e}")
            new_entries = []
            if cur:
                evals.setdefault(cur, []).append("read error")
    # history: previous entries still on disk + new ones, newest first
    for ne in new_entries:
        hist[ne["date"]] = {"url": url_for(key, ne["date"]), "date": ne["date"], "cloud_pct": ne["cloud_pct"]}
    for d in have:
        hist.setdefault(d, {"url": url_for(key, d), "date": d, "cloud_pct": None})
    history = sorted(hist.values(), key=lambda h: h["date"], reverse=True)
    history = [h for h in history if (SAT / key / f"{h['date']}.jpg").exists() or not write_images][:HISTORY_MAX]

    st = {"latest_url": None, "latest_date": None, "cloud_pct": None, "scene_id": None, "source": None,
          "sensed_at": None, "bbox": bbox, "history": history, "credit": None, "note": None,
          "clarity": {"status": None, "ndti": None, "date": None, "reliable": False, "reason": "no usable scene"}}
    newest_new = max(new_entries, key=lambda x: x["date"]) if new_entries else None
    if newest_new and (not history or newest_new["date"] >= history[0]["date"]):
        cl = newest_new["clarity"]
        st.update(latest_url=url_for(key, newest_new["date"]), latest_date=newest_new["date"],
                  cloud_pct=newest_new["cloud_pct"], scene_id=newest_new["scene_id"], source=newest_new["source"],
                  sensed_at=newest_new["sensed_at"],
                  credit=f"Contains modified Copernicus Sentinel data {newest_new['date'][:4]}",
                  clarity={k: cl[k] for k in ("status", "ndti", "date", "reliable", "reason")})
    elif history and prev.get("latest_date") == history[0]["date"]:
        # nothing newer passed: keep the last good image and its clarity, with their real dates
        for k in ("latest_url", "latest_date", "cloud_pct", "scene_id", "source", "sensed_at", "credit", "clarity"):
            if k in prev:
                st[k] = prev[k]
    elif history:
        h = history[0]
        st.update(latest_url=h["url"], latest_date=h["date"], cloud_pct=h["cloud_pct"],
                  credit=f"Contains modified Copernicus Sentinel data {h['date'][:4]}")
        st["clarity"]["reason"] = "not computed"
    else:
        st["note"] = (f"no scene in the last {BACKFILL_DAYS if backfill else SEARCH_DAYS} days with <= {LOCAL_CLOUD_MAX}% "
                      f"cloud and < {NODATA_MAX}% nodata over the lake")
    if errors and used is None:
        st["note"] = "imagery sources unavailable this run: " + "; ".join(errors)[:300]
    # staleness report (checked_at is stamped by main() with the run's generated_at)
    st["checked_at"] = None
    st["age_days"] = age_days(st["latest_date"], phx_today or today)  # Phoenix date of the run (= sensing-date basis)
    st["newest_scene_date"] = catalog[0] if catalog else None
    st["skipped"] = skipped_list(catalog or [], st["latest_date"], set(have) | {e["date"] for e in new_entries},
                                 evals, tile_ok)
    return st


def age_days(latest: str | None, today: date) -> int | None:
    try:
        return (today - date.fromisoformat(latest)).days if latest else None
    except ValueError:
        return None


def skipped_list(catalog: list[str], latest: str | None, image_dates: set, evals: dict,
                 tile_ok: set) -> list[dict]:
    """Catalog acquisitions newer than `latest` (all of them when there is no image) that did not become an
    image, newest first, one entry per date. Reason: what the evaluation found ("clouds" = crop-local cloud
    > LOCAL_CLOUD_MAX, "empty data" = crop-local nodata >= NODATA_MAX, "read error" = COG read failed);
    a date never evaluated is "clouds" when it only had whole-tile cloud >= SCENE_CLOUD_MAX (filtered out
    before evaluation), else "not processed" (loop stopped first, e.g. backfill cap)."""
    out = []
    for d in catalog:  # newest first
        if (latest and d <= latest) or d in image_dates:
            continue
        rs = evals.get(d)
        if rs:
            reason = "+".join(dict.fromkeys(rs))  # same-date overpasses merged, unique reasons in order
        elif d not in tile_ok:
            reason = "clouds"  # whole-tile eo:cloud_cover >= SCENE_CLOUD_MAX: never evaluated
        else:
            reason = "not processed"
        out.append({"date": d, "reason": reason})
    return out[:SKIPPED_MAX]


def cleanup(today: date) -> list[str]:
    removed = []
    cutoff = (today - timedelta(days=KEEP_DAYS)).isoformat()
    for key in LAKES:
        for d in existing_dates(key):
            if d < cutoff:
                (SAT / key / f"{d}.jpg").unlink()
                removed.append(f"{key}/{d}.jpg")
    return removed


def check_shorelines(shores: dict) -> int:
    """Dry run: every lake in LAKES has a closed ring inside a sane image frame (0.5-60 km per side)."""
    bad = 0
    for key in LAKES:
        lake = shores.get(key)
        if not lake or len(lake.get("ring") or []) < 4 or len(lake.get("bbox") or []) != 4:
            log(f"{key:10s} MISSING shoreline/ring/bbox")
            bad += 1
            continue
        w, s, e, n = lake_bbox(lake)
        g = Grid([w, s, e, n], long_edge=LONG_EDGE)
        wkm, hkm = (e - w) * 111.32 * math.cos(math.radians((s + n) / 2)), (n - s) * 110.574
        xs, ys = [p[0] for p in lake["ring"]], [p[1] for p in lake["ring"]]
        inside = w <= min(xs) and max(xs) <= e and s <= min(ys) and max(ys) <= n
        ok = inside and lake["ring"][0] == lake["ring"][-1] and 0.5 <= min(wkm, hkm) and max(wkm, hkm) <= 60
        bad += not ok
        log(f"{key:10s} {'ok ' if ok else 'BAD'} frame {wkm:5.1f} x {hkm:5.1f} km  {g.width}x{g.height}px  "
            f"{g.pixel_m:4.1f} m/px  ring {len(lake['ring'])} pts{'  crop' if lake.get('crop_bbox') else ''}")
    return 1 if bad else 0


# ---------------------------------------------------------------- staleness report
def _parse_ts(v) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else None
    except ValueError:
        return None


def previous_run(run_started: datetime, prev_doc: dict) -> tuple[datetime | None, datetime, str]:
    """(previous satellite run time, this run's time, basis). Prefers the Actions API (satellite.yml runs,
    any event, excluding this run and runs that were cancelled before doing anything); falls back to the
    previous sat/status.json generated_at (written by every run that pushed)."""
    token, repo, run_id = os.environ.get("GH_TOKEN"), os.environ.get("GITHUB_REPOSITORY"), os.environ.get("GITHUB_RUN_ID")
    this = run_started
    if token and repo:
        try:
            hdr = {"User-Agent": UA, "Accept": "application/vnd.github+json", "Authorization": f"Bearer {token}"}
            api = f"https://api.github.com/repos/{repo}/actions"
            if run_id:
                r = requests.get(f"{api}/runs/{run_id}", headers=hdr, timeout=30)
                if r.status_code == 200:
                    this = _parse_ts(r.json().get("created_at")) or this
            r = requests.get(f"{api}/workflows/{WORKFLOW_FILE}/runs", headers=hdr, timeout=30,
                             params={"per_page": 30, "created": f"<{this.strftime('%Y-%m-%dT%H:%M:%SZ')}"})
            if r.status_code == 200:
                times = [_parse_ts(w.get("created_at")) for w in r.json().get("workflow_runs", [])
                         if str(w.get("id")) != str(run_id) and w.get("conclusion") != "cancelled"]
                times = [t for t in times if t and t < this]
                return (max(times) if times else None), this, "actions-api"
            log(f"  actions API: HTTP {r.status_code}; falling back to sat/status.json generated_at")
        except requests.RequestException as e:
            log(f"  actions API failed ({e}); falling back to sat/status.json generated_at")
    return _parse_ts(prev_doc.get("generated_at")), this, "status.json"


def stale_cause(st: dict, no_run: bool) -> str:
    """Why a lake's newest image is old. The newest skipped acquisition's reason wins (as stored, e.g.
    "empty data" or "clouds+empty data"): it is the scene that would have refreshed the image. Only with
    nothing skipped: "no run" (previous run > RUN_GAP_HOURS earlier), "sources unavailable" (this lake's
    imagery sources failed this run), else "no newer scene in catalog"."""
    sk = st.get("skipped") or []
    if sk:
        return str(sk[0].get("reason") or "unknown")
    if no_run:
        return "no run"
    if st.get("source_error") or str(st.get("note") or "").startswith("imagery sources unavailable"):
        return "sources unavailable"
    return "no newer scene in catalog"


def staleness_report(lakes: dict, processed: list, prev_doc: dict, run_started: datetime) -> None:
    prev_at, this_at, basis = previous_run(run_started, prev_doc)
    gap_h = (this_at - prev_at).total_seconds() / 3600 if prev_at else None
    no_run = gap_h is not None and gap_h > RUN_GAP_HOURS
    if no_run:
        log(f"::warning title=Satellite run gap::previous satellite run was {gap_h:.1f} h before this one "
            f"(> {RUN_GAP_HOURS} h; {prev_at:%Y-%m-%d %H:%M} UTC, from {basis})")
    rows = []
    for key in LAKES:
        st = lakes.get(key)
        if not st:
            continue
        sk = " ".join(f"{s['date'][5:]}:{s['reason']}" for s in st.get("skipped") or []) or "-"
        rows.append((key, st.get("latest_date") or "none", "-" if st.get("age_days") is None else str(st["age_days"]),
                     st.get("newest_scene_date") or "none", sk, "" if key in processed else "(not checked this run)"))
    hdr = ("lake", "latest image", "age_days", "newest scene", "skipped (MM-DD:reason)", "")
    w = [max(len(r[i]) for r in rows + [hdr]) for i in range(len(hdr))]
    log("\nSTALENESS REPORT (age_days = America/Phoenix date of this run - latest image date)")
    for r in [hdr] + rows:
        log("  " + "  ".join(c.ljust(w[i]) for i, c in enumerate(r)).rstrip())
    if gap_h is not None:
        log(f"  previous satellite run: {prev_at:%Y-%m-%d %H:%M} UTC ({gap_h:.1f} h before this run, from {basis})")
    else:
        log(f"  previous satellite run: unknown ({basis})")
    warns = []
    for key in APP_LAKES:
        st = lakes.get(key)
        if not st or key not in processed:
            continue
        age = st.get("age_days")
        if age is None or age > STALE_DAYS:
            msg = (f"{key}: newest image {st.get('latest_date') or 'none'} is "
                   f"{'n/a' if age is None else age} days old; cause: {stale_cause(st, no_run)}")
            warns.append(msg)
            log(f"::warning title=Stale satellite::{msg}")
    summ = os.environ.get("GITHUB_STEP_SUMMARY")
    if summ:
        lines = ["## Satellite staleness report", "",
                 "| lake | latest image | age_days | newest scene | skipped |", "|---|---|---|---|---|"]
        lines += [f"| {(r[0] + ' ' + r[5]).strip()} | {r[1]} | {r[2]} | {r[3]} | {r[4]} |" for r in rows]
        lines += ["", "Previous satellite run: " + (f"{prev_at:%Y-%m-%d %H:%M} UTC, {gap_h:.1f} h before this run"
                                                     f"{' **(> %d h)**' % RUN_GAP_HOURS if no_run else ''} ({basis})"
                                                     if gap_h is not None else f"unknown ({basis})")]
        lines += [""] + [f"- :warning: {m}" for m in warns]
        with open(summ, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--lakes", default=",".join(LAKES))
    ap.add_argument("--no-write-images", action="store_true", help="analysis only (calibration); writes nothing")
    ap.add_argument("--check", action="store_true", help="validate shorelines/bboxes for LAKES (no network, writes nothing)")
    args = ap.parse_args(argv)
    shores = json.loads(SHORELINES.read_text(encoding="utf-8"))["lakes"]
    if args.check:
        return check_shorelines(shores)
    run_started = datetime.now(timezone.utc)
    today = run_started.date()                  # UTC: search window + 30-day cleanup (unchanged)
    phx_today = run_started.astimezone(PHX).date()  # age_days basis: image dates are Sentinel-2 sensing dates = Phoenix dates
    try:
        prev_doc = json.loads(STATUS.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        prev_doc = {}
    prev_lakes = prev_doc.get("lakes", {}) if isinstance(prev_doc.get("lakes"), dict) else {}
    write = not args.no_write_images
    if write:
        for r in cleanup(today):
            log(f"deleted sat/{r} (older than {KEEP_DAYS} days)")
    lakes_out = dict(prev_lakes)
    processed = []
    for key in [k.strip() for k in args.lakes.split(",") if k.strip()]:
        if key not in shores:
            log(f"{key}: no shoreline; skipped")
            continue
        log(f"{key}:")
        processed.append(key)
        try:
            lakes_out[key] = process_lake(key, shores[key], prev_lakes.get(key, {}), today, write, phx_today)
        except Exception as e:  # noqa: BLE001  one lake never breaks the others
            log(f"  {key}: FAILED {e}")
            keep = prev_lakes.get(key)
            lakes_out[key] = dict(keep) if keep else {"latest_url": None, "latest_date": None, "cloud_pct": None,
                                                "scene_id": None, "source": None, "bbox": lake_bbox(shores[key]),
                                                "history": [], "credit": None, "note": f"processing failed: {e}"[:300],
                                                "clarity": {"status": None, "ndti": None, "date": None,
                                                            "reliable": False, "reason": "processing failed"}}
            lakes_out[key].update(age_days=age_days(lakes_out[key].get("latest_date"), phx_today),
                                  newest_scene_date=None, skipped=[], source_error=True)
        s = lakes_out[key]
        log(f"  => latest {s.get('latest_date')} cloud {s.get('cloud_pct')}% {s.get('source')} "
            f"clarity {s['clarity'].get('status')} ({s['clarity'].get('ndti')}, {s['clarity'].get('reason')}) "
            f"history {len(s.get('history') or [])} note {s.get('note')}")
    generated_at = datetime.now(PHX).isoformat(timespec="seconds")
    for key in processed:
        if key in lakes_out:
            lakes_out[key]["checked_at"] = generated_at
    doc = {"generated_at": generated_at,
           "date_basis": "UTC sensing date (Sentinel-2 passes ~18:00 UTC, same as the America/Phoenix date)",
           "lakes": {k: lakes_out[k] for k in LAKES if k in lakes_out}}
    try:
        staleness_report(doc["lakes"], processed, prev_doc, run_started)
    except Exception as e:  # noqa: BLE001  the report must never stop status.json from being written
        log(f"::warning::satellite staleness report failed: {e}")
    for st in doc["lakes"].values():
        st.pop("source_error", None)
    if write:
        SAT.mkdir(exist_ok=True)
        tmp = STATUS.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        tmp.replace(STATUS)
        log(f"wrote {STATUS}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
