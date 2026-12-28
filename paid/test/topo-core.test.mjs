// node --test paid/test/   (Node 18+, no dependencies)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as C from '../js/topo-core.js';

const topo = (p) => fileURLToPath(new URL('../topo/' + p, import.meta.url));

test('decodeHeights maps uint16 LE to feet', () => {
  const b = new Uint8Array([0, 0, 0xff, 0xff, 0x00, 0x80]);
  const h = C.decodeHeights(b, { min_ft: 1000, scale_ft: 0.01 }, 3);
  assert.equal(h[0], 1000);
  assert.ok(Math.abs(h[1] - (1000 + 655.35)) < 1e-3);
  assert.ok(Math.abs(h[2] - (1000 + 327.68)) < 1e-3);
  assert.throws(() => C.decodeHeights(b, { min_ft: 0, scale_ft: 1 }, 4));
});

test('real Bartlett asset decodes to the meta range and plausible depths', () => {
  const meta = JSON.parse(readFileSync(topo('bartlett/meta.json')));
  const raw = readFileSync(topo('bartlett/height.u16.gz'));
  assert.ok(C.isGzip(raw));
  const h = C.decodeHeights(gunzipSync(raw), meta.height_encoding, meta.width * meta.height);
  const { lo, hi } = C.range(h);
  assert.ok(Math.abs(lo - meta.height_encoding.min_ft) < 0.01);
  assert.ok(Math.abs(hi - meta.height_encoding.max_ft) < 0.05);
  const ws = C.waterStats(h, C.gridLevel(1794.42, meta));
  assert.ok(ws.max_depth_ft > 100 && ws.max_depth_ft < 260, 'Bartlett max depth ' + ws.max_depth_ft);
  assert.ok(ws.wet_pct > 2 && ws.wet_pct < 60);
});

test('every lake meta has datum offset, full pool and decode constants', () => {
  const man = JSON.parse(readFileSync(topo('manifest.json')));
  assert.equal(man.lakes.length, 8);
  assert.ok(man.total_bytes < 8 * 1024 * 1024);
  for (const l of man.lakes) {
    const m = JSON.parse(readFileSync(topo(l.id + '/meta.json')));
    assert.equal(typeof m.navd88_minus_srp_offset_ft, 'number', l.id);
    assert.equal(typeof m.full_pool_ft, 'number', l.id);
    assert.equal(m.grid_datum, 'reporting');
    assert.equal(m.mask_encoding.file, 'mask.png');
    const png = readFileSync(topo(l.id + '/' + m.mask_encoding.file));
    assert.equal(png.readUInt32BE(16), m.width); // IHDR width
    assert.equal(png.readUInt32BE(20), m.height);
    assert.equal(png[24], 8); assert.equal(png[25], 0); // 8-bit greyscale, 1 channel
  }
});

test('gridLevel converts between reporting datum and NAVD88', () => {
  const meta = { grid_datum: 'reporting', navd88_minus_srp_offset_ft: 2.0 };
  assert.equal(C.gridLevel(1500, meta), 1500);
  assert.equal(C.gridLevel(1502, meta, 'navd88'), 1500);
  assert.equal(C.gridLevel(1500, { grid_datum: 'navd88', navd88_minus_srp_offset_ft: 2 }, 'reporting'), 1502);
  assert.equal(C.gridLevel(null, meta), null);
});

test('bilinear sampling and profile depths', () => {
  const h = new Float32Array([0, 10, 20, 30]); // 2x2
  assert.equal(C.sampleBilinear(h, 2, 2, 0.5, 0.5), 15);
  assert.equal(C.sampleBilinear(h, 2, 2, -5, -5), 0);
  const pr = C.profile(h, 2, 2, 10, { x: 0, y: 0 }, { x: 1, y: 1 }, 25, 3);
  assert.equal(pr.points.length, 3);
  assert.ok(Math.abs(pr.length_m - Math.SQRT2 * 10) < 1e-9);
  assert.deepEqual(pr.points.map((p) => p.depth_ft), [25, 10, 0]);
  assert.equal(pr.max_depth_ft, 25);
});

test('thinning keeps phones near 50-90k vertices', () => {
  assert.equal(C.thinStep(512, 630, { mobile: false }), 2); // 322k > 260k cap
  assert.equal(C.thinStep(406, 729, { mobile: true }), 2);
  const n = Math.ceil(406 / 2) * Math.ceil(729 / 2);
  assert.ok(n > 50000 && n < 90000, String(n));
  const g = C.thinGrid(new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 3, 3, 2);
  assert.deepEqual([g.w, g.rows, ...g.heights], [2, 2, 1, 3, 7, 9]);
});

test('frame round-trips grid <-> world', () => {
  const f = C.makeFrame({ width: 11, height: 21, cell_m: 10 }, 100, 2);
  const [x, y, z] = f.toWorld(3, 7, 100 + C.FT_PER_M);
  assert.ok(Math.abs(y - 2) < 1e-9);
  const g = f.toGrid(x, z);
  assert.ok(Math.abs(g.x - 3) < 1e-9 && Math.abs(g.y - 7) < 1e-9);
});

test('tilt is relative to the rest pose and follows screen rotation', () => {
  const rest = { beta: 40, gamma: 0 };
  const d0 = C.tiltToOrbit(rest, { beta: 40, gamma: 10 }, 0);
  assert.ok(Math.abs(d0.dAzimuth - 10 * Math.PI / 180) < 1e-9);
  assert.equal(d0.dPolar, 0);
  const d90 = C.tiltToOrbit({ beta: 0, gamma: 0 }, { beta: 10, gamma: 0 }, 90);
  assert.ok(Math.abs(d90.dAzimuth - 10 * Math.PI / 180) < 1e-9);
  const big = C.tiltToOrbit(rest, { beta: 40, gamma: 200 }, 0);
  assert.ok(Math.abs(big.dAzimuth - Math.PI / 4) < 1e-9); // clamped to 45 deg
});

test('tilt mode and device detection', () => {
  assert.equal(C.tiltMode({}), 'drag');
  assert.equal(C.tiltMode({ DeviceOrientationEvent: function () {} }), 'direct');
  const ios = function () {}; ios.requestPermission = () => Promise.resolve('granted');
  assert.equal(C.tiltMode({ DeviceOrientationEvent: ios }), 'ios-permission');
  assert.equal(C.isMobileish({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 }), true); // iPad
  assert.equal(C.isMobileish({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }), false);
  assert.equal(C.isMobileish({ userAgent: 'x', userAgentData: { mobile: true } }), true);
});

// ---------- COS-583: 3D water clipped at the dam, and the real Sentinel-2 clarity photo ----------
import { inflateSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { DAMS, damFor } from '../js/topo-dams.js';

/** Minimal PNG reader for the mask files (8-bit greyscale, not interlaced). */
function readGrayPng(buf) {
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  assert.deepEqual([buf[24], buf[25], buf[28]], [8, 0, 0], '8-bit grey, no interlace');
  const idat = [];
  for (let o = 8; o < buf.length;) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8);
    if (type === 'IDAT') idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), out = new Uint8Array(w * h);
  for (let r = 0; r < h; r++) {
    const f = raw[r * (w + 1)], line = raw.subarray(r * (w + 1) + 1, (r + 1) * (w + 1));
    for (let c = 0; c < w; c++) {
      const a = c ? out[r * w + c - 1] : 0, b = r ? out[(r - 1) * w + c] : 0, d = r && c ? out[(r - 1) * w + c - 1] : 0;
      let p = 0;
      if (f === 1) p = a; else if (f === 2) p = b; else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) { const q = a + b - d, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - d); p = pa <= pb && pa <= pc ? a : (pb <= pc ? b : d); }
      out[r * w + c] = (line[c] + p) & 255;
    }
  }
  return out;
}
function loadLake(id) {
  const meta = JSON.parse(readFileSync(topo(id + '/meta.json')));
  const h = C.decodeHeights(gunzipSync(readFileSync(topo(id + '/height.u16.gz'))), meta.height_encoding, meta.width * meta.height);
  const mask = readGrayPng(readFileSync(topo(id + '/mask.png')));
  return { meta, h, mask, w: meta.width, rows: meta.height };
}
const SEVEN = ['pleasant', 'roosevelt', 'apache', 'canyon', 'saguaro', 'bartlett', 'alamo'];
const count = (a, f = (v) => v) => { let n = 0; for (let i = 0; i < a.length; i++) if (f(a[i], i)) n++; return n; };

test('dam clip: a barrier line stops the flood; nothing is wet without a way to find the lake', () => {
  // 7 x 3 trough, all 10 ft, a dam line down col 3. Seed on the left (reservoir) side.
  const w = 7, rows = 3, h = new Float32Array(w * rows).fill(10);
  const dam = { seed: [1, 1], barrier: [[[3, 0], [3, 2]]], basin_top_ft: 50 };
  assert.deepEqual(C.lineCells(0, 0, 3, 2).map((p) => p.join()), ['0,0', '1,1', '2,1', '3,2']);
  const basin = C.reservoirBasin(h, w, rows, dam);
  assert.equal(count(basin), 9, 'cols 0-2 only');
  const wet = C.wetCells(h, w, rows, 20, { dam, basin });
  assert.equal(count(wet), 9);
  for (let r = 0; r < rows; r++) for (let c = 3; c < w; c++) assert.equal(wet[r * w + c], 0, `col ${c} is below the dam`);
  assert.equal(count(C.wetCells(h, w, rows, 5, { dam, basin })), 0, 'level below the bed');
  assert.equal(count(C.wetCells(h, w, rows, 20)), 0, 'no mask and no dam: no water rather than a fake lake');
  assert.equal(C.reservoirBasin(h, w, rows, null), null);
  // The old plane counted all 21 cells; the clipped stats count 9.
  assert.equal(C.waterStats(h, 20).wet_cells, 21);
  assert.equal(C.waterStats(h, 20, wet).wet_cells, 9);
  // Water mesh: no vertex on a blocked (below the dam) cell, so the surface ends at the dam.
  const blocked = C.blockedCells(h, w, rows, 20, basin);
  assert.equal(count(blocked), 12);
  const m = C.waterMesh(wet, blocked, w, rows, 1);
  assert.equal(m.index.length / 6, 4, 'quads between cols 0-2 only');
  for (let i = 0; i < m.cols.length; i++) assert.ok(m.cols[i] <= 2);
  // A depth profile across the dam has water only on the reservoir side.
  const pr = C.profile(h, w, rows, 10, { x: 0, y: 1 }, { x: 6, y: 1 }, 20, 7, wet);
  assert.deepEqual(pr.points.map((p) => p.depth_ft), [10, 10, 10, 0, 0, 0, 0]);
});

test('dam clip: mask rule keeps low real ground dry and the basin keeps stray lakebed cells dry', () => {
  // row: bed bed | real-low real-low | bed (a pool below the dam that the lidar also flattened)
  const w = 5, rows = 1, h = new Float32Array([90, 90, 60, 60, 60]), mask = new Uint8Array([0, 0, 1, 1, 0]);
  const meta = { lidar_plane_ft_srp: [100, 100] };
  const noDam = C.wetCells(h, w, rows, 95, { mask, meta });
  assert.deepEqual([...noDam], [1, 1, 0, 0, 1], 'mask alone: the tailwater pool is still flooded');
  const dam = { seed: [0, 0], barrier: [[[2, 0], [2, 0]]], basin_top_ft: 103 };
  assert.deepEqual([...C.wetCells(h, w, rows, 95, { mask, meta, dam })], [1, 1, 0, 0, 0]);
});

test('all 7 lakes: zero water cells below the dam, at the stored level and at full pool', () => {
  for (const id of SEVEN) {
    const L = loadLake(id), dam = damFor(id);
    assert.ok(dam && dam.name, id + ' has a dam record');
    const basin = C.reservoirBasin(L.h, L.w, L.rows, dam), bar = C.barrierCells(dam, L.w, L.rows);
    const probe = dam.downstream_probe[1] * L.w + dam.downstream_probe[0], seed = dam.seed[1] * L.w + dam.seed[0];
    assert.equal(basin[probe], 0, id + ': the river below the dam is outside the basin');
    assert.equal(basin[seed], 1, id);
    assert.equal(count(bar, (v, i) => v && L.mask[i] !== 1), 0, id + ': the barrier takes no lakebed cell');
    for (const level of [L.meta.srp_level_ft, L.meta.full_pool_ft]) {
      const naive = count(L.h, (v, i) => v < level && !basin[i]);
      assert.ok(naive > 50, `${id} @ ${level}: the old flat plane flooded ${naive} cells below the dam`);
      for (const opts of [{ mask: L.mask, meta: L.meta, dam, basin }, { dam, basin }]) { // with and without mask.png
        const wet = C.wetCells(L.h, L.w, L.rows, level, opts);
        assert.equal(count(wet, (v, i) => v && !basin[i]), 0, `${id} @ ${level}: wet cells outside the reservoir`);
        assert.equal(count(wet, (v, i) => v && bar[i]), 0, id + ': barrier cells stay dry');
        assert.equal(wet[probe], 0, id + ': downstream probe is dry');
        assert.equal(wet[seed], 1, id + ': reservoir seed is wet');
        assert.equal(count(wet, (v, i) => v && !(L.h[i] < level)), 0, id + ': nothing above the level is wet');
        const blocked = C.blockedCells(L.h, L.w, L.rows, level, basin);
        for (const step of [1, 2]) {
          const m = C.waterMesh(wet, blocked, L.w, L.rows, step);
          assert.ok(m.index.length > 0, id);
          for (let i = 0; i < m.cols.length; i++) assert.equal(blocked[m.rows[i] * L.w + m.cols[i]], 0, `${id}: water vertex below the dam`);
        }
      }
    }
  }
});

test('Bartlett: about 2,500 acres of reservoir, and the Verde below the dam is dry', () => {
  const L = loadLake('bartlett'), dam = damFor('bartlett');
  const level = 1794.07; // the level in Tim's report
  const wet = C.wetCells(L.h, L.w, L.rows, level, { mask: L.mask, meta: L.meta, dam });
  const acres = count(wet) * L.meta.cell_m ** 2 / 4046.8564224;
  assert.ok(acres > 2400 && acres < 2800, 'acres ' + acres.toFixed(0)); // Reclamation 2022: 2,815 ac at full pool (1,798 ft)
  const basin = C.reservoirBasin(L.h, L.w, L.rows, dam);
  const naiveBelowDam = count(L.h, (v, i) => v < level && !basin[i]);
  assert.ok(naiveBelowDam > 10000, 'old plane: ' + naiveBelowDam + ' cells of fake lake below the dam');
  // every cell on the river below the dam (real lidar ground under 1,700 ft) is dry
  assert.equal(count(wet, (v, i) => v && L.mask[i] === 1 && L.h[i] < 1700), 0);
  // the Jojoba detail patch sits inside the reservoir: no dam record, the mask rule still applies
  assert.equal(damFor('jojoba'), null);
  const J = loadLake('jojoba');
  const jw = C.wetCells(J.h, J.w, J.rows, level, { mask: J.mask, meta: J.meta, dam: null });
  assert.ok(count(jw) > 1000 && count(jw) <= count(J.h, (v) => v < level));
});

test('water clarity is the real Sentinel-2 file, untouched', () => {
  const status = JSON.parse(readFileSync(fileURLToPath(new URL('../../sat/status.json', import.meta.url)))).lakes;
  for (const id of SEVEN) {
    const p = C.clarityPhoto(status[id], '../sat/');
    assert.match(p.src, new RegExp(`^\\.\\./sat/${id}/\\d{4}-\\d{2}-\\d{2}\\.jpg$`), id);
    assert.ok(existsSync(fileURLToPath(new URL('../' + p.src, import.meta.url))), id + ': the photo file is in the repo');
    assert.ok(p.caption.startsWith('Sentinel-2 satellite photo \u00b7 '), p.caption);
    assert.match(p.caption, /\d{4}/);
  }
  const b = C.clarityPhoto({ latest_url: 'https://b4u.fish/sat/bartlett/2026-12-27.jpg', latest_date: '2026-12-27', cloud_pct: 0,
    credit: 'Contains modified Copernicus Sentinel data 2026', clarity: { status: 'muddy', ndti: 0.192, reliable: true } });
  assert.deepEqual(b, { src: '../sat/bartlett/2026-12-27.jpg', date: 'Dec 27, 2026', caption: 'Sentinel-2 satellite photo \u00b7 Dec 27, 2026 \u00b7 0% cloud',
    clarity: 'Muddy water (NDTI 0.19), satellite estimate', credit: 'Contains modified Copernicus Sentinel data 2026' });
  assert.equal(C.clarityPhoto({ latest_url: 'https://b4u.fish/sat/x/2026-12-24.jpg', clarity: { reliable: false, reason: 'clouds' } }).clarity,
    'No reliable clarity reading for this pass (clouds)');
  assert.equal(C.clarityPhoto(null).src, null);
  assert.equal(C.clarityPhoto({ latest_url: 'javascript:alert(1)' }).src, null);
  // The page shows that file in a plain <img>: no canvas drawing, no CSS filter / blend / opacity, no drape in the viewer.
  const html = readFileSync(fileURLToPath(new URL('../3d.html', import.meta.url)), 'utf8');
  const viewer = readFileSync(fileURLToPath(new URL('../js/viewer.js', import.meta.url)), 'utf8');
  assert.match(html, /<img id="clarity-img"/);
  const css = html.slice(html.indexOf('#clarity {'), html.indexOf('#clarity-reading'));
  assert.doesNotMatch(css, /filter|blend|opacity|mask-image/);
  assert.doesNotMatch(viewer, /drawImage\([^)]*clarity|PlaneGeometry/);
  assert.equal(viewer.split("$('clarity-img')").length - 1, 1, 'the photo element is only touched where its src is set');
  for (const id of SEVEN) assert.ok(DAMS[id].barrier.length > 0);
});
