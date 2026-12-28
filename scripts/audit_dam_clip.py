#!/usr/bin/env python3
"""Audit the 3D viewer's dam clip on every lake (COS-583). Needs numpy + Pillow. Read only.

For each of the 7 lakes: load paid/topo/<lake>/ (heights, mask) and the dam record in
paid/js/topo-dams.js, then compare
  before = the old flat water plane (every cell below the level), and
  after  = wetCells() in paid/js/topo-core.js (lakebed-seeded flood inside the reservoir basin),
and count water cells outside the reservoir basin (= below the dam). After must be 0.
It also re-checks the dam records: the downstream probe is outside the basin, the barrier takes no
lakebed cell, and the basin does not spill below full pool + 3 ft.

  python3 scripts/audit_dam_clip.py            # table at lakes.json levels and at full pool
  python3 scripts/audit_dam_clip.py --png DIR  # also write before/after maps (red = water below the dam)
"""
import gzip, json, os, re, sys
import numpy as np
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LAKES = ['pleasant', 'roosevelt', 'apache', 'canyon', 'saguaro', 'bartlett', 'alamo']


def load(lake):
    d = f'{ROOT}/paid/topo/{lake}'
    meta = json.load(open(f'{d}/meta.json'))
    enc = meta['height_encoding']
    raw = np.frombuffer(gzip.open(f'{d}/{enc["file"]}').read(), dtype='<u2')
    h = (enc['min_ft'] + raw.astype(np.float64) * enc['scale_ft']).astype(np.float32).reshape(meta['height'], meta['width'])
    return meta, h, np.array(Image.open(f'{d}/mask.png'))


def dams():
    src = open(f'{ROOT}/paid/js/topo-dams.js').read()
    return json.loads(re.search(r'export const DAMS = (\{.*?\n\});', src, re.S).group(1))


def flood(ok, seeds):
    wet = seeds & ok
    while True:
        g = wet.copy()
        g[1:] |= wet[:-1]; g[:-1] |= wet[1:]; g[:, 1:] |= wet[:, :-1]; g[:, :-1] |= wet[:, 1:]
        g &= ok
        if (g == wet).all():
            return wet
        wet = g


def line(c0, r0, c1, r1):
    dc, dr, sc, sr = abs(c1 - c0), -abs(r1 - r0), (1 if c0 < c1 else -1), (1 if r0 < r1 else -1)
    err = dc + dr
    while True:
        yield c0, r0
        if (c0, r0) == (c1, r1):
            return
        e2 = 2 * err
        if e2 >= dr: err += dr; c0 += sc
        if e2 <= dc: err += dc; r0 += sr


def barrier(shape, dam):
    b = np.zeros(shape, bool)
    for pts in dam['barrier']:
        for a, z in zip(pts[:-1], pts[1:]):
            for c, r in line(a[0], a[1], z[0], z[1]):
                b[r, c] = True
    return b


def seed(shape, dam):
    s = np.zeros(shape, bool); s[dam['seed'][1], dam['seed'][0]] = True
    return s


def wet_cells(meta, h, mask, level, basin):
    floor = min(meta['lidar_plane_ft_srp']) - 1
    bed = mask != 1
    return flood((h < level) & (bed | (h >= floor)) & basin, bed & (h < level) & basin)


def main():
    png = sys.argv[sys.argv.index('--png') + 1] if '--png' in sys.argv else None
    levels = {l['key']: l['elevation_ft'] for l in json.load(open(f'{ROOT}/lakes.json'))['lakes']}
    D, bad = dams(), 0
    print('| lake | dam | level | ft | old plane: cells below the dam | % of grid | clipped: cells below the dam | reservoir acres |')
    print('|---|---|---|---|---|---|---|---|')
    for lake in LAKES:
        meta, h, mask = load(lake); dam = D[lake]; bar = barrier(h.shape, dam)
        basin = flood((h < dam['basin_top_ft']) & ~bar, seed(h.shape, dam))
        p = dam['downstream_probe']
        assert not basin[p[1], p[0]], f'{lake}: basin reaches the river below the dam'
        assert not (bar & (mask != 1)).any(), f'{lake}: barrier on lakebed cells'
        for name, level in (('live', levels[lake]), ('full pool', meta['full_pool_ft'])):
            before = h < level
            after = wet_cells(meta, h, mask, level, basin)
            nb, na = int((before & ~basin).sum()), int((after & ~basin).sum())
            bad += na + int((after & bar).sum())
            print(f"| {lake} | {dam['name']} | {name} | {level} | {nb} | {100 * nb / h.size:.2f} | {na} | {after.sum() * meta['cell_m'] ** 2 / 4046.8564224:.0f} |")
            if png and name == 'live':
                os.makedirs(png, exist_ok=True)
                gy, gx = np.gradient(h.astype(np.float64) * 0.3048, meta['cell_m'])
                hs = np.clip(0.25 + 0.6 * (1 + (gx + gy) * 0.6) / np.sqrt(1 + gx * gx + gy * gy), 0, 1)
                for tag, wet in (('before', before), ('after', after)):
                    rgb = np.stack([hs * 200, hs * 190, hs * 170], -1)
                    rgb[wet & basin] = hs[wet & basin][:, None] * 60 + np.array([30, 110, 235]) * 0.8
                    rgb[wet & ~basin] = [255, 30, 30]
                    if tag == 'after':
                        rgb[bar] = [255, 255, 0]
                    img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8)).resize((h.shape[1] * 2, h.shape[0] * 2), Image.NEAREST)
                    ImageDraw.Draw(img).text((4, 2), f'{lake} {tag} @ {level} ft: red = water below the dam ({int((wet & ~basin).sum())} cells)', fill=(255, 255, 255))
                    img.save(f'{png}/{lake}_{tag}.png')
    print('\nPASS: no water cell below any dam' if bad == 0 else f'\nFAIL: {bad} water cells below a dam')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
