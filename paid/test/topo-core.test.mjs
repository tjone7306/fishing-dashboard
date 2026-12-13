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
