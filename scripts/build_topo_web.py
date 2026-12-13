#!/usr/bin/env python3
"""Convert the B4UFish app's Topo grids into web assets for the paid 3D viewer (paid/3d.html).

Source (READ ONLY, never written): ~/dev/b4ufish-chips-bites/Resources/Topo
  <lake>_height.f32  little-endian float32 feet, row-major, row 0 = north, col 0 = west
  <lake>_mask.u8     uint8 per cell: 1 = real lidar, 2 = satellite waterline, 0 = APPROXIMATE bed
  <lake>_meta.json   grid + datum + level metadata
  <lake>_naip.jpg    aerial photo covering the grid
Lakes: alamo apache bartlett canyon pleasant roosevelt saguaro + the jojoba 6 m detail patch
(Bartlett, Jojoba ramp area).

Output (default paid/topo/, one folder per lake so the viewer lazy-loads per lake):
  <lake>/height.u16.gz  raw little-endian uint16, gzipped. feet = min_ft + value * scale_ft
  <lake>/mask.png       1-channel (greyscale, 8-bit) PNG, pixel value = mask class 0/1/2
  <lake>/aerial.webp    aerial photo, longest side capped at 2048 px (mobile GPU texture limit)
  <lake>/meta.json      slimmed meta (grid, datum offset, full pool, decode constants)
  manifest.json         list of lakes + sizes, read first by the viewer

Why raw uint16 + gzip and not a 16-bit PNG: browsers decode PNGs through <canvas>, which only
exposes 8 bits per channel, so a 16-bit PNG needs a custom PNG decoder in JS. Raw uint16 needs
only DecompressionStream('gzip') (all current browsers) and a typed-array view. Precision: one
step = (max-min)/65535 ft, 0.013-0.089 ft on these grids (worst: Apache, about 1 inch).

Datum: every grid is in its lake's *reporting* datum (SRP / CAP / USACE), the same datum that
lakes.json elevation_ft uses (the app draws the water plane at the live ft directly on the
grid). navd88_minus_srp_offset_ft is kept so the viewer can also show NAVD88 values.

Stdlib only (no numpy/Pillow); WebP via the cwebp CLI (brew install webp).
Usage:
  python3 scripts/build_topo_web.py [--src DIR] [--out DIR] [--quality 72]
  python3 scripts/build_topo_web.py --check     # verify outputs decode and match the source
"""
import argparse
import array
import gzip
import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import zlib

LAKES = ["alamo", "apache", "bartlett", "canyon", "pleasant", "roosevelt", "saguaro", "jojoba"]
# lakes.json key for the live level (jojoba is a detail patch on Bartlett)
LEVEL_KEY = {k: k for k in LAKES}
LEVEL_KEY["jojoba"] = "bartlett"
NAMES = {
    "alamo": "Alamo Lake", "apache": "Apache Lake", "bartlett": "Bartlett Lake",
    "canyon": "Canyon Lake", "pleasant": "Lake Pleasant", "roosevelt": "Roosevelt Lake",
    "saguaro": "Saguaro Lake", "jojoba": "Bartlett: Jojoba detail (6 m)",
}
DEFAULT_SRC = os.path.expanduser("~/dev/b4ufish-chips-bites/Resources/Topo")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(ROOT, "paid", "topo")
MAX_TEX = 2048
BUDGET_BYTES = 8 * 1024 * 1024

META_KEYS = [
    "width", "height", "cell_m", "bbox", "origin_utm", "crs", "units", "datum",
    "full_pool_ft", "dead_pool_ft", "srp_level_ft", "srp_level_as_of", "lidar_plane_ft_srp",
    "approx_bed_min_ft", "mask_values", "corners_lonlat", "size_m",
]


def read_f32(path):
    a = array.array("f")
    with open(path, "rb") as f:
        a.frombytes(f.read())
    if sys.byteorder != "little":
        a.byteswap()
    return a


def quantize(heights):
    lo, hi = min(heights), max(heights)
    scale = (hi - lo) / 65535.0 if hi > lo else 1.0
    q = array.array("H", (min(65535, max(0, int(round((h - lo) / scale)))) for h in heights))
    if sys.byteorder != "little":
        q.byteswap()
    return lo, hi, scale, q


def gz_write(path, data):
    # mtime=0 keeps output byte-identical between runs (repeatable builds)
    with open(path, "wb") as raw:
        with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as g:
            g.write(data)


def png_gray8(path, width, height, data):
    """Write an 8-bit greyscale PNG (colour type 0) with stdlib zlib. No gAMA/iCCP/sRGB chunk, so
    browsers apply no colour management; the viewer decodes it with
    createImageBitmap(blob, {colorSpaceConversion: 'none'}) and reads channel R."""
    def chunk(tag, body):
        c = struct.pack(">I", len(body)) + tag + body
        return c + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)
    rows = b"".join(b"\x00" + data[r * width:(r + 1) * width] for r in range(height))
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


def read_png_gray8(path):
    """Minimal decoder for the PNGs png_gray8 writes (filter 0 rows only); used by --check."""
    b = open(path, "rb").read()
    assert b[:8] == b"\x89PNG\r\n\x1a\n"
    i, idat, w, h = 8, b"", 0, 0
    while i < len(b):
        n = struct.unpack(">I", b[i:i + 4])[0]
        tag, body = b[i + 4:i + 8], b[i + 8:i + 8 + n]
        if tag == b"IHDR":
            w, h, depth, ctype = struct.unpack(">IIBB", body[:10])
            assert depth == 8 and ctype == 0
        elif tag == b"IDAT":
            idat += body
        i += 12 + n
    raw = zlib.decompress(idat)
    out = bytearray()
    for r in range(h):
        row = raw[r * (w + 1):(r + 1) * (w + 1)]
        assert row[0] == 0
        out += row[1:]
    return w, h, bytes(out)


def jpeg_size(path):
    out = subprocess.run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", path],
                         capture_output=True, text=True, check=True).stdout
    w = int(out.split("pixelWidth:")[1].split()[0])
    h = int(out.split("pixelHeight:")[1].split()[0])
    return w, h


def to_webp(src, dst, quality):
    w, h = jpeg_size(src)
    cmd = ["cwebp", "-quiet", "-q", str(quality), "-m", "6", "-metadata", "none"]
    if max(w, h) > MAX_TEX:
        if w >= h:
            cmd += ["-resize", str(MAX_TEX), "0"]
            w, h = MAX_TEX, round(h * MAX_TEX / w)
        else:
            cmd += ["-resize", "0", str(MAX_TEX)]
            w, h = round(w * MAX_TEX / h), MAX_TEX
    subprocess.run(cmd + [src, "-o", dst], check=True)
    return w, h


def slim_meta(lake, m, lo, hi, scale, tex_wh):
    out = {k: m[k] for k in META_KEYS if k in m}
    out["lake"] = lake
    out["name"] = NAMES[lake]
    out["level_key"] = LEVEL_KEY[lake]
    off = m.get("navd88_minus_srp_offset_ft", m.get("offset_ft"))
    out["navd88_minus_srp_offset_ft"] = off
    # Datum of the grid heights. lakes.json elevation_ft is also in the reporting datum, so the
    # viewer's gridLevel() is an identity today; it still converts if a NAVD88 level is supplied.
    out["grid_datum"] = "reporting"
    out["level_datum_note"] = ("Grid heights and lakes.json elevation_ft are both in the lake's "
                               "reporting datum; water plane = elevation_ft. NAVD88 = value + offset.")
    if lake == "jojoba":
        out["parent"] = "bartlett"
        out["full_pool_ft"] = 1798.0  # Bartlett full pool (patch meta has none)
    out["height_encoding"] = {
        "file": "height.u16.gz", "format": "uint16le", "gzip": True,
        "min_ft": round(lo, 4), "max_ft": round(hi, 4), "scale_ft": scale,
        "formula": "ft = min_ft + value * scale_ft",
    }
    out["mask_encoding"] = {"file": "mask.png", "format": "png-gray8",
                            "decode": "createImageBitmap(blob,{colorSpaceConversion:'none'}) -> canvas -> R channel"}
    out["texture"] = {"file": "aerial.webp", "width": tex_wh[0], "height": tex_wh[1]}
    src = m.get("sources") or []
    out["attribution"] = [s.split(" (")[0][:140] for s in src[:6]] or [
        "USGS 3DEP lidar", "USDA NAIP imagery", "OpenStreetMap contributors (ODbL)"]
    return out


def build(src, out, quality):
    os.makedirs(out, exist_ok=True)
    manifest = {"version": 1, "lakes": []}
    total = 0
    for lake in LAKES:
        mpath = os.path.join(src, f"{lake}_meta.json")
        m = json.load(open(mpath))
        w, h = m["width"], m["height"]
        heights = read_f32(os.path.join(src, f"{lake}_height.f32"))
        assert len(heights) == w * h, (lake, len(heights), w * h)
        with open(os.path.join(src, f"{lake}_mask.u8"), "rb") as f:
            mask = f.read()
        assert len(mask) == w * h, (lake, "mask")
        lo, hi, scale, q = quantize(heights)
        d = os.path.join(out, lake)
        os.makedirs(d, exist_ok=True)
        gz_write(os.path.join(d, "height.u16.gz"), q.tobytes())
        old = os.path.join(d, "mask.u8.gz")
        if os.path.exists(old):
            os.remove(old)  # earlier format, replaced by mask.png
        png_gray8(os.path.join(d, "mask.png"), w, h, mask)
        tex = to_webp(os.path.join(src, f"{lake}_naip.jpg"), os.path.join(d, "aerial.webp"), quality)
        meta = slim_meta(lake, m, lo, hi, scale, tex)
        with open(os.path.join(d, "meta.json"), "w") as f:
            json.dump(meta, f, indent=1, sort_keys=True)
            f.write("\n")
        size = sum(os.path.getsize(os.path.join(d, n)) for n in os.listdir(d))
        total += size
        manifest["lakes"].append({"id": lake, "name": NAMES[lake], "level_key": LEVEL_KEY[lake],
                                  "bytes": size, "width": w, "height": h, "cell_m": m["cell_m"]})
        print(f"{lake:10s} {w}x{h} @{m['cell_m']} m  step {scale:.4f} ft  {size/1e6:.2f} MB")
    manifest["total_bytes"] = total
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
        f.write("\n")
    print(f"total {total/1e6:.2f} MB (budget {BUDGET_BYTES/1e6:.1f} MB)")
    if total > BUDGET_BYTES:
        print("WARNING: over budget; lower --quality", file=sys.stderr)
        return 1
    return 0


def check(src, out):
    """Decode every output and compare with the float32 source (max error <= half a step)."""
    bad = 0
    for lake in LAKES:
        d = os.path.join(out, lake)
        meta = json.load(open(os.path.join(d, "meta.json")))
        enc = meta["height_encoding"]
        q = array.array("H")
        q.frombytes(gzip.decompress(open(os.path.join(d, "height.u16.gz"), "rb").read()))
        if sys.byteorder != "little":
            q.byteswap()
        src_h = read_f32(os.path.join(src, f"{lake}_height.f32"))
        err = max(abs(enc["min_ft"] + v * enc["scale_ft"] - s) for v, s in zip(q, src_h))
        mw, mh, mask = read_png_gray8(os.path.join(d, "mask.png"))
        assert (mw, mh) == (meta["width"], meta["height"]), (lake, "mask size")
        same_mask = hashlib.sha256(mask).digest() == hashlib.sha256(
            open(os.path.join(src, f"{lake}_mask.u8"), "rb").read()).digest()
        ok = len(q) == meta["width"] * meta["height"] and err <= enc["scale_ft"] * 0.5 + 0.0002 and same_mask
        bad += not ok
        print(f"{lake:10s} n={len(q)} max_err={err:.4f} ft (step {enc['scale_ft']:.4f}) mask_ok={same_mask} {'OK' if ok else 'FAIL'}")
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=DEFAULT_SRC)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--quality", type=int, default=72)
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    if os.path.realpath(a.out).startswith(os.path.realpath(a.src)):
        sys.exit("refusing to write inside the source Topo folder")
    if a.check:
        sys.exit(check(a.src, a.out))
    if not shutil.which("cwebp"):
        sys.exit("cwebp not found (brew install webp)")
    sys.exit(build(a.src, a.out, a.quality))


if __name__ == "__main__":
    main()
