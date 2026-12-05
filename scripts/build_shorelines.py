#!/usr/bin/env python3
"""Build scripts/data/shorelines.json (static, dev-time only; NOT run in GitHub Actions).

Fetches each lake's water polygon from OpenStreetMap (© OpenStreetMap contributors, ODbL),
keeps the main lake's outer ring (islands are filled; arms are kept), simplifies it with
shapely and writes a small JSON file used by scripts/wind.py (wind-blown bank) and
scripts/satellite.py (image bbox + water mask).

Source order:
  1. Overpass API (overpass-api.de, then overpass.kumi.systems / overpass.private.coffee):
     natural=water / landuse=reservoir features whose name matches, near the lake point.
  2. If every Overpass server is busy/unreachable: the main OSM API
     (api.openstreetmap.org/api/0.6/relation/<id>/full.json) for the lake's known relation id.
     Same OSM data; a few small reads, well within the OSM API usage policy for a one-off build.

Usage:  python3 scripts/build_shorelines.py [--tolerance 0.0004] [--osm-api-only] [--merge horseshoe,mead,...]
        --merge rebuilds only the listed lakes and keeps every other lake in the existing JSON as-is
        (used 2026-12-04 to add the eight statewide lakes without touching the original seven).
Needs:  pip install shapely requests

Prints a verification table (area vs published full-pool surface area, bbox contains
the lake's lakes.json lat/lon). Re-run only if OSM improves; commit the output.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

import requests
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import polygonize, unary_union

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "scripts" / "data" / "shorelines.json"
UA = "b4u.fish lake dashboard (https://b4u.fish)"
OVERPASS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)
OSM_API = "https://api.openstreetmap.org/api/0.6"
NHD = "https://hydro.nationalmap.gov/arcgis/rest/services/nhd/MapServer/12/query"  # Waterbody - Large Scale
OSM_ATTR = "© OpenStreetMap contributors (ODbL)"
NHD_ATTR = "USGS National Hydrography Dataset (public domain)"

# Lakes whose OSM outline is poor (checked 2026-12-02): OSM's Alamo Lake polygon is 6.5 km2, about
# half the lake at its current ~1,130 ft; the NHD waterbody "Alamo Lake" is 12.4 km2 (mapped at
# 337 m = ~1,106 ft), which matches the current lake far better. These use NHD instead.
USE_NHD = {"alamo": "Alamo Lake"}

# key: (lakes.json lat, lon, OSM name regex, search radius m, published full-pool surface acres,
#       known OSM relation id). Acres are approximate published full-pool figures, used only as a
# sanity check. Relation ids: lake/az/_maps/geo/*.json (earlier Overpass pulls) and Nominatim
# ("Lake Pleasant, Arizona" -> relation 2595016).
LAKES = {
    "pleasant": (33.877, -112.2733, "Pleasant", 9000, 10000, 2595016),
    "roosevelt": (33.67, -111.15, "Roosevelt", 15000, 21500, 1078803),
    "apache": (33.58, -111.2333, "Apache Lake", 12000, 2600, 1078884),
    "canyon": (33.54, -111.46, "Canyon Lake", 6000, 950, 18042616),
    "saguaro": (33.568, -111.545, "Saguaro Lake", 6000, 1280, 10287893),
    "bartlett": (33.8167, -111.6333, "Bartlett", 8000, 2815, 1082242),
    "alamo": (34.234, -113.578, "Alamo Lake", 10000, 3500, 1078749),  # ~3,500 ac near the 1,125 ft target
    # Statewide lakes (added 2026-12-04; slugs match the B4UFish app StatewideCatalog). Not in lakes.json:
    # the point is the app's point (Mead: Boulder Basin, see CROPS). Ids from Nominatim 2026-12-04.
    # San Carlos is a closed way in OSM, not a relation, hence "way/<id>".
    "horseshoe": (33.99788479, -111.72353901, "Horseshoe", 8000, 2800, 20138515),
    "mead": (36.06, -114.76, "Lake Mead", 15000, 158000, 1275469),
    "powell": (36.99261838, -111.47845079, "Lake Powell", 15000, 161000, 370015),
    "mohave": (35.42989177, -114.64757333, "Mohave", 15000, 28200, 373805),
    "lyman": (34.37448424, -109.3848182, "Lyman", 6000, 1500, 406161),
    "sancarlos": (33.1753361, -110.5280194, "San Carlos", 8000, 19500, "way/73101803"),
    "havasu": (34.450302, -114.370267, "Havasu", 15000, 19300, 374012),
    "cragin": (34.55226568, -111.18849707, "Cragin|Blue Ridge", 6000, 250, 389199),
}

# Crops for reservoirs too long to read at the 1024 px / 190 KB image cap (satellite.py). The full OSM
# water polygon is intersected with the crop box (w, s, e, n); the largest piece inside it, simplified
# like every other lake, becomes "ring" (so the cloud/clarity mask is only the water inside the crop)
# and "bbox" is that piece's bounds. The crop box itself is written as "crop_bbox", which satellite.py
# uses verbatim as the image frame (no 8% margin). Lakes without a crop are unchanged (full lake).
#   mead    Boulder Basin + Las Vegas Bay (Hoover Dam to the Narrows), ~22 x 18 km of a ~180 km lake.
#   powell  Wahweap Bay / Glen Canyon Dam / Antelope Point at Page, ~22 x 19 km of a ~300 km lake.
#   mohave  Katherine Landing / Davis Dam basin (widest part), ~13 x 17 km. The full lake is ~90 km by
#           1-6 km, i.e. a 10-60 px ribbon at 1024 px.
# Havasu is kept whole: ~33 x 31 km frame (~32 m/px at 1024 px); the main basin off Lake Havasu City is
# 2-4 km wide (~60-120 px), so it still reads as a lake. Horseshoe, Lyman, San Carlos, Cragin: full lake.
CROPS = {
    "mead": (-114.86, 36.00, -114.62, 36.16),
    "powell": (-111.62, 36.93, -111.38, 37.10),
    "mohave": (-114.66, 35.17, -114.52, 35.32),
}


def overpass(query: str, rounds: int = 2) -> dict:
    """POST with backoff (public servers answer 429/502/504 when busy)."""
    last = None
    wait = 10
    for _ in range(rounds):
        for url in OVERPASS:
            try:
                r = requests.post(url, data={"data": query}, headers={"User-Agent": UA}, timeout=60)
                if r.status_code == 200:
                    return r.json()
                last = f"{url} HTTP {r.status_code}"
            except requests.RequestException as e:
                last = f"{url} {type(e).__name__}"
            print(f"  overpass: {last}", file=sys.stderr)
        time.sleep(wait)
        wait *= 2
    raise RuntimeError(f"Overpass unavailable: {last}")


def osm_api_relation(rel_id: int | str) -> dict:
    """Relation (int id) or closed way ("way/<id>") via the main OSM API, in Overpass 'out geom' shape."""
    if isinstance(rel_id, str) and rel_id.startswith("way/"):
        wid = int(rel_id[4:])
        r = requests.get(f"{OSM_API}/way/{wid}/full.json", headers={"User-Agent": UA}, timeout=120)
        r.raise_for_status()
        els = r.json()["elements"]
        nodes = {e["id"]: (e["lat"], e["lon"]) for e in els if e["type"] == "node"}
        way = next(e for e in els if e["type"] == "way" and e["id"] == wid)
        geom = [{"lat": nodes[n][0], "lon": nodes[n][1]} for n in way["nodes"] if n in nodes]
        return {"elements": [{"type": "way", "id": wid, "tags": way.get("tags", {}), "geometry": geom}]}
    r = requests.get(f"{OSM_API}/relation/{rel_id}/full.json", headers={"User-Agent": UA}, timeout=120)
    r.raise_for_status()
    els = r.json()["elements"]
    nodes = {e["id"]: (e["lat"], e["lon"]) for e in els if e["type"] == "node"}
    ways = {e["id"]: e for e in els if e["type"] == "way"}
    rel = next(e for e in els if e["type"] == "relation" and e["id"] == rel_id)
    members = []
    for m in rel.get("members", []):
        if m["type"] == "way" and m["ref"] in ways:
            geom = [{"lat": nodes[n][0], "lon": nodes[n][1]} for n in ways[m["ref"]]["nodes"] if n in nodes]
            members.append({"type": "way", "ref": m["ref"], "role": m.get("role", ""), "geometry": geom})
    return {"elements": [{"type": "relation", "id": rel_id, "tags": rel.get("tags", {}), "members": members}]}


def element_polygons(el: dict) -> list[Polygon]:
    """Outer rings of a way / multipolygon relation as shapely polygons (lon, lat)."""
    lines = []
    if el["type"] == "way" and el.get("geometry"):
        lines.append(LineString([(p["lon"], p["lat"]) for p in el["geometry"]]))
    elif el["type"] == "relation":
        for m in el.get("members", []):
            if m.get("role") in ("outer", "") and m.get("type") == "way" and len(m.get("geometry") or []) >= 2:
                lines.append(LineString([(p["lon"], p["lat"]) for p in m["geometry"]]))
    if not lines:
        return []
    merged = unary_union(lines)  # nodes the member ways; polygonize stitches them into rings
    return [Polygon(p.exterior) for p in polygonize(merged)]


def area_km2(poly: Polygon) -> float:
    lat0 = poly.centroid.y
    kx = 111.320 * math.cos(math.radians(lat0))
    ky = 110.574
    return Polygon([(x * kx, y * ky) for x, y in poly.exterior.coords]).area


def nhd_lake(gnis_name: str, lat: float, lon: float) -> dict:
    """Largest NHD waterbody with this GNIS name within ~0.2 deg, as an Overpass-like way."""
    params = {"where": f"GNIS_NAME='{gnis_name}'", "geometry": f"{lon - .2},{lat - .2},{lon + .2},{lat + .2}",
              "geometryType": "esriGeometryEnvelope", "inSR": 4326, "spatialRel": "esriSpatialRelIntersects",
              "outFields": "GNIS_NAME,AREASQKM,ELEVATION", "returnGeometry": "true", "outSR": 4326, "f": "geojson"}
    r = requests.get(NHD, params=params, headers={"User-Agent": UA}, timeout=120)
    r.raise_for_status()
    feats = r.json().get("features", [])
    if not feats:
        raise SystemExit(f"NHD: no waterbody named {gnis_name}")
    f = max(feats, key=lambda f: f["properties"].get("AREASQKM") or f["properties"].get("areasqkm") or 0)
    g = f["geometry"]
    rings = g["coordinates"] if g["type"] == "Polygon" else max(g["coordinates"], key=lambda p: len(p[0]))
    oid = f.get("id") or f["properties"].get("OBJECTID")
    return {"elements": [{"type": "way", "id": f"nhd-{oid}", "tags": {"name": gnis_name},
                          "geometry": [{"lon": x, "lat": y} for x, y in rings[0]]}]}


def fetch_lake(key, lat, lon, rx, radius, rel_id, osm_api_only) -> tuple[dict, str]:
    if key in USE_NHD:
        return nhd_lake(USE_NHD[key], lat, lon), "USGS NHD"
    if not osm_api_only:
        q = (f'[out:json][timeout:90];('
             f'way["natural"="water"]["name"~"{rx}",i](around:{radius},{lat},{lon});'
             f'relation["natural"="water"]["name"~"{rx}",i](around:{radius},{lat},{lon});'
             f'way["landuse"="reservoir"]["name"~"{rx}",i](around:{radius},{lat},{lon});'
             f'relation["landuse"="reservoir"]["name"~"{rx}",i](around:{radius},{lat},{lon});'
             f');out geom;')
        try:
            return overpass(q), "Overpass API"
        except RuntimeError as e:
            print(f"  {key}: {e}; falling back to the OSM API (relation {rel_id})", file=sys.stderr)
    return osm_api_relation(rel_id), "OSM API"


def build(tol: float, osm_api_only: bool, only: list[str] | None = None, base: dict | None = None) -> dict:
    out = {
        "attribution": f"{OSM_ATTR}; Alamo: {NHD_ATTR}",
        "source": "OpenStreetMap (USGS NHD where OSM is poor); outer ring of the lake's natural=water multipolygon, islands filled, "
                  "simplified with shapely (Douglas-Peucker)",
        "simplify_tolerance_deg": tol,
        "built": time.strftime("%Y-%m-%d"),
        "lakes": {},
    }
    if base is not None:  # --merge: keep the other lakes exactly as they are in the existing file
        out["built"] = f'{base.get("built", "?")}; merged {time.strftime("%Y-%m-%d")}: {",".join(only or [])}'
        out["lakes"] = dict(base.get("lakes", {}))
    for key, (lat, lon, rx, radius, acres, rel_id) in LAKES.items():
        if only is not None and key not in only:
            continue
        data, via = fetch_lake(key, lat, lon, rx, radius, rel_id, osm_api_only)
        cands = []
        for el in data.get("elements", []):
            for poly in element_polygons(el):
                if poly.is_valid and not poly.is_empty:
                    cands.append((area_km2(poly), poly, el))
        if not cands:
            raise SystemExit(f"{key}: no OSM water polygon found")
        cands.sort(key=lambda c: c[0], reverse=True)
        a, poly, el = cands[0]
        crop = CROPS.get(key)
        if crop:
            clipped = poly.intersection(box(*crop))
            parts = [clipped] if clipped.geom_type == "Polygon" else [g for g in getattr(clipped, "geoms", []) if g.geom_type == "Polygon"]
            if not parts:
                raise SystemExit(f"{key}: crop {crop} contains no water")
            poly = Polygon(max(parts, key=lambda g: g.area).exterior)
        simp = poly.simplify(tol, preserve_topology=True)
        if simp.geom_type != "Polygon":
            simp = max(simp.geoms, key=lambda g: g.area)
        ring = [[round(x, 5), round(y, 5)] for x, y in simp.exterior.coords]
        w, s, e, n = simp.bounds
        out["lakes"][key] = {
            "name": el.get("tags", {}).get("name"),
            "osm": None if via == "USGS NHD" else f'{el["type"]}/{el["id"]}',
            "nhd_gnis_name": USE_NHD.get(key),
            "via": via,
            "attribution": NHD_ATTR if via == "USGS NHD" else OSM_ATTR,
            "area_km2": round(area_km2(simp), 2),
            "bbox": [round(w, 5), round(s, 5), round(e, 5), round(n, 5)],
            "ring": ring,
        }
        if crop:
            out["lakes"][key]["crop_bbox"] = list(crop)
            out["lakes"][key]["full_area_km2"] = round(a, 2)
        pub = acres * 0.00404686
        inside_bbox = w <= lon <= e and s <= lat <= n
        print(f"{key:10s} {str(out['lakes'][key]['osm'] or 'NHD'):17s} {str(out['lakes'][key]['name'])[:24]:24s} via {via:12s} "
              f"area {a:6.2f} km2 (simplified {out['lakes'][key]['area_km2']:6.2f}; published ~{pub:5.1f}) "
              f"{'(CROPPED; full lake) ' if crop else ''}pts {len(ring):4d} bbox-contains-point {inside_bbox} point-to-shore {simp.distance(Point(lon, lat)) * 111:.2f} km")
        time.sleep(1)
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tolerance", type=float, default=0.0004)
    ap.add_argument("--osm-api-only", action="store_true", help="skip Overpass, read known relation ids")
    ap.add_argument("--merge", default="", help="comma list: rebuild only these lakes, keep the rest of the existing JSON")
    args = ap.parse_args()
    if args.merge:
        only = [k.strip() for k in args.merge.split(",") if k.strip()]
        bad = [k for k in only if k not in LAKES]
        if bad:
            raise SystemExit(f"--merge: unknown lakes {bad}")
        base = json.loads(OUT.read_text(encoding="utf-8"))
        if base.get("simplify_tolerance_deg") != args.tolerance:
            raise SystemExit(f"--merge: tolerance {args.tolerance} != existing {base.get('simplify_tolerance_deg')}")
        doc = build(args.tolerance, args.osm_api_only, only, base)
    else:
        doc = build(args.tolerance, args.osm_api_only)
    raw = json.dumps(doc, separators=(",", ":")) + "\n"
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(raw, encoding="utf-8")
    print(f"wrote {OUT} {len(raw)} bytes")
    if len(raw) > 250_000:
        print("WARNING: shorelines.json exceeds 250 KB; raise --tolerance", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
