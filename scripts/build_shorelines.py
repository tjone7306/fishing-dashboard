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
     Same OSM data; 7 small reads, well within the OSM API usage policy for a one-off build.

Usage:  python3 scripts/build_shorelines.py [--tolerance 0.0004] [--osm-api-only]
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
from shapely.geometry import LineString, Point, Polygon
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


def osm_api_relation(rel_id: int) -> dict:
    """Relation via the main OSM API, converted to Overpass 'out geom' shape."""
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


def build(tol: float, osm_api_only: bool) -> dict:
    out = {
        "attribution": f"{OSM_ATTR}; Alamo: {NHD_ATTR}",
        "source": "OpenStreetMap (USGS NHD where OSM is poor); outer ring of the lake's natural=water multipolygon, islands filled, "
                  "simplified with shapely (Douglas-Peucker)",
        "simplify_tolerance_deg": tol,
        "built": time.strftime("%Y-%m-%d"),
        "lakes": {},
    }
    for key, (lat, lon, rx, radius, acres, rel_id) in LAKES.items():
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
        pub = acres * 0.00404686
        inside_bbox = w <= lon <= e and s <= lat <= n
        print(f"{key:10s} {str(out['lakes'][key]['osm'] or 'NHD'):17s} {str(out['lakes'][key]['name'])[:24]:24s} via {via:12s} "
              f"area {a:6.2f} km2 (simplified {out['lakes'][key]['area_km2']:6.2f}; published ~{pub:5.1f}) "
              f"pts {len(ring):4d} bbox-contains-point {inside_bbox} point-to-shore {simp.distance(Point(lon, lat)) * 111:.2f} km")
        time.sleep(1)
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tolerance", type=float, default=0.0004)
    ap.add_argument("--osm-api-only", action="store_true", help="skip Overpass, read known relation ids")
    args = ap.parse_args()
    doc = build(args.tolerance, args.osm_api_only)
    raw = json.dumps(doc, separators=(",", ":")) + "\n"
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(raw, encoding="utf-8")
    print(f"wrote {OUT} {len(raw)} bytes")
    if len(raw) > 150_000:
        print("WARNING: shorelines.json exceeds 150 KB; raise --tolerance", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
