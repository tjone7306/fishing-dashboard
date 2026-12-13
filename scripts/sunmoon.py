#!/usr/bin/env python3
"""On-the-fly sun / moon times for any lat / lon (stdlib only, no network).

A line-for-line port of the B4UFish app's `Shared/Bite/SunMoon.swift` (build 43, read only), which
the app uses instead of the site's USNO rstt/oneday call so every lake gets its own times:
  * Sun: Meeus ch. 25 (low precision); rise / set at altitude -0.8333 deg (refraction + radius).
  * Moon: Meeus ch. 47 with the main periodic terms; rise / set at geocentric altitude
    0.7275 * parallax - 0.5667 deg (upper limb + refraction); upper transit = local hour angle 0.
  * Events are searched inside the Arizona (America/Phoenix, UTC-7, no DST) calendar day like
    USNO's tz=-7 and rounded to the nearest minute ("HH:MM"). Accuracy vs USNO: about +-1 min.

`day(ds, lat, lon)` -> {date, sunrise, sunset, moonrise, moonset, upper, phase, illum}; a missing
event (the moon does not rise or set on some days) is None, exactly as USNO leaves it out.
"""
from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone

MST = timezone(timedelta(hours=-7))  # America/Phoenix: UTC-7 all year
DELTA_T = 69.0  # TT - UT, seconds (2026)


def _sind(x):
    return math.sin(math.radians(x))


def _cosd(x):
    return math.cos(math.radians(x))


def _tand(x):
    return math.tan(math.radians(x))


def _asind(x):
    return math.degrees(math.asin(max(-1.0, min(1.0, x))))


def _atan2d(y, x):
    return math.degrees(math.atan2(y, x))


def norm360(x):
    r = math.fmod(x, 360.0)
    return r + 360.0 if r < 0 else r


def wrap180(x):
    r = norm360(x)
    return r - 360.0 if r >= 180 else r


def jd(ts):
    """Julian day (UT) from a POSIX timestamp."""
    return ts / 86400.0 + 2440587.5


def gmst(j):
    d = j - 2451545.0
    tc = d / 36525
    return norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * tc * tc - tc ** 3 / 38710000)


def obliquity(tc):
    omega = 125.04452 - 1934.136261 * tc
    return 23.439291 - 0.0130042 * tc + 0.00256 * _cosd(omega)


def sun_longitude(j):
    tc = (j + DELTA_T / 86400 - 2451545.0) / 36525
    l0 = 280.46646 + 36000.76983 * tc + 0.0003032 * tc * tc
    m = 357.52911 + 35999.05029 * tc - 0.0001537 * tc * tc
    c = ((1.914602 - 0.004817 * tc - 0.000014 * tc * tc) * _sind(m)
         + (0.019993 - 0.000101 * tc) * _sind(2 * m) + 0.000289 * _sind(3 * m))
    omega = 125.04 - 1934.136 * tc
    return norm360(l0 + c - 0.00569 - 0.00478 * _sind(omega))


def sun_position(j):
    """(ra, dec) in degrees."""
    tc = (j + DELTA_T / 86400 - 2451545.0) / 36525
    lam = sun_longitude(j)
    eps = obliquity(tc)
    return norm360(_atan2d(_cosd(eps) * _sind(lam), _cosd(lam))), _asind(_sind(eps) * _sind(lam))


# Meeus table 47.A: D, M, M', F, sum-l (1e-6 deg), sum-r (1e-3 km)
_LR = [
    (0, 0, 1, 0, 6288774, -20905355), (2, 0, -1, 0, 1274027, -3699111), (2, 0, 0, 0, 658314, -2955968),
    (0, 0, 2, 0, 213618, -569925), (0, 1, 0, 0, -185116, 48888), (0, 0, 0, 2, -114332, -3149),
    (2, 0, -2, 0, 58793, 246158), (2, -1, -1, 0, 57066, -152138), (2, 0, 1, 0, 53322, -170733),
    (2, -1, 0, 0, 45758, -204586), (0, 1, -1, 0, -40923, -129620), (1, 0, 0, 0, -34720, 108743),
    (0, 1, 1, 0, -30383, 104755), (2, 0, 0, -2, 15327, 10321), (0, 0, 1, 2, -12528, 0),
    (0, 0, 1, -2, 10980, 79661), (4, 0, -1, 0, 10675, -34782), (0, 0, 3, 0, 10034, -23210),
    (4, 0, -2, 0, 8548, -21636), (2, 1, -1, 0, -7888, 24208), (2, 1, 0, 0, -6766, 30824),
    (1, 0, -1, 0, -5163, -8379), (1, 1, 0, 0, 4987, -16675), (2, -1, 1, 0, 4036, -12831),
    (2, 0, 2, 0, 3994, -10445), (4, 0, 0, 0, 3861, -11650), (2, 0, -3, 0, 3665, 14403),
    (0, 1, -2, 0, -2689, -7003), (2, 0, -1, 2, -2602, 0), (2, -1, -2, 0, 2390, 10056),
    (1, 0, 1, 0, -2348, 6322), (2, -2, 0, 0, 2236, -9884), (0, 1, 2, 0, -2120, 5751),
    (0, 2, 0, 0, -2069, 0), (2, -2, -1, 0, 2048, -4950), (2, 0, 1, -2, -1773, 4130),
    (2, 0, 0, 2, -1595, 0), (4, -1, -1, 0, 1215, -3958), (0, 0, 2, 2, -1110, 0),
    (3, 0, -1, 0, -892, 3258), (2, 1, 1, 0, -810, 2616), (4, -1, -2, 0, 759, -1897),
    (0, 2, -1, 0, -713, -2117), (2, 2, -1, 0, -700, 2354), (2, 1, -2, 0, 691, 0),
    (2, -1, 0, -2, 596, 0), (4, 0, 1, 0, 549, -1423), (0, 0, 4, 0, 537, -1117),
    (4, -1, 0, 0, 520, -1571), (1, 0, -2, 0, -487, -1739),
]
# Meeus table 47.B: D, M, M', F, sum-b (1e-6 deg)
_B = [
    (0, 0, 0, 1, 5128122), (0, 0, 1, 1, 280602), (0, 0, 1, -1, 277693), (2, 0, 0, -1, 173237),
    (2, 0, -1, 1, 55413), (2, 0, -1, -1, 46271), (2, 0, 0, 1, 32573), (0, 0, 2, 1, 17198),
    (2, 0, 1, -1, 9266), (0, 0, 2, -1, 8822), (2, -1, 0, -1, 8216), (2, 0, -2, -1, 4324),
    (2, 0, 1, 1, 4200), (2, 1, 0, -1, -3359), (2, -1, -1, 1, 2463), (2, -1, 0, 1, 2211),
    (2, -1, -1, -1, 2065), (0, 1, -1, -1, -1870), (4, 0, -1, -1, 1828), (0, 1, 0, 1, -1794),
    (0, 0, 0, 3, -1749), (0, 1, -1, 1, -1565), (1, 0, 0, 1, -1491), (0, 1, 1, 1, -1475),
    (0, 1, 1, -1, -1410), (0, 1, 0, -1, -1344), (1, 0, 0, -1, -1335), (0, 0, 3, 1, 1107),
]


def moon_position(j):
    """{ra, dec, lambda, parallax (deg), dist_km}."""
    tc = (j + DELTA_T / 86400 - 2451545.0) / 36525
    t2, t3, t4 = tc * tc, tc ** 3, tc ** 4
    lp = norm360(218.3164477 + 481267.88123421 * tc - 0.0015786 * t2 + t3 / 538841 - t4 / 65194000)
    d = norm360(297.8501921 + 445267.1114034 * tc - 0.0018819 * t2 + t3 / 545868 - t4 / 113065000)
    m = norm360(357.5291092 + 35999.0502909 * tc - 0.0001536 * t2 + t3 / 24490000)
    mp = norm360(134.9633964 + 477198.8675055 * tc + 0.0087414 * t2 + t3 / 69699 - t4 / 14712000)
    f = norm360(93.2720950 + 483202.0175233 * tc - 0.0036539 * t2 - t3 / 3526000 + t4 / 863310000)
    a1, a2, a3 = 119.75 + 131.849 * tc, 53.09 + 479264.290 * tc, 313.45 + 481266.484 * tc
    e = 1 - 0.002516 * tc - 0.0000074 * t2
    sl = sr = sb = 0.0
    for cd, cm, cmp, cf, lv, rv in _LR:
        arg = cd * d + cm * m + cmp * mp + cf * f
        ef = e if abs(cm) == 1 else (e * e if abs(cm) == 2 else 1)
        sl += lv * ef * _sind(arg)
        sr += rv * ef * _cosd(arg)
    for cd, cm, cmp, cf, v in _B:
        arg = cd * d + cm * m + cmp * mp + cf * f
        ef = e if abs(cm) == 1 else (e * e if abs(cm) == 2 else 1)
        sb += v * ef * _sind(arg)
    sl += 3958 * _sind(a1) + 1962 * _sind(lp - f) + 318 * _sind(a2)
    sb += (-2235 * _sind(lp) + 382 * _sind(a3) + 175 * _sind(a1 - f) + 175 * _sind(a1 + f)
           + 127 * _sind(lp - mp) - 115 * _sind(lp + mp))
    omega = 125.04452 - 1934.136261 * tc
    lsun = 280.4665 + 36000.7698 * tc
    dpsi = (-17.20 * _sind(omega) - 1.32 * _sind(2 * lsun) - 0.23 * _sind(2 * lp) + 0.21 * _sind(2 * omega)) / 3600
    lam = norm360(lp + sl / 1000000 + dpsi)
    beta = sb / 1000000
    dist = 385000.56 + sr / 1000
    eps = obliquity(tc)
    ra = norm360(_atan2d(_sind(lam) * _cosd(eps) - _tand(beta) * _sind(eps), _cosd(lam)))
    dec = _asind(_sind(beta) * _cosd(eps) + _cosd(beta) * _sind(eps) * _sind(lam))
    return {"ra": ra, "dec": dec, "lambda": lam, "parallax": _asind(6378.14 / dist), "dist_km": dist}


def altitude(ra, dec, ts, lat, lon):
    h = gmst(jd(ts)) + lon - ra
    return _asind(_sind(lat) * _sind(dec) + _cosd(lat) * _cosd(dec) * _cosd(h))


def crossings(fn, t_from, t_to, step=600.0, jump_guard=None):
    """Sign changes of fn in [t_from, t_to): scanned every `step` s, bisected to 1 s.
    Returns [(ts, rising)]."""
    out = []
    t0, v0 = t_from, fn(t_from)
    while t0 < t_to:
        t1 = min(t0 + step, t_to)
        v1 = fn(t1)
        jump = jump_guard is not None and abs(v1 - v0) > jump_guard
        if not jump and (v0 < 0) != (v1 < 0):
            a, b, fa = t0, t1, v0
            while b - a > 1:
                mid = a + (b - a) / 2
                fm = fn(mid)
                if (fm < 0) == (fa < 0):
                    a, fa = mid, fm
                else:
                    b = mid
            t = a + (b - a) / 2
            if t < t_to:
                out.append((t, v0 < 0))
        t0, v0 = t1, v1
    return out


def illumination(ts):
    j = jd(ts)
    mo = moon_position(j)
    s_ra, s_dec = sun_position(j)
    cos_psi = _sind(s_dec) * _sind(mo["dec"]) + _cosd(s_dec) * _cosd(mo["dec"]) * _cosd(s_ra - mo["ra"])
    psi = math.acos(max(-1.0, min(1.0, cos_psi)))
    r_sun = 149597870.0
    i = math.atan2(r_sun * math.sin(psi), mo["dist_km"] - r_sun * math.cos(psi))
    # Swift's .rounded() is half away from zero; illumination is never negative
    return int(math.floor((1 + math.cos(i)) / 2 * 100 + 0.5))


def elongation(ts):
    j = jd(ts)
    return norm360(moon_position(j)["lambda"] - sun_longitude(j))


def phase_info(start_ts):
    noon = start_ts + 43200
    illum = illumination(noon)
    waxing = elongation(noon) < 180
    if illum == 0:
        name = "New Moon"
    elif illum == 100:
        name = "Full Moon"
    elif illum == 50:
        name = "First Quarter" if waxing else "Third Quarter"
    elif illum < 50:
        name = "Waxing Crescent" if waxing else "Waning Crescent"
    else:
        name = "Waxing Gibbous" if waxing else "Waning Gibbous"
    return name, illum


def phoenix_midnight_ts(ds):
    d = date.fromisoformat(ds)
    return datetime(d.year, d.month, d.day, tzinfo=MST).timestamp()


def day(ds, lat, lon):
    """One Arizona day's sun / moon times for (lat, lon), USNO-style "HH:MM" (None when the event
    does not happen that day). Keys match refresh.py usno(): sunrise, sunset, moonrise, moonset,
    upper (upper transit), phase, illum."""
    start = phoenix_midnight_ts(ds)
    end = start + 86400

    def sun_alt(t):
        ra, dec = sun_position(jd(t))
        return altitude(ra, dec, t, lat, lon) + 0.8333

    def moon_alt(t):
        mo = moon_position(jd(t))
        return altitude(mo["ra"], mo["dec"], t, lat, lon) - (0.7275 * mo["parallax"] - 0.5667)

    def moon_ha(t):
        mo = moon_position(jd(t))
        return wrap180(gmst(jd(t)) + lon - mo["ra"])

    sun = crossings(sun_alt, start, end)
    moon = crossings(moon_alt, start, end)
    transit = next((c for c in crossings(moon_ha, start, end, 600, 90) if c[1]), None)

    def hhmm(c):
        if c is None:
            return None
        mins = int(math.floor((c[0] - start) / 60 + 0.5))
        return f"{(mins // 60) % 24:02d}:{mins % 60:02d}"

    phase, illum = phase_info(start)
    return {"date": ds,
            "sunrise": hhmm(next((c for c in sun if c[1]), None)),
            "sunset": hhmm(next((c for c in sun if not c[1]), None)),
            "moonrise": hhmm(next((c for c in moon if c[1]), None)),
            "moonset": hhmm(next((c for c in moon if not c[1]), None)),
            "upper": hhmm(transit), "phase": phase, "illum": illum}


if __name__ == "__main__":  # quick look: python3 scripts/sunmoon.py 2026-12-13 33.45 -112.07
    import sys
    print(day(sys.argv[1], float(sys.argv[2]), float(sys.argv[3])))
