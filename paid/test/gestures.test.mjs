// 3D viewer touch gestures (paid/js/gestures.js), matching the app's TopoGestureMath.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  twoTouches, classifyTwo, tiltPolar, twoFingerTransform, buttonZoom, groundPoint, project, eyeOf, wrapAngle,
  DECIDE_AFTER_PX, TILT_DEG_PER_PX, BUTTON_ZOOM,
} from '../js/gestures.js';

const VIEW = { w: 390, h: 600, fovDeg: 50 };
const BASE = { target: [0, 100, 0], az: 0.4, polar: 0.9, dist: 8000 };
const LIM = { minDist: 100, maxDist: 60000, minPolar: 0.05, maxPolar: Math.PI * 0.49 };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const ground = (s, p) => { const g = groundPoint(s, VIEW, p); return [g[0], s.target[1], g[1]]; };

test('ray / projection round trip', () => {
  for (const p of [[195, 300], [40, 500], [350, 260]]) {
    const w = ground(BASE, p);
    const q = project(BASE, VIEW, w);
    near(q[0], p[0], 1e-6, 'x'); near(q[1], p[1], 1e-6, 'y');
  }
  // the screen centre looks at the target
  const c = groundPoint(BASE, VIEW, [195, 300]);
  near(c[0], 0, 1e-6, 'centre x'); near(c[1], 0, 1e-6, 'centre z');
  // above the horizon: no ground point
  assert.equal(groundPoint({ ...BASE, polar: 1.5 }, VIEW, [195, 0]), null);
});

test('two touches: spread, twist and centroids', () => {
  const t = twoTouches([100, 300], [200, 300], [50, 300], [250, 300]);
  assert.equal(t.scale, 2);
  assert.equal(t.rotation, 0);
  assert.deepEqual(t.centroid, [150, 300]);
  const r = twoTouches([100, 300], [200, 300], [150, 250], [150, 350]); // a quarter turn clockwise (y down)
  near(r.rotation, Math.PI / 2, 1e-9, 'twist');
  near(wrapAngle(3 * Math.PI), Math.PI, 1e-9, 'wrap');
});

test('classify like the app: side-by-side vertical slide = tilt, anything else = pinch/twist/pan', () => {
  const up = (d) => twoTouches([120, 400], [270, 400], [120, 400 - d], [270, 400 - d]);
  assert.equal(classifyTwo(up(DECIDE_AFTER_PX - 1)), 'undecided');
  assert.equal(classifyTwo(up(30)), 'tilt');
  assert.equal(classifyTwo(up(-30)), 'tilt', 'down too');
  assert.equal(classifyTwo(twoTouches([120, 400], [270, 400], [90, 400], [300, 400])), 'transform', 'pinch');
  assert.equal(classifyTwo(twoTouches([120, 400], [270, 400], [150, 400], [300, 400])), 'transform', 'sideways drag = pan');
  assert.equal(classifyTwo(twoTouches([195, 300], [195, 450], [195, 270], [195, 420])), 'transform', 'one above the other');
  assert.equal(classifyTwo(twoTouches([120, 400], [270, 400], [120, 370], [270, 430])), 'transform', 'opposite directions');
});

test('tilt: fingers up = toward the horizon, 0.25 deg per px, clamped', () => {
  const up = tiltPolar(BASE.polar, -40, LIM);
  near(up - BASE.polar, (40 * TILT_DEG_PER_PX * Math.PI) / 180, 1e-12, 'up adds polar');
  assert.ok(tiltPolar(BASE.polar, 40, LIM) < BASE.polar, 'down = more top-down');
  assert.equal(tiltPolar(BASE.polar, -10000, LIM), LIM.maxPolar);
  assert.equal(tiltPolar(BASE.polar, 10000, LIM), LIM.minPolar);
});

test('pinch zooms about the fingers: spread x2 halves the distance and keeps the pinched spot under the fingers', () => {
  const t = twoTouches([60, 420], [160, 420], [10, 420], [210, 420]);
  const s = twoFingerTransform(BASE, VIEW, t, LIM);
  near(s.dist, BASE.dist / 2, 1e-9, 'dist');
  const w0 = ground(BASE, t.startCentroid);
  const q = project(s, VIEW, w0);
  near(q[0], t.centroid[0], 1e-6, 'x'); near(q[1], t.centroid[1], 1e-6, 'y');
  // pinch in = zoom out, clamped
  const out = twoFingerTransform(BASE, VIEW, twoTouches([0, 300], [390, 300], [190, 300], [200, 300]), LIM);
  assert.equal(out.dist, LIM.maxDist);
});

test('two-finger drag pans: the ground under the fingers follows them', () => {
  const t = twoTouches([100, 300], [250, 300], [160, 380], [310, 380]);
  assert.equal(classifyTwo(t), 'transform');
  const s = twoFingerTransform(BASE, VIEW, t, LIM);
  assert.equal(s.dist, BASE.dist); near(s.az, BASE.az, 1e-9, 'no turn'); assert.equal(s.polar, BASE.polar);
  // exact for the point between the fingers (as in the app); each finger stays close (perspective)
  const q = project(s, VIEW, ground(BASE, t.startCentroid));
  near(q[0], t.centroid[0], 1e-6, 'x'); near(q[1], t.centroid[1], 1e-6, 'y');
  for (const [p0, p] of [[t.a0, t.a], [t.b0, t.b]]) {
    const f = project(s, VIEW, ground(BASE, p0));
    assert.ok(Math.hypot(f[0] - p[0], f[1] - p[1]) < 25, `finger drifted ${f} vs ${p}`);
  }
  // top-down: every point follows exactly
  const top = { ...BASE, polar: 0.001 };
  const s2 = twoFingerTransform(top, VIEW, t, LIM);
  for (const [p0, p] of [[t.a0, t.a], [t.b0, t.b]]) {
    const f = project(s2, VIEW, ground(top, p0));
    near(f[0], p[0], 0.05, 'top-down x'); near(f[1], p[1], 0.05, 'top-down y');
  }
});

test('twist turns the map with the fingers (each finger keeps its ground point)', () => {
  const c = [195, 360], r = 60, ang = 0.5;
  const t = twoTouches([c[0] - r, c[1]], [c[0] + r, c[1]],
    [c[0] - r * Math.cos(ang), c[1] - r * Math.sin(ang)], [c[0] + r * Math.cos(ang), c[1] + r * Math.sin(ang)]);
  near(t.rotation, ang, 1e-9, 'clockwise twist');
  // Seen from above, a twist is an exact screen rotation: each finger keeps its ground point.
  const top = { ...BASE, polar: 0.001 };
  const s = twoFingerTransform(top, VIEW, t, LIM);
  for (const [p0, p] of [[t.a0, t.a], [t.b0, t.b]]) {
    const q = project(s, VIEW, ground(top, p0));
    near(q[0], p[0], 0.05, 'x'); near(q[1], p[1], 0.05, 'y');
  }
  const qWrong = project({ ...s, az: wrapAngle(top.az - t.rotation) }, VIEW, ground(top, t.a0));
  assert.ok(Math.hypot(qWrong[0] - t.a[0], qWrong[1] - t.a[1]) > 30, 'the opposite turn would not follow the fingers');
  // Tilted, the point between the fingers stays exactly under them (the app's rule)
  const s3 = twoFingerTransform(BASE, VIEW, t, LIM);
  const qc = project(s3, VIEW, ground(BASE, t.startCentroid));
  near(qc[0], t.centroid[0], 1e-6, 'centroid x'); near(qc[1], t.centroid[1], 1e-6, 'centroid y');
});

test('pan is kept on the lake map (bounds)', () => {
  const lim = { ...LIM, bounds: { minX: -500, maxX: 500, minZ: -500, maxZ: 500 } };
  const s = twoFingerTransform(BASE, VIEW, twoTouches([100, 300], [250, 300], [100, 0], [250, 0]), lim);
  assert.ok(Math.abs(s.target[0]) <= 500 && Math.abs(s.target[2]) <= 500);
});

test('+/- buttons zoom x2 about the centre, clamped', () => {
  assert.equal(buttonZoom(BASE, true, LIM).dist, BASE.dist / BUTTON_ZOOM);
  assert.equal(buttonZoom(BASE, false, LIM).dist, BASE.dist * BUTTON_ZOOM);
  assert.equal(buttonZoom({ ...BASE, dist: 150 }, true, LIM).dist, LIM.minDist);
  assert.deepEqual(eyeOf(buttonZoom(BASE, true, LIM)).map((v, i) => Math.sign(v - BASE.target[i])), eyeOf(BASE).map((v, i) => Math.sign(v - BASE.target[i])));
});
