// Catch photos, web client: retries, refreshes and messages after a change (paid/js/media.js). Fake API only.
import test from 'node:test';
import assert from 'node:assert/strict';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('media-flows.test: jsdom missing. Run: cd paid/test && npm install'); }
const skip = { skip: !JSDOM };

globalThis.__B4U_MEDIA_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/media-core.js');
const { mountMedia } = await import('../js/media.js');

const ON = { ...PAID_CONFIG, SOCIAL_MEDIA: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error) => ({ ok: false, status, body: { error } });
const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const photo = (id, over = {}) => ({ id, lake: 'saguaro', species: 'Bluegill', by: 'Tim#4821', image_url: `/media/photos/${id}/image`, ...over });

function api(over = {}) {
  let n = 0;
  const calls = [];
  const base = {
    me: () => ok({ blocked_reason: null, paused: false }),
    create: (b) => ok({ photo: { id: 'ph_' + ++n, ...b } }),
    upload: (id) => ok({ photo: photo(id, { state: 'approved', visibility: 'private' }) }),
    mine: () => ok({ photos: [], next_cursor: null }), gallery: () => ok({ photos: [], next_cursor: null }),
    update: () => ok({}), remove: () => ok({ ok: true }), image: () => null, ...over,
  };
  const A = { calls, called: (k) => calls.filter((c) => c[0] === k) };
  for (const k of Object.keys(base)) A[k] = async (...a) => { calls.push([k, ...a]); return base[k](...a); };
  return A;
}
async function home(A) {
  const dom = new JSDOM('<!doctype html><head></head><body><details class="lake-card" data-lake="saguaro" open><summary>S</summary></details></body>');
  mountMedia(dom.window.document, { config: ON, api: A, signedIn: true });
  await settle();
  return dom;
}
const button = (root, t) => [...root.querySelectorAll('button')].find((b) => b.textContent === t);
async function openForm(dom) {
  button(dom.window.document, 'Add your catch').click();
  await settle();
  const dlg = dom.window.document.querySelector('dialog');
  const pick = (name, type = 'image/jpeg', size = 4) => {
    const f = new dom.window.File([new Uint8Array(size)], name, { type });
    Object.defineProperty(dlg.querySelector('input[type=file]'), 'files', { value: [f], configurable: true });
  };
  const send = async () => { dlg.querySelector('form').dispatchEvent(new dom.window.Event('submit', { cancelable: true })); await settle(); return dlg.querySelector('.b4u-status').textContent; };
  return { dlg, pick, send };
}

test('a failed upload tried again uses the same record (it does not cost another of the day\'s photos)', skip, async () => {
  let n = 0;
  const A = api({ upload: (id) => (++n === 1 ? no(0, 'offline') : n === 2 ? no(422, 'unreadable_image') : ok({ photo: photo(id, { state: 'approved', visibility: 'private' }) })) });
  const f = await openForm(await home(A));
  f.pick('a.jpg');
  assert.match(await f.send(), /offline/);
  assert.match(await f.send(), /couldn't read/);
  assert.match(await f.send(), /Only you can see it/);
  assert.equal(A.called('create').length, 1);
  assert.deepEqual(A.called('upload').map((c) => c[1]), ['ph_1', 'ph_1', 'ph_1']);
});
test('changed details, or a record that is gone, make a new one', skip, async () => {
  const answers = [no(415, 'unsupported_type'), no(404, 'not_found'), ok({ photo: photo('x', { state: 'held', visibility: 'private' }) })];
  const A = api({ upload: () => answers.shift() });
  const f = await openForm(await home(A));
  f.pick('a.jpg');
  await f.send();
  f.dlg.querySelector('input[type=text]').value = 'Carp';
  assert.match(await f.send(), /no longer here/);
  assert.match(await f.send(), /A person will look at it/);
  assert.deepEqual(A.called('upload').map((c) => c[1]), ['ph_1', 'ph_2', 'ph_3']);
});
test('a photo shared from a lake card shows up in that card right away; a private one does not reload it', skip, async () => {
  for (const [visibility, loads] of [['public', 2], ['private', 1]]) {
    let shared = [];
    const A = api({ gallery: () => ok({ photos: shared, next_cursor: null }), upload: (id) => { const p = photo(id, { state: 'approved', visibility }); if (visibility === 'public') shared = [p]; return ok({ photo: p }); } });
    const dom = await home(A);
    assert.match(dom.window.document.querySelector('.b4u-catches').textContent, /No shared catches yet/);
    const f = await openForm(dom);
    f.pick('a.jpg');
    await f.send();
    assert.equal(A.called('gallery').length, loads);
    assert.equal(dom.window.document.querySelectorAll('.b4u-thumb').length, loads - 1);
  }
});
test('two quick taps on "Add your catch" open one dialog', skip, async () => {
  const dom = await home(api());
  const b = button(dom.window.document, 'Add your catch');
  b.click(); b.click();
  await settle();
  assert.equal(dom.window.document.querySelectorAll('dialog').length, 1);
});
test('your catches: the state chip follows a visibility change; "Photo deleted." stays readable and focus is kept', skip, async () => {
  const dom = new JSDOM('<!doctype html><head></head><body><div id="profile-card"></div></body>');
  const d = dom.window.document;
  let mine = [photo('ph_1', { state: 'approved', visibility: 'private', status_text: 'Only you can see this' })];
  const A = api({ mine: () => ok({ photos: mine, next_cursor: null }), update: (id, b) => ok({ photo: { ...mine[0], ...b, status_text: 'Shared' } }), remove: () => { mine = []; return ok({ ok: true }); } });
  mountMedia(d, { config: ON, api: A, signedIn: true, g: { confirm: () => true } });
  await settle();
  const li = d.querySelector('.b4u-mine li'), sel = li.querySelector('select');
  assert.equal(li.querySelector('.b4u-chip').textContent, 'Only you');
  sel.value = 'public'; sel.dispatchEvent(new dom.window.Event('change'));
  await settle();
  assert.equal(li.querySelector('.b4u-chip').textContent, 'Shared');
  assert.equal(li.querySelector('.b4u-quiet').textContent, 'Shared');
  button(li, 'Delete').click();
  await settle();
  assert.equal(d.querySelector('#b4u-catches-card [role=status]').textContent, 'Photo deleted. No photos yet.');
  assert.equal(d.activeElement.textContent, 'Add your catch');
});
test('saying no to the delete question deletes nothing; a failed delete says so and keeps the photo', skip, async () => {
  const dom = new JSDOM('<!doctype html><head></head><body><div id="profile-card"></div></body>');
  let yes = false;
  const A = api({ mine: () => ok({ photos: [photo('ph_1', { state: 'approved', visibility: 'private' })], next_cursor: null }), remove: () => no(503, 'media_unavailable') });
  mountMedia(dom.window.document, { config: ON, api: A, signedIn: true, g: { confirm: () => yes } });
  await settle();
  const li = dom.window.document.querySelector('.b4u-mine li');
  button(li, 'Delete').click(); await settle();
  assert.equal(A.called('remove').length, 0);
  yes = true;
  button(li, 'Delete').click(); await settle();
  assert.match(dom.window.document.querySelector('#b4u-catches-card [role=status]').textContent, /unavailable/);
  assert.ok(li.isConnected);
});
test('every video file name or type is refused before any request; the picker offers photos only', skip, async () => {
  const A = api();
  const f = await openForm(await home(A));
  for (const [name, type] of [['a.mov', ''], ['a.MP4', ''], ['a.m2ts', ''], ['a.mts', ''], ['a.mpg', ''], ['a.mpeg', ''], ['a.ogv', ''], ['a.flv', ''], ['a.3g2', ''], ['fish.jpg', 'video/mp4']]) {
    f.pick(name, type);
    assert.match(await f.send(), /Videos aren't supported/, name);
  }
  assert.equal(A.called('create').length, 0);
  assert.doesNotMatch(C.ACCEPT, /video|mp4|mov|\*/);
  assert.doesNotMatch(f.dlg.innerHTML, /capture|<video/i);
  assert.match(C.errorText(no(413, 'too_many_pixels')), /too many pixels/);
  assert.match(C.errorText(no(409, 'already_uploaded')), /already saved/);
});
