// b4u.fish paid 3D cross-section viewer (three.js, vendored in ../vendor/three-lite.min.js).
// Terrain mesh + aerial texture, water at today's level (lakes.json elevation_ft converted to
// the grid datum), tap two points for a depth profile, orbit/drag, phone tilt.
// COS-583 (Dec 28 2026): the water is no longer one flat plane over the whole grid (that flooded the
// ground below every dam, e.g. a fake lake on the Verde below Bartlett Dam). It is a mesh over the
// reservoir's wet cells only, flood-filled upstream of the dam (topo-core.js wetCells + topo-dams.js).
// "Water clarity" shows the real Sentinel-2 photo file as it is, in a plain <img> (no drape or tint).
// Round 3: touch gestures like the B4UFish app's Topo map (gestures.js): one finger orbits (OrbitControls),
// two fingers pinch-zoom / twist / pan together, two fingers sliding up or down tilt; +/- zoom buttons.
import {
  WebGLRenderer, Scene, PerspectiveCamera, BufferGeometry, BufferAttribute, Float32BufferAttribute,
  Mesh, MeshLambertMaterial, MeshBasicMaterial, Color, Fog, HemisphereLight,
  DirectionalLight, SRGBColorSpace, Vector2, Raycaster, Line, LineBasicMaterial, SphereGeometry,
  Texture, LinearFilter, LinearMipmapLinearFilter, OrbitControls,
} from '../vendor/three-lite.min.js';
import {
  isGzip, decodeHeights, gridLevel, profile, thinStep, thinGrid, range, makeFrame, waterStats,
  tiltToOrbit, tiltMode, isMobileish, reservoirBasin, wetCells, blockedCells, waterMesh, clarityPhoto,
} from './topo-core.js';
import { damFor } from './topo-dams.js';
import { PAID_CONFIG } from './paid-config.js';
import { twoTouches, classifyTwo, tiltPolar, twoFingerTransform, buttonZoom } from './gestures.js';
import { getToken, refreshPass, passState, workerUrl, deviceHeaders, noteAuthFailure, signedOutReason, prependName, DEVICE_REMOVED_MESSAGE } from './pass.js';
import { track } from './analytics.js';
import { appendLakeChip } from './anglers.js';

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const EXAG = 2.5;
const MOBILE = isMobileish(navigator);
const DEMO = !PAID_CONFIG.WORKER_BASE;
const SKY = 0x16263a; // site navy (index.html --surface family)

// ---------- asset loading (local demo dir, or the Worker with the pass token) ----------
function assetUrl(lake, file) {
  return DEMO ? `${PAID_CONFIG.LOCAL_TOPO_BASE}${lake}/${file}` : workerUrl(`/topo/${lake}/${file}`);
}
async function getAsset(lake, file) {
  const headers = DEMO ? {} : deviceHeaders();
  const t = getToken();
  if (!DEMO && t) headers.Authorization = 'Bearer ' + t;
  const r = await fetch(assetUrl(lake, file), { headers, cache: DEMO ? 'default' : 'no-store' });
  if (r.status === 401 && !DEMO) noteAuthFailure(401, await r.clone().json().catch(() => ({}))); // device_removed -> notice
  if (r.status === 401 || r.status === 402 || r.status === 403) throw Object.assign(new Error('locked'), { locked: true });
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
  return r;
}
async function gunzip(buf) {
  const u8 = new Uint8Array(buf);
  if (!isGzip(u8)) return u8; // host already inflated it (Content-Encoding: gzip)
  const ds = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(ds).arrayBuffer());
}
async function loadManifest() {
  if (DEMO) return (await fetch(`${PAID_CONFIG.LOCAL_TOPO_BASE}manifest.json`)).json();
  return (await getAsset('', 'manifest.json').catch(() => fetch('./topo-manifest.json'))).json();
}
async function loadLevels() {
  try {
    const j = await (await fetch(PAID_CONFIG.LAKES_JSON + '?t=' + Date.now())).json();
    const out = {};
    for (const l of j.lakes || []) out[l.key] = { ft: l.elevation_ft, asOf: l.data_as_of, stale: l.stale };
    return out;
  } catch (e) { return {}; }
}
async function loadSatTexture(satEntry) {
  if (!satEntry) return null;
  const info = clarityPhoto(satEntry, PAID_CONFIG.SAT_BASE);
  if (!info.src || !Array.isArray(satEntry.bbox) || satEntry.bbox.length !== 4) return null;
  const r = await fetch(info.src);
  if (!r.ok) return null;
  const blob = await r.blob();
  const img = await createImageBitmap(blob, { imageOrientation: 'flipY' }).catch(() => createImageBitmap(blob));
  return { img, bbox: satEntry.bbox, caption: info.caption, credit: info.credit };
}
async function loadLake(id) {
  const meta = await (await getAsset(id, 'meta.json')).json();
  const [hb, satTex] = await Promise.all([
    getAsset(id, meta.height_encoding.file).then((r) => r.arrayBuffer()).then(gunzip),
    // COS-591: prefer the real, unedited Sentinel-2 photo over NAIP aerial.webp, which has
    // baked-in horizontal sun-glint flight-line bands on water (e.g. ~614 m spacing on Pleasant).
    loadSatTexture((satStatus || {})[meta.level_key || id]).catch(() => null),
  ]);
  const heights = decodeHeights(hb, meta.height_encoding, meta.width * meta.height);
  let img = satTex ? satTex.img : null;
  let texBbox = satTex ? satTex.bbox : null;
  if (!img) {
    const texBlob = await getAsset(id, meta.texture.file).then((r) => r.blob());
    img = await createImageBitmap(texBlob, { imageOrientation: 'flipY' }).catch(() => createImageBitmap(texBlob));
  }
  const mask = await loadMask(id, meta).catch(() => null);
  const dam = damFor(meta.lake || id);
  const basin = reservoirBasin(heights, meta.width, meta.height, dam);
  return { meta, heights, img, texBbox, satTex, mask, dam, basin };
}
/** mask.png -> Uint8Array of classes (1 = real lidar ground, 0 / 2 = lakebed). null if it cannot be read. */
async function loadMask(id, meta) {
  const file = meta.mask_encoding && meta.mask_encoding.file;
  if (!file) return null;
  const blob = await (await getAsset(id, file)).blob();
  const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  if (bmp.width !== meta.width || bmp.height !== meta.height) return null;
  const cv = document.createElement('canvas');
  cv.width = bmp.width; cv.height = bmp.height;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0);
  const px = cx.getImageData(0, 0, bmp.width, bmp.height).data;
  const out = new Uint8Array(bmp.width * bmp.height);
  for (let i = 0; i < out.length; i++) out[i] = px[i * 4];
  // Sanity: only classes 0, 1, 2 exist. Anything else means the PNG was colour-managed on the way in.
  for (let i = 0; i < out.length; i += 97) if (out[i] > 2) return null;
  return out;
}

// ---------- three.js scene ----------
const canvas = $('view');
let renderer, scene, camera, controls, terrain, water, line, markers = [];
let lake = null, frame = null, waterFt = null;

function initRenderer() {
  renderer = new WebGLRenderer({ canvas, antialias: !MOBILE, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MOBILE ? 2 : 2));
  renderer.outputColorSpace = SRGBColorSpace;
  scene = new Scene();
  scene.background = new Color(SKY);
  camera = new PerspectiveCamera(50, 1, 10, 200000);
  controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.49;
  scene.add(new HemisphereLight(0xffffff, 0x445566, 1.6));
  const sun = new DirectionalLight(0xffffff, 1.4);
  sun.position.set(-1, 2, 1);
  scene.add(sun);
  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); status('Graphics reset, reloading view...'); });
  canvas.addEventListener('webglcontextrestored', () => { if (lake) show(lake); });
  // Two-finger touches are handled by gestures.js (below), not OrbitControls (which would dolly + pan).
  controls.touches = { ONE: controls.touches.ONE, TWO: null };
  resize();
  window.addEventListener('resize', resize);
  if (window.ResizeObserver) new ResizeObserver(resize).observe(canvas);
  renderer.setAnimationLoop(tick);
}
function resize() {
  const w = canvas.clientWidth || window.innerWidth, h = canvas.clientHeight || 400;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
function disposeLake() {
  for (const o of [terrain, water, line, ...markers]) {
    if (!o) continue;
    scene.remove(o);
    o.geometry && o.geometry.dispose();
    if (o.material) { o.material.map && o.material.map.dispose(); o.material.dispose(); }
  }
  terrain = water = line = null;
  markers = [];
}

function buildTerrain(L) {
  const { meta, heights, img, texBbox } = L;
  const step = thinStep(meta.width, meta.height, { mobile: MOBILE });
  const g = thinGrid(heights, meta.width, meta.height, step);
  const { lo } = range(heights);
  frame = makeFrame(meta, lo, EXAG);
  const useSatBbox = texBbox && Array.isArray(meta.bbox) && meta.bbox.length === 4;
  const pos = new Float32Array(g.w * g.rows * 3), uv = new Float32Array(g.w * g.rows * 2);
  const inPhoto = useSatBbox ? new Uint8Array(g.w * g.rows) : null;
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.w; c++) {
      const i = r * g.w + c;
      const col = Math.min(c * g.step, meta.width - 1), row = Math.min(r * g.step, meta.height - 1);
      const p = frame.toWorld(col, row, g.heights[i]);
      pos.set(p, i * 3);
      if (useSatBbox) {
        const fx = col / (meta.width - 1), fy = row / (meta.height - 1);
        const lon = meta.bbox[0] + fx * (meta.bbox[2] - meta.bbox[0]);
        const lat = meta.bbox[3] - fy * (meta.bbox[3] - meta.bbox[1]);
        const u = (lon - texBbox[0]) / (texBbox[2] - texBbox[0]);
        const v = (lat - texBbox[1]) / (texBbox[3] - texBbox[1]);
        inPhoto[i] = (u >= 0 && u <= 1 && v >= 0 && v <= 1) ? 1 : 0;
        uv[i * 2] = Math.min(0.999, Math.max(0.001, u));
        uv[i * 2 + 1] = Math.min(0.999, Math.max(0.001, v));
      } else {
        uv[i * 2] = col / (meta.width - 1);
        uv[i * 2 + 1] = 1 - row / (meta.height - 1);
      }
    }
  }
  const idxList = [];
  for (let r = 0; r < g.rows - 1; r++) {
    for (let c = 0; c < g.w - 1; c++) {
      const a = r * g.w + c, b = a + 1, d = a + g.w, e = d + 1;
      if (inPhoto && (!inPhoto[a] || !inPhoto[b] || !inPhoto[d] || !inPhoto[e])) continue;
      idxList.push(a, d, b, b, d, e);
    }
  }
  const idx = new Uint32Array(idxList);
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('uv', new BufferAttribute(uv, 2));
  geo.setIndex(new BufferAttribute(idx, 1));
  geo.computeVertexNormals();
  const tex = new Texture(img);
  tex.colorSpace = SRGBColorSpace;
  tex.flipY = false; // createImageBitmap already flipped it
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  terrain = new Mesh(geo, new MeshLambertMaterial({ map: tex }));
  scene.add(terrain);
  return g;
}

/** Water surface over the reservoir's wet cells only (never a whole-grid plane: see the header). */
function buildWater(L) {
  const { meta, heights } = L;
  L.wet = null;
  if (waterFt == null) return;
  const W = meta.width, R = meta.height;
  L.wet = wetCells(heights, W, R, waterFt, { mask: L.mask, meta, dam: L.dam, basin: L.basin });
  const blocked = blockedCells(heights, W, R, waterFt, L.basin);
  const m = waterMesh(L.wet, blocked, W, R, thinStep(W, R, { mobile: MOBILE }));
  if (!m.index.length) return;
  const y = frame.yFromFt(waterFt);
  const pos = new Float32Array(m.cols.length * 3);
  const tb = L.texBbox && Array.isArray(meta.bbox) && meta.bbox.length === 4 ? L.texBbox : null;
  const inBox = tb ? new Uint8Array(m.cols.length) : null;
  for (let i = 0; i < m.cols.length; i++) {
    const p = frame.toWorld(m.cols[i], m.rows[i], waterFt);
    pos[i * 3] = p[0]; pos[i * 3 + 1] = y; pos[i * 3 + 2] = p[2];
    if (tb) {
      const lon = meta.bbox[0] + (m.cols[i] / (W - 1)) * (meta.bbox[2] - meta.bbox[0]);
      const lat = meta.bbox[3] - (m.rows[i] / (R - 1)) * (meta.bbox[3] - meta.bbox[1]);
      inBox[i] = (lon >= tb[0] && lon <= tb[2] && lat >= tb[1] && lat <= tb[3]) ? 1 : 0;
    }
  }
  let waterIdx = m.index;
  if (inBox) {
    const keep = [];
    for (let i = 0; i < m.index.length; i += 3) {
      const a = m.index[i], b = m.index[i + 1], c = m.index[i + 2];
      if (inBox[a] && inBox[b] && inBox[c]) keep.push(a, b, c);
    }
    waterIdx = new Uint32Array(keep);
  }
  if (!waterIdx.length) return;
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setIndex(new BufferAttribute(waterIdx, 1));
  water = new Mesh(geo, new MeshBasicMaterial({ color: 0x1d6fa5, transparent: true, opacity: 0.55, depthWrite: false }));
  water.renderOrder = 2;
  // COS-591: real satellite photo only — no blue tint or recolor over Sentinel-2 water.
  // Keep `water` built so dam-clipped wetCells & triangle stats stay intact; hide it when satTex is shown.
  water.visible = !L.satTex;
  scene.add(water);
}

function frameCamera(meta) {
  const s = frame.sizeM;
  camera.near = s / 2000; camera.far = s * 20;
  camera.updateProjectionMatrix();
  camera.position.set(0, s * 0.75, s * 0.95);
  controls.target.set(0, waterFt != null ? frame.yFromFt(waterFt) : 0, 0);
  controls.maxDistance = s * 3; controls.minDistance = s / 60;
  scene.fog = new Fog(SKY, s * 1.5, s * 6);
  controls.update();
}

async function show(id) {
  status('Loading ' + id + '...');
  $('profile').hidden = true;
  try {
    const L = await loadLake(id);
    disposeLake();
    lake = L;
    const lv = levels[L.meta.level_key] || {};
    waterFt = gridLevel(lv.ft ?? L.meta.srp_level_ft, L.meta, 'reporting');
    buildTerrain(L);
    buildWater(L);
    frameCamera(L.meta);
    track('lake_open', { lake: id });
    const ws = waterStats(L.heights, waterFt, L.wet);
    showClarity(id, L.meta);
    const asOf = lv.asOf ? new Date(lv.asOf).toLocaleString('en-US', { timeZone: 'America/Phoenix', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : (L.meta.srp_level_as_of || '?');
    // Compact one-line summary (round 3); the rest is under the toggle.
    $('info').innerHTML =
      `<b>${esc(L.meta.name)}</b> ${waterFt != null ? waterFt.toFixed(1) + ' ft' : 'level unknown'}` +
      (L.meta.full_pool_ft && waterFt != null ? ` &middot; ${(L.meta.full_pool_ft - waterFt).toFixed(1)} ft below full` : '');
    appendLakeChip($('info'), id).catch(() => {}); // "5 anglers heading here today" (SOCIAL_PLANS only)
    $('info-more').innerHTML =
      `Water ${waterFt != null ? waterFt.toFixed(2) + ' ft' : 'unknown'}` +
      (L.meta.full_pool_ft ? ` (full pool ${L.meta.full_pool_ft} ft)` : '') +
      `, as of ${esc(asOf)}${lv.stale ? ' (stale)' : ''}. Deepest ${ws.max_depth_ft.toFixed(0)} ft.<br>` +
      `${esc(L.meta.datum)}; NAVD88 = +${L.meta.navd88_minus_srp_offset_ft ?? '?'} ft.`;
    status('Tap two points for a depth cross-section.');
    const attrs = (L.meta.attribution || []).filter((a) => !L.satTex || !/NAIP/i.test(a));
    if (L.satTex) attrs.push(`Imagery: ${L.satTex.caption} (${L.satTex.credit})`);
    $('attr').innerHTML = '<ul>' + attrs.map((a) => `<li>${esc(a)}</li>`).join('') + '</ul>';
    // QA numbers: cells under water, and how many of them are outside the reservoir (must be 0).
    let outside = 0, below = 0;
    for (let i = 0; i < L.heights.length; i++) {
      if (L.heights[i] < waterFt) below++;
      if (L.wet && L.wet[i] && L.basin && !L.basin[i]) outside++;
    }
    window.__b4u3d = { ok: true, lake: id, waterFt, wet_pct: ws.wet_pct, wet_cells: ws.wet_cells, cells_below_level: below,
      wet_outside_reservoir: outside, water_triangles: water ? water.geometry.index.count / 3 : 0,
      clipped: !!(L.mask || L.basin), mask: !!L.mask, dam: L.dam ? L.dam.name : null };
    document.body.dataset.ready = JSON.stringify(window.__b4u3d);
    // QA hook: ?cam=col,row,azimuthDeg,polarDeg,distM looks at a grid cell (screenshots of the dam).
    const cq = (new URLSearchParams(location.search).get('cam') || '').split(',').map(Number);
    if (cq.length === 5 && cq.every(isFinite)) {
      const t = frame.toWorld(cq[0], cq[1], waterFt ?? L.heights[Math.round(cq[1]) * L.meta.width + Math.round(cq[0])]);
      setCam({ target: t, az: cq[2] * Math.PI / 180, polar: cq[3] * Math.PI / 180, dist: cq[4] });
    }
    // QA hook: ?pick=c1,r1,c2,r2 (grid cols/rows) draws a cross-section without tapping.
    const pk = new URLSearchParams(location.search).get('pick');
    if (pk) {
      const v = pk.split(',').map(Number);
      if (v.length === 4 && v.every(isFinite)) {
        picks = [];
        for (const g of [{ x: v[0], y: v[1] }, { x: v[2], y: v[3] }]) {
          const ft = lake.heights[Math.round(g.y) * L.meta.width + Math.round(g.x)];
          const w = frame.toWorld(g.x, g.y, ft);
          addPick(g, { x: w[0], y: w[1], z: w[2] });
        }
      }
    }
  } catch (e) {
    if (e.locked) { track('paywall_view', { from: '3d' }); return showLock(); }
    status('Could not load ' + id + ': ' + e.message);
    window.__b4u3d = { ok: false, error: String(e) };
    document.body.dataset.ready = JSON.stringify(window.__b4u3d);
  }
}

// ---------- tap two points -> cross-section ----------
const ray = new Raycaster();
let picks = [];
let downAt = null;
canvas.addEventListener('pointerdown', (e) => { downAt = touches.size ? null : [e.clientX, e.clientY]; });
canvas.addEventListener('pointerup', (e) => {
  if (!downAt || !terrain || multiTouched) return;
  if (Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 6) return; // that was a drag
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  const hit = ray.intersectObject(terrain)[0];
  if (!hit) return;
  addPick(frame.toGrid(hit.point.x, hit.point.z), hit.point);
});

function addPick(g, p) {
  if (picks.length === 2) { picks = []; for (const m of markers) scene.remove(m); markers = []; if (line) scene.remove(line); line = null; }
  picks.push(g);
  const m = new Mesh(new SphereGeometry(frame.sizeM / 300, 12, 8), new MeshBasicMaterial({ color: picks.length === 1 ? 0xffcc00 : 0xff5533 }));
  m.position.set(p.x, p.y, p.z);
  m.renderOrder = 3;
  scene.add(m); markers.push(m);
  if (picks.length === 2) drawProfile();
}

function drawProfile() {
  const { meta, heights } = lake;
  const pr = profile(heights, meta.width, meta.height, meta.cell_m, picks[0], picks[1], waterFt, 240, lake.wet);
  const pts = [];
  for (const q of pr.points) {
    const t = q.d_m / (pr.length_m || 1);
    const col = picks[0].x + (picks[1].x - picks[0].x) * t, row = picks[0].y + (picks[1].y - picks[0].y) * t;
    pts.push(...frame.toWorld(col, row, q.ground_ft + 3));
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(pts, 3));
  line = new Line(geo, new LineBasicMaterial({ color: 0xff3355 }));
  line.renderOrder = 3;
  scene.add(line);
  drawChart(pr);
}

function drawChart(pr) {
  const box = $('profile');
  box.hidden = false;
  const c = $('chart');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = c.clientWidth, H = c.clientHeight;
  c.width = W * dpr; c.height = H * dpr;
  const x = c.getContext('2d');
  x.scale(dpr, dpr);
  x.clearRect(0, 0, W, H);
  const pad = { l: 44, r: 8, t: 8, b: 20 };
  let lo = pr.min_ground_ft, hi = Math.max(...pr.points.map((p) => p.ground_ft), waterFt ?? -Infinity);
  if (hi - lo < 10) hi = lo + 10;
  const X = (d) => pad.l + (d / (pr.length_m || 1)) * (W - pad.l - pad.r);
  const Y = (ft) => pad.t + (1 - (ft - lo) / (hi - lo)) * (H - pad.t - pad.b);
  if (waterFt != null) {
    x.fillStyle = 'rgba(29,111,165,0.35)';
    x.beginPath(); x.moveTo(X(0), Y(pr.points[0].ground_ft));
    // Water only over the reservoir's wet points (p.depth_ft is 0 below the dam): the fill follows
    // the ground wherever there is no water, so nothing is drawn there.
    for (const p of pr.points) x.lineTo(X(p.d_m), Y(p.depth_ft > 0 ? waterFt : p.ground_ft));
    for (let i = pr.points.length - 1; i >= 0; i--) x.lineTo(X(pr.points[i].d_m), Y(pr.points[i].ground_ft));
    x.closePath(); x.fill();
  }
  x.fillStyle = '#8a6a45';
  x.beginPath(); x.moveTo(X(0), H - pad.b);
  for (const p of pr.points) x.lineTo(X(p.d_m), Y(p.ground_ft));
  x.lineTo(X(pr.length_m), H - pad.b); x.closePath(); x.fill();
  x.fillStyle = '#c9d6e3'; x.font = '11px system-ui';
  x.fillText(hi.toFixed(0) + ' ft', 2, pad.t + 9); x.fillText(lo.toFixed(0) + ' ft', 2, H - pad.b);
  const mi = pr.length_m / 1609.344;
  x.fillText(mi >= 0.2 ? mi.toFixed(2) + ' mi' : (pr.length_m * 3.28084).toFixed(0) + ' ft', W - 60, H - 5);
  $('pstats').textContent = `Max depth ${pr.max_depth_ft.toFixed(1)} ft over ${mi.toFixed(2)} mi (heights x1, map x${EXAG} vertical)`;
}

// ---------- touch gestures (app-style) and zoom buttons ----------
const touches = new Map(); // pointerId -> [x, y] (touch pointers only)
let multiTouched = false, two = null;
function camState() {
  const off = camera.position.clone().sub(controls.target);
  const dist = off.length();
  return { target: [controls.target.x, controls.target.y, controls.target.z], az: Math.atan2(off.x, off.z),
    polar: Math.acos(Math.min(1, Math.max(-1, off.y / (dist || 1)))), dist };
}
function setCam(st) {
  const sp = Math.sin(st.polar);
  controls.target.set(st.target[0], st.target[1], st.target[2]);
  camera.position.set(st.target[0] + st.dist * sp * Math.sin(st.az), st.target[1] + st.dist * Math.cos(st.polar),
    st.target[2] + st.dist * sp * Math.cos(st.az));
  camera.lookAt(controls.target);
  controls.update();
}
function limits() {
  const half = frame ? frame.sizeM / 2 : Infinity;
  return { minDist: controls.minDistance, maxDist: controls.maxDistance, minPolar: 0.05, maxPolar: controls.maxPolarAngle,
    bounds: frame ? { minX: -half, maxX: half, minZ: -half, maxZ: half } : null };
}
function viewOf() {
  const r = canvas.getBoundingClientRect();
  return { w: r.width || 1, h: r.height || 1, fovDeg: camera.fov, left: r.left, top: r.top };
}
function local(e, v) { return [e.clientX - v.left, e.clientY - v.top]; }
canvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  touches.set(e.pointerId, [e.clientX, e.clientY]);
  if (touches.size > 1) multiTouched = true;
  if (touches.size === 2 && controls) {
    const v = viewOf();
    const [a, b] = [...touches.values()].map((p) => [p[0] - v.left, p[1] - v.top]);
    controls.enableDamping = false; controls.update(); // flush any one-finger spin before we take over
    two = { ids: [...touches.keys()], a0: a, b0: b, base: camState(), mode: 'undecided' };
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!touches.has(e.pointerId)) return;
  touches.set(e.pointerId, [e.clientX, e.clientY]);
  if (!two || touches.size !== 2 || !frame) return;
  const v = viewOf();
  const a = local({ clientX: touches.get(two.ids[0])[0], clientY: touches.get(two.ids[0])[1] }, v);
  const b = local({ clientX: touches.get(two.ids[1])[0], clientY: touches.get(two.ids[1])[1] }, v);
  const t = twoTouches(two.a0, two.b0, a, b);
  if (two.mode === 'undecided') two.mode = classifyTwo(t);
  if (two.mode === 'tilt') setCam({ ...two.base, polar: tiltPolar(two.base.polar, t.centroid[1] - t.startCentroid[1], limits()) });
  else if (two.mode === 'transform') setCam(twoFingerTransform(two.base, v, t, limits()));
});
function endTouch(e) {
  if (!touches.delete(e.pointerId)) return;
  if (touches.size < 2 && two) { two = null; controls.enableDamping = true; }
  if (touches.size === 0) multiTouched = false;
}
canvas.addEventListener('pointerup', endTouch);
canvas.addEventListener('pointercancel', endTouch);
let zoomAnim = 0;
function zoomBy(zoomIn) {
  if (!controls || !frame) return;
  const from = camState(), to = buttonZoom(from, zoomIn, limits());
  const t0 = performance.now(), id = ++zoomAnim;
  const step = (now) => {
    if (id !== zoomAnim) return;
    const k = Math.min(1, (now - t0) / 220), e = 1 - (1 - k) * (1 - k);
    setCam({ ...camState(), dist: from.dist * Math.pow(to.dist / from.dist, e) });
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- tilt ----------
let rest = null, tiltOn = false, base = null;
function onOrient(e) {
  if (e.beta == null || e.gamma == null) return;
  if (!rest) { rest = { beta: e.beta, gamma: e.gamma }; base = { az: controls.getAzimuthalAngle(), po: controls.getPolarAngle() }; return; }
  const ang = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  const d = tiltToOrbit(rest, e, ang);
  const r = camera.position.distanceTo(controls.target);
  const az = base.az + d.dAzimuth, po = Math.min(controls.maxPolarAngle, Math.max(0.05, base.po + d.dPolar));
  camera.position.set(
    controls.target.x + r * Math.sin(po) * Math.sin(az),
    controls.target.y + r * Math.cos(po),
    controls.target.z + r * Math.sin(po) * Math.cos(az));
  camera.lookAt(controls.target);
}
async function toggleTilt() {
  const mode = tiltMode(window);
  if (tiltOn) { window.removeEventListener('deviceorientation', onOrient); tiltOn = false; $('tilt').textContent = 'Tilt: off'; return; }
  if (mode === 'drag') { status('Tilt is not available here; drag to rotate.'); return; }
  if (mode === 'ios-permission') {
    // iOS: must be called from this tap, over HTTPS.
    const res = await DeviceOrientationEvent.requestPermission().catch(() => 'denied');
    if (res !== 'granted') { status('Motion access was not allowed; drag to rotate.'); return; }
  }
  rest = null;
  window.addEventListener('deviceorientation', onOrient);
  tiltOn = true;
  $('tilt').textContent = 'Tilt: on';
}

function tick() {
  if (!tiltOn) controls.update();
  renderer.render(scene, camera);
}

// ---------- water clarity: the real Sentinel-2 photo, untouched ----------
// The published JPEG (sat/<lake>/<date>.jpg) goes into a plain <img>: it is never draped on the 3D
// model, never mixed with the older aerial photo and never tinted, filtered or recoloured.
let satStatus = null, clarityOn = false;
async function loadSatStatus() {
  try { return (await (await fetch(PAID_CONFIG.SAT_STATUS_JSON + '?t=' + Date.now())).json()).lakes || {}; } catch (e) { return {}; }
}
function showClarity(id, meta) {
  const info = clarityPhoto((satStatus || {})[meta.level_key || id], PAID_CONFIG.SAT_BASE);
  const img = $('clarity-img');
  $('clarity-name').textContent = meta.name.replace(/:.*$/, '');
  if (info.src) {
    if (img.getAttribute('src') !== info.src) img.src = info.src;
    img.alt = `${meta.name}: ${info.caption}`;
    img.hidden = false;
    $('clarity-caption').textContent = info.caption;
    $('clarity-reading').textContent = info.clarity || '';
    $('clarity-credit').textContent = `Real photo, shown exactly as received: not edited, tinted or blended. ${info.credit}.`;
  } else {
    img.hidden = true; img.removeAttribute('src');
    $('clarity-caption').textContent = info.note;
    $('clarity-reading').textContent = '';
    $('clarity-credit').textContent = '';
  }
  window.__b4uClarity = { lake: id, src: info.src, caption: info.caption || info.note, on: clarityOn };
}
function setClarity(on) {
  clarityOn = on;
  $('clarity').hidden = !on;
  $('clarity-btn').textContent = on ? '3D map' : 'Water clarity';
  $('clarity-btn').setAttribute('aria-pressed', String(on));
  if (window.__b4uClarity) window.__b4uClarity.on = on;
}

// ---------- UI ----------
function status(t) { $('status').textContent = t; }
function showLock() {
  $('lock').hidden = false;
  const removed = signedOutReason() === 'device_removed';
  $('lock-signedout').hidden = !removed;
  $('lock-signedout-text').textContent = removed ? DEVICE_REMOVED_MESSAGE : '';
  status(removed ? DEVICE_REMOVED_MESSAGE : 'The 3D view is part of the b4u.fish web pass.');
}
let levels = {};
async function main() {
  if (!DEMO) {
    const st = await refreshPass();
    if (st.state === 'none' || st.state === 'expired') { track('paywall_view', { from: '3d' }); return showLock(); }
    $('passnote').textContent = st.state === 'trial' ? `Free trial: ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'} left` : 'Web pass active';
    prependName($('passnote')); // signed-in name in the note that is already in the bar
  } else {
    $('passnote').textContent = 'Local demo mode (no pass check)';
  }
  initRenderer();
  const [man, lv, sat] = await Promise.all([loadManifest(), loadLevels(), loadSatStatus()]);
  levels = lv;
  satStatus = sat;
  const sel = $('lake');
  for (const l of man.lakes) sel.add(new Option(l.name, l.id));
  const want = new URLSearchParams(location.search).get('lake');
  if (want && man.lakes.some((l) => l.id === want)) sel.value = want;
  sel.addEventListener('change', () => show(sel.value));
  $('tilt').addEventListener('click', toggleTilt);
  $('clarity-btn').addEventListener('click', () => setClarity(!clarityOn));
  if (new URLSearchParams(location.search).get('view') === 'clarity') setClarity(true);
  $('zoom-in').addEventListener('click', () => zoomBy(true));
  $('zoom-out').addEventListener('click', () => zoomBy(false));
  $('clear').addEventListener('click', () => { picks = []; for (const m of markers) scene.remove(m); markers = []; if (line) scene.remove(line); line = null; $('profile').hidden = true; });
  await show(sel.value);
}
main().catch((e) => { status('Error: ' + e.message); window.__b4u3d = { ok: false, error: String(e) }; });
