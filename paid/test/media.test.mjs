// Catch photos, web client (paid/js/media-core.js, media.js, media-boot.js; docs/SOCIAL-MEDIA.md section 10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('media.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

globalThis.__B4U_MEDIA_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/media-core.js');
const { shouldLoad } = await import('../js/media-boot.js');
const { mountMedia } = await import('../js/media.js');

const ON = { ...PAID_CONFIG, SOCIAL_MEDIA: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const NOW = Date.parse('2026-12-13T19:00:00Z');

const photo = (over = {}) => ({ id: 'ph_aaaaaaaaaaaaaaaaaaaa', lake: 'saguaro', species: 'Largemouth bass', length_in: 18.5, caught_on: '2026-12-12', by: 'Tim#4821', image_url: '/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/image', ...over });

/** Fake media API that records every call. */
function fakeApi(over = {}) {
  const calls = [];
  const rec = (name, fn) => async (...a) => { calls.push([name, ...a]); return fn(...a); };
  const A = {
    me: rec('me', () => ok({ can_post: true, blocked_reason: null, paused: false })),
    setup: rec('setup', () => ok({ ok: true, handle: 'Tim#4821' })),
    create: rec('create', (b) => ok({ photo: { id: 'ph_new0000000000000000', ...b, state: 'awaiting_upload' }, upload: { url: '/x', method: 'POST' } })),
    upload: rec('upload', (id) => ok({ photo: { id, lake: 'saguaro', visibility: 'private', state: 'approved' } })),
    mine: rec('mine', () => ok({ photos: [], next_cursor: null })),
    update: rec('update', () => ok({})),
    remove: rec('remove', () => ok({ ok: true })),
    report: rec('report', () => ok({ ok: true })),
    appeal: rec('appeal', () => ok({ ok: true })),
    gallery: rec('gallery', () => ok({ photos: [], next_cursor: null })),
    image: rec('image', () => null),
    ...over,
  };
  for (const k of Object.keys(over)) A[k] = rec(k, over[k]);
  A.calls = calls;
  A.called = (n) => calls.filter((c) => c[0] === n);
  return A;
}

function homeDoc() {
  const lakes = ['pleasant', 'saguaro', 'bartlett'];
  return new JSDOM(`<!doctype html><html><head></head><body>${lakes.map((k) => `<details class="card lake-card compact" data-lake="${k}"><summary><span class="lk-name">${k}</span></summary><div class="body">x</div></details>`).join('')}</body></html>`);
}
function passDoc() {
  return new JSDOM('<!doctype html><html><head></head><body><main><div class="card" id="profile-card"></div></main></body></html>');
}
const open = async (dom, lake) => {
  const c = dom.window.document.querySelector(`details[data-lake="${lake}"]`);
  c.open = true;
  c.dispatchEvent(new dom.window.Event('toggle'));
  await settle();
  return c;
};

// ---------- flags ----------
test('ships OFF: paid-config false, boot does not load, mount is a no-op', () => {
  assert.equal(PAID_CONFIG.SOCIAL_MEDIA, false);
  assert.equal(C.mediaOn(PAID_CONFIG), false);
  assert.equal(shouldLoad(PAID_CONFIG), false);
  assert.equal(shouldLoad(ON), true);
  assert.equal(shouldLoad({ ...ON, WORKER_BASE: '' }), false);
});
test('flag off: nothing on the page changes and no request is made', { skip: !JSDOM }, async () => {
  for (const dom of [homeDoc(), passDoc()]) {
    const before = dom.serialize();
    const A = fakeApi();
    assert.equal(mountMedia(dom.window.document, { config: PAID_CONFIG, api: A, signedIn: true }), null);
    if (dom.window.document.querySelector('details')) await open(dom, 'saguaro');
    dom.window.document.querySelector('details') && (dom.window.document.querySelector('details').open = false);
    assert.equal(A.calls.length, 0);
    assert.equal(dom.window.document.getElementById('b4u-media-style'), null);
    assert.equal(dom.window.document.querySelector('.b4u-catches, #b4u-catches-card'), null);
    if (!dom.window.document.querySelector('details')) assert.equal(dom.serialize(), before);
  }
});
test('the boot file imports nothing but the config, and both pages carry exactly one hook', () => {
  const boot = read('paid/js/media-boot.js');
  assert.deepEqual([...boot.matchAll(/^import .*$/gm)].map((m) => m[0]), ["import { PAID_CONFIG } from './paid-config.js';"]);
  assert.match(boot, /if \(shouldLoad\(\)/);
  assert.equal((read('paid/js/gate.js').match(/media-boot\.js/g) || []).length, 1);
  assert.equal((read('paid/pass.html').match(/media-boot\.js/g) || []).length, 1);
  assert.doesNotMatch(read('index.html'), /media-boot|paid\/js\/media/); // index.html itself is untouched
});
test('photos only: no video anywhere in the web client', () => {
  for (const f of ['paid/js/media-core.js', 'paid/js/media.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /<video|video\/\*|accept=["'][^"']*video/i, f);
  }
  assert.doesNotMatch(C.ACCEPT, /video|mp4|mov/i);
});

// ---------- core ----------
test('pickProblem: photos pass; videos are named; size and type are checked', () => {
  const F = (name, type, size = 1000) => ({ name, type, size });
  assert.equal(C.pickProblem(F('a.jpg', 'image/jpeg')), '');
  assert.equal(C.pickProblem(F('a.HEIC', 'image/heic')), '');
  assert.equal(C.pickProblem(F('a.heic', '')), ''); // some browsers give HEIC no type: the Worker sniffs
  assert.match(C.pickProblem(F('clip.mov', 'video/quicktime')), /Videos aren't supported/);
  assert.match(C.pickProblem(F('clip.mp4', '')), /Videos aren't supported/);
  assert.match(C.pickProblem(F('a.gif', 'image/gif')), /isn't supported/);
  assert.match(C.pickProblem(F('a.jpg', 'image/jpeg', C.MAX_BYTES + 1)), /over 10 MB/);
  assert.equal(C.pickProblem(null), 'Pick a photo.');
});
test('buildCreate: private by default, location off by default, same field rules as the Worker', () => {
  assert.deepEqual(C.buildCreate({ lake: 'saguaro' }, NOW).body, { lake: 'saguaro', visibility: 'private', keep_location: false });
  assert.deepEqual(C.buildCreate({ lake: 'saguaro', species: ' Bass ', length: '18.5', caught_on: '2026-12-12', visibility: 'public', keep_location: true }, NOW).body,
    { lake: 'saguaro', visibility: 'public', keep_location: true, species: 'Bass', length_in: 18.5, caught_on: '2026-12-12' });
  assert.deepEqual(C.buildCreate({ lake: 'saguaro', visibility: 'everyone' }, NOW).body.visibility, 'private');
  assert.ok(C.buildCreate({ lake: 'atlantis' }, NOW).error);
  assert.ok(C.buildCreate({ lake: 'saguaro', length: '0' }, NOW).error);
  assert.ok(C.buildCreate({ lake: 'saguaro', length: '121' }, NOW).error);
  assert.ok(C.buildCreate({ lake: 'saguaro', caught_on: '2026-12-14' }, NOW).error); // tomorrow in Arizona
  assert.ok(C.buildCreate({ lake: 'saguaro', species: 'x'.repeat(41) }, NOW).error);
});
test('visibility wording; "People I\'ve messaged" only while web chat is on', () => {
  assert.deepEqual(C.visibilityChoices({ ...ON, SOCIAL_CHAT: false }).map((v) => v.value), ['private', 'public']);
  assert.deepEqual(C.visibilityChoices({ ...ON, SOCIAL_CHAT: true }).map((v) => v.value), ['private', 'friends', 'public']);
  assert.equal(C.visibilityLabel('private'), 'Only me');
  assert.equal(C.visibilityLabel('public'), 'Everyone on b4u.fish');
  assert.match(C.KEEP_LOCATION_HELP, /could find where it was taken/);
});
test('state chips and after-upload messages are plain and never blame', () => {
  assert.deepEqual(C.stateChip({ state: 'pending' }), { text: 'Checking', tone: 'wait' });
  assert.deepEqual(C.stateChip({ state: 'approved', visibility: 'private' }), { text: 'Only you', tone: 'ok' });
  assert.deepEqual(C.stateChip({ state: 'approved', visibility: 'public' }), { text: 'Shared', tone: 'ok' });
  assert.equal(C.stateChip({ state: 'held', appealed: true }).text, 'Under review (appealed)');
  assert.equal(C.stateChip({ state: 'rejected' }).tone, 'bad');
  assert.equal(C.afterUploadText({ state: 'approved', visibility: 'public', lake: 'saguaro' }), 'Shared on Saguaro Lake.');
  assert.equal(C.afterUploadText({ state: 'approved', visibility: 'private' }), 'Saved. Only you can see it.');
  assert.match(C.afterUploadText({ state: 'held' }), /A person will look at it/);
  assert.match(C.afterUploadText({ state: 'rejected' }), /doesn't meet the community rules/);
});
test('captions and alt text', () => {
  assert.equal(C.caption(photo()), 'Largemouth bass, 18.5 in, Saguaro Lake, Dec 12, 2026');
  assert.equal(C.caption(photo(), { withLake: false }), 'Largemouth bass, 18.5 in, Dec 12, 2026');
  assert.equal(C.caption({ lake: 'mead' }), 'Lake Mead');
  assert.equal(C.altText(photo()), 'Catch photo: Largemouth bass, 18.5 in, at Saguaro Lake, by Tim#4821');
  assert.equal(C.altText({ lake: 'mead' }), 'Catch photo, at Lake Mead');
});
test('errorText maps the Worker codes, 401 says sign in', () => {
  assert.match(C.errorText(no(415, 'video_not_supported')), /Videos aren't supported/);
  assert.match(C.errorText(no(429, 'rate_limited')), /Try again tomorrow/);
  assert.match(C.errorText(no(415, 'animated_not_supported')), /Animated images aren't supported/);
  assert.match(C.errorText(no(401, 'signin')), /Sign in again/);
  assert.match(C.errorText(no(500, 'weird', { message: 'From the Worker.' })), /From the Worker/);
  assert.match(C.errorText({ ok: false, status: 0, body: { error: 'offline' } }), /offline/);
});
test('api: uploads raw bytes as octet-stream; the gallery goes without the token', async () => {
  const seen = [];
  const f = (who) => async (p, o) => { seen.push([who, p, o]); return new Response('{"photos":[]}', { status: 200 }); };
  const A = C.mediaApi(f('authed'), f('public'));
  const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])]);
  await A.upload('ph_x', blob);
  assert.equal(seen[0][0], 'authed');
  assert.equal(seen[0][1], '/media/photos/ph_x/upload');
  assert.equal(seen[0][2].method, 'POST');
  assert.equal(seen[0][2].headers['Content-Type'], 'application/octet-stream');
  assert.equal(seen[0][2].body, blob);
  await A.gallery('saguaro', '5_ph_y');
  assert.deepEqual(seen[1].slice(0, 2), ['public', '/media/lakes/saguaro/photos?cursor=5_ph_y']);
  await A.create({ lake: 'saguaro' });
  assert.equal(seen[2][2].headers['Content-Type'], 'application/json');
  const off = C.mediaApi(() => { throw new Error('net'); });
  assert.deepEqual(await off.me(), { ok: false, status: 0, body: { error: 'offline' } });
});
test('prepareFile: HEIC re-encoded to JPEG when the browser can; anything else (or any failure) unchanged', async () => {
  const jpg = { name: 'a.jpg', type: 'image/jpeg', size: 10 };
  assert.equal(await C.prepareFile(jpg, {}), jpg);
  const heic = { name: 'IMG_1.HEIC', type: 'image/heic', size: 10 };
  assert.equal(await C.prepareFile(heic, {}), heic); // no decoder
  const out = { size: 5, type: 'image/jpeg' };
  const g = {
    createImageBitmap: async () => ({ width: 4, height: 3 }),
    OffscreenCanvas: class { constructor(w, h) { this.w = w; this.h = h; } getContext() { return { drawImage() {} }; } async convertToBlob(o) { assert.equal(o.type, 'image/jpeg'); return out; } },
  };
  assert.equal(await C.prepareFile(heic, g), out);
  assert.equal(await C.prepareFile(heic, { ...g, createImageBitmap: async () => { throw new Error('no'); } }), heic);
});

// ---------- UI: lake cards ----------
test('UI: nothing is requested until a lake card opens; then the gallery shows with alt text', { skip: !JSDOM }, async () => {
  const dom = homeDoc();
  const d = dom.window.document;
  const A = fakeApi({ gallery: () => ok({ photos: [photo(), photo({ id: 'ph_bbbbbbbbbbbbbbbbbbbb', species: null, length_in: null, by: 'Hank#0001' })], next_cursor: null }) });
  mountMedia(d, { config: ON, api: A, signedIn: false, now: () => NOW });
  assert.equal(A.calls.length, 0);
  assert.equal(d.querySelectorAll('.b4u-catches').length, 0);
  const card = await open(dom, 'saguaro');
  assert.deepEqual(A.called('gallery').map((c) => c[1]), ['saguaro']);
  const sec = card.querySelector('.b4u-catches');
  assert.equal(sec.querySelector('h3').textContent, 'Catches at Saguaro Lake');
  const imgs = sec.querySelectorAll('img');
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].getAttribute('src'), 'https://w.example/media/photos/ph_aaaaaaaaaaaaaaaaaaaa/image');
  assert.equal(imgs[0].getAttribute('loading'), 'lazy');
  assert.match(imgs[0].getAttribute('alt'), /^Catch photo: Largemouth bass/);
  // signed out: no Add button, a quiet line instead
  assert.equal(sec.querySelector('.b4u-btn.primary'), null);
  assert.match(sec.textContent, /Web pass members can share their catches/);
  // opening again doesn't reload; other cards untouched
  card.open = false; card.dispatchEvent(new dom.window.Event('toggle'));
  card.open = true; card.dispatchEvent(new dom.window.Event('toggle'));
  await settle();
  assert.equal(A.called('gallery').length, 1);
  assert.equal(d.querySelectorAll('.b4u-catches').length, 1);
});
test('UI: member text is never HTML; empty gallery says so; paging', { skip: !JSDOM }, async () => {
  const dom = homeDoc();
  const d = dom.window.document;
  let n = 0;
  const A = fakeApi({ gallery: (lake, cur) => (++n === 1
    ? ok({ photos: [photo({ species: '<img src=x onerror=alert(1)>', by: '<b>x</b>#0001' })], next_cursor: '5_ph_a' })
    : ok({ photos: [photo({ id: 'ph_cccccccccccccccccccc' })], next_cursor: null })) });
  mountMedia(d, { config: ON, api: A, signedIn: true });
  const card = await open(dom, 'pleasant');
  assert.equal(card.querySelectorAll('img').length, 1);
  assert.equal(card.querySelector('b'), null);
  assert.match(card.querySelector('.b4u-thumb span').textContent, /<b>x<\/b>#0001/);
  const more = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Show more catches');
  assert.equal(more.hidden, false);
  more.click(); await settle();
  assert.deepEqual(A.called('gallery')[1], ['gallery', 'pleasant', '5_ph_a']);
  assert.equal(card.querySelectorAll('img').length, 2);
  assert.equal(more.hidden, true);
  const dom2 = homeDoc();
  mountMedia(dom2.window.document, { config: ON, api: fakeApi(), signedIn: true });
  const c2 = await open(dom2, 'bartlett');
  assert.match(c2.textContent, /No shared catches yet/);
  assert.ok([...c2.querySelectorAll('button')].some((b) => b.textContent === 'Add your catch'));
});
test('UI: viewer + report with a reason', { skip: !JSDOM }, async () => {
  const dom = homeDoc();
  const d = dom.window.document;
  const A = fakeApi({ gallery: () => ok({ photos: [photo()], next_cursor: null }) });
  mountMedia(d, { config: ON, api: A, signedIn: true });
  const card = await open(dom, 'saguaro');
  card.querySelector('.b4u-thumb').click();
  let dlg = d.querySelector('dialog');
  assert.ok(dlg.hasAttribute('open'));
  assert.equal(dlg.querySelector('h2').textContent, "Tim#4821's catch");
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Report').click();
  dlg = d.querySelector('dialog');
  assert.equal(dlg.querySelector('h2').textContent, 'Report this photo');
  const form = dlg.querySelector('form');
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(A.called('report').length, 0);
  assert.match(dlg.textContent, /Pick a reason/);
  dlg.querySelector('input[value="sexual"]').checked = true;
  dlg.querySelector('textarea').value = '  not a fish ';
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(A.called('report')[0], ['report', 'ph_aaaaaaaaaaaaaaaaaaaa', 'sexual', 'not a fish']);
  assert.match(dlg.textContent, /Thanks. We got your report/);
});

// ---------- UI: add your catch ----------
function setFile(input, file) { Object.defineProperty(input, 'files', { value: [file], configurable: true }); }
async function addFlow(over = {}, fileOpts = {}) {
  const dom = homeDoc();
  const d = dom.window.document;
  const A = fakeApi(over);
  mountMedia(d, { config: ON, api: A, signedIn: true, now: () => NOW, g: {} });
  const card = await open(dom, 'saguaro');
  [...card.querySelectorAll('button')].find((b) => b.textContent === 'Add your catch').click();
  await settle();
  const dlg = d.querySelector('dialog');
  return { dom, d, A, dlg };
}
test('UI: add your catch: private + location off by default, create then upload, plain result', { skip: !JSDOM }, async () => {
  const { dom, A, dlg } = await addFlow();
  assert.equal(dlg.querySelector('h2').textContent, 'Add your catch');
  assert.equal(dlg.querySelector('select').value, 'saguaro');
  const radios = [...dlg.querySelectorAll('input[type=radio]')];
  assert.deepEqual(radios.map((r) => r.value), ['private', 'public']); // chat off: no "People I've messaged"
  assert.equal(radios.find((r) => r.checked).value, 'private');
  const keep = dlg.querySelector('input[type=checkbox]');
  assert.equal(keep.checked, false);
  assert.match(dlg.textContent, /could find where it was taken/);
  assert.equal(dlg.querySelector('input[type=file]').getAttribute('accept'), C.ACCEPT);
  // every input has a label
  for (const i of dlg.querySelectorAll('input:not([type=radio]):not([type=checkbox]), select')) assert.ok(dlg.querySelector(`label[for="${i.id}"]`), i.outerHTML);
  const file = new dom.window.File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'fish.jpg', { type: 'image/jpeg' });
  setFile(dlg.querySelector('input[type=file]'), file);
  dlg.querySelector('input[type=text]').value = 'Largemouth bass';
  dlg.querySelector('input[type=number]').value = '18.5';
  dlg.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(A.called('create')[0][1], { lake: 'saguaro', visibility: 'private', keep_location: false, species: 'Largemouth bass', length_in: 18.5 });
  assert.equal(A.called('upload')[0][1], 'ph_new0000000000000000');
  assert.equal(A.called('upload')[0][2], file);
  assert.match(dlg.querySelector('.b4u-status').textContent, /Saved. Only you can see it/);
  assert.equal([...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Done') !== undefined, true);
});
test('UI: a video is refused before any request; Worker errors are shown', { skip: !JSDOM }, async () => {
  const { dom, A, dlg } = await addFlow({ upload: () => no(415, 'unsupported_type') });
  const form = dlg.querySelector('form');
  setFile(dlg.querySelector('input[type=file]'), new dom.window.File([new Uint8Array(4)], 'clip.mov', { type: 'video/quicktime' }));
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(A.called('create').length, 0);
  assert.match(dlg.querySelector('.b4u-status').textContent, /Videos aren't supported/);
  setFile(dlg.querySelector('input[type=file]'), new dom.window.File([new Uint8Array(4)], 'x.jpg', { type: 'image/jpeg' }));
  form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(A.called('create').length, 1);
  assert.match(dlg.querySelector('.b4u-status').textContent, /isn't supported/);
  assert.equal(dlg.querySelector('.b4u-status').className, 'b4u-status bad');
});
test('UI: first time asks 13+ and runs setup; blocked members get a plain reason instead of a form', { skip: !JSDOM }, async () => {
  const { dom, A, dlg } = await addFlow({ me: () => ok({ can_post: false, blocked_reason: 'age_required' }) });
  const boxes = [...dlg.querySelectorAll('input[type=checkbox]')];
  assert.equal(boxes.length, 2);
  setFile(dlg.querySelector('input[type=file]'), new dom.window.File([new Uint8Array(4)], 'x.jpg', { type: 'image/jpeg' }));
  dlg.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(A.called('setup').length, 0);
  assert.match(dlg.textContent, /13 or older/);
  boxes[1].checked = true;
  dlg.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(A.called('setup').length, 1);
  assert.equal(A.called('create').length, 1);
  for (const [reason, re] of [['banned', /can't post photos/], ['pass_required', /web pass members/], ['screen_name_required', /screen name/]]) {
    const f = await addFlow({ me: () => ok({ can_post: false, blocked_reason: reason }) });
    assert.equal(f.dlg.querySelector('form'), null);
    assert.match(f.dlg.textContent, re);
  }
  const p = await addFlow({ me: () => ok({ can_post: false, blocked_reason: null, paused: true }) });
  assert.match(p.dlg.textContent, /paused/);
});

// ---------- UI: pass page ----------
test('UI: pass page "Your catches": states, visibility change, appeal, delete; owner images via token fetch', { skip: !JSDOM }, async () => {
  const dom = passDoc();
  const d = dom.window.document;
  const mine = [
    photo({ visibility: 'private', state: 'approved', status_text: 'Only you can see this' }),
    photo({ id: 'ph_held00000000000000a', state: 'held', visibility: 'public', can_appeal: true, status_text: 'Under review.' }),
    photo({ id: 'ph_rej000000000000000a', state: 'rejected', image_url: null, can_appeal: true }),
  ];
  const A = fakeApi({ mine: () => ok({ photos: mine, next_cursor: null }), image: () => ({ blob: true }) });
  const urls = [];
  const g = { URL: { createObjectURL: () => { urls.push('blob:1'); return 'blob:1'; }, revokeObjectURL() {} }, confirm: () => true };
  mountMedia(d, { config: ON, api: A, signedIn: true, g });
  await settle();
  const card = d.getElementById('b4u-catches-card');
  assert.ok(card);
  assert.equal(card.previousElementSibling.id, 'profile-card');
  const rows = card.querySelectorAll('.b4u-mine li');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelector('.b4u-chip').textContent, 'Only you');
  assert.equal(rows[1].querySelector('.b4u-chip').textContent, 'Under review');
  assert.equal(rows[2].querySelector('.b4u-chip').textContent, 'Removed');
  assert.equal(rows[2].querySelector('select'), null); // nothing to share once removed
  assert.equal(A.called('image').length, 2);
  assert.equal(rows[0].querySelector('img').getAttribute('src'), 'blob:1');
  const sel = rows[0].querySelector('select');
  assert.ok(d.querySelector(`label[for="${sel.id}"]`));
  sel.value = 'public'; sel.dispatchEvent(new dom.window.Event('change'));
  await settle();
  assert.deepEqual(A.called('update')[0], ['update', 'ph_aaaaaaaaaaaaaaaaaaaa', { visibility: 'public' }]);
  [...rows[1].querySelectorAll('button')].find((b) => b.textContent === 'Ask for a second look').click();
  await settle();
  assert.equal(A.called('appeal')[0][1], 'ph_held00000000000000a');
  [...rows[2].querySelectorAll('button')].find((b) => b.textContent === 'Delete').click();
  await settle();
  assert.equal(A.called('remove')[0][1], 'ph_rej000000000000000a');
  assert.equal(A.called('mine').length, 2); // reloaded
});
test('UI: pass page card is not added signed out, and disappears when the Worker says photos are off', { skip: !JSDOM }, async () => {
  const d1 = passDoc();
  const A1 = fakeApi();
  mountMedia(d1.window.document, { config: ON, api: A1, signedIn: false });
  assert.equal(d1.window.document.getElementById('b4u-catches-card'), null);
  assert.equal(A1.calls.length, 0);
  const d2 = passDoc();
  mountMedia(d2.window.document, { config: ON, api: fakeApi({ mine: () => no(404, 'not_found') }), signedIn: true });
  await settle();
  assert.equal(d2.window.document.getElementById('b4u-catches-card'), null);
});
