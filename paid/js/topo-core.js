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
 * wet (optional, from wetCells): depth is 0 wherever the nearest cell is not reservoir water, so a
 * cross-section that runs past the dam shows dry ground below it, not a fake lake.
 */
export function profile(h, w, rows, cellM, a, b, waterFt, n = 200, wet = null) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthM = Math.hypot(dx, dy) * cellM;
  const pts = [];
  let maxDepth = 0, minGround = Infinity;
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0 : i / (n - 1);
    const px = a.x + dx * t, py = a.y + dy * t;
    const g = sampleBilinear(h, w, rows, px, py);
    const isWet = !wet || wet[Math.min(rows - 1, Math.max(0, Math.round(py))) * w + Math.min(w - 1, Math.max(0, Math.round(px)))] === 1;
    const depth = waterFt == null || !isWet ? 0 : Math.max(0, waterFt - g);
    maxDepth = Math.max(maxDepth, depth);
    minGround = Math.min(minGround, g);
    pts.push({ d_m: lengthM * t, d_ft: lengthM * t * FT_PER_M, ground_ft: g, depth_ft: depth, wet: isWet });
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

/** Water summary at a level: % of grid cells under water, deepest point. With `wet` (from
 *  wetCells) only reservoir cells count; without it every cell below the level counts. */
export function waterStats(h, waterFt, wet = null) {
  if (waterFt == null) return { wet_pct: 0, max_depth_ft: 0, wet_cells: 0 };
  let n = 0, maxD = 0;
  for (let i = 0; i < h.length; i++) {
    if (wet && !wet[i]) continue;
    const d = waterFt - h[i];
    if (d > 0) { n++; if (d > maxD) maxD = d; }
  }
  return { wet_pct: (100 * n) / h.length, max_depth_ft: maxD, wet_cells: n };
}

// ---------- reservoir water clipped at the dam (COS-583) ----------
// Same rules as the B4UFish app (TopoWater.wetCells + TopoDamClip in Shared/Topo).

/** Lakebed mask classes (mask.png): 1 = real lidar ground; 0 / 2 = lakebed below the lidar water surface. */
export const MASK_LIDAR = 1;
/** Real lidar ground lower than this far below the lidar water surface is never lake. */
export const REAL_BELOW_PLANE_TOLERANCE_FT = 1;

/** Grid cells on a straight line (Bresenham, 8-connected, so a 4-neighbour flood cannot cross it). */
export function lineCells(c0, r0, c1, r1) {
  const out = [];
  const dc = Math.abs(c1 - c0), dr = -Math.abs(r1 - r0), sc = c0 < c1 ? 1 : -1, sr = r0 < r1 ? 1 : -1;
  let err = dc + dr;
  for (;;) {
    out.push([c0, r0]);
    if (c0 === c1 && r0 === r1) return out;
    const e2 = 2 * err;
    if (e2 >= dr) { err += dr; c0 += sc; }
    if (e2 <= dc) { err += dc; r0 += sr; }
  }
}

/** Uint8Array, 1 on the dam barrier cells (dam.barrier = polylines of [col, row]). */
export function barrierCells(dam, w, rows) {
  const out = new Uint8Array(w * rows);
  for (const line of (dam && dam.barrier) || []) {
    for (let i = 0; i + 1 < line.length; i++) {
      for (const [c, r] of lineCells(line[i][0], line[i][1], line[i + 1][0], line[i + 1][1])) {
        if (c >= 0 && c < w && r >= 0 && r < rows) out[r * w + c] = 1;
      }
    }
  }
  return out;
}

/** 4-neighbour flood: grows `wet` (Uint8Array, seeds already 1) through cells where ok(i) is true. */
function flood(wet, w, rows, ok) {
  const stack = [];
  for (let i = 0; i < wet.length; i++) if (wet[i]) stack.push(i);
  while (stack.length) {
    const i = stack.pop(), c = i % w, r = (i - c) / w;
    if (c > 0 && !wet[i - 1] && ok(i - 1)) { wet[i - 1] = 1; stack.push(i - 1); }
    if (c < w - 1 && !wet[i + 1] && ok(i + 1)) { wet[i + 1] = 1; stack.push(i + 1); }
    if (r > 0 && !wet[i - w] && ok(i - w)) { wet[i - w] = 1; stack.push(i - w); }
    if (r < rows - 1 && !wet[i + w] && ok(i + w)) { wet[i + w] = 1; stack.push(i + w); }
  }
  return wet;
}

/**
 * The reservoir side of the dam: every cell the seed reaches below dam.basin_top_ft without
 * crossing the barrier (Uint8Array, 1 = in the basin). Level-independent; compute once per lake.
 * Returns null without a dam record (no clip: detail patches that sit inside a reservoir).
 */
export function reservoirBasin(h, w, rows, dam) {
  if (!dam || !Array.isArray(dam.seed)) return null;
  const bar = barrierCells(dam, w, rows), top = dam.basin_top_ft;
  const basin = new Uint8Array(w * rows);
  const s = dam.seed[1] * w + dam.seed[0];
  if (!(s >= 0 && s < basin.length) || bar[s] || !(h[s] < top)) return basin;
  basin[s] = 1;
  return flood(basin, w, rows, (i) => !bar[i] && h[i] < top);
}

/**
 * Cells under reservoir water at levelFt (Uint8Array, 1 = wet).
 * - With `mask` (mask.png classes): seeded from the lakebed (mask 0 / 2) below the level; real lidar
 *   ground (mask 1) joins only at or above the lidar water surface - 1 ft, so low ground that the
 *   lidar saw dry (the river below a dam) never floods. This is the app's rule.
 * - Without a mask: a plain height flood from the dam's seed cell.
 * - With `basin` (reservoirBasin): nothing outside the basin and nothing on the barrier is ever wet,
 *   whatever its height. With neither a mask nor a basin there is no way to tell the lake from the
 *   ground below the dam, so nothing is wet (no water is better than a fake lake).
 */
export function wetCells(h, w, rows, levelFt, { mask = null, meta = null, dam = null, basin = null } = {}) {
  const n = w * rows, wet = new Uint8Array(n);
  if (levelFt == null || !isFinite(levelFt)) return wet;
  if (basin === null && dam) basin = reservoirBasin(h, w, rows, dam);
  const inBasin = basin ? (i) => basin[i] === 1 : () => true;
  if (mask) {
    const plane = meta && Array.isArray(meta.lidar_plane_ft_srp) && meta.lidar_plane_ft_srp.length
      ? Math.min(...meta.lidar_plane_ft_srp) : (meta && isFinite(meta.lidar_plane_ft) ? meta.lidar_plane_ft : null);
    const floor = plane == null ? -Infinity : plane - REAL_BELOW_PLANE_TOLERANCE_FT;
    for (let i = 0; i < n; i++) if (mask[i] !== MASK_LIDAR && h[i] < levelFt && inBasin(i)) wet[i] = 1;
    return flood(wet, w, rows, (i) => h[i] < levelFt && inBasin(i) && (mask[i] !== MASK_LIDAR || h[i] >= floor));
  }
  if (!basin || !dam) return wet;
  const s = dam.seed[1] * w + dam.seed[0];
  if (!basin[s] || !(h[s] < levelFt)) return wet;
  wet[s] = 1;
  return flood(wet, w, rows, (i) => h[i] < levelFt && basin[i] === 1);
}

/** Cells that are below the level but are NOT reservoir (below the dam, or on it): the water
 *  surface must never be drawn over them. Uint8Array. Needs the basin; all zero without one. */
export function blockedCells(h, w, rows, levelFt, basin) {
  const out = new Uint8Array(w * rows);
  if (!basin || levelFt == null) return out;
  for (let i = 0; i < out.length; i++) if (!basin[i] && h[i] < levelFt) out[i] = 1;
  return out;
}

/**
 * Flat water surface as a mesh that follows the wet cells (replaces the old whole-grid plane).
 * One quad per `step`-cell block whose corner block holds a wet cell and no blocked cell, so the
 * surface ends at the dam instead of hanging over the ground below it. Vertices are grid points
 * [col, row] (the caller places them); returns {cols: Int32Array, rows: Int32Array, index: Uint32Array}.
 */
export function waterMesh(wet, blocked, w, rows, step = 1) {
  const cs = [], rs = [];
  for (let c = 0; c < w - 1; c += step) cs.push(c);
  cs.push(w - 1);
  for (let r = 0; r < rows - 1; r += step) rs.push(r);
  rs.push(rows - 1);
  const nc = cs.length, vid = new Int32Array(nc * rs.length).fill(-1);
  const vc = [], vr = [], idx = [];
  const vertex = (ri, ci) => {
    const k = ri * nc + ci;
    if (vid[k] < 0) { vid[k] = vc.length; vc.push(cs[ci]); vr.push(rs[ri]); }
    return vid[k];
  };
  for (let ri = 0; ri < rs.length - 1; ri++) {
    for (let ci = 0; ci < nc - 1; ci++) {
      let any = false, bad = false;
      for (let r = rs[ri]; r <= rs[ri + 1] && !bad; r++) {
        for (let c = cs[ci]; c <= cs[ci + 1]; c++) {
          const i = r * w + c;
          if (blocked && blocked[i]) { bad = true; break; }
          if (wet[i]) any = true;
        }
      }
      if (!any || bad) continue;
      const a = vertex(ri, ci), b = vertex(ri, ci + 1), d = vertex(ri + 1, ci), e = vertex(ri + 1, ci + 1);
      idx.push(a, d, b, b, d, e);
    }
  }
  return { cols: Int32Array.from(vc), rows: Int32Array.from(vr), index: Uint32Array.from(idx) };
}

// ---------- water clarity: the real Sentinel-2 photo (COS-583) ----------

/**
 * What the "Water clarity" view shows for one lake, from sat/status.json's entry for it: the real
 * Sentinel-2 JPEG exactly as published (the viewer puts the file in a plain <img>: no drape on the
 * 3D model, no tint, no filter, no blending with the older aerial photo) and its date / cloud text.
 * Returns {src, date, caption, clarity, credit} or {src: null, note} when the lake has no photo.
 * `base` is where the site's sat/ folder is relative to the page ('../sat/').
 */
export function clarityPhoto(entry, base = '../sat/') {
  const none = (note) => ({ src: null, note });
  if (!entry || typeof entry.latest_url !== 'string') return none('No Sentinel-2 photo for this lake yet.');
  const m = /\/sat\/([a-z0-9_-]+\/\d{4}-\d{2}-\d{2}\.jpg)$/.exec(entry.latest_url);
  if (!m) return none('No Sentinel-2 photo for this lake yet.');
  const iso = entry.latest_date || m[1].slice(-14, -4);
  const d = new Date(iso + 'T12:00:00Z');
  const date = isNaN(d) ? iso : d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const parts = ['Sentinel-2 satellite photo', date];
  if (Number.isFinite(entry.cloud_pct)) parts.push(`${Math.round(entry.cloud_pct)}% cloud`);
  const c = entry.clarity;
  let clarity = null;
  if (c && c.reliable === true && typeof c.status === 'string') {
    clarity = `${c.status[0].toUpperCase()}${c.status.slice(1)} water` + (Number.isFinite(c.ndti) ? ` (NDTI ${c.ndti.toFixed(2)})` : '') + ', satellite estimate';
  } else if (c) {
    clarity = 'No reliable clarity reading for this pass' + (c.reason ? ` (${c.reason})` : '');
  }
  return { src: base + m[1], date, caption: parts.join(' \u00b7 '), clarity, credit: entry.credit || 'Contains modified Copernicus Sentinel data' };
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
