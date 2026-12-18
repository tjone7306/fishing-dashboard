#!/usr/bin/env python3
"""Per-lake wind + wind-blown bank for lakes.json (NWS public data, no key).

Called from scripts/refresh.py (3x daily) and scripts/emit_lakes_json.py --wind.
Standalone check:  python3 scripts/wind.py      (prints every lake's wind object)

Data: api.weather.gov. For each lake, /points/{lat},{lon} -> observationStations
(cached in scripts/data/nws_stations.json so a normal run is ~1 request per lake),
then the last ~24 h of observations from the nearest station that has enough data
(fall back to the next station). Each station is fetched at most once per run, even when
several lakes share it. history_12h is up to 12 hourly points from that same station. Only if no station has observations do we use the
current hour of the gridpoint hourly forecast (`basis: "forecast"`). Otherwise every
value is null. Nothing is ever invented, and no exception escapes compute_all().

Wind-blown bank = the shore the wind pushes INTO = the DOWNWIND side (a west wind
blows onto the East bank). dir_deg is meteorological (direction the wind blows FROM).
Shorelines come from scripts/data/shorelines.json (© OpenStreetMap contributors, ODbL),
built once by scripts/build_shorelines.py. Pure Python: no shapely/numpy needed here.
"""
from __future__ import annotations

import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "scripts" / "data"
STATIONS_CACHE = DATA / "nws_stations.json"
SHORELINES = DATA / "shorelines.json"
UA = "b4u.fish lake dashboard (https://b4u.fish)"
API = "https://api.weather.gov"
MST = timezone(timedelta(hours=-7))

CALM_MPH = 3            # below this: windward_bank "Calm", no segments
SUSTAIN_MPH = 5         # sustained_hours: hours at >= this speed ...
SUSTAIN_DEG = 45        # ... from within +/- this many degrees of the current direction
NORMAL_DEG = 60         # shore whose outward normal is within this of the downwind bearing
MIN_FETCH_M = 300       # ignore shore with less open water than this upwind of it ...
FETCH_FRAC = 0.2        # ... or less than this fraction of the lake's longest fetch for the direction
SMOOTH_M = 100          # Douglas-Peucker tolerance applied to the shoreline before taking normals
GAP_M = 250             # bridge a single non-qualifying edge shorter than this between two windward stretches
MAX_POINTS = 60         # cap on windward_segments points per lake
MAX_OBS_AGE_H = 3       # newest observation must be at most this old to use a station
MIN_OBS = 8             # station needs at least this many wind reports in 24 h
LAST_GOOD_H = 6         # on failure, reuse the previous wind object if its as_of is this recent
STATIONS_PER_LAKE = 4
HISTORY_H = 12          # history_12h: hourly points over this many hours ending at the newest report

DIRS16 = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]
DIRS8 = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
LONG8 = {"N": "North", "NE": "Northeast", "E": "East", "SE": "Southeast",
         "S": "South", "SW": "Southwest", "W": "West", "NW": "Northwest"}
WIND_KEYS = ("speed_mph", "gust_mph", "dir_deg", "dir_text", "sustained_hours", "as_of",
             "windward_bank", "windward_segments", "source", "station", "basis", "history_12h")
LIST_KEYS = ("windward_segments", "history_12h")  # always arrays, never null


# ---------------------------------------------------------------- http
def get_json(url: str, tries: int = 2, timeout: int = 20) -> dict:
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/geo+json"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, ValueError, OSError) as e:
            last = e
            if i + 1 < tries:
                time.sleep(3)
    raise RuntimeError(f"{url}: {last}")


# ---------------------------------------------------------------- small helpers
def dir16(deg: float) -> str:
    return DIRS16[int((deg % 360) / 22.5 + 0.5) % 16]


def dir8(deg: float) -> str:
    return DIRS8[int((deg % 360) / 45 + 0.5) % 8]


def angdiff(a: float, b: float) -> float:
    d = abs((a - b) % 360)
    return 360 - d if d > 180 else d


def haversine_km(lat1, lon1, lat2, lon2) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371 * 2 * math.asin(math.sqrt(a))


def to_mph(q: dict | None) -> float | None:
    """NWS quantity -> mph. Rejects values the NWS QC marks as erroneous (X) or questioned (Q)."""
    if not isinstance(q, dict) or q.get("value") is None:
        return None
    if q.get("qualityControl") in ("X", "Q"):
        return None
    v = float(q["value"])
    if v < 0:
        return None
    unit = (q.get("unitCode") or "").lower()
    if "km_h" in unit:
        return v * 0.621371
    if "m_s" in unit:
        return v * 2.23694
    if "kt" in unit or "knot" in unit:
        return v * 1.15078
    return None


def to_deg(q: dict | None) -> float | None:
    if not isinstance(q, dict) or q.get("value") is None or q.get("qualityControl") in ("X", "Q"):
        return None
    return float(q["value"]) % 360


def iso_mst(t: datetime) -> str:
    return t.astimezone(MST).isoformat(timespec="seconds")


def null_wind() -> dict:
    return {"speed_mph": None, "gust_mph": None, "dir_deg": None, "dir_text": None, "sustained_hours": None,
            "as_of": None, "windward_bank": None, "windward_segments": [], "source": "NWS", "station": None,
            "basis": None, "history_12h": []}


# ---------------------------------------------------------------- stations (cached)
def load_cache() -> dict:
    try:
        return json.loads(STATIONS_CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_cache(cache: dict) -> None:
    try:
        DATA.mkdir(parents=True, exist_ok=True)
        STATIONS_CACHE.write_text(json.dumps(cache, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    except OSError:
        pass


def stations_for(key: str, lat: float, lon: float, cache: dict) -> tuple[dict, bool]:
    c = cache.get(key)
    if c and abs(c.get("lat", 0) - lat) < 1e-4 and abs(c.get("lon", 0) - lon) < 1e-4 and c.get("stations"):
        return c, False
    pt = get_json(f"{API}/points/{lat:.4f},{lon:.4f}")["properties"]
    feats = get_json(pt["observationStations"]).get("features", [])
    st = []
    for f in feats:
        p = f.get("properties", {})
        x, y = (f.get("geometry") or {}).get("coordinates", [None, None])[:2]
        if x is None or not p.get("stationIdentifier"):
            continue
        st.append({"id": p["stationIdentifier"], "name": p.get("name"),
                   "dist_km": round(haversine_km(lat, lon, y, x), 1)})
    st.sort(key=lambda s: s["dist_km"])
    c = {"lat": lat, "lon": lon, "grid": {"office": pt["gridId"], "x": pt["gridX"], "y": pt["gridY"]},
         "stations": st[:STATIONS_PER_LAKE]}
    cache[key] = c
    return c, True


# ---------------------------------------------------------------- observations
def fetch_obs(station: str, now: datetime) -> list[dict]:
    start = (now - timedelta(hours=25)).strftime("%Y-%m-%dT%H:%M:%SZ")
    d = get_json(f"{API}/stations/{station}/observations?start={urllib.parse.quote(start)}")
    out = []
    for f in d.get("features", []):
        p = f.get("properties", {})
        try:
            t = datetime.fromisoformat(p["timestamp"])
        except (KeyError, TypeError, ValueError):
            continue
        mph = to_mph(p.get("windSpeed"))
        if mph is None:
            continue
        out.append({"t": t, "mph": mph, "gust": to_mph(p.get("windGust")), "dir": to_deg(p.get("windDirection"))})
    out.sort(key=lambda o: o["t"], reverse=True)
    return out


def fetch_obs_cached(station: str, now: datetime, obs_cache: dict) -> list[dict]:
    """fetch_obs once per station per run (lakes share stations). A failed fetch is remembered too."""
    if station not in obs_cache:
        try:
            obs_cache[station] = fetch_obs(station, now)
        except RuntimeError as e:
            obs_cache[station] = e
    v = obs_cache[station]
    if isinstance(v, Exception):
        raise RuntimeError(str(v))
    return v


def history_12h(obs: list[dict]) -> list[dict]:
    """Up to 12 hourly points, oldest first: the latest report in each 60-min bucket counted back
    from the newest report (same bucketing as sustained_hours). Empty buckets are skipped, not filled."""
    if not obs:
        return []
    t0 = obs[0]["t"]
    pts = []
    for h in range(HISTORY_H):
        hi, lo = t0 - timedelta(hours=h), t0 - timedelta(hours=h + 1)
        o = next((x for x in obs if lo < x["t"] <= hi), None)
        if o is None:
            continue
        pts.append({"t": iso_mst(o["t"]), "mph": int(round(o["mph"])),
                    "dir_deg": int(round(o["dir"])) % 360 if o.get("dir") is not None else None})
    return pts[::-1]


def sustained_hours(obs: list[dict], cur_dir: float | None) -> int:
    """Most recent consecutive hours (max 24) with wind >= 5 mph from within +/-45 deg of cur_dir.
    One hour = the latest report in each 60-min bucket counted back from the newest report."""
    if not obs or cur_dir is None or obs[0]["mph"] < SUSTAIN_MPH:
        return 0
    t0 = obs[0]["t"]
    n = 0
    for h in range(24):
        hi, lo = t0 - timedelta(hours=h), t0 - timedelta(hours=h + 1)
        bucket = [o for o in obs if lo < o["t"] <= hi]
        if not bucket:
            break
        o = bucket[0]
        if o["mph"] >= SUSTAIN_MPH and o["dir"] is not None and angdiff(o["dir"], cur_dir) <= SUSTAIN_DEG:
            n += 1
        else:
            break
    return n


def forecast_now(grid: dict, now: datetime) -> dict | None:
    d = get_json(f"{API}/gridpoints/{grid['office']}/{grid['x']},{grid['y']}/forecast/hourly")
    for p in d.get("properties", {}).get("periods", []):
        try:
            a, b = datetime.fromisoformat(p["startTime"]), datetime.fromisoformat(p["endTime"])
        except (KeyError, ValueError):
            continue
        if a <= now < b:
            nums = [int(x) for x in "".join(ch if ch.isdigit() else " " for ch in (p.get("windSpeed") or "")).split()]
            dtxt = (p.get("windDirection") or "").strip().upper()
            if not nums:
                return None
            return {"t": a, "mph": float(max(nums)), "gust": None,
                    "dir": DIRS16.index(dtxt) * 22.5 if dtxt in DIRS16 else None}
    return None


# ---------------------------------------------------------------- shoreline geometry
_SHORES: dict | None = None


def shorelines() -> dict:
    global _SHORES
    if _SHORES is None:
        try:
            _SHORES = json.loads(SHORELINES.read_text(encoding="utf-8")).get("lakes", {})
        except (OSError, ValueError):
            _SHORES = {}
    return _SHORES


def _project(ring):
    lat0 = sum(p[1] for p in ring) / len(ring)
    lon0 = sum(p[0] for p in ring) / len(ring)
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110574
    return [((lon - lon0) * kx, (lat - lat0) * ky) for lon, lat in ring], (lon0, lat0, kx, ky)


def _ray_dist(px, py, dx, dy, pts) -> float:
    """Distance along unit ray (dx,dy) from (px,py) to the first polygon edge."""
    best = math.inf
    for i in range(len(pts) - 1):
        ax, ay = pts[i]
        bx, by = pts[i + 1]
        ex, ey = bx - ax, by - ay
        den = dx * ey - dy * ex
        if abs(den) < 1e-12:
            continue
        t = ((ax - px) * ey - (ay - py) * ex) / den
        u = ((ax - px) * dy - (ay - py) * dx) / den
        if t > 1e-6 and 0 <= u <= 1 and t < best:
            best = t
    return best


def _rdp(pts, eps):
    if len(pts) < 3:
        return pts
    (ax, ay), (bx, by) = pts[0], pts[-1]
    L = math.hypot(bx - ax, by - ay) or 1e-9
    dmax, idx = 0.0, 0
    for i in range(1, len(pts) - 1):
        x, y = pts[i]
        d = abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / L
        if d > dmax:
            dmax, idx = d, i
    if dmax <= eps:
        return [pts[0], pts[-1]]
    return _rdp(pts[: idx + 1], eps)[:-1] + _rdp(pts[idx:], eps)


def windward(key: str, dir_deg: float) -> tuple[str, list]:
    """(bank label, polylines [[lat,lon],...]) for wind blowing FROM dir_deg."""
    down = (dir_deg + 180) % 360
    lake = shorelines().get(key)
    if not lake or len(lake.get("ring", [])) < 4:
        return f"{dir8(down)} bank", []
    ring = lake["ring"]
    if ring[0] != ring[-1]:
        ring = ring + [ring[0]]
    pts, (lon0, lat0, kx, ky) = _project(ring)
    # smooth small coves/points so the normals describe the bank, not every 30 m zigzag
    i_far = max(range(len(pts)), key=lambda i: (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2)
    pts = _rdp(pts[: i_far + 1], SMOOTH_M)[:-1] + _rdp(pts[i_far:], SMOOTH_M)
    area2 = sum(pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1] for i in range(len(pts) - 1))
    if area2 < 0:  # make counter-clockwise so (ey, -ex) is the outward normal
        pts = pts[::-1]
    ux, uy = math.sin(math.radians(down)), math.cos(math.radians(down))  # downwind unit vector (x=E, y=N)
    n = len(pts) - 1
    cand = {}
    for i in range(n):
        (ax, ay), (bx, by) = pts[i], pts[i + 1]
        ex, ey = bx - ax, by - ay
        L = math.hypot(ex, ey)
        if L < 1:
            continue
        nx, ny = ey / L, -ex / L
        if angdiff(math.degrees(math.atan2(nx, ny)) % 360, down) > NORMAL_DEG:
            continue
        mx, my = (ax + bx) / 2 - nx * 0.5, (ay + by) / 2 - ny * 0.5
        fetch = _ray_dist(mx, my, -ux, -uy, pts)
        if math.isfinite(fetch):
            cand[i] = (L, fetch, nx, ny)
    if not cand:
        return f"{dir8(down)} bank", []
    fmax = max(c[1] for c in cand.values())
    keep = {i for i, c in cand.items() if c[1] >= max(MIN_FETCH_M, FETCH_FRAC * fmax)}
    if not keep:
        return f"{dir8(down)} bank", []
    n_edges = len(pts) - 1
    for i in range(n_edges):
        if i not in keep and (i - 1) % n_edges in keep and (i + 1) % n_edges in keep:
            (ax, ay), (bx, by) = pts[i], pts[i + 1]
            if math.hypot(bx - ax, by - ay) < GAP_M:
                keep.add(i)
                cand.setdefault(i, (math.hypot(bx - ax, by - ay), 0.0, 0.0, 0.0))
    # dominant bank: length*fetch weighted mean outward normal of the kept shore
    sx = sum(cand[i][0] * cand[i][1] * cand[i][2] for i in keep)
    sy = sum(cand[i][0] * cand[i][1] * cand[i][3] for i in keep)
    label = f"{dir8(math.degrees(math.atan2(sx, sy)) % 360)} bank"
    # contiguous runs of kept edges around the (cyclic) ring
    runs, cur = [], []
    start = next((i for i in range(n) if i not in keep), 0)
    for j in range(1, n + 1):
        i = (start + j) % n
        if i in keep:
            cur.append(i)
        elif cur:
            runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    lines = []
    for r in runs:
        length = sum(cand[i][0] for i in r)
        line = [pts[r[0]]] + [pts[i + 1] for i in r]
        lines.append((length, line))
    total = sum(x[0] for x in lines)
    lines = [x for x in lines if x[0] >= max(150.0, 0.02 * total)]
    lines.sort(key=lambda x: -x[0])
    eps = 15.0
    out = [x[1] for x in lines]
    while sum(len(x) for x in out) > MAX_POINTS and eps < 5000:
        out = [_rdp(x[1], eps) for x in lines]
        eps *= 1.5
    while out and sum(len(x) for x in out) > MAX_POINTS:
        out.pop()  # drop the shortest stretch
    segs = []
    for line in out:
        seg = []
        for x, y in line:
            p = [round(y / ky + lat0, 4), round(x / kx + lon0, 4)]
            if not seg or seg[-1] != p:
                seg.append(p)
        if len(seg) >= 2:
            segs.append(seg)
    return label, segs


# ---------------------------------------------------------------- per lake
def lake_wind(key: str, lat: float, lon: float, cache: dict, now: datetime,
              obs_cache: dict | None = None) -> tuple[dict, bool]:
    info, changed = stations_for(key, lat, lon, cache)
    obs_cache = {} if obs_cache is None else obs_cache
    cur, obs, station, basis = None, [], None, None
    for st in info["stations"]:
        try:
            o = fetch_obs_cached(st["id"], now, obs_cache)
        except RuntimeError:
            continue
        if len(o) >= MIN_OBS and (now - o[0]["t"]) <= timedelta(hours=MAX_OBS_AGE_H):
            cur, obs, station, basis = o[0], o, st["id"], "observed"
            break
    if cur is None:
        try:
            cur = forecast_now(info["grid"], now)
        except RuntimeError:
            cur = None
        if cur is None:
            return null_wind(), changed
        basis = "forecast"
    w = null_wind()
    spd = cur["mph"]
    w["speed_mph"] = int(round(spd))
    w["gust_mph"] = int(round(cur["gust"])) if cur.get("gust") is not None else None
    w["dir_deg"] = int(round(cur["dir"])) % 360 if cur.get("dir") is not None else None
    w["dir_text"] = dir16(cur["dir"]) if cur.get("dir") is not None else None
    w["sustained_hours"] = sustained_hours(obs, cur.get("dir")) if basis == "observed" else None
    w["as_of"] = iso_mst(cur["t"])
    w["station"] = station
    w["basis"] = basis
    w["history_12h"] = history_12h(obs) if basis == "observed" else []
    if spd < CALM_MPH:
        w["windward_bank"] = "Calm"
    elif cur.get("dir") is not None:
        w["windward_bank"], w["windward_segments"] = windward(key, cur["dir"])
    return w, changed


def _recent(prev: dict | None, now: datetime) -> bool:
    try:
        return bool(prev and prev.get("as_of")) and (now - datetime.fromisoformat(prev["as_of"])) <= timedelta(hours=LAST_GOOD_H)
    except (TypeError, ValueError):
        return False


def compute_all(lakes: dict, prev: dict | None = None, log=print, now: datetime | None = None) -> dict:
    """lakes: {key: (lat, lon)}; prev: {key: last published wind object}. Never raises."""
    prev = prev or {}
    now = now or datetime.now(timezone.utc)
    out = {}
    try:
        cache = load_cache()
    except Exception:  # noqa: BLE001
        cache = {}
    dirty = False
    obs_cache: dict = {}  # station id -> observations (or the fetch error), shared by all lakes this run
    for key, (lat, lon) in lakes.items():
        try:
            if lat is None or lon is None:
                raise RuntimeError("no lat/lon")
            w, ch = lake_wind(key, float(lat), float(lon), cache, now, obs_cache)
            dirty = dirty or ch
            if w["as_of"] is None and _recent(prev.get(key), now):
                w = prev[key]
                log(f"WARN wind {key}: no data this run; keeping last good from {w['as_of']}")
            elif w["as_of"] is None:
                log(f"WARN wind {key}: no observations or forecast this run (null)")
        except Exception as e:  # noqa: BLE001
            w = prev[key] if _recent(prev.get(key), now) else null_wind()
            log(f"WARN wind {key}: {e} ({'last good kept' if w.get('as_of') else 'null'})")
        out[key] = {k: w.get(k) if k not in LIST_KEYS else (w.get(k) or []) for k in WIND_KEYS}
    if dirty:
        save_cache(cache)
    return out


def wind_text(w: dict | None) -> str:
    """Homepage card text, e.g. 'SW 12 mph · East bank'. '—' when unknown."""
    if not w or w.get("speed_mph") is None:
        return "—"
    if w.get("windward_bank") == "Calm":
        return "Calm"
    txt = f"{w['dir_text']} {w['speed_mph']} mph" if w.get("dir_text") else f"{w['speed_mph']} mph"
    g = w.get("gust_mph")
    if isinstance(g, int) and g >= w["speed_mph"] + 5:
        txt += f" · G{g}"
    bank = w.get("windward_bank") or ""
    if bank.endswith(" bank") and bank.split()[0] in LONG8:
        txt += f" · {LONG8[bank.split()[0]]} bank"
    return txt


def main() -> int:
    doc = json.loads((ROOT / "lakes.json").read_text(encoding="utf-8"))
    lakes = {lk["key"]: (lk.get("lat"), lk.get("lon")) for lk in doc["lakes"]}
    res = compute_all(lakes)
    for k, w in res.items():
        segs = w["windward_segments"]
        print(f"{k:10s} {wind_text(w):32s} sustained={w['sustained_hours']} station={w['station']} "
              f"as_of={w['as_of']} basis={w['basis']} segs={len(segs)} pts={sum(len(s) for s in segs)} "
              f"hist={len(w['history_12h'])}")
    if "--json" in sys.argv:
        print(json.dumps(res, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
