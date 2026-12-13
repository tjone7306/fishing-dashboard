// b4u.fish paid 3D cross-section viewer (three.js, vendored in ../vendor/three-lite.min.js).
// Terrain mesh + aerial texture, water plane at today's level (lakes.json elevation_ft converted to
// the grid datum), tap two points for a depth profile, orbit/drag, phone tilt.
import {
  WebGLRenderer, Scene, PerspectiveCamera, BufferGeometry, BufferAttribute, Float32BufferAttribute,
  Mesh, MeshLambertMaterial, MeshBasicMaterial, PlaneGeometry, Color, Fog, HemisphereLight,
  DirectionalLight, SRGBColorSpace, Vector2, Raycaster, Line, LineBasicMaterial, SphereGeometry,
  Texture, LinearFilter, LinearMipmapLinearFilter, OrbitControls,
} from '../vendor/three-lite.min.js';
import {
  isGzip, decodeHeights, gridLevel, profile, thinStep, thinGrid, range, makeFrame, waterStats,
  tiltToOrbit, tiltMode, isMobileish,
} from './topo-core.js';
import { PAID_CONFIG } from './paid-config.js';
import { getToken, refreshPass, passState, workerUrl } from './pass.js';
import { track } from './analytics.js';

const $ = (id) => document.getElementById(id);
const EXAG = 2.5;
const MOBILE = isMobileish(navigator);
const DEMO = !PAID_CONFIG.WORKER_BASE;

// ---------- asset loading (local demo dir, or the Worker with the pass token) ----------
function assetUrl(lake, file) {
  return DEMO ? `${PAID_CONFIG.LOCAL_TOPO_BASE}${lake}/${file}` : workerUrl(`/topo/${lake}/${file}`);
}
async function getAsset(lake, file) {
  const headers = {};
  const t = getToken();
  if (!DEMO && t) headers.Authorization = 'Bearer ' + t;
  const r = await fetch(assetUrl(lake, file), { headers, cache: DEMO ? 'default' : 'no-store' });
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
async function loadLake(id) {
  const meta = await (await getAsset(id, 'meta.json')).json();
  const [hb, texBlob] = await Promise.all([
    getAsset(id, meta.height_encoding.file).then((r) => r.arrayBuffer()).then(gunzip),
    getAsset(id, meta.texture.file).then((r) => r.blob()),
  ]);
  const heights = decodeHeights(hb, meta.height_encoding, meta.width * meta.height);
  const img = await createImageBitmap(texBlob, { imageOrientation: 'flipY' }).catch(() => createImageBitmap(texBlob));
  return { meta, heights, img };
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
  scene.background = new Color(0xbfd8ea);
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
  resize();
  window.addEventListener('resize', resize);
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
  const { meta, heights, img } = L;
  const step = thinStep(meta.width, meta.height, { mobile: MOBILE });
  const g = thinGrid(heights, meta.width, meta.height, step);
  const { lo } = range(heights);
  frame = makeFrame(meta, lo, EXAG);
  const pos = new Float32Array(g.w * g.rows * 3), uv = new Float32Array(g.w * g.rows * 2);
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.w; c++) {
      const i = r * g.w + c;
      const col = Math.min(c * g.step, meta.width - 1), row = Math.min(r * g.step, meta.height - 1);
      const p = frame.toWorld(col, row, g.heights[i]);
      pos.set(p, i * 3);
      uv[i * 2] = col / (meta.width - 1);
      uv[i * 2 + 1] = 1 - row / (meta.height - 1);
    }
  }
  const idx = new Uint32Array((g.w - 1) * (g.rows - 1) * 6);
  let k = 0;
  for (let r = 0; r < g.rows - 1; r++) {
    for (let c = 0; c < g.w - 1; c++) {
      const a = r * g.w + c, b = a + 1, d = a + g.w, e = d + 1;
      idx[k++] = a; idx[k++] = d; idx[k++] = b;
      idx[k++] = b; idx[k++] = d; idx[k++] = e;
    }
  }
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

function buildWater(L) {
  const { meta } = L;
  if (waterFt == null) return;
  const geo = new PlaneGeometry((meta.width - 1) * meta.cell_m, (meta.height - 1) * meta.cell_m);
  geo.rotateX(-Math.PI / 2);
  water = new Mesh(geo, new MeshBasicMaterial({ color: 0x1d6fa5, transparent: true, opacity: 0.55, depthWrite: false }));
  water.position.y = frame.yFromFt(waterFt);
  water.renderOrder = 2;
  scene.add(water);
}

function frameCamera(meta) {
  const s = frame.sizeM;
  camera.near = s / 2000; camera.far = s * 20;
  camera.updateProjectionMatrix();
  camera.position.set(0, s * 0.75, s * 0.95);
  controls.target.set(0, waterFt != null ? frame.yFromFt(waterFt) : 0, 0);
  controls.maxDistance = s * 3; controls.minDistance = s / 60;
  scene.fog = new Fog(0xbfd8ea, s * 1.5, s * 6);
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
    const ws = waterStats(L.heights, waterFt);
    const asOf = lv.asOf ? new Date(lv.asOf).toLocaleString('en-US', { timeZone: 'America/Phoenix', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : (L.meta.srp_level_as_of || '?');
    $('info').innerHTML =
      `<b>${L.meta.name}</b> water ${waterFt != null ? waterFt.toFixed(2) + ' ft' : 'unknown'}` +
      (L.meta.full_pool_ft ? ` (${(L.meta.full_pool_ft - waterFt).toFixed(1)} ft below full ${L.meta.full_pool_ft} ft)` : '') +
      ` <span class="muted">as of ${asOf}${lv.stale ? ' (stale)' : ''}; ${L.meta.datum}; NAVD88 = +${L.meta.navd88_minus_srp_offset_ft ?? '?'} ft. Deepest ${ws.max_depth_ft.toFixed(0)} ft.</span>`;
    status('Tap two points to see a depth cross-section.');
    $('attr').textContent = 'Data: ' + (L.meta.attribution || []).join('; ');
    window.__b4u3d = { ok: true, lake: id, waterFt, wet_pct: ws.wet_pct };
    document.body.dataset.ready = JSON.stringify(window.__b4u3d);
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
canvas.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
canvas.addEventListener('pointerup', (e) => {
  if (!downAt || !terrain) return;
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
  const pr = profile(heights, meta.width, meta.height, meta.cell_m, picks[0], picks[1], waterFt, 240);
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
    x.beginPath(); x.moveTo(X(0), Y(waterFt));
    for (const p of pr.points) x.lineTo(X(p.d_m), Y(Math.min(waterFt, p.ground_ft)));
    x.lineTo(X(pr.length_m), Y(waterFt)); x.closePath(); x.fill();
  }
  x.fillStyle = '#8a6a45';
  x.beginPath(); x.moveTo(X(0), H - pad.b);
  for (const p of pr.points) x.lineTo(X(p.d_m), Y(p.ground_ft));
  x.lineTo(X(pr.length_m), H - pad.b); x.closePath(); x.fill();
  x.fillStyle = '#334'; x.font = '11px system-ui';
  x.fillText(hi.toFixed(0) + ' ft', 2, pad.t + 9); x.fillText(lo.toFixed(0) + ' ft', 2, H - pad.b);
  const mi = pr.length_m / 1609.344;
  x.fillText(mi >= 0.2 ? mi.toFixed(2) + ' mi' : (pr.length_m * 3.28084).toFixed(0) + ' ft', W - 60, H - 5);
  $('pstats').textContent = `Max depth ${pr.max_depth_ft.toFixed(1)} ft over ${mi.toFixed(2)} mi (heights x1, map x${EXAG} vertical)`;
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

// ---------- UI ----------
function status(t) { $('status').textContent = t; }
function showLock() {
  $('lock').hidden = false;
  status('The 3D view is part of the b4u.fish web pass.');
}
let levels = {};
async function main() {
  if (!DEMO) {
    const st = await refreshPass();
    if (st.state === 'none' || st.state === 'expired') { track('paywall_view', { from: '3d' }); return showLock(); }
    $('passnote').textContent = st.state === 'trial' ? `Free trial: ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'} left` : 'Web pass active';
  } else {
    $('passnote').textContent = 'Local demo mode (no pass check)';
  }
  initRenderer();
  const [man, lv] = await Promise.all([loadManifest(), loadLevels()]);
  levels = lv;
  const sel = $('lake');
  for (const l of man.lakes) sel.add(new Option(l.name, l.id));
  const want = new URLSearchParams(location.search).get('lake');
  if (want && man.lakes.some((l) => l.id === want)) sel.value = want;
  sel.addEventListener('change', () => show(sel.value));
  $('tilt').addEventListener('click', toggleTilt);
  $('clear').addEventListener('click', () => { picks = []; for (const m of markers) scene.remove(m); markers = []; if (line) scene.remove(line); line = null; $('profile').hidden = true; });
  await show(sel.value);
}
main().catch((e) => { status('Error: ' + e.message); window.__b4u3d = { ok: false, error: String(e) }; });
