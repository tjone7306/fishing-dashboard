// b4u.fish paid 3D viewer: touch gesture math (pure, no DOM / three.js; unit-tested in Node).
// Ported from the B4UFish app's Topo map (Shared/Topo/TopoGestureMath.swift, build 43) so the web view
// behaves like the app:
//   * two fingers: pinch = zoom, twist = turn, drag = pan, all at once; the ground point under the
//     fingers stays under the fingers (zoom / turn about the fingers, not the screen centre);
//   * two fingers side by side sliding up / down together = tilt (0.25 deg per point; fingers up =
//     toward the horizon), decided after 10 points of movement, like Apple Maps;
//   * one finger keeps orbiting (three.js OrbitControls), +/- buttons zoom x2 about the centre.
// Camera state = OrbitControls' spherical form: { target: [x, y, z], az, polar, dist } with
// eye = target + dist * (sin(polar) sin(az), cos(polar), sin(polar) cos(az)); y is up.

export const DECIDE_AFTER_PX = 10;
export const TILT_DEG_PER_PX = 0.25;
export const BUTTON_ZOOM = 2;

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dist2 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Wrap an angle to (-pi, pi]. */
export function wrapAngle(a) {
  let x = ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (x <= -Math.PI) x += 2 * Math.PI;
  return x;
}

export function eyeOf(s) {
  const sp = Math.sin(s.polar);
  return [s.target[0] + s.dist * sp * Math.sin(s.az), s.target[1] + s.dist * Math.cos(s.polar), s.target[2] + s.dist * sp * Math.cos(s.az)];
}

/** Camera basis (like three.js lookAt with up = +y). */
function basis(s) {
  const eye = eyeOf(s);
  const f = norm(sub(s.target, eye));
  const r = norm(cross(f, [0, 1, 0]));
  const u = cross(r, f);
  return { eye, f, r, u };
}

/** World ray direction through screen point p = [x, y] (px, y down) of a w x h view, vertical fov in degrees. */
export function rayDir(s, view, p) {
  const { f, r, u } = basis(s);
  const t = Math.tan((view.fovDeg * Math.PI) / 360);
  const nx = (2 * p[0]) / view.w - 1, ny = 1 - (2 * p[1]) / view.h;
  return norm(add(f, add(mul(r, nx * t * (view.w / view.h)), mul(u, ny * t))));
}

/** [x, z] where the ray through p meets the plane y = planeY (default: the target's height), or null when
 * it points at / above the horizon or hits farther than maxDist (grazing rays would fling the map). */
export function groundPoint(s, view, p, planeY = s.target[1], maxDist = Infinity) {
  const d = rayDir(s, view, p);
  const o = basis(s).eye;
  if (d[1] > -1e-4) return null;
  const t = (planeY - o[1]) / d[1];
  if (!(t > 0) || t > maxDist) return null;
  return [o[0] + d[0] * t, o[2] + d[2] * t];
}

/** Screen point of a world point (for tests and hit checks). */
export function project(s, view, w) {
  const { eye, f, r, u } = basis(s);
  const v = sub(w, eye);
  const z = dot(v, f);
  if (z <= 0) return null;
  const t = Math.tan((view.fovDeg * Math.PI) / 360);
  const nx = dot(v, r) / (z * t * (view.w / view.h)), ny = dot(v, u) / (z * t);
  return [((nx + 1) * view.w) / 2, ((1 - ny) * view.h) / 2];
}

/** Two touches: start points a0, b0 and current a, b (screen px). */
export function twoTouches(a0, b0, a, b) {
  const d0 = dist2(a0, b0);
  const v0 = [b0[0] - a0[0], b0[1] - a0[1]], v = [b[0] - a[0], b[1] - a[1]];
  return {
    a0, b0, a, b,
    startCentroid: [(a0[0] + b0[0]) / 2, (a0[1] + b0[1]) / 2],
    centroid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    /** spread now / at the start (> 1 = spreading = zoom in) */
    scale: d0 > 1 ? dist2(a, b) / d0 : 1,
    /** twist since the start, radians, positive = clockwise on screen (y down) */
    rotation: wrapAngle(Math.atan2(v[1], v[0]) - Math.atan2(v0[1], v0[0])),
  };
}

/** 'undecided' | 'tilt' | 'transform' (the app's TwoFingerMode, same thresholds). Tilt = both fingers move
 * vertically in the same direction, mostly vertically, without spreading, sitting side by side. */
export function classifyTwo(t) {
  const da = [t.a[0] - t.a0[0], t.a[1] - t.a0[1]], db = [t.b[0] - t.b0[0], t.b[1] - t.b0[1]];
  const moved = Math.max(Math.hypot(...da), Math.hypot(...db), Math.abs(dist2(t.a, t.b) - dist2(t.a0, t.b0)));
  if (moved < DECIDE_AFTER_PX) return 'undecided';
  const v = [t.b0[0] - t.a0[0], t.b0[1] - t.a0[1]];
  const sideBySide = Math.abs(v[1]) <= Math.abs(v[0]) * 1.2;
  const sameDirection = da[1] * db[1] > 0;
  const vertical = Math.abs(da[1]) >= 2 * Math.abs(da[0]) && Math.abs(db[1]) >= 2 * Math.abs(db[0]);
  const bothMoved = Math.abs(da[1]) >= DECIDE_AFTER_PX * 0.6 && Math.abs(db[1]) >= DECIDE_AFTER_PX * 0.6;
  const spread = Math.abs(t.scale - 1) < 0.12;
  return sideBySide && sameDirection && vertical && bothMoved && spread ? 'tilt' : 'transform';
}

/** Two-finger vertical slide: fingers up (dy < 0) tilt toward the horizon (bigger polar angle). */
export function tiltPolar(basePolar, dy, lim) {
  return clamp(basePolar - (dy * TILT_DEG_PER_PX * Math.PI) / 180, lim.minPolar, lim.maxPolar);
}

/** Pinch + twist + drag together. Returns the new state; the ground point under the start centroid ends up
 * under the current centroid. lim: {minDist, maxDist, bounds?: {minX, maxX, minZ, maxZ}}. */
export function twoFingerTransform(base, view, t, lim) {
  const next = {
    target: base.target.slice(),
    // a clockwise twist (y down) turns the map clockwise with the fingers (checked in gestures.test.mjs)
    az: wrapAngle(base.az + t.rotation),
    polar: base.polar,
    dist: clamp(base.dist / Math.max(t.scale, 0.05), lim.minDist, lim.maxDist),
  };
  const p0 = groundPoint(base, view, t.startCentroid);
  const p1 = groundPoint(next, view, t.centroid);
  if (p0 && p1) {
    next.target[0] += p0[0] - p1[0];
    next.target[2] += p0[1] - p1[1];
  }
  return clampTarget(next, lim.bounds);
}

export function clampTarget(s, b) {
  if (!b) return s;
  return { ...s, target: [clamp(s.target[0], b.minX, b.maxX), s.target[1], clamp(s.target[2], b.minZ, b.maxZ)] };
}

/** +/- buttons (and keyboard): zoom x2 in or out about the screen centre, clamped. */
export function buttonZoom(s, zoomIn, lim) {
  return { ...s, dist: clamp(zoomIn ? s.dist / BUTTON_ZOOM : s.dist * BUTTON_ZOOM, lim.minDist, lim.maxDist) };
}
