// b4u.fish paid 3D viewer: pure functions (no DOM, no three.js) so they can be unit-tested in Node.
// Grid convention (from the app's Topo data): row-major, row 0 = north, col 0 = west,
// cell_m metres per cell, heights in feet in the lake's reporting datum (SRP / CAP / USACE).

export const FT_PER_M = 3.28083989501;

/** Is this buffer still gzip (magic 1f 8b)? Some static hosts send .gz with
 *  Content-Encoding: gzip, in which case the browser has already inflated it. */
export function isGzip(u8) {
  return u8.length > 2 && u8[0] === 0x1f && u8[1] === 0x8b;
}

/** uint16 little-endian bytes -> Float32Array of feet, ft = min_ft + v * scale_ft. */
export function decodeHeights(bytes, enc, count) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength % 2) throw new Error('odd byte count for uint16 heights');
  const n = u8.byteLength / 2;
  if (count != null && n !== count) throw new Error(`height count ${n} != ${count}`);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = enc.min_ft + dv.getUint16(i * 2, true) * enc.scale_ft;
  return out;
}

/**
 * Convert a lake level to the grid's datum.
 * levelDatum: 'reporting' (lakes.json elevation_ft, SRP/CAP/USACE gauge datum) or 'navd88'.
 * Grids are stored in the reporting datum (meta.grid_datum), and
 * NAVD88 = reporting + navd88_minus_srp_offset_ft.
 */
export function gridLevel(levelFt, meta, levelDatum = 'reporting') {
  if (levelFt == null || !isFinite(levelFt)) return null;
  const off = Number(meta.navd88_minus_srp_offset_ft) || 0;
  const grid = meta.grid_datum || 'reporting';
  if (grid === levelDatum) return levelFt;
  if (grid === 'reporting' && levelDatum === 'navd88') return levelFt - off;
  if (grid === 'navd88' && levelDatum === 'reporting') return levelFt + off;
  throw new Error(`unknown datum pair ${grid}/${levelDatum}`);
}

/** Bilinear height at fractional grid coords (col x, row y), clamped to the grid. */
export function sampleBilinear(h, w, rows, x, y) {
  x = Math.min(Math.max(x, 0), w - 1);
  y = Math.min(Math.max(y, 0), rows - 1);
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, rows - 1);
  const fx = x - x0, fy = y - y0;
  const a = h[y0 * w + x0], b = h[y0 * w + x1], c = h[y1 * w + x0], d = h[y1 * w + x1];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
}

/**
 * Depth profile between two grid points (col,row). Returns n samples of
 * {d_m, d_ft, ground_ft, depth_ft} where depth_ft = max(0, water - ground) (0 on dry land),
 * plus summary {length_m, max_depth_ft, min_ground_ft}.
 */
export function profile(h, w, rows, cellM, a, b, waterFt, n = 200) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthM = Math.hypot(dx, dy) * cellM;
  const pts = [];
  let maxDepth = 0, minGround = Infinity;
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0 : i / (n - 1);
    const g = sampleBilinear(h, w, rows, a.x + dx * t, a.y + dy * t);
    const depth = waterFt == null ? 0 : Math.max(0, waterFt - g);
    maxDepth = Math.max(maxDepth, depth);
    minGround = Math.min(minGround, g);
    pts.push({ d_m: lengthM * t, d_ft: lengthM * t * FT_PER_M, ground_ft: g, depth_ft: depth });
  }
  return { points: pts, length_m: lengthM, max_depth_ft: maxDepth, min_ground_ft: minGround };
}

/** Grid thinning step: every 2nd point on phones / low-memory devices, full grid otherwise.
 *  Keeps the vertex count under maxVerts. */
export function thinStep(w, rows, { mobile = false, maxVerts = 260000 } = {}) {
  let s = mobile ? 2 : 1;
  while (Math.ceil(w / s) * Math.ceil(rows / s) > maxVerts) s++;
  return s;
}

/** Resampled vertex grid (for the mesh). Returns {w, rows, step, heights}. */
export function thinGrid(h, w, rows, step) {
  if (step <= 1) return { w, rows, step: 1, heights: h };
  const tw = Math.ceil((w - 1) / step) + 1, tr = Math.ceil((rows - 1) / step) + 1;
  const out = new Float32Array(tw * tr);
  for (let r = 0; r < tr; r++) {
    const sr = Math.min(r * step, rows - 1);
    for (let c = 0; c < tw; c++) out[r * tw + c] = h[sr * w + Math.min(c * step, w - 1)];
  }
  return { w: tw, rows: tr, step, heights: out };
}

/** min/max of a height array. */
export function range(h) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < h.length; i++) { const v = h[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  return { lo, hi };
}

/**
 * World-space mapping. x = east (m), z = south (m), y = up (m * exaggeration).
 * Centered on the grid middle; heights relative to baseFt.
 */
export function makeFrame(meta, baseFt, exaggeration = 2) {
  const w = meta.width, rows = meta.height, cell = meta.cell_m;
  const halfW = (w - 1) * cell / 2, halfH = (rows - 1) * cell / 2;
  return {
    toWorld(col, row, ft) {
      return [col * cell - halfW, (ft - baseFt) / FT_PER_M * exaggeration, row * cell - halfH];
    },
    toGrid(x, z) {
      return { x: (x + halfW) / cell, y: (z + halfH) / cell };
    },
    yFromFt(ft) { return (ft - baseFt) / FT_PER_M * exaggeration; },
    sizeM: Math.max(halfW, halfH) * 2,
  };
}

/** Water summary at a level: % of grid cells under water, deepest point. */
export function waterStats(h, waterFt) {
  if (waterFt == null) return { wet_pct: 0, max_depth_ft: 0 };
  let wet = 0, maxD = 0;
  for (let i = 0; i < h.length; i++) {
    const d = waterFt - h[i];
    if (d > 0) { wet++; if (d > maxD) maxD = d; }
  }
  return { wet_pct: (100 * wet) / h.length, max_depth_ft: maxD };
}

/**
 * Phone tilt -> camera orbit angles. beta = front/back tilt (deg), gamma = left/right (deg),
 * screenAngle = screen.orientation.angle (0, 90, 180, 270 / -90).
 * Readings are taken relative to the first reading (the "rest" pose), because Android
 * reports absolute values that depend on how the phone was held when the page opened.
 * Returns {dAzimuth, dPolar} in radians, clamped.
 */
export function tiltToOrbit(rest, cur, screenAngle = 0) {
  let db = cur.beta - rest.beta, dg = cur.gamma - rest.gamma;
  const a = ((screenAngle % 360) + 360) % 360;
  if (a === 90) [db, dg] = [-dg, db];
  else if (a === 180) [db, dg] = [-db, -dg];
  else if (a === 270) [db, dg] = [dg, -db];
  const clamp = (v, m) => Math.max(-m, Math.min(m, v));
  return {
    dAzimuth: clamp(dg, 45) * Math.PI / 180,
    dPolar: clamp(-db, 30) * Math.PI / 180 + 0, // + 0 turns -0 into 0
  };
}

/** Which tilt path a browser needs. */
export function tiltMode(win) {
  const DOE = win && win.DeviceOrientationEvent;
  if (!DOE) return 'drag';
  if (typeof DOE.requestPermission === 'function') return 'ios-permission';
  return 'direct';
}

/** Should this device count as a phone/tablet (thinned grid, DPR cap)? iPadOS reports "Macintosh",
 *  so touch points are checked too. */
export function isMobileish(nav) {
  if (!nav) return false;
  if (nav.userAgentData && typeof nav.userAgentData.mobile === 'boolean' && nav.userAgentData.mobile) return true;
  const ua = nav.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  return /Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1;
}
