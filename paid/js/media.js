// Catch photos: the web UI (docs/SOCIAL-MEDIA.md section 10). Loaded only by paid/js/media-boot.js, and
// only when PAID_CONFIG.SOCIAL_MEDIA is true. PHOTOS ONLY.
//
// What it adds (nothing at all while the flag is off):
//  - home page lake cards: when a card is opened, a quiet "Catches" strip at the end of its body: the
//    approved public photos for that lake (anyone can see them) and "Add your catch" for signed-in members.
//    Nothing is requested until a card is opened.
//  - pass page: a "Your catches" card after the screen-name card: every photo of yours with its state,
//    who can see it (changeable), Delete and "Ask for a second look".
//  - the Add-your-catch dialog and a photo viewer with Report.
// Every member-supplied string goes in with textContent. Images come from the Worker with nosniff.
import { PAID_CONFIG } from './paid-config.js';
import {
  mediaOn, mediaSignedIn, mediaApi, publicImageUrl, errorText, stateChip, afterUploadText, caption, altText,
  pickProblem, prepareFile, buildCreate, visibilityChoices, visibilityLabel, lakeName, phxToday, LAKE_NAMES,
  ACCEPT, KEEP_LOCATION_LABEL, KEEP_LOCATION_HELP, MODERATION_NOTE, REPORT_REASONS,
} from './media-core.js';

const STYLE_ID = 'b4u-media-style';
const CSS = `
.b4u-catches{margin:14px 16px 16px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08)}
.b4u-catches h3{margin:0 0 8px;font:600 15px/1.3 Oswald,system-ui,sans-serif;letter-spacing:.3px;color:#eaf1f8}
.b4u-grid{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:8px}
.b4u-grid li{margin:0}
.b4u-thumb{display:block;width:100%;padding:0;border:1px solid rgba(255,255,255,.1);border-radius:10px;overflow:hidden;background:#13202e;cursor:pointer;color:inherit;text-align:left}
.b4u-thumb:focus-visible{outline:2px solid #ffc56b;outline-offset:2px}
.b4u-thumb img{display:block;width:100%;aspect-ratio:1/1;object-fit:cover;background:#18293a}
.b4u-thumb span{display:block;padding:4px 7px 6px;font:500 11.5px/1.35 system-ui,sans-serif;color:#8ea6be;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.b4u-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:10px}
.b4u-btn{min-height:44px;padding:8px 16px;border-radius:999px;border:1px solid rgba(255,255,255,.16);background:#18293a;color:#eaf1f8;font:600 14px/1.2 system-ui,sans-serif;cursor:pointer}
.b4u-btn.primary{background:#f5b44c;border-color:#f5b44c;color:#0a1420}
.b4u-btn.link{min-height:44px;padding:4px 2px;border:0;background:none;color:#ffc56b;text-decoration:underline}
.b4u-btn:focus-visible{outline:2px solid #ffc56b;outline-offset:2px}
.b4u-quiet{margin:0;font:500 13px/1.45 system-ui,sans-serif;color:#8ea6be}
.b4u-dlg{width:min(480px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:18px 18px 16px;border:1px solid rgba(255,255,255,.16);border-radius:16px;background:#13202e;color:#eaf1f8;font:15px/1.5 system-ui,sans-serif}
.b4u-dlg::backdrop{background:rgba(4,10,18,.72)}
.b4u-dlg h2{margin:0 0 4px;font:600 20px/1.25 Oswald,system-ui,sans-serif}
.b4u-dlg label,.b4u-dlg legend{display:block;margin:12px 0 4px;font-size:13.5px;color:#8ea6be}
.b4u-dlg input[type=text],.b4u-dlg input[type=number],.b4u-dlg input[type=date],.b4u-dlg select,.b4u-dlg textarea{width:100%;min-height:44px;padding:8px 10px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#0a1420;color:#eaf1f8;font:16px/1.3 system-ui,sans-serif}
.b4u-dlg input[type=file]{width:100%;min-height:44px;padding:8px 0;font-size:15px}
.b4u-dlg fieldset{margin:12px 0 0;padding:0;border:0}
.b4u-dlg .b4u-opt{display:flex;gap:10px;align-items:flex-start;margin:6px 0;color:#eaf1f8;font-size:15px}
.b4u-dlg .b4u-opt input{margin-top:4px;width:20px;height:20px;accent-color:#f5b44c}
.b4u-dlg .b4u-opt small{display:block;color:#8ea6be;font-size:13px}
.b4u-dlg .b4u-two{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:end}
.b4u-status{min-height:1.4em;margin:12px 0 0;color:#f5e2b8}
.b4u-status.bad{color:#ff9a9a}
.b4u-view img{display:block;max-width:100%;max-height:70dvh;margin:6px auto 8px;border-radius:10px}
.b4u-chip{display:inline-block;padding:1px 9px;border-radius:999px;font:600 12px/1.6 system-ui,sans-serif;border:1px solid}
.b4u-chip.ok{color:#4fc27a;border-color:rgba(79,194,122,.45)}
.b4u-chip.wait{color:#8ea6be;border-color:rgba(142,166,190,.45)}
.b4u-chip.warn{color:#ffc56b;border-color:rgba(245,180,76,.45)}
.b4u-chip.bad{color:#ff9a9a;border-color:rgba(233,100,100,.45)}
.b4u-mine{list-style:none;margin:10px 0 0;padding:0}
.b4u-mine li{display:grid;grid-template-columns:72px minmax(0,1fr);gap:12px;padding:10px 0;border-top:1px solid rgba(255,255,255,.08)}
.b4u-mine .ph{width:72px;height:72px;border-radius:8px;object-fit:cover;background:#18293a}
.b4u-mine .ph.gone{display:flex;align-items:center;justify-content:center;color:#8ea6be;font-size:12px;text-align:center}
.b4u-mine p{margin:0 0 4px}
.b4u-mine select{min-height:44px;max-width:100%;padding:4px 8px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:#0a1420;color:#eaf1f8;font-size:15px}
@media (prefers-reduced-motion:no-preference){.b4u-thumb img{transition:opacity .2s}}
`;

/** Tiny element helper (text is always textContent). */
function el(doc, tag, attrs = {}, ...kids) {
  const e = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== false) e.append(typeof k === 'string' ? doc.createTextNode(k) : k);
  return e;
}
let uid = 0;
const nid = (p) => `${p}-${++uid}`;

function openDialog(d, opener) {
  d.addEventListener('close', () => { d.remove(); if (opener && opener.focus) opener.focus(); }, { once: true });
  if (typeof d.showModal === 'function') { try { d.showModal(); return; } catch (e) { /* fall through */ } }
  d.setAttribute('open', '');
}
function closeDialog(d) {
  if (typeof d.close === 'function') { try { d.close(); return; } catch (e) { /* fall through */ } }
  d.removeAttribute('open');
  d.dispatchEvent(new (d.ownerDocument.defaultView.Event)('close'));
}

/**
 * Mount on `doc`. Returns the controller, or null when the flag is off.
 * opts: {config, api, signedIn, now, g (globals for prepareFile)}
 */
export function mountMedia(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  if (!mediaOn(cfg)) return null;
  const ui = new MediaUI(doc, opts.api || mediaApi(), {
    cfg, signedIn: opts.signedIn !== undefined ? opts.signedIn : mediaSignedIn(), now: opts.now || (() => Date.now()), g: opts.g || globalThis,
  });
  ui.mount();
  return ui;
}

export class MediaUI {
  constructor(doc, api, o) { this.d = doc; this.A = api; this.o = o; this.urls = []; }

  mount() {
    const d = this.d;
    if (!d.getElementById(STYLE_ID)) d.head.append(el(d, 'style', { id: STYLE_ID, text: CSS }));
    for (const card of d.querySelectorAll('details.lake-card[data-lake]')) {
      const lake = card.getAttribute('data-lake');
      if (!LAKE_NAMES[lake]) continue;
      const go = () => { if (card.open && !card.querySelector('.b4u-catches')) this.lakeStrip(card, lake); };
      card.addEventListener('toggle', go);
      go();
    }
    const profile = d.getElementById('profile-card');
    if (profile && this.o.signedIn) this.passCard(profile);
  }

  // ---------- lake card strip ----------
  lakeStrip(card, lake) {
    const d = this.d;
    const hid = nid('b4u-catches-h');
    const grid = el(d, 'ul', { class: 'b4u-grid' });
    const note = el(d, 'p', { class: 'b4u-quiet', role: 'status' });
    const more = el(d, 'button', { type: 'button', class: 'b4u-btn link', hidden: true, text: 'Show more catches' });
    const row = el(d, 'div', { class: 'b4u-row' });
    if (this.o.signedIn) {
      const add = el(d, 'button', { type: 'button', class: 'b4u-btn primary', 'aria-haspopup': 'dialog', text: 'Add your catch' });
      // A photo that just went public here shows up at once, not on the next visit.
      add.addEventListener('click', () => this.addDialog(lake, add, (p) => {
        if (p.state === 'approved' && p.visibility === 'public' && p.lake === lake) sec.loaded = load(true);
      }));
      row.append(add);
    } else {
      row.append(el(d, 'p', { class: 'b4u-quiet', text: 'Web pass members can share their catches here.' }));
    }
    const sec = el(d, 'section', { class: 'b4u-catches', 'aria-labelledby': hid },
      el(d, 'h3', { id: hid, text: `Catches at ${lakeName(lake)}` }), grid, note, more, row);
    card.append(sec);
    let cursor = null;
    const load = async (reset) => {
      more.hidden = true;
      const r = await this.A.gallery(lake, reset ? null : cursor);
      if (reset && r.ok) grid.replaceChildren();
      if (!r.ok) { note.textContent = grid.children.length ? '' : "Catches couldn't load right now."; return; }
      for (const p of r.body.photos || []) grid.append(this.thumb(p));
      cursor = r.body.next_cursor || null;
      more.hidden = !cursor;
      note.textContent = grid.children.length ? '' : 'No shared catches yet. Be the first.';
    };
    more.addEventListener('click', () => load(false));
    sec.loaded = load(false);
    return sec;
  }

  thumb(p) {
    const d = this.d;
    const cap = caption(p, { withLake: false });
    const b = el(d, 'button', { type: 'button', class: 'b4u-thumb', 'aria-haspopup': 'dialog' },
      el(d, 'img', { src: publicImageUrl(p, this.o.cfg), alt: altText(p), loading: 'lazy', decoding: 'async', width: '160', height: '160' }),
      el(d, 'span', { text: [p.by, cap].filter(Boolean).join(' · ') }));
    b.addEventListener('click', () => this.viewer(p, b));
    return el(d, 'li', {}, b);
  }

  viewer(p, opener) {
    const d = this.d;
    const hid = nid('b4u-view-h');
    const status = el(d, 'p', { class: 'b4u-status', role: 'status', 'aria-live': 'polite' });
    const dlg = el(d, 'dialog', { class: 'b4u-dlg b4u-view', 'aria-labelledby': hid },
      el(d, 'h2', { id: hid, text: p.by ? `${p.by}'s catch` : 'Catch' }),
      el(d, 'img', { src: publicImageUrl(p, this.o.cfg), alt: altText(p) }),
      el(d, 'p', { class: 'b4u-quiet', text: caption(p) }), status);
    const row = el(d, 'div', { class: 'b4u-row' });
    if (this.o.signedIn) {
      const rep = el(d, 'button', { type: 'button', class: 'b4u-btn', text: 'Report' });
      rep.addEventListener('click', () => { closeDialog(dlg); this.reportDialog(p, opener); });
      row.append(rep);
    }
    row.append(el(d, 'button', { type: 'button', class: 'b4u-btn primary', text: 'Close', onclick: () => closeDialog(dlg) }));
    dlg.append(row);
    d.body.append(dlg);
    openDialog(dlg, opener);
    return dlg;
  }

  reportDialog(p, opener) {
    const d = this.d;
    const hid = nid('b4u-rep-h');
    const status = el(d, 'p', { class: 'b4u-status', role: 'status', 'aria-live': 'polite' });
    const name = nid('b4u-reason');
    const fs = el(d, 'fieldset', {}, el(d, 'legend', { text: "What's wrong with this photo?" }),
      ...REPORT_REASONS.map(([v, label], i) => el(d, 'label', { class: 'b4u-opt' },
        el(d, 'input', { type: 'radio', name, value: v, required: i === 0 }), label)));
    const noteId = nid('b4u-rep-note');
    const note = el(d, 'textarea', { id: noteId, maxlength: '500', rows: '3' });
    const send = el(d, 'button', { type: 'submit', class: 'b4u-btn primary', text: 'Send report' });
    const form = el(d, 'form', { method: 'dialog' }, fs, el(d, 'label', { for: noteId, text: 'Anything else? (optional)' }), note, status,
      el(d, 'div', { class: 'b4u-row' }, send, el(d, 'button', { type: 'button', class: 'b4u-btn', text: 'Cancel', onclick: () => closeDialog(dlg) })));
    const dlg = el(d, 'dialog', { class: 'b4u-dlg', 'aria-labelledby': hid },
      el(d, 'h2', { id: hid, text: 'Report this photo' }),
      el(d, 'p', { class: 'b4u-quiet', text: 'Reports are private. Enough reports hide a photo until a person checks it.' }), form);
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const picked = form.querySelector(`input[name="${name}"]:checked`);
      if (!picked) { status.className = 'b4u-status bad'; status.textContent = 'Pick a reason.'; return; }
      send.disabled = true;
      const r = await this.A.report(p.id, picked.value, note.value.trim());
      send.disabled = false;
      if (!r.ok) { status.className = 'b4u-status bad'; status.textContent = errorText(r); return; }
      status.className = 'b4u-status';
      status.textContent = 'Thanks. We got your report.';
      send.hidden = true;
    });
    d.body.append(dlg);
    openDialog(dlg, opener);
    return dlg;
  }

  // ---------- add your catch ----------
  async addDialog(lake, opener, onDone) {
    if (this.adding) return null; // a second tap while the first one is still loading
    const d = this.d;
    this.adding = true;
    let me;
    try { me = await this.A.me(); } finally { this.adding = false; }
    const hid = nid('b4u-add-h');
    const status = el(d, 'p', { class: 'b4u-status', role: 'status', 'aria-live': 'polite' });
    const dlg = el(d, 'dialog', { class: 'b4u-dlg', 'aria-labelledby': hid }, el(d, 'h2', { id: hid, text: 'Add your catch' }));
    const close = el(d, 'button', { type: 'button', class: 'b4u-btn', text: 'Cancel', onclick: () => closeDialog(dlg) });
    d.body.append(dlg);
    const blocked = me.ok ? me.body.blocked_reason : (me.body && me.body.error) || 'offline';
    if (!me.ok || (blocked && blocked !== 'age_required' && blocked !== 'handle_required') || me.body.paused) {
      const why = me.ok && me.body.paused ? errorText({ body: { error: 'media_paused' } }) : errorText(me.ok ? { body: { error: blocked } } : me);
      dlg.append(el(d, 'p', { text: why }));
      if (blocked === 'screen_name_required' || blocked === 'pass_required') dlg.append(el(d, 'p', {}, el(d, 'a', { href: '/paid/pass.html#profile-card', text: 'Go to the pass page' })));
      close.textContent = 'Close';
      dlg.append(el(d, 'div', { class: 'b4u-row' }, close));
      openDialog(dlg, opener);
      return dlg;
    }
    const f = {};
    const field = (label, input, help) => {
      const id = nid('b4u-f');
      input.id = id;
      if (help) { const hId = id + '-help'; input.setAttribute('aria-describedby', hId); return [el(d, 'label', { for: id, text: label }), input, el(d, 'p', { id: hId, class: 'b4u-quiet', text: help })]; }
      return [el(d, 'label', { for: id, text: label }), input];
    };
    f.file = el(d, 'input', { type: 'file', accept: ACCEPT, required: true });
    f.lake = el(d, 'select', { required: true }, ...Object.entries(LAKE_NAMES).map(([k, n]) => el(d, 'option', { value: k, selected: k === lake, text: n })));
    f.species = el(d, 'input', { type: 'text', maxlength: '40', autocomplete: 'off', placeholder: 'Largemouth bass' });
    f.length = el(d, 'input', { type: 'number', min: '0.25', max: '120', step: '0.25', inputmode: 'decimal' });
    f.date = el(d, 'input', { type: 'date', max: phxToday(this.o.now()) });
    const vname = nid('b4u-vis');
    const vis = el(d, 'fieldset', {}, el(d, 'legend', { text: 'Who can see this?' }),
      ...visibilityChoices(this.o.cfg).map((v) => el(d, 'label', { class: 'b4u-opt' },
        el(d, 'input', { type: 'radio', name: vname, value: v.value, checked: v.value === 'private' }),
        el(d, 'span', {}, v.label, el(d, 'small', { text: v.help })))));
    f.keep = el(d, 'input', { type: 'checkbox' });
    const keepHelp = nid('b4u-keep-help');
    f.keep.setAttribute('aria-describedby', keepHelp);
    const keep = el(d, 'label', { class: 'b4u-opt' }, f.keep, el(d, 'span', {}, KEEP_LOCATION_LABEL, el(d, 'small', { id: keepHelp, text: KEEP_LOCATION_HELP })));
    let age = null;
    if (blocked === 'age_required' || blocked === 'handle_required') {
      age = el(d, 'input', { type: 'checkbox', required: true });
      age = { box: age, row: el(d, 'label', { class: 'b4u-opt' }, age, el(d, 'span', { text: "I'm 13 or older" })) };
    }
    const share = el(d, 'button', { type: 'submit', class: 'b4u-btn primary', text: 'Save photo' });
    const form = el(d, 'form', { method: 'dialog', novalidate: true },
      ...field('Photo (JPEG, PNG, WebP or HEIC, up to 10 MB)', f.file),
      ...field('Lake', f.lake),
      el(d, 'div', { class: 'b4u-two' }, el(d, 'div', {}, ...field('Species (optional)', f.species)), el(d, 'div', {}, ...field('Length in inches (optional)', f.length))),
      ...field('Date caught (optional)', f.date),
      vis, keep, age && age.row,
      el(d, 'p', { class: 'b4u-quiet', text: MODERATION_NOTE + " The photo's hidden details (camera, time, location) are removed unless you keep the location." }),
      status, el(d, 'div', { class: 'b4u-row' }, share, close));
    dlg.append(form);
    let made = null; // {key, id}: the record waiting for its file
    const say = (t, bad) => { status.className = bad ? 'b4u-status bad' : 'b4u-status'; status.textContent = t; };
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const file = f.file.files && f.file.files[0];
      const problem = pickProblem(file);
      if (problem) { say(problem, true); f.file.focus(); return; }
      if (age && !age.box.checked) { say('Confirm you are 13 or older first.', true); age.box.focus(); return; }
      const picked = form.querySelector(`input[name="${vname}"]:checked`);
      const v = buildCreate({ lake: f.lake.value, species: f.species.value, length: f.length.value, caught_on: f.date.value,
        visibility: picked ? picked.value : 'private', keep_location: f.keep.checked }, this.o.now());
      if (v.error) { say(v.error, true); return; }
      share.disabled = true;
      try {
        if (age) {
          const s = await this.A.setup();
          if (!s.ok) { say(errorText(s), true); return; }
        }
        say('Uploading...');
        // Every record counts toward the day's limit, so a second try (bad file, lost connection) with the
        // same details uploads to the record that is already there.
        const key = JSON.stringify(v.body);
        if (!made || made.key !== key) {
          const c = await this.A.create(v.body);
          if (!c.ok) { say(errorText(c), true); return; }
          made = { key, id: c.body.photo.id };
        }
        const blob = await prepareFile(file, this.o.g);
        const u = await this.A.upload(made.id, blob);
        if (!u.ok) {
          const code = u.body && u.body.error;
          if (code === 'not_found' || code === 'already_uploaded') made = null; // gone or used: start over next time
          say(errorText(u), true);
          return;
        }
        const photo = u.body.photo;
        say(afterUploadText(photo), photo.state === 'rejected');
        share.hidden = true;
        close.textContent = 'Done';
        close.focus();
        if (onDone) onDone(photo);
      } finally { share.disabled = false; }
    });
    openDialog(dlg, opener);
    return dlg;
  }

  // ---------- pass page: your catches ----------
  passCard(after) {
    const d = this.d;
    const list = el(d, 'ul', { class: 'b4u-mine', 'aria-label': 'Your catch photos' });
    const note = el(d, 'p', { class: 'b4u-quiet', role: 'status', 'aria-live': 'polite' });
    const more = el(d, 'button', { type: 'button', class: 'b4u-btn link', hidden: true, text: 'Show older photos' });
    const add = el(d, 'button', { type: 'button', class: 'b4u-btn primary', 'aria-haspopup': 'dialog', text: 'Add your catch' });
    const card = el(d, 'div', { class: 'card', id: 'b4u-catches-card' },
      el(d, 'h2', { text: 'Your catches' }),
      el(d, 'p', { class: 'b4u-quiet', text: 'Photos are private unless you choose otherwise. ' + MODERATION_NOTE }),
      el(d, 'div', { class: 'b4u-row' }, add), list, note, more);
    after.after(card);
    let cursor = null;
    const load = async (reset, said = '') => {
      if (reset) { cursor = null; for (const u of this.urls.splice(0)) this.revoke(u); list.replaceChildren(); }
      more.hidden = true;
      const r = await this.A.mine(cursor);
      if (!r.ok) {
        if (r.status === 404) { card.remove(); return; } // photos switched off on the Worker
        note.textContent = errorText(r); return;
      }
      for (const p of r.body.photos || []) list.append(this.mineRow(p, (t) => { add.focus(); return load(true, t); }, note));
      cursor = r.body.next_cursor || null;
      more.hidden = !cursor;
      note.textContent = [said, list.children.length ? '' : 'No photos yet.'].filter(Boolean).join(' ');
    };
    add.addEventListener('click', () => this.addDialog('pleasant', add, () => load(true)));
    more.addEventListener('click', () => load(false));
    card.loaded = load(true);
    return card;
  }

  revoke(u) { try { this.o.g.URL.revokeObjectURL(u); } catch (e) { /* ignore */ } }

  mineRow(p, reload, note) {
    const d = this.d;
    const chip = stateChip(p);
    let pic;
    if (p.image_url) {
      pic = el(d, 'img', { class: 'ph', alt: altText(p), width: '72', height: '72' });
      this.A.image(p.image_url).then((blob) => {
        if (!blob || !this.o.g.URL || !this.o.g.URL.createObjectURL) return;
        const u = this.o.g.URL.createObjectURL(blob);
        this.urls.push(u);
        pic.src = u;
      });
    } else pic = el(d, 'div', { class: 'ph gone', text: p.state === 'rejected' ? 'Removed' : 'No preview' });
    const chipEl = el(d, 'span', { class: `b4u-chip ${chip.tone}`, text: chip.text });
    const statusEl = el(d, 'p', { class: 'b4u-quiet', text: p.status_text || '' });
    const body = el(d, 'div', {}, el(d, 'p', {}, el(d, 'b', { text: caption(p) || lakeName(p.lake) }), ' ', chipEl), statusEl);
    const row = el(d, 'div', { class: 'b4u-row' });
    if (p.state !== 'rejected') {
      const sid = nid('b4u-vis-sel');
      const choices = visibilityChoices(this.o.cfg);
      if (!choices.some((c) => c.value === p.visibility)) choices.push({ value: p.visibility, label: visibilityLabel(p.visibility) });
      const sel = el(d, 'select', { id: sid }, ...choices.map((c) => el(d, 'option', { value: c.value, selected: c.value === p.visibility, text: c.label })));
      sel.addEventListener('change', async () => {
        const r = await this.A.update(p.id, { visibility: sel.value });
        if (!r.ok) { note.textContent = errorText(r); sel.value = p.visibility; return; }
        p.visibility = sel.value;
        const now = (r.body && r.body.photo) || {}; // "Only you" turns into "Shared" (and back) right away
        if (now.status_text) statusEl.textContent = now.status_text;
        const c2 = stateChip({ ...p, ...now });
        chipEl.className = `b4u-chip ${c2.tone}`;
        chipEl.textContent = c2.text;
        note.textContent = `Now visible to: ${visibilityLabel(sel.value)}.`;
      });
      row.append(el(d, 'label', { for: sid, class: 'b4u-quiet', text: 'Who can see it' }), sel);
    }
    if (p.can_appeal) {
      row.append(el(d, 'button', { type: 'button', class: 'b4u-btn', text: 'Ask for a second look', onclick: async (ev) => {
        const r = await this.A.appeal(p.id);
        note.textContent = r.ok ? 'Thanks. A person will take another look.' : errorText(r);
        if (r.ok) ev.target.remove();
      } }));
    }
    row.append(el(d, 'button', { type: 'button', class: 'b4u-btn', text: 'Delete', 'aria-label': `Delete photo: ${caption(p) || lakeName(p.lake)}`, onclick: async () => {
      if (typeof this.o.g.confirm === 'function' && !this.o.g.confirm('Delete this photo? It is removed for good.')) return;
      const r = await this.A.remove(p.id);
      if (!r.ok) { note.textContent = errorText(r); return; }
      reload('Photo deleted.');
    } }));
    body.append(row);
    return el(d, 'li', {}, pic, body);
  }
}
