// Gear and boat marketplace: the page UI of paid/market.html (docs/SOCIAL-MARKET.md section 8).
// OFF unless PAID_CONFIG.SOCIAL_MARKET is true: then this file only shows the static "not open" note and makes
// no request. Logic without the DOM lives in paid/js/market-core.js (tested on its own).
//
// Views (location hash): #browse?filters (default), #l=<id> listing, #new, #edit=<id>, #mine.
// Every member-written string is inserted with textContent; links in listings are never made clickable.
// "Message seller" opens the 1:1 chat on the listing thread (POST /chat/threads {handle, listing_id}) and
// hands the thread to paid/js/chat.js with a b4u-chat:open-thread event. It shows only while chat is on
// (CHAT RELEASE GATE); before that a listing says "Messaging opens soon". No email or phone is ever shown.
import { PAID_CONFIG } from './paid-config.js';
import * as C from './market-core.js';

/** Mount on paid/market.html. Returns the controller, or null while the marketplace is off. */
export async function mountMarket(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  const root = doc.getElementById('mk-app');
  if (!root) return null;
  if (!C.marketOn(cfg)) { show(doc, 'mk-off'); return null; }
  if (!(opts.signedIn !== undefined ? opts.signedIn : C.marketSignedIn())) { show(doc, 'mk-signin'); return null; }
  const A = opts.api || C.marketApi();
  const me = await A.me();
  if (!me.ok) {
    const n = doc.getElementById('mk-denied');
    if (n) { n.querySelector('p').textContent = C.errorText(me); n.hidden = false; }
    return null;
  }
  const meta = await A.meta();
  const ui = new MarketUI(doc, A, me.body, meta.ok ? meta.body : null, { cfg, now: opts.now || (() => Date.now()), win: doc.defaultView });
  ui.mount();
  return ui;
}
function show(doc, id) { const n = doc.getElementById(id); if (n) n.hidden = false; }

/** el(doc, 'button', {class:'x', type:'button'}, 'text', child...). Text is always textContent. */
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
const opt = (doc, value, text, sel) => el(doc, 'option', { value, selected: sel ? true : null, text });
const CAT_ICON = { rods_reels: '🎣', tackle: '🪝', electronics: '📡', boats_motors_trailers: '🚤', kayaks_paddle: '🛶', apparel: '🧢', other: '📦' };

export class MarketUI {
  constructor(doc, api, me, meta, o) {
    this.doc = doc; this.api = api; this.me = me; this.meta = meta; this.o = o;
    this.root = doc.getElementById('mk-app');
    this.status = doc.getElementById('mk-status');
    this.view = doc.getElementById('mk-view');
    this.lakes = meta && Array.isArray(meta.lakes) ? meta.lakes.map((l) => l.id) : Object.keys(C.LAKE_NAMES);
  }
  mount() {
    this.root.hidden = false;
    this.onHash = () => this.render();
    this.o.win.addEventListener('hashchange', this.onHash);
    return this.render();
  }
  say(t) { if (this.status) { this.status.textContent = ''; this.status.textContent = t; } }
  /** Like say(), for something just done: it stays up through the view change that follows. */
  done(t) { this.carry = t; this.say(t); }
  go(hash) {
    if (this.o.win.location.hash === hash) return this.render();
    this.o.win.location.hash = hash; // hashchange renders
    return Promise.resolve();
  }
  /** Replace the view; focus its heading so keyboard and screen-reader users land on the new content. */
  frame(title, ...kids) {
    const d = this.doc;
    const h = el(d, 'h2', { id: 'mk-h', tabindex: '-1', text: title });
    this.view.textContent = '';
    this.view.append(h, ...kids);
    try { h.focus(); } catch (e) {}
    return h;
  }
  async render() {
    // Every view loads its data first. `seq` tells a slow answer that the member has moved on meanwhile, so it
    // never replaces the view they are on now.
    this.seq = (this.seq || 0) + 1;
    this.before = this.carry || '';
    this.carry = '';
    this.say(this.before);
    const r = C.route(this.o.win.location.hash);
    this.navCurrent(r.view);
    if (r.view === 'detail') return this.showDetail(r.id);
    if (r.view === 'new') return this.showForm(null);
    if (r.view === 'edit') return this.showForm(r.id);
    if (r.view === 'mine') return this.showMine();
    return this.showBrowse(r.filters);
  }
  navCurrent(view) {
    for (const a of this.doc.querySelectorAll('#mk-nav a')) {
      if (a.getAttribute('data-view') === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
  }

  // ---------- browse ----------
  async showBrowse(f = {}) {
    const d = this.doc;
    const sel = (id, labelText, pairs, value, any) => {
      const s = el(d, 'select', { id, name: id.replace('mk-f-', '') }, opt(d, '', any, !value), ...pairs.map(([k, v]) => opt(d, k, v, value === k)));
      return el(d, 'div', { class: 'mk-field' }, el(d, 'label', { for: id, text: labelText }), s);
    };
    const q = el(d, 'input', { id: 'mk-f-q', name: 'q', type: 'search', maxlength: '100', value: f.q || '', placeholder: 'Reel, kayak, fish finder…', autocomplete: 'off' });
    const min = el(d, 'input', { id: 'mk-f-min', name: 'min', type: 'number', min: '0', step: '1', inputmode: 'numeric', value: f.min || '' });
    const max = el(d, 'input', { id: 'mk-f-max', name: 'max', type: 'number', min: '0', step: '1', inputmode: 'numeric', value: f.max || '' });
    const free = el(d, 'input', { id: 'mk-f-free', name: 'free', type: 'checkbox', checked: f.free ? true : null });
    const lakePairs = this.lakes.map((k) => [k, C.lakeName(k) || k]).sort((a, b) => a[1].localeCompare(b[1]));
    const form = el(d, 'form', { class: 'mk-filters', role: 'search', 'aria-label': 'Search listings', onsubmit: (e) => { e.preventDefault(); this.applyFilters(form); } },
      el(d, 'div', { class: 'mk-field mk-q' }, el(d, 'label', { for: 'mk-f-q', text: 'Search' }), q),
      sel('mk-f-category', 'Category', C.CATEGORIES, f.category, 'All categories'),
      sel('mk-f-region', 'Region', C.REGIONS, f.region, 'All of Arizona'),
      sel('mk-f-lake', 'Near a lake', lakePairs, f.lake, 'Any lake'),
      el(d, 'div', { class: 'mk-field mk-pricef' }, el(d, 'span', { class: 'mk-legend', id: 'mk-price-l', text: 'Price ($)' }),
        el(d, 'span', { class: 'mk-range' }, el(d, 'label', { class: 'sr', for: 'mk-f-min', text: 'Lowest price' }), min, ' to ',
          el(d, 'label', { class: 'sr', for: 'mk-f-max', text: 'Highest price' }), max)),
      el(d, 'label', { class: 'switch mk-free', for: 'mk-f-free' }, free, ' Free only'),
      sel('mk-f-sort', 'Sort', [['price_asc', 'Price: low to high'], ['price_desc', 'Price: high to low']], f.sort, 'Newest first'),
      el(d, 'div', { class: 'mk-actions' }, el(d, 'button', { class: 'primary', type: 'submit', text: 'Search' }),
        Object.keys(f).length ? el(d, 'button', { type: 'button', onclick: () => this.go('#browse'), text: 'Clear' }) : null));
    const grid = el(d, 'ul', { class: 'mk-grid', id: 'mk-results', 'aria-label': 'Listings' });
    const more = el(d, 'button', { type: 'button', class: 'mk-more', hidden: true, text: 'Show more' });
    this.frame('Gear for sale', form, grid, more);
    const at = this.seq, before = this.before;
    const load = async (cursor) => {
      more.disabled = true;
      const r = await this.api.search({ ...f, cursor });
      if (at !== this.seq) return;
      more.disabled = false;
      if (!r.ok) { this.say(C.errorText(r)); if (!cursor) grid.append(el(d, 'li', { class: 'mk-empty', text: C.errorText(r) })); return; }
      const ls = r.body.listings || [];
      if (!cursor && !ls.length) {
        grid.append(el(d, 'li', { class: 'mk-empty' }, el(d, 'b', { text: 'Nothing here yet' }),
          el(d, 'span', { class: 'muted', text: Object.keys(f).length ? ' Try fewer filters, or check back soon.' : ' Be the first: list something you no longer use.' })));
      }
      for (const l of ls) grid.append(this.card(l));
      more.hidden = !r.body.next_cursor;
      more.onclick = () => load(r.body.next_cursor);
      this.say(cursor ? `${ls.length} more listing${ls.length === 1 ? '' : 's'}` : `${before ? before + ' ' : ''}${ls.length}${r.body.next_cursor ? '+' : ''} listing${ls.length === 1 ? '' : 's'}`);
    };
    await load(null);
  }
  applyFilters(form) {
    const v = (n) => (form.querySelector(`[name="${n}"]`) || {}).value || '';
    const f = { q: v('q'), category: v('category'), region: v('region'), lake: v('lake'), min: v('min'), max: v('max'), sort: v('sort') };
    if (form.querySelector('[name="free"]').checked) f.free = true;
    const qs = C.searchQuery(f);
    return this.go('#browse' + qs);
  }
  card(l) {
    const d = this.doc;
    const src = C.photoSrc(l.photo);
    const pic = src
      ? el(d, 'img', { src, alt: '', loading: 'lazy', width: '320', height: '240' })
      : el(d, 'span', { class: 'mk-icon', 'aria-hidden': 'true', text: CAT_ICON[l.category] || CAT_ICON.other });
    return el(d, 'li', { class: 'mk-card' + (l.status && l.status !== 'active' ? ' mk-ended' : '') },
      el(d, 'a', { href: '#l=' + l.id, 'aria-label': C.cardLabel(l) },
        el(d, 'span', { class: 'mk-pic' }, pic),
        el(d, 'span', { class: 'mk-price', text: C.priceText(l.price) }),
        el(d, 'span', { class: 'mk-title', text: l.title }),
        el(d, 'span', { class: 'mk-where muted', text: C.whereText(l) }),
        l.status && l.status !== 'active' ? el(d, 'span', { class: 'mk-badge', 'data-status': l.status, text: C.STATUS_WORDS[l.status] || l.status }) : null));
  }

  // ---------- detail ----------
  async showDetail(id) {
    const d = this.doc, at = this.seq;
    const r = await this.api.listing(id);
    if (at !== this.seq) return;
    if (!r.ok) {
      this.frame('Listing not available', el(d, 'p', { text: C.errorText(r) }), el(d, 'p', {}, el(d, 'a', { href: '#browse', text: 'Back to all listings' })));
      return;
    }
    const l = r.body.listing;
    const now = this.o.now();
    const facts = el(d, 'dl', { class: 'mk-facts' },
      el(d, 'dt', { text: 'Price' }), el(d, 'dd', { class: 'mk-price', text: C.priceText(l.price) }),
      el(d, 'dt', { text: 'Condition' }), el(d, 'dd', { text: C.conditionLabel(l.condition) }),
      el(d, 'dt', { text: 'Category' }), el(d, 'dd', { text: C.categoryLabel(l.category) }),
      el(d, 'dt', { text: 'Pickup' }), el(d, 'dd', { text: C.whereText(l) }),
      el(d, 'dt', { text: 'Listed' }), el(d, 'dd', { text: C.agoText(l.listed_at, now) }));
    const pics = (Array.isArray(l.photos) ? l.photos : []).map((p) => C.photoSrc(p && p.full) || C.photoSrc(p && p.thumb)).filter(Boolean);
    const photos = pics.length
      ? el(d, 'div', { class: 'mk-photos' }, ...pics.map((src, i) => el(d, 'img', { src, alt: `Photo ${i + 1} of ${pics.length}`, loading: 'lazy' })))
      : null;
    const desc = el(d, 'p', { class: 'mk-desc', text: l.description || 'No description.' });
    const badge = l.status !== 'active' ? el(d, 'p', { class: 'mk-badge', 'data-status': l.status, text: C.STATUS_WORDS[l.status] || l.status }) : null;
    const seller = el(d, 'p', { class: 'mk-seller' }, 'Seller: ', el(d, 'b', { class: 'b4u-name', text: l.seller.display_name }),
      l.seller.handle ? el(d, 'span', { class: 'muted', text: ' ' + l.seller.handle }) : null,
      l.seller.active_listings > 1 ? el(d, 'span', { class: 'muted', text: ` · ${l.seller.active_listings} listings up` }) : null);
    const kids = [badge, photos, facts, desc, seller];
    if (l.mine) kids.push(this.ownerTools(l, now));
    else kids.push(this.buyerTools(l));
    kids.push(this.safetyBox(), el(d, 'p', { class: 'mk-party muted', text: C.NOT_A_PARTY }),
      el(d, 'p', {}, el(d, 'a', { href: '#browse', text: 'Back to all listings' })));
    this.frame(l.title, ...kids.filter(Boolean));
  }
  buyerTools(l) {
    const d = this.doc;
    const box = el(d, 'div', { class: 'mk-buyer' });
    const note = el(d, 'p', { class: 'mk-note', role: 'status' });
    if (l.status === 'active' && C.messagingOn(this.o.cfg, this.me) && l.can_message) {
      box.append(el(d, 'button', { type: 'button', class: 'primary', id: 'mk-message', onclick: (e) => this.messageSeller(l, e.currentTarget, note) }, 'Message seller'));
    } else if (l.status === 'active') {
      box.append(el(d, 'p', { class: 'mk-soon', text: C.messagingOn(this.o.cfg, this.me) ? 'This seller is not taking messages right now.' : 'Messaging opens soon. You will be able to message the seller here; b4u.fish never shows email addresses or phone numbers.' }));
    }
    const rep = el(d, 'button', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'mk-report', text: 'Report listing' });
    const blk = el(d, 'button', { type: 'button', text: 'Block seller' });
    const panel = this.reportForm(l, rep);
    rep.addEventListener('click', () => { panel.hidden = !panel.hidden; rep.setAttribute('aria-expanded', String(!panel.hidden)); if (!panel.hidden) panel.querySelector('input').focus(); });
    blk.addEventListener('click', () => this.confirmRow(box, `Block ${l.seller.display_name}? You won't see each other's listings or messages. You can unblock them from Messages.`, 'Block', async () => {
      const r = await this.api.block(l.id);
      if (!r.ok) return this.say(C.errorText(r));
      this.done('Seller blocked.');
      return this.go('#browse');
    }));
    box.append(note, el(d, 'div', { class: 'mk-row' }, rep, blk), panel);
    return box;
  }
  async messageSeller(l, btn, note) {
    btn.disabled = true;
    const r = await this.api.messageSeller(l.seller.handle, l.id);
    btn.disabled = false;
    if (!r.ok) {
      note.textContent = C.errorText(r);
      // First time in chat (13+ or handle not set up yet): open Messages so the member can finish setup.
      if (r.body && (r.body.error === 'age_required' || r.body.error === 'handle_required')) this.doc.dispatchEvent(new this.o.win.CustomEvent('b4u-chat:open-thread', { detail: {} }));
      return;
    }
    note.textContent = '';
    this.doc.dispatchEvent(new this.o.win.CustomEvent('b4u-chat:open-thread', { detail: { thread: r.body.thread, label: l.title } }));
  }
  reportForm(l, toggle) {
    const d = this.doc;
    const err = el(d, 'p', { class: 'mk-err', role: 'alert' });
    const radios = C.REPORT_REASONS.map(([k, v], i) => el(d, 'label', { class: 'mk-radio' },
      el(d, 'input', { type: 'radio', name: 'mk-reason', value: k, checked: i === 0 ? true : null }), ' ' + v));
    const noteIn = el(d, 'textarea', { id: 'mk-report-note', maxlength: '500', rows: '3' });
    const also = el(d, 'input', { type: 'checkbox', id: 'mk-report-block' });
    const send = el(d, 'button', { type: 'submit', class: 'primary', text: 'Send report' });
    const form = el(d, 'form', { id: 'mk-report', class: 'mk-report', hidden: true, onsubmit: async (e) => {
      e.preventDefault();
      const reason = (form.querySelector('input[name="mk-reason"]:checked') || {}).value;
      send.disabled = true;
      const r = await this.api.report(l.id, { reason, note: noteIn.value.trim() || undefined, block: also.checked || undefined });
      send.disabled = false;
      if (!r.ok) { err.textContent = C.errorText(r); return; }
      form.hidden = true; toggle.setAttribute('aria-expanded', 'false');
      if (also.checked) { this.done('Thanks. We will look at it, and the seller is blocked.'); await this.go('#browse'); return; }
      this.say('Thanks. We will look at it.');
      toggle.focus();
    } },
    el(d, 'fieldset', {}, el(d, 'legend', { text: 'What is wrong with this listing?' }), ...radios),
    el(d, 'label', { for: 'mk-report-note', text: 'Anything else we should know? (optional)' }), noteIn,
    el(d, 'label', { class: 'switch', for: 'mk-report-block' }, also, ' Also block this seller'),
    err, send);
    return form;
  }
  ownerTools(l, now) {
    const d = this.doc;
    const box = el(d, 'div', { class: 'mk-owner' });
    const info = [];
    if (l.status === 'active' || l.status === 'pending') info.push(C.expiresText(l.expires_at, now));
    if (l.mod_reason) info.push(l.mod_reason);
    if (info.length) box.append(el(d, 'p', { class: 'muted', text: info.join('. ') + '.' }));
    box.append(this.actions(l, box));
    return box;
  }
  /** Seller buttons: edit, renew, mark sold, remove, delete (each only when it can work). */
  actions(l, host) {
    const d = this.doc;
    const row = el(d, 'div', { class: 'mk-row' });
    const at = this.seq;
    const act = (what, done) => async () => {
      const btns = [...row.querySelectorAll('button')]; // a double tap must not send it twice
      for (const b of btns) b.disabled = true;
      const r = await this.api.act(l.id, what);
      for (const b of btns) b.disabled = false;
      if (at !== this.seq) return this.say(r.ok ? done : C.errorText(r)); // moved on meanwhile: leave that view alone
      if (!r.ok) return this.say(C.errorText(r));
      this.done(done);
      return what === 'delete' ? this.go('#mine') : this.render();
    };
    const editable = ['active', 'pending', 'expired'].includes(l.status);
    if (editable) row.append(el(d, 'a', { class: 'btn', href: '#edit=' + l.id, text: 'Edit' }));
    if (l.can_renew) row.append(el(d, 'button', { type: 'button', onclick: act('renew', 'Renewed for 30 more days.'), text: 'Renew' }));
    if (l.status === 'active') row.append(el(d, 'button', { type: 'button', onclick: () => this.confirmRow(host, 'Mark it sold? It leaves the marketplace and can\'t be put back up.', 'Mark sold', act('sold', 'Marked sold. Nice!')), text: 'Mark sold' })); // in review: remove only
    if (editable || l.status === 'sold') row.append(el(d, 'button', { type: 'button', onclick: () => this.confirmRow(host, 'Remove this listing? Members won\'t see it any more, and it can\'t be put back up.', 'Remove', act('remove', 'Removed from the marketplace.')), text: 'Remove' }));
    row.append(el(d, 'button', { type: 'button', class: 'danger', onclick: () => this.confirmRow(host, 'Delete this listing for good? This can\'t be undone.', 'Delete', act('delete', 'Listing deleted.')), text: 'Delete' }));
    return row;
  }
  /** Inline "Are you sure?" row (no browser dialogs). */
  confirmRow(host, question, yes, onYes) {
    const d = this.doc;
    const old = host.querySelector('.mk-confirm');
    if (old) old.remove();
    const row = el(d, 'div', { class: 'mk-confirm', role: 'group', 'aria-label': question },
      el(d, 'p', { text: question }),
      el(d, 'button', { type: 'button', class: 'danger', onclick: async () => { row.remove(); await onYes(); }, text: yes }),
      el(d, 'button', { type: 'button', onclick: () => row.remove(), text: 'Cancel' }));
    host.append(row);
    row.querySelector('button').focus();
  }
  safetyBox() {
    const d = this.doc;
    return el(d, 'details', { class: 'mk-safety', open: true }, el(d, 'summary', { text: 'Meeting up safely' }),
      el(d, 'ul', {}, ...C.SAFETY_TIPS.map((t) => el(d, 'li', { text: t }))));
  }

  // ---------- my listings ----------
  async showMine() {
    const d = this.doc, at = this.seq;
    const r = await this.api.mine();
    if (at !== this.seq) return;
    if (!r.ok) { this.frame('My listings', el(d, 'p', { text: C.errorText(r) })); return; }
    const ls = r.body.listings || [];
    const now = this.o.now();
    const list = el(d, 'ul', { class: 'mk-mine' });
    for (const l of ls) {
      const li = el(d, 'li', { class: 'mk-mrow' });
      li.append(el(d, 'div', { class: 'mk-mhead' },
        el(d, 'a', { href: '#l=' + l.id }, el(d, 'b', { text: l.title })),
        el(d, 'span', { class: 'mk-badge', 'data-status': l.status, text: C.STATUS_WORDS[l.status] || l.status })),
      el(d, 'p', { class: 'muted', text: [C.priceText(l.price), (l.status === 'active' || l.status === 'pending') ? C.expiresText(l.expires_at, now) : '', l.mod_reason || ''].filter(Boolean).join(' · ') }),
      this.actions(l, li));
      list.append(li);
    }
    const head = el(d, 'p', { class: 'muted', text: `${r.body.active || 0} of ${r.body.max_active || this.me.max_active || 10} listings up. Listings stay up 30 days and can be renewed once.` });
    this.frame('My listings', head, ls.length ? list : el(d, 'p', {}, 'Nothing listed yet. ', el(d, 'a', { href: '#new', text: 'Sell something' })));
  }

  // ---------- create / edit ----------
  async showForm(id) {
    const d = this.doc, at = this.seq;
    if (this.me.paused) { this.frame('Sell something', el(d, 'p', { text: C.errorText({ body: { error: 'market_paused' } }) })); return; }
    if (!this.me.terms_accepted) return this.showRules(id);
    if (!this.me.can_sell) {
      const why = this.me.sell_block;
      this.frame('Sell something', el(d, 'p', { text: C.errorText({ body: { error: why } }) }),
        why === 'screen_name_required' ? el(d, 'p', {}, el(d, 'a', { href: './pass.html', text: 'Set your screen name' })) : null);
      return;
    }
    let cur = null;
    if (id) {
      const r = await this.api.listing(id);
      if (at !== this.seq) return;
      if (r.ok && r.body.listing.mine && !['active', 'pending', 'expired'].includes(r.body.listing.status)) {
        this.frame('Edit listing', el(d, 'p', { text: 'Sold, removed and taken-down listings can\'t be edited. List it again instead.' }),
          el(d, 'p', {}, el(d, 'a', { href: '#mine', text: 'Back to my listings' })));
        return;
      }
      if (!r.ok || !r.body.listing.mine) { this.frame('Edit listing', el(d, 'p', { text: C.errorText(r.ok ? { body: { error: 'not_found' } } : r) })); return; }
      cur = r.body.listing;
    }
    const v = cur || {};
    const field = (name, labelText, input, hint) => {
      input.id = 'mk-in-' + name; input.name = name;
      const err = el(d, 'p', { class: 'mk-err', id: `mk-in-${name}-err` });
      const hintEl = hint ? el(d, 'p', { class: 'muted mk-hint', id: `mk-in-${name}-hint`, text: hint }) : null;
      input.setAttribute('aria-describedby', [hint ? `mk-in-${name}-hint` : '', `mk-in-${name}-err`].filter(Boolean).join(' '));
      return el(d, 'div', { class: 'mk-field', 'data-field': name }, el(d, 'label', { for: input.id, text: labelText }), input, hintEl, err);
    };
    const select = (pairs, value, none) => el(d, 'select', {}, none ? opt(d, '', none, !value) : null, ...pairs.map(([k, t]) => opt(d, k, t, value === k)));
    const lakePairs = this.lakes.map((k) => [k, C.lakeName(k) || k]).sort((a, b) => a[1].localeCompare(b[1]));
    const title = el(d, 'input', { type: 'text', maxlength: String(C.TITLE_MAX), required: true, value: v.title || '', autocomplete: 'off' });
    const price = el(d, 'input', { type: 'text', inputmode: 'numeric', maxlength: '12', value: v.price ? String(v.price) : '', autocomplete: 'off' });
    const free = el(d, 'input', { type: 'checkbox', id: 'mk-in-free', checked: cur && cur.price === 0 ? true : null });
    const region = select(C.REGIONS, v.region, 'Pick a region');
    const lake = select(lakePairs, v.lake, 'No particular lake');
    lake.addEventListener('change', () => { if (C.LAKE_REGION[lake.value]) region.value = C.LAKE_REGION[lake.value]; });
    free.addEventListener('change', () => { price.disabled = free.checked; });
    price.disabled = free.checked;
    const desc = el(d, 'textarea', { rows: '6', maxlength: String(C.DESC_MAX) });
    desc.value = v.description || '';
    const formErr = el(d, 'p', { class: 'mk-err', role: 'alert' });
    const submit = el(d, 'button', { type: 'submit', class: 'primary', text: id ? 'Save changes' : 'Post listing' });
    const form = el(d, 'form', { class: 'mk-form', novalidate: true },
      field('title', 'Title', title, 'What it is, brand and model. 4 to 80 characters.'),
      field('category', 'Category', select(C.CATEGORIES, v.category, 'Pick a category')),
      field('condition', 'Condition', select(C.CONDITIONS, v.condition, 'Pick the condition')),
      el(d, 'div', { class: 'mk-field', 'data-field': 'price' },
        el(d, 'label', { for: 'mk-in-price', text: 'Asking price (whole dollars)' }), price,
        el(d, 'label', { class: 'switch', for: 'mk-in-free' }, free, ' Free'),
        el(d, 'p', { class: 'mk-err', id: 'mk-in-price-err' })),
      field('area', 'City or area', el(d, 'input', { type: 'text', maxlength: String(C.AREA_MAX), value: v.area || '', autocomplete: 'off', placeholder: 'North Phoenix' }),
        'Where to pick it up, like "North Phoenix" or "Payson". Never your street address.'),
      field('lake', 'Nearest lake (optional)', lake, 'Shows it under "Gear for sale near here" on that lake\'s page.'),
      field('region', 'Region', region),
      field('description', 'Description', desc, 'Condition details, what is included, pickup times. No links, emails or phone numbers.'),
      el(d, 'p', { class: 'muted', text: 'Photos are coming soon.' }),
      el(d, 'p', { class: 'mk-party muted', text: C.NOT_A_PARTY }),
      formErr, submit);
    price.id = 'mk-in-price'; price.name = 'price'; price.setAttribute('aria-describedby', 'mk-in-price-err');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      for (const n of form.querySelectorAll('.mk-err')) n.textContent = '';
      for (const n of form.querySelectorAll('[aria-invalid]')) n.removeAttribute('aria-invalid');
      const val = (n) => (form.querySelector(`[name="${n}"]`) || {}).value;
      const fb = C.formBody({ title: val('title'), category: val('category'), condition: val('condition'), price: val('price'), free: free.checked,
        area: val('area'), region: val('region'), lake: val('lake'), description: val('description') });
      if (!fb.ok) return this.fieldError(form, fb.field, fb.message, formErr);
      submit.disabled = true;
      const r = id ? await this.api.edit(id, fb.body) : await this.api.create(fb.body);
      submit.disabled = false;
      if (!r.ok) return this.fieldError(form, r.body && r.body.field, C.errorText(r), formErr);
      const l = r.body.listing;
      const said = l.status === 'pending' ? 'Saved. It is in review: a moderator checks it before it goes live.'
        : id ? (l.status === 'expired' ? 'Changes saved. This listing has expired: renew it to put it back up.' : 'Changes saved.') : 'Your listing is live.';
      if (at !== this.seq) return this.say(said);
      this.done(said);
      return this.go('#l=' + l.id);
    });
    this.frame(id ? 'Edit listing' : 'Sell something', form, this.safetyBox());
  }
  fieldError(form, field, message, fallback) {
    const box = field && form.querySelector(`[data-field="${field}"]`);
    if (!box) { fallback.textContent = message; return; }
    box.querySelector('.mk-err').textContent = message;
    const input = box.querySelector('input:not([type=checkbox]), select, textarea');
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
  }
  showRules(id) {
    const d = this.doc, at = this.seq;
    const adult = el(d, 'input', { type: 'checkbox', id: 'mk-adult' });
    const err = el(d, 'p', { class: 'mk-err', role: 'alert' });
    const btn = el(d, 'button', { type: 'submit', class: 'primary', text: 'I agree' });
    const form = el(d, 'form', { class: 'mk-rules', onsubmit: async (e) => {
      e.preventDefault();
      if (!adult.checked) { err.textContent = 'Please confirm you are 18 or older.'; adult.focus(); return; }
      btn.disabled = true;
      const r = await this.api.terms();
      btn.disabled = false;
      if (!r.ok) { err.textContent = C.errorText(r); return; }
      const me = await this.api.me();
      if (at !== this.seq) return;
      if (me.ok) this.me = me.body; else this.me.terms_accepted = true;
      return this.showForm(id);
    } },
    el(d, 'p', { text: C.NOT_A_PARTY }),
    el(d, 'h3', { text: 'Not allowed' }),
    el(d, 'ul', {}, ...C.PROHIBITED.map((t) => el(d, 'li', { text: t }))),
    el(d, 'p', { text: 'Be honest about condition, answer buyers through b4u.fish messages, and mark it sold when it is gone. Listings that break the rules are taken down, and repeat problems end marketplace access.' }),
    el(d, 'label', { class: 'switch', for: 'mk-adult' }, adult, ' I am 18 or older and I agree to these rules'),
    err, btn);
    this.frame('Marketplace rules', form);
  }
}

if (!globalThis.__B4U_MARKET_NO_AUTORUN && typeof document !== 'undefined' && document.getElementById('mk-app')) {
  mountMarket(document).catch(() => {});
}
