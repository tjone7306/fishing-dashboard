// Round 3: every paid page uses the site's navy + gold look (paid/css/paid.css, copied from index.html),
// the DRAFT banner and locked placeholder boxes stay clear, and the 3D page keeps credits off the terrain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const R = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const CSS = R('paid/css/paid.css');
const INDEX = R('index.html');

// WCAG contrast
const lum = (hex) => {
  const c = hex.replace('#', '').match(/../g).map((h) => parseInt(h, 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('paid.css reuses the site tokens and font from index.html', () => {
  for (const tok of ['--bg:#0a1420', '--surface:#13202e', '--surface-2:#18293a', '--text:#eaf1f8', '--muted:#8ea6be']) {
    assert.ok(INDEX.includes(tok), 'index.html has ' + tok);
    const [k, v] = tok.split(':');
    assert.match(CSS, new RegExp(`${k}:\\s*${v}`), 'paid.css has ' + tok);
  }
  assert.ok(INDEX.includes('family=Oswald') && CSS.includes("'Oswald'"));
  assert.ok(INDEX.includes('#f5b44c') && CSS.includes('#f5b44c'), 'site gold');
});

test('all four paid pages load paid.css and Oswald, with no white page or blue buttons left', () => {
  for (const f of ['bite', 'pass', 'terms', '3d']) {
    const h = R(`paid/${f}.html`);
    assert.ok(h.includes('<link rel="stylesheet" href="./css/paid.css">'), f);
    assert.ok(h.includes('family=Oswald'), f);
    assert.doesNotMatch(h, /#0d6efd|background:\s*#fff\b|background:\s*#f4f7fa|#13212e/i, f);
  }
  assert.doesNotMatch(R('paid/js/bite-model.js') + R('paid/js/viewer.js'), /#0d6efd|0xbfd8ea/);
});

test('readable contrast: text, muted, buttons, DRAFT banner, score badges', async () => {
  assert.ok(contrast('#eaf1f8', '#0a1420') >= 7);
  assert.ok(contrast('#8ea6be', '#13202e') >= 4.5);
  assert.ok(contrast('#0a1420', '#f5b44c') >= 7, 'navy text on gold buttons');
  assert.ok(contrast('#ffc56b', '#13202e') >= 4.5, 'gold links on cards');
  const t = R('paid/terms.html');
  assert.match(t, /\.draft \{ background:#f5b44c;[^}]*color:#1a1000/);
  assert.ok(contrast('#1a1000', '#f5b44c') >= 7, 'DRAFT banner');
  assert.ok(t.includes("DRAFT - pending Tim's approval"));
  const { TIER_COLORS } = await import('../js/bite-model.js');
  for (const c of Object.values(TIER_COLORS)) assert.ok(contrast('#0a1420', c) >= 4.5, 'badge ' + c);
});

test('locked placeholder boxes: navy + gold, clearly marked locked', async () => {
  const { placeholderBox } = await import('../js/placeholders.js');
  const el = { style: {}, attrs: {}, children: [], setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { this.children.push(...c); } };
  const doc = { createElement: () => ({ ...el, style: {}, attrs: {}, children: [] }) };
  const box = placeholderBox(doc, { title: '3D', text: 'x' }, 'web-pass');
  assert.match(box.style.cssText, /dashed rgba\(245,180,76/);
  assert.match(box.style.cssText, /#13202e/);
  assert.equal(box.attrs['aria-label'], '3D (locked)');
  assert.ok(box.children[0].textContent.startsWith('\u{1F512}'));
});

test('3D page: compact collapsible lake info, Data sources toggle in the footer, zoom buttons', () => {
  const h = R('paid/3d.html');
  assert.match(h, /<details id="lakeinfo"><summary id="lakeinfo-toggle">/);
  assert.match(h, /<footer id="foot">\s*<details id="credits"><summary id="credits-toggle">Data sources<\/summary><div id="attr"><\/div>/);
  const wrap = h.slice(h.indexOf('<div id="wrap">'), h.indexOf('<footer id="foot">'));
  assert.ok(!wrap.includes('id="attr"'), 'credits are not over the terrain');
  assert.match(h, /#hud \{[^}]*font-size:12px/);
  assert.match(h, /id="zoom-in"[^>]*aria-label="Zoom in"/);
  assert.match(h, /id="zoom-out"[^>]*aria-label="Zoom out"/);
  const v = R('paid/js/viewer.js');
  assert.match(v, /controls\.touches = \{ ONE: controls\.touches\.ONE, TWO: null \}/, 'two fingers handled by gestures.js');
  assert.match(v, /twoFingerTransform\(/); assert.match(v, /tiltPolar\(/); assert.match(v, /zoomBy\(true\)/);
});
