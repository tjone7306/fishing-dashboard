// node --test tests/walkthrough_data.test.mjs
// Step and guide DATA for the b4u.fish walkthrough: flag filtering, seen-state, copy rules.
// Pure node (no browser, no npm packages). tests/test_walkthrough_data.py runs it from the unittest suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WALKTHROUGH_CONFIG } from '../walkthrough/walkthrough-config.js';
import {
  TOUR_STEPS, GUIDE_SECTIONS, GUIDE_GROUPS, PREVIEW_KEY, REPLAY_HASH, storageKey, flagsAllow, filterByFlags, tourSteps,
  guideGroups, pageKind, buildFlags, loadFlags, isEnabled, readSeen, markSeen, shouldAutoStart,
} from '../walkthrough/walkthrough-data.js';
import { PAID_CONFIG } from '../paid/js/paid-config.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mem = (init = {}) => { const m = new Map(Object.entries(init));
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); }, _m: m }; };
const ALL_OFF = {};
const SHIPPED = buildFlags(PAID_CONFIG, WALKTHROUGH_CONFIG.SITE_FLAGS);
const everyFlag = () => { const f = {}; for (const it of [...TOUR_STEPS, ...GUIDE_SECTIONS]) for (const n of [].concat(it.requires || [])) f[n] = true; return f; };
const ids = list => list.map(x => x.id);

test('shipped config: walkthrough is OFF by default', () => {
  assert.equal(WALKTHROUGH_CONFIG.WALKTHROUGH, false);
  assert.equal(typeof WALKTHROUGH_CONFIG.PREVIEW_PARAM, 'boolean');
  assert.ok(Number.isInteger(WALKTHROUGH_CONFIG.TOUR_VERSION) && WALKTHROUGH_CONFIG.TOUR_VERSION >= 1);
  assert.equal(storageKey(1), 'b4u_walkthrough_v1');
  assert.notEqual(storageKey(1), storageKey(2));       // a version bump re-shows the tour
});

test('isEnabled: master switch, or the preview key only while PREVIEW_PARAM is on', () => {
  assert.equal(isEnabled({ WALKTHROUGH: false, PREVIEW_PARAM: true }, mem()), false);
  assert.equal(isEnabled({ WALKTHROUGH: false, PREVIEW_PARAM: true }, mem({ [PREVIEW_KEY]: '1' })), true);
  assert.equal(isEnabled({ WALKTHROUGH: false, PREVIEW_PARAM: false }, mem({ [PREVIEW_KEY]: '1' })), false);
  assert.equal(isEnabled({ WALKTHROUGH: true, PREVIEW_PARAM: false }, null), true);
  assert.equal(isEnabled({ WALKTHROUGH: 'true', PREVIEW_PARAM: 'true' }, mem({ [PREVIEW_KEY]: '1' })), false);   // only literal true
  assert.equal(isEnabled({ WALKTHROUGH: false, PREVIEW_PARAM: true }, { getItem() { throw new Error('blocked'); } }), false);
  assert.equal(isEnabled(null, mem({ [PREVIEW_KEY]: '1' })), false);
  assert.equal(isEnabled(WALKTHROUGH_CONFIG, mem()), false);          // the shipped config, ordinary visitor
});

test('flagsAllow: missing / unknown / non-true flags are OFF; lists need every flag', () => {
  assert.equal(flagsAllow({}, ALL_OFF), true);
  assert.equal(flagsAllow({ requires: 'X' }, ALL_OFF), false);
  assert.equal(flagsAllow({ requires: 'X' }, null), false);
  assert.equal(flagsAllow({ requires: 'X' }, { X: 'true' }), false);
  assert.equal(flagsAllow({ requires: 'X' }, { X: 1 }), false);
  assert.equal(flagsAllow({ requires: 'X' }, { X: true }), true);
  assert.equal(flagsAllow({ requires: ['X', 'Y'] }, { X: true }), false);
  assert.equal(flagsAllow({ requires: ['X', 'Y'] }, { X: true, Y: true }), true);
  assert.deepEqual(ids(filterByFlags([{ id: 'a' }, { id: 'b', requires: 'X' }], {})), ['a']);
});

test('buildFlags: booleans only, and site flags cannot override a PAID_CONFIG flag', () => {
  const f = buildFlags({ SOCIAL_CHAT: false, PRICE_TEXT: '$1.99/year', TRIAL_DAYS: 7, SOCIAL_PLANS: true }, { SOCIAL_CHAT: true, LAKE_CARD_DETAILS: false });
  assert.deepEqual(f, { SOCIAL_CHAT: false, LAKE_CARD_DETAILS: false, SOCIAL_PLANS: true });
  assert.deepEqual(buildFlags(null, undefined), {});
});

test('loadFlags: a paid-config that fails to load turns its flags off, never throws', async () => {
  const f = await loadFlags(() => Promise.reject(new Error('offline')));
  assert.equal(f.SOCIAL_PLANS, undefined);
  assert.equal(f.LAKE_CARD_DETAILS, false);
  const g = await loadFlags(() => Promise.resolve({ PAID_CONFIG: { SOCIAL_PLANS: true, SOCIAL_CHAT: false } }));
  assert.equal(g.SOCIAL_PLANS, true);
  assert.equal(g.SOCIAL_CHAT, false);
});

test('tour: 4 to 7 steps per page whichever flags are on, unique ids, real copy', () => {
  assert.equal(new Set(ids(TOUR_STEPS)).size, TOUR_STEPS.length);
  for (const flags of [ALL_OFF, SHIPPED, everyFlag()]) {
    for (const kind of ['home', 'lake']) {
      const steps = tourSteps(kind, flags);
      // pass-extras and pass-member can never both be on screen (locked boxes vs. member bar)
      const onScreenMax = steps.length - (ids(steps).includes('pass-extras') && ids(steps).includes('pass-member') ? 1 : 0);
      assert.ok(onScreenMax >= 4 && onScreenMax <= 7, `${kind}: ${onScreenMax} steps`);
      assert.ok(steps.every(s => s.page === kind));
      assert.ok(ids(steps).at(-1).startsWith('help-'), 'the last step points at the help button');
    }
  }
  assert.deepEqual(tourSteps('hub', everyFlag()), []);
  assert.deepEqual(tourSteps('guide', everyFlag()), []);
  assert.deepEqual(tourSteps(undefined, everyFlag()), []);
  for (const s of TOUR_STEPS) {
    assert.ok(Array.isArray(s.targets) && s.targets.length, s.id + ' points at a real element');
    assert.ok(s.title && s.title.length <= 40, s.id + ' title');
    assert.ok(s.body && s.body.length >= 40 && s.body.length <= 240, s.id + ' body length ' + s.body.length);
    if (s.tip) assert.ok(s.tip.length <= 120, s.id + ' tip');
  }
});

test('tour: flag-gated steps only with their flag', () => {
  assert.deepEqual(ids(tourSteps('home', ALL_OFF)), ['bite', 'hourly', 'week', 'lakes', 'help-home']);
  assert.deepEqual(ids(tourSteps('lake', ALL_OFF)), ['lake-map', 'lake-live', 'lake-tournaments', 'help-lake']);
  assert.ok(ids(tourSteps('home', { SOCIAL_PLANS: true })).includes('going'));
  assert.ok(ids(tourSteps('lake', { SOCIAL_PLANS: true })).includes('lake-anglers'));
  assert.ok(ids(tourSteps('home', { PAID_UI_ON_FREE_PAGES: true })).includes('pass-extras'));
  // shipped today: angler counts ON, pass previews ON
  assert.ok(ids(tourSteps('home', SHIPPED)).includes('going'));
  assert.ok(ids(tourSteps('lake', SHIPPED)).includes('lake-anglers'));
  assert.ok(ids(tourSteps('home', SHIPPED)).includes('pass-extras'));
});

test('guide: sections of OFF features are hidden and appear when the flag turns on', () => {
  assert.equal(new Set(ids(GUIDE_SECTIONS)).size, GUIDE_SECTIONS.length);
  const shown = flags => guideGroups(flags).flatMap(g => ids(g.sections));
  const shipped = shown(SHIPPED);
  assert.equal(SHIPPED.SOCIAL_CHAT, false);
  assert.ok(!shipped.includes('pass-chat'), 'chat is off');
  assert.ok(!shipped.includes('card-details'), 'unreachable lake-card features are off');
  assert.ok(shipped.includes('anglers') && shipped.includes('pass-going'), 'angler counts are on');
  for (const id of ['bite-score', 'today-weather', 'week', 'lake-cards', 'lake-guides', 'pass-bite', 'pass-hours', 'pass-3d']) assert.ok(shipped.includes(id), id);
  assert.ok(shown({ ...SHIPPED, SOCIAL_CHAT: true }).includes('pass-chat'));
  assert.ok(shown({ ...SHIPPED, LAKE_CARD_DETAILS: true }).includes('card-details'));
  // everything off: only the always-free tools, and the empty web pass group is dropped
  const off = guideGroups(ALL_OFF);
  assert.ok(!ids(off).includes('pass'));
  assert.ok(off.flatMap(g => g.sections).every(s => !s.requires));
  assert.ok(!shown({ ...SHIPPED, SOCIAL_PLANS: false }).includes('anglers'));
  assert.ok(!shown({ ...SHIPPED, SOCIAL_PLANS: false }).includes('pass-going'));
  // every section sits in a known group and is complete
  for (const s of GUIDE_SECTIONS) {
    assert.ok(GUIDE_GROUPS.some(g => g.id === s.group), s.id + ' group');
    assert.ok(s.title && s.where && s.what, s.id + ' needs title / where / what');
  }
});

test('every flag named in the data is a known boolean flag (a typo would hide a section forever)', () => {
  const known = new Set(Object.keys(SHIPPED));
  for (const it of [...TOUR_STEPS, ...GUIDE_SECTIONS]) for (const n of [].concat(it.requires || [])) assert.ok(known.has(n), `${it.id}: unknown flag ${n}`);
});

test('features that are OFF or app-only never appear in copy that is always shown', () => {
  const always = [...TOUR_STEPS, ...GUIDE_SECTIONS].filter(it => !it.requires);
  const text = always.map(it => [it.title, it.body, it.tip, it.where, it.what, it.use].filter(Boolean).join(' ')).join('\n').toLowerCase();
  for (const word of ['chat', 'message', 'inbox', 'derby', 'marketplace', 'catch photo', 'sign in with apple', 'account', 'captain', 'listen',
    'satellite', 'clarity', 'ramp status', 'water temp', 'solunar', 'alert', 'focus mode', 'fish-structure']) {
    assert.ok(!text.includes(word), `always-shown copy mentions "${word}"`);
  }
});

test('copy rules: US units, no metric, no price hard-coded, plain punctuation', () => {
  for (const it of [...TOUR_STEPS, ...GUIDE_SECTIONS]) {
    const text = [it.title, it.body, it.tip, it.where, it.what, it.use].filter(Boolean).join(' ');
    assert.doesNotMatch(text, /\b\d+(\.\d+)?\s?(km|kph|km\/h|meters?|metres?|cm|°C|celsius|hPa|mb)\b/i, it.id);
    assert.doesNotMatch(text, /\$\d/, it.id + ': prices live in paid-config, not in the guide');
    assert.doesNotMatch(text, /\b(undefined|NaN|null|TODO|lorem)\b/, it.id);
  }
});

test('links in the guide data point at files that exist in the repo', () => {
  for (const s of GUIDE_SECTIONS) {
    if (!s.link) continue;
    assert.ok(s.link.label, s.id);
    const path = s.link.href.split('#')[0];
    assert.ok(path.startsWith('/'), s.id + ' link is site-absolute');
    const file = path.endsWith('/') ? path + 'index.html' : path;
    assert.doesNotThrow(() => readFileSync(resolve(ROOT, '.' + file)), s.id + ' -> ' + file);
    const hash = s.link.href.split('#')[1];
    if (hash) assert.ok(readFileSync(resolve(ROOT, '.' + file), 'utf8').includes(`id="${hash}"`), `${s.id}: #${hash} exists in ${file}`);
  }
});

test('tour targets with ids exist in the real pages (static ones)', () => {
  const home = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  const lake = readFileSync(resolve(ROOT, 'lake/az/roosevelt/index.html'), 'utf8');
  for (const id of ['hero', 'hero-hourly', 'fcst-7day', 'snap-list', 'b4u-premium-previews']) assert.ok(home.includes(`id="${id}"`), id);
  assert.ok(home.includes('class="hx-band"') && home.includes('class="card lake-card compact"'));
  for (const id of ['map-card', 'live-stats']) assert.ok(lake.includes(`id="${id}"`), id);
  assert.ok(lake.includes('data-upcoming-tournaments'));
});

test('pageKind', () => {
  assert.equal(pageKind('/'), 'home');
  assert.equal(pageKind('/index.html'), 'home');
  assert.equal(pageKind('/lake/az/'), 'hub');
  assert.equal(pageKind('/lake/az/lake-pleasant/'), 'lake');
  assert.equal(pageKind('/lake/az/roosevelt/index.html'), 'lake');
  assert.equal(pageKind('/guide/'), 'guide');
  assert.equal(pageKind('/paid/bite.html'), null);
  assert.equal(pageKind('/paid/3d.html'), null);
  assert.equal(pageKind(undefined), null);
  assert.equal(REPLAY_HASH, '#replay-tour');
});

test('seen-state: shows once per page kind, never after a skip, versioned, survives junk', () => {
  const s = mem();
  assert.equal(shouldAutoStart(s, 1, 'home'), true);
  assert.equal(shouldAutoStart(s, 1, 'lake'), true);
  assert.equal(shouldAutoStart(s, 1, 'hub'), false);
  assert.equal(shouldAutoStart(s, 1, 'guide'), false);
  assert.equal(markSeen(s, 1, 'lake', 'done'), true);
  assert.equal(shouldAutoStart(s, 1, 'lake'), false);
  assert.equal(shouldAutoStart(s, 1, 'home'), true);          // finished the lake tour: the dashboard tour still shows once
  markSeen(s, 1, 'home', 'shown');
  assert.equal(shouldAutoStart(s, 1, 'home'), false);         // remembered as soon as it showed
  assert.deepEqual(readSeen(s, 1), { lake: 'done', home: 'shown' });
  assert.equal(shouldAutoStart(s, 2, 'home'), true);          // a new TOUR_VERSION shows it once more
  const k = mem();
  markSeen(k, 1, 'lake', 'skipped');
  assert.equal(shouldAutoStart(k, 1, 'home'), false);         // skipped once: do not offer another tour
  assert.deepEqual([...s._m.keys()].sort(), ['b4u_walkthrough_v1']);   // exactly one key, nothing else stored
  for (const junk of ['', 'nope', '[1,2]', '"x"', 'null', '42']) {
    const j = mem({ b4u_walkthrough_v1: junk });
    assert.deepEqual(readSeen(j, 1), {});
    assert.equal(shouldAutoStart(j, 1, 'home'), true);
  }
});

test('seen-state: no storage (private mode / blocked) never auto-starts and never throws', () => {
  assert.equal(shouldAutoStart(null, 1, 'home'), false);
  const broken = { getItem() { throw new Error('x'); }, setItem() { throw new Error('quota'); }, removeItem() {} };
  assert.equal(shouldAutoStart(broken, 1, 'home'), false);
  assert.equal(markSeen(broken, 1, 'home', 'done'), false);
  assert.equal(markSeen(null, 1, 'home', 'done'), false);
  assert.deepEqual(readSeen(broken, 1), {});
});

test('the walkthrough files add no tracking and no network calls of their own', () => {
  for (const f of ['walkthrough.js', 'guide.js', 'walkthrough-data.js', 'walkthrough-config.js']) {
    const src = readFileSync(resolve(ROOT, 'walkthrough', f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|document\.cookie|new Image\(/, f);
    assert.doesNotMatch(src, /https?:\/\//, f + ' has no external URL');
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|document\.write|\beval\(/, f + ' builds DOM with textContent only');
  }
  const css = readFileSync(resolve(ROOT, 'walkthrough/walkthrough.css'), 'utf8') + readFileSync(resolve(ROOT, 'walkthrough/guide.css'), 'utf8');
  assert.doesNotMatch(css, /url\(|@import/);
});
