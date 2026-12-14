// 1:1 member chat: the web UI (docs/chat-api.md). Loaded only by paid/js/chat-boot.js, and only when
// PAID_CONFIG.SOCIAL_CHAT is true. CHAT RELEASE GATE (Tim, Dec 13 2026): that flag stays false until BOTH
// this web client and the iOS client work against the same Worker; web and app chat launch together.
//
// What it adds to a paid page (nothing at all while the flag is off or nobody is signed in):
//  - a "Messages" button with an unread badge in the top bar, next to the signed-in name
//  - a "Message" button next to any element marked data-b4u-handle="Name#1234" (member handles)
//  - on the pass page, a "Messages" card in the screen-name card: your handle, who can message you,
//    blocked members
//  - the chat panel: inbox, start a conversation by handle, live thread (WebSocket with reconnect,
//    HTTP fallback), block / report in the thread menu, safety notice + contact link
// Every member-supplied string is inserted with textContent. Links in messages are never made clickable.
import { PAID_CONFIG } from './paid-config.js';
import {
  chatOn, chatSignedIn, chatApi, errorText, sendBlockText, splitHandle, looksLikeHandle, shortTime, unreadLabel,
  newClientId, charCount, LiveThread, REASONS, SAFETY_NOTE, MAX_LENGTH, UNREAD_POLL_MS, dayLabel, dayKey,
} from './chat-core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Mount chat on `doc`. Returns the controller, or null when chat is off / nobody is signed in / not allowed. */
export async function mountChat(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  if (!chatOn(cfg)) return null;
  if (!(opts.signedIn !== undefined ? opts.signedIn : chatSignedIn())) return null;
  const A = opts.api || chatApi();
  const me = await A.me();
  if (!me.ok) return null; // not a member who may chat (trial while trials are off, banned, signed out): stay invisible
  const c = new ChatUI(doc, A, me.body, { cfg, WebSocket: opts.WebSocket, timers: opts.timers || globalThis, now: opts.now || (() => Date.now()) });
  c.mount();
  return c;
}

/** Tiny element helper: el(doc, 'button', {class:'x', type:'button'}, 'text', child...). Text is textContent. */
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
function icon(doc, path) {
  const s = doc.createElementNS(SVG_NS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '18'); s.setAttribute('height', '18'); s.setAttribute('aria-hidden', 'true');
  const p = doc.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', path); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
  p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
  s.append(p);
  return s;
}
const ICON_CHAT = 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z';
const ICON_BACK = 'M15 18l-6-6 6-6';
const ICON_CLOSE = 'M18 6 6 18M6 6l12 12';
const ICON_MORE = 'M5 12h.01M12 12h.01M19 12h.01';

export class ChatUI {
  constructor(doc, api, me, o) {
    this.doc = doc; this.api = api; this.me = me; this.o = o;
    this.view = null; this.live = null; this.thread = null; this.threads = [];
  }

  // ---------- mount: top-bar button, member "Message" buttons, pass-page card, deep link ----------
  mount() {
    const d = this.doc;
    this.badge = el(d, 'span', { class: 'b4u-chat-badge', hidden: true });
    this.btn = el(d, 'button', { type: 'button', class: 'b4u-chat-btn', id: 'b4u-chat-open', 'aria-haspopup': 'dialog', 'aria-controls': 'b4u-chat', onclick: () => this.open() },
      icon(d, ICON_CHAT), el(d, 'span', { text: 'Messages' }), this.badge);
    const bar = d.querySelector('.pbar');
    const note = bar && bar.querySelector('.note');
    if (note) note.after(this.btn); else if (bar) bar.append(this.btn); else d.body.prepend(this.btn);
    this.buildPanel();
    this.wireHandles(d);
    this.passCard();
    this.setUnread(this.me.unread || 0);
    this.pollUnread();
    const m = /^#chat=(.+)$/.exec((d.defaultView && d.defaultView.location && d.defaultView.location.hash) || '');
    if (m) { const h = decodeURIComponent(m[1]); if (looksLikeHandle(h)) this.openWith(h); }
    // Marketplace "Message seller" (docs/SOCIAL-MARKET.md section 5) opens the listing thread itself with the
    // normal POST /chat/threads {handle, listing_id} and hands it over here; detail {thread?, label?}.
    d.addEventListener('b4u-chat:open-thread', (e) => this.openThreadEvent((e && e.detail) || {}));
  }
  async openThreadEvent({ thread, label }) {
    if (thread && thread.listing_id && typeof label === 'string' && label) (this.listingLabels || (this.listingLabels = {}))[thread.listing_id] = label.slice(0, 80);
    await this.open();
    if (thread && thread.id && this.me.can_chat) await this.showThread(thread);
  }

  /** "Message" next to every [data-b4u-handle] that isn't you. */
  wireHandles(root) {
    for (const n of root.querySelectorAll('[data-b4u-handle]')) {
      const h = n.getAttribute('data-b4u-handle');
      if (!looksLikeHandle(h) || h === this.me.handle || n.dataset.b4uChatWired) continue;
      n.dataset.b4uChatWired = '1';
      n.after(el(this.doc, 'button', { type: 'button', class: 'b4u-chat-msg', 'aria-label': `Message ${h}`, onclick: () => this.openWith(h) }, 'Message'));
    }
  }

  /** Pass page: handle, who can message me, blocked list, inside the screen-name card. */
  passCard() {
    const d = this.doc;
    const host = d.getElementById('profile-card');
    if (!host) return;
    const sec = el(d, 'section', { class: 'b4u-chat-settings', 'aria-labelledby': 'b4u-chat-settings-h' },
      el(d, 'h2', { id: 'b4u-chat-settings-h', text: 'Messages' }));
    const handleP = el(d, 'p', { id: 'b4u-chat-handle-line' });
    const who = el(d, 'select', { id: 'b4u-chat-who' },
      el(d, 'option', { value: 'anyone', text: 'Any member who knows my handle' }),
      el(d, 'option', { value: 'replied', text: 'Only people I have written to' }),
      el(d, 'option', { value: 'nobody', text: 'Nobody' }));
    who.value = (this.me.settings && this.me.settings.who_can_message) || 'anyone';
    const status = el(d, 'div', { class: 'muted', role: 'status', 'aria-live': 'polite' });
    who.addEventListener('change', async () => {
      const r = await this.api.settings({ who_can_message: who.value });
      status.textContent = r.ok ? 'Saved.' : errorText(r);
      if (r.ok) this.me.settings = r.body.settings;
    });
    const blocked = el(d, 'ul', { class: 'b4u-chat-blocked' });
    const det = el(d, 'details', { ontoggle: () => det.open && this.renderBlocked(blocked) }, el(d, 'summary', { text: 'Blocked members' }), blocked);
    sec.append(handleP, el(d, 'label', { for: 'b4u-chat-who', text: 'Who can message me' }), who, status, det,
      el(d, 'button', { type: 'button', onclick: () => this.open() }, 'Open messages'));
    host.append(sec);
    this.handleLine = handleP;
    this.renderHandleLine();
  }
  renderHandleLine() {
    if (!this.handleLine) return;
    const d = this.doc;
    this.handleLine.textContent = '';
    if (this.me.handle) {
      this.handleLine.append('Your handle: ', el(d, 'b', { class: 'b4u-name', text: this.me.handle }), ' ',
        el(d, 'button', { type: 'button', class: 'b4u-chat-copy', onclick: () => this.copyHandle() }, 'Copy'),
        el(d, 'span', { class: 'muted', text: ' Share it with fishing friends so they can message you.' }));
    } else {
      this.handleLine.append(el(d, 'span', { class: 'muted', text: 'Open messages to set up your handle (your screen name plus 4 digits, like Tim#4821).' }));
    }
  }
  async renderBlocked(ul) {
    const d = this.doc;
    const r = await this.api.blocks();
    ul.textContent = '';
    const list = (r.ok && r.body.blocked) || [];
    if (!list.length) { ul.append(el(d, 'li', { class: 'muted', text: r.ok ? 'Nobody blocked.' : errorText(r) })); return; }
    for (const b of list) {
      const li = el(d, 'li', {}, el(d, 'span', { text: b.handle }), ' ',
        el(d, 'button', { type: 'button', 'aria-label': `Unblock ${b.handle}`, onclick: async () => { const x = await this.api.unblock(b.handle); if (x.ok) li.remove(); } }, 'Unblock'));
      ul.append(li);
    }
  }
  async copyHandle() {
    try { await this.doc.defaultView.navigator.clipboard.writeText(this.me.handle); this.toast('Handle copied.'); } catch (e) { this.toast(this.me.handle); }
  }

  // ---------- unread badge ----------
  setUnread(n) {
    this.unread = n;
    const t = unreadLabel(n);
    this.badge.textContent = t;
    this.badge.hidden = !t;
    this.btn.setAttribute('aria-label', n ? `Messages, ${n} unread` : 'Messages');
  }
  pollUnread() {
    const tick = async () => {
      const vis = this.doc.visibilityState !== 'hidden';
      if (vis) { const r = await this.api.unread(); if (r.ok) this.setUnread(r.body.unread || 0); }
    };
    this.pollTimer = this.o.timers.setInterval(tick, UNREAD_POLL_MS);
    this.doc.addEventListener('visibilitychange', () => { if (this.doc.visibilityState === 'visible') tick(); });
  }

  // ---------- panel ----------
  buildPanel() {
    const d = this.doc;
    this.title = el(d, 'h2', { id: 'b4u-chat-title', class: 'b4u-chat-title', text: 'Messages' });
    this.back = el(d, 'button', { type: 'button', class: 'b4u-chat-icon', 'aria-label': 'Back to messages', hidden: true, onclick: () => this.showInbox() }, icon(d, ICON_BACK));
    this.menuBtn = el(d, 'button', { type: 'button', class: 'b4u-chat-icon', 'aria-label': 'Conversation options', 'aria-haspopup': 'menu', 'aria-expanded': 'false', hidden: true, onclick: () => this.toggleMenu() }, icon(d, ICON_MORE));
    const close = el(d, 'button', { type: 'button', class: 'b4u-chat-icon', 'aria-label': 'Close messages', onclick: () => this.close() }, icon(d, ICON_CLOSE));
    this.sub = el(d, 'p', { class: 'b4u-chat-sub muted' });
    this.menu = el(d, 'div', { class: 'b4u-chat-menu', role: 'menu', hidden: true });
    this.body = el(d, 'div', { class: 'b4u-chat-body' });
    this.live_ = el(d, 'div', { class: 'b4u-chat-sr', role: 'status', 'aria-live': 'polite' });
    const support = cfgEmail(this.o.cfg);
    this.footer = el(d, 'p', { class: 'b4u-chat-safety' }, SAFETY_NOTE + ' ',
      support ? el(d, 'a', { href: 'mailto:' + support + '?subject=' + encodeURIComponent('b4u.fish messages'), text: 'Contact us' }) : null);
    this.sheet = el(d, 'div', { class: 'b4u-chat-sheet' },
      el(d, 'header', { class: 'b4u-chat-head' }, this.back, el(d, 'div', { class: 'b4u-chat-titles' }, this.title, this.sub), this.menuBtn, close),
      this.menu, this.body, this.footer, this.live_);
    this.panel = el(d, 'div', { id: 'b4u-chat', class: 'b4u-chat', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'b4u-chat-title', hidden: true },
      el(d, 'div', { class: 'b4u-chat-scrim', onclick: () => this.close() }), this.sheet);
    this.panel.addEventListener('keydown', (e) => this.onKey(e));
    d.body.append(this.panel);
  }

  isOpen() { return !this.panel.hidden; }
  async open() {
    if (!this.isOpen()) {
      this.returnFocus = this.doc.activeElement;
      this.panel.hidden = false;
      this.doc.body.classList.add('b4u-chat-lock');
    }
    if (!this.me.can_chat) return this.showSetup();
    if (this.view !== 'thread') await this.showInbox();
  }
  close() {
    this.stopLive();
    this.panel.hidden = true;
    this.view = null;
    this.doc.body.classList.remove('b4u-chat-lock');
    const f = this.returnFocus && this.doc.contains(this.returnFocus) ? this.returnFocus : this.btn;
    try { f.focus(); } catch (e) {}
  }
  async openWith(handle) {
    await this.open();
    if (!this.me.can_chat) { this.pendingHandle = handle; return; }
    await this.startWith(handle);
  }
  onKey(e) {
    if (e.key === 'Escape') {
      if (!this.menu.hidden) { this.toggleMenu(false); this.menuBtn.focus(); } else this.close();
      e.preventDefault();
      return;
    }
    if (e.key !== 'Tab') return;
    const f = [...this.sheet.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
      .filter((x) => !x.disabled && !x.closest('[hidden]'));
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && this.doc.activeElement === first) { last.focus(); e.preventDefault(); }
    else if (!e.shiftKey && this.doc.activeElement === last) { first.focus(); e.preventDefault(); }
  }
  say(t) { this.live_.textContent = ''; this.live_.textContent = t; }
  toast(t) { this.say(t); }
  header(title, sub = '', { back = false, menu = false } = {}) {
    this.title.textContent = title;
    this.sub.textContent = sub;
    this.sub.hidden = !sub;
    this.back.hidden = !back;
    this.menuBtn.hidden = !menu;
    this.toggleMenu(false);
  }
  clear() { this.body.textContent = ''; }

  // ---------- setup: age + handle ----------
  showSetup() {
    this.stopLive();
    this.view = 'setup';
    const d = this.doc;
    this.header('Messages');
    this.clear();
    const err = el(d, 'p', { class: 'b4u-chat-err', role: 'alert' });
    const reason = this.me.blocked_reason;
    if (reason === 'age_required' || !(this.me.settings && this.me.settings.age_confirmed)) {
      const box = el(d, 'input', { type: 'checkbox', id: 'b4u-chat-age' });
      const go = el(d, 'button', { type: 'button', class: 'primary', onclick: async () => {
        if (!box.checked) { err.textContent = 'Please tick the box to confirm.'; box.focus(); return; }
        const r = await this.api.settings({ age_confirmed: true });
        if (!r.ok) { err.textContent = errorText(r); return; }
        this.me.settings = r.body.settings;
        await this.refreshMe();
      } }, 'Continue');
      this.body.append(el(d, 'div', { class: 'b4u-chat-setup' },
        el(d, 'h3', { text: 'Message other members' }),
        el(d, 'p', { text: 'Private 1:1 messages with other b4u.fish members, on the web and in the B4UFish app. Text only.' }),
        el(d, 'label', { class: 'switch', for: 'b4u-chat-age' }, box, ' I am 13 or older'),
        go, err));
      box.focus();
      return;
    }
    if (reason === 'handle_required' || !this.me.handle) {
      const name = this.me.screen_name;
      const kids = [el(d, 'h3', { text: 'Your handle' })];
      if (name) {
        kids.push(el(d, 'p', {}, 'Members find you by your handle: your screen name plus 4 digits, like ',
          el(d, 'b', { text: `${name}#4821` }), '. Your email is never shown.'));
        kids.push(el(d, 'button', { type: 'button', class: 'primary', onclick: async () => {
          const r = await this.api.claimHandle();
          if (!r.ok) { err.textContent = errorText(r); return; }
          await this.refreshMe();
        } }, 'Create my handle'));
      } else {
        kids.push(el(d, 'p', { text: 'Pick a screen name first. Your handle is your screen name plus 4 digits.' }));
        kids.push(el(d, 'a', { href: './pass.html#profile-card', class: 'b4u-chat-link', text: 'Pick a screen name' }));
      }
      kids.push(err);
      this.body.append(el(d, 'div', { class: 'b4u-chat-setup' }, ...kids));
      const b = this.body.querySelector('button, a');
      if (b) b.focus();
      return;
    }
    this.body.append(el(d, 'p', { class: 'b4u-chat-err', role: 'alert', text: errorText({ body: { error: reason } }) }));
  }
  async refreshMe() {
    const r = await this.api.me();
    if (r.ok) this.me = r.body;
    this.renderHandleLine();
    if (!this.me.can_chat) return this.showSetup();
    const h = this.pendingHandle;
    this.pendingHandle = null;
    if (h) return this.startWith(h);
    return this.showInbox();
  }

  // ---------- inbox ----------
  async showInbox() {
    this.stopLive();
    this.view = 'inbox';
    const d = this.doc;
    this.header('Messages', this.me.handle ? `You are ${this.me.handle}` : '');
    this.clear();
    const input = el(d, 'input', { type: 'text', id: 'b4u-chat-to', placeholder: 'Name#1234', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: '40', 'aria-describedby': 'b4u-chat-to-err' });
    const err = el(d, 'p', { class: 'b4u-chat-err', id: 'b4u-chat-to-err', role: 'alert' });
    const form = el(d, 'form', { class: 'b4u-chat-new', onsubmit: async (e) => {
      e.preventDefault();
      const h = input.value.trim();
      if (!looksLikeHandle(h)) { err.textContent = 'Handles look like Name#1234.'; input.focus(); return; }
      err.textContent = '';
      const r = await this.startWith(h);
      if (r && !r.ok) { err.textContent = errorText(r); input.focus(); }
    } }, el(d, 'label', { for: 'b4u-chat-to', text: 'Message a member by handle' }),
    el(d, 'div', { class: 'b4u-chat-row' }, input, el(d, 'button', { type: 'submit', class: 'primary', text: 'Start' })), err);
    const list = el(d, 'ul', { class: 'b4u-chat-threads', 'aria-label': 'Conversations' });
    this.body.append(form, list);
    list.append(el(d, 'li', { class: 'muted b4u-chat-empty', text: 'Loading…' }));
    const r = await this.api.threads();
    if (this.view !== 'inbox') return;
    list.textContent = '';
    if (!r.ok) {
      list.append(el(d, 'li', { class: 'b4u-chat-empty' }, el(d, 'p', { class: 'b4u-chat-err', role: 'alert', text: errorText(r) }),
        el(d, 'button', { type: 'button', class: 'b4u-chat-again', onclick: () => this.showInbox() }, 'Try again')));
      return;
    }
    this.threads = r.body.threads || [];
    if (!this.threads.length) {
      const empty = el(d, 'li', { class: 'b4u-chat-empty b4u-chat-welcome' },
        el(d, 'span', { class: 'b4u-chat-avatar', 'aria-hidden': 'true' }, icon(d, ICON_CHAT)),
        el(d, 'b', { text: 'No conversations yet' }),
        el(d, 'span', { class: 'muted', text: 'Ask a fishing friend for their handle and type it above, or share yours so they can message you.' }));
      if (this.me.handle) {
        empty.append(el(d, 'span', { class: 'b4u-chat-mine' }, 'Your handle: ', el(d, 'b', { class: 'b4u-name', text: this.me.handle }), ' ',
          el(d, 'button', { type: 'button', class: 'b4u-chat-copy', 'aria-label': `Copy your handle ${this.me.handle}`, onclick: () => this.copyHandle() }, 'Copy')));
      }
      list.append(empty);
    }
    const now = this.o.now();
    for (const t of this.threads) list.append(this.threadRow(t, now));
    if (!this.threads.length) input.focus();
  }
  threadRow(t, now) {
    const d = this.doc;
    const lm = t.last_message;
    const preview = !lm ? 'No messages yet' : lm.state === 'removed' ? 'Message removed' : (lm.mine ? 'You: ' : '') + (lm.state === 'held' ? 'Held for review' : lm.body);
    const label = `${t.other.display_name}${t.unread ? `, ${t.unread} unread` : ''}. ${preview}. ${shortTime(t.updated_at, now)}`;
    return el(d, 'li', {}, el(d, 'button', { type: 'button', class: 'b4u-chat-trow' + (t.unread ? ' unread' : ''), 'aria-label': label, onclick: () => this.showThread(t) },
      el(d, 'span', { class: 'b4u-chat-avatar', 'aria-hidden': 'true', text: initial(t.other.display_name) }),
      el(d, 'span', { class: 'b4u-chat-tmain' },
        el(d, 'span', { class: 'b4u-chat-tname' }, el(d, 'b', { text: t.other.display_name }), t.other.handle ? el(d, 'span', { class: 'muted', text: ' #' + (splitHandle(t.other.handle) || {}).disc }) : null),
        el(d, 'span', { class: 'b4u-chat-tprev', text: preview })),
      el(d, 'span', { class: 'b4u-chat-tmeta' },
        el(d, 'time', { class: 'muted', text: shortTime(t.updated_at, now) }),
        t.unread ? el(d, 'span', { class: 'b4u-chat-badge', text: unreadLabel(t.unread) }) : null)));
  }
  async startWith(handle) {
    const r = await this.api.open(handle);
    if (!r.ok) {
      if (this.view !== 'inbox') { await this.showInbox(); const e = this.doc.getElementById('b4u-chat-to-err'); if (e) e.textContent = errorText(r); }
      return r;
    }
    await this.showThread(r.body.thread);
    return r;
  }

  // ---------- thread ----------
  async showThread(t) {
    this.stopLive();
    this.view = 'thread';
    this.thread = t;
    const d = this.doc;
    const listing = t.listing_id && this.listingLabels && this.listingLabels[t.listing_id];
    this.header(t.other.display_name, [t.other.handle || '', listing ? 'Listing: ' + listing : ''].filter(Boolean).join(' · '), { back: true, menu: !t.other.gone || t.blocked_by_me });
    this.clear();
    this.older = el(d, 'button', { type: 'button', class: 'b4u-chat-older', hidden: true, onclick: async () => {
      const top = this.list.firstElementChild;
      await this.live.loadOlder();
      if (top) top.scrollIntoView({ block: 'start' });
    } }, 'Load earlier messages');
    // The list is re-drawn on every update, so it is not a live region itself (a screen reader would re-read
    // it all); renderMessages() announces each new incoming message once through the panel's status line.
    this.list = el(d, 'ol', { class: 'b4u-chat-log', role: 'log', 'aria-live': 'off', 'aria-label': `Conversation with ${t.other.display_name}`, tabindex: '0' });
    this.conn = el(d, 'p', { class: 'b4u-chat-conn muted', role: 'status' });
    this.ta = el(d, 'textarea', { id: 'b4u-chat-text', rows: '2', maxlength: String(MAX_LENGTH), placeholder: 'Write a message', 'aria-label': `Message ${t.other.display_name}`, 'aria-describedby': 'b4u-chat-count' });
    this.count = el(d, 'span', { id: 'b4u-chat-count', class: 'b4u-chat-count muted', 'aria-live': 'off' });
    this.sendBtn = el(d, 'button', { type: 'submit', class: 'primary', text: 'Send' });
    this.blockNote = el(d, 'p', { class: 'b4u-chat-note', hidden: true });
    this.form = el(d, 'form', { class: 'b4u-chat-compose', onsubmit: (e) => { e.preventDefault(); this.sendNow(); } }, this.ta, el(d, 'div', { class: 'b4u-chat-row' }, this.count, this.sendBtn));
    this.ta.addEventListener('input', () => this.updateCount());
    this.ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.sendNow(); } });
    this.body.append(this.older, this.list, this.conn, this.blockNote, this.form);
    this.applyThread(t);
    this.updateCount();
    this.live = new LiveThread(t.id, {
      api: this.api, WebSocket: this.o.WebSocket || this.doc.defaultView.WebSocket, timers: this.o.timers,
      onMessages: (ms) => this.renderMessages(ms),
      onThread: (nt) => { this.thread = nt; this.applyThread(nt); },
      onRead: (up) => { this.theirRead = up; this.renderMessages(this.live.messages); },
      onState: (s, code) => this.connState(s, code),
    });
    await this.live.start();
    if (this.thread.can_send) this.ta.focus();
  }
  applyThread(t) {
    const can = !!t.can_send;
    this.ta.disabled = !can; this.sendBtn.disabled = !can;
    this.blockNote.hidden = can;
    this.blockNote.textContent = can ? '' : sendBlockText(t.send_block || (t.other.gone ? 'not_found' : 'cannot_message'));
    if (t.other.gone && !can) this.blockNote.textContent = 'This member is no longer on b4u.fish.';
  }
  connState(s, code) {
    const words = { live: '', connecting: 'Connecting…', offline: 'Reconnecting… messages you send will go through when you are back online.', closed: code ? errorText({ body: { error: code } }) : '' };
    this.conn.textContent = words[s] || '';
  }
  renderMessages(ms) {
    if (!this.list) return;
    const d = this.doc;
    const atBottom = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 60;
    const prevLast = this.lastRenderedId || 0;
    this.list.textContent = '';
    const now = this.o.now();
    let lastMineId = 0;
    for (const m of ms) if (m.mine && m.id) lastMineId = m.id;
    let day = null;
    for (const m of ms) {
      const k = m.created_at ? dayKey(m.created_at) : day;
      if (k && k !== day) {
        day = k;
        this.list.append(el(d, 'li', { class: 'b4u-chat-day' }, el(d, 'span', { text: dayLabel(m.created_at, now) })));
      }
      const cls = ['b4u-chat-msg-row', m.mine ? 'mine' : 'theirs', m.state].join(' ');
      const body = m.state === 'removed' ? el(d, 'span', { class: 'b4u-chat-removed', text: 'Message removed' }) : el(d, 'span', { class: 'b4u-chat-text', text: m.body });
      const meta = [];
      if (m.state === 'pending') meta.push('Sending…');
      else if (m.state === 'failed') meta.push(m.failed || 'Not sent');
      else if (m.state === 'held') meta.push('Held for review (only you can see it)');
      else meta.push(shortTime(m.created_at, now));
      if (m.mine && m.id === lastMineId && this.theirRead >= m.id) meta.push('Read');
      const li = el(d, 'li', { class: cls },
        el(d, 'span', { class: 'b4u-chat-sr', text: m.mine ? 'You: ' : `${this.thread.other.display_name}: ` }),
        el(d, 'div', { class: 'b4u-chat-bubble' }, body),
        el(d, 'div', { class: 'b4u-chat-meta muted', text: meta.join(' · ') }));
      if (m.state === 'failed') {
        li.append(el(d, 'button', { type: 'button', class: 'b4u-chat-retry', onclick: () => this.live.send(m.body, m.client_id) }, 'Try again'));
      } else if (!m.mine && m.id && m.state === 'sent') {
        li.append(el(d, 'button', { type: 'button', class: 'b4u-chat-report1', 'aria-label': 'Report this message', onclick: () => this.showReport(m.id) }, 'Report'));
      }
      this.list.append(li);
    }
    if (!ms.length) this.list.append(el(d, 'li', { class: 'muted b4u-chat-empty', text: this.thread.can_send ? `Say hello to ${this.thread.other.display_name}. Keep it about fishing, and keep personal details to yourself.` : 'No messages yet.' }));
    this.older.hidden = !this.live || !this.live.hasOlder;
    const newest = ms.reduce((mx, m) => (m.id > mx ? m.id : mx), 0);
    if (prevLast) {
      const fresh = ms.filter((m) => !m.mine && m.id > prevLast && m.state === 'sent');
      if (fresh.length === 1) this.say(`${this.thread.other.display_name}: ${fresh[0].body}`);
      else if (fresh.length > 1) this.say(`${fresh.length} new messages from ${this.thread.other.display_name}`);
    }
    this.lastRenderedId = newest;
    if (atBottom || newest > prevLast) this.list.scrollTop = this.list.scrollHeight;
    if (this.doc.visibilityState !== 'hidden' && this.live) {
      this.live.markRead().then((did) => { if (did) this.api.unread().then((r) => { if (r.ok) this.setUnread(r.body.unread || 0); }); });
    }
  }
  updateCount() {
    // Grow with the text up to about six lines, then scroll inside.
    this.ta.style.height = 'auto';
    if (this.ta.scrollHeight) this.ta.style.height = Math.min(this.ta.scrollHeight + 2, 150) + 'px';
    const n = charCount(this.ta.value);
    this.count.textContent = n > MAX_LENGTH - 200 ? `${n}/${MAX_LENGTH}` : '';
    this.sendBtn.disabled = this.ta.disabled || !this.ta.value.trim() || n > MAX_LENGTH;
  }
  async sendNow() {
    const text = this.ta.value.trim();
    if (!text || this.ta.disabled || charCount(text) > MAX_LENGTH) return;
    this.ta.value = '';
    this.updateCount();
    const r = await this.live.send(text, newClientId());
    if (r && r.ok === false) this.say(errorText(r.res));
    this.ta.focus();
  }
  /** After a report form closes: back to the composer, else the menu button. */
  refocus() {
    const f = this.ta && !this.ta.disabled && this.doc.contains(this.ta) ? this.ta : this.menuBtn && !this.menuBtn.hidden ? this.menuBtn : this.btn;
    try { f.focus(); } catch (e) {}
  }
  stopLive() {
    if (this.live) this.live.stop();
    this.live = null; this.list = null; this.theirRead = 0; this.lastRenderedId = 0;
  }

  // ---------- thread menu: block / unblock / report ----------
  toggleMenu(force) {
    const open = force === undefined ? this.menu.hidden : force;
    this.menu.hidden = !open;
    this.menuBtn.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const d = this.doc;
    const t = this.thread;
    this.menu.textContent = '';
    const item = (text, fn) => el(d, 'button', { type: 'button', role: 'menuitem', onclick: () => { this.toggleMenu(false); fn(); } }, text);
    this.menu.append(t.blocked_by_me ? item('Unblock', () => this.doUnblock()) : item('Block', () => this.doBlock()),
      item('Report', () => this.showReport(null)));
    if (!this.menuKeys) {
      this.menuKeys = true;
      this.menu.addEventListener('keydown', (e) => {
        const items = [...this.menu.querySelectorAll('[role="menuitem"]')];
        const i = items.indexOf(this.doc.activeElement);
        const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
        if (to === undefined || !items.length) return;
        e.preventDefault();
        items[(to + items.length) % items.length].focus();
      });
    }
    this.menu.querySelector('button').focus();
  }
  async doBlock() {
    const t = this.thread;
    if (!this.doc.defaultView.confirm(`Block ${t.other.display_name}? They won't be able to message you, and they won't be told.`)) return;
    const r = await this.api.block({ thread_id: t.id });
    if (!r.ok) return this.say(errorText(r));
    this.say(`${t.other.display_name} is blocked.`);
    const x = await this.api.thread(t.id);
    if (x.ok) { this.thread = x.body.thread; this.applyThread(this.thread); }
    else { this.thread = { ...t, blocked_by_me: true, can_send: false, send_block: 'you_blocked' }; this.applyThread(this.thread); }
  }
  async doUnblock() {
    const t = this.thread;
    const r = await this.api.unblock(t.other.handle);
    if (!r.ok) return this.say(errorText(r));
    this.say(`${t.other.display_name} is unblocked.`);
    const x = await this.api.thread(t.id);
    if (x.ok) { this.thread = x.body.thread; this.applyThread(this.thread); }
  }
  showReport(messageId) {
    const d = this.doc;
    const t = this.thread;
    const old = this.body.querySelector('.b4u-chat-report');
    if (old) old.remove();
    const err = el(d, 'p', { class: 'b4u-chat-err', role: 'alert' });
    const fs = el(d, 'fieldset', {}, el(d, 'legend', { text: messageId ? 'Report this message' : `Report ${t.other.display_name}` }));
    REASONS.forEach(([v, label], i) => {
      fs.append(el(d, 'label', { class: 'b4u-chat-radio' }, el(d, 'input', { type: 'radio', name: 'b4u-chat-reason', value: v, required: i === 0 ? true : null }), ' ' + label));
    });
    const note = el(d, 'textarea', { id: 'b4u-chat-rnote', rows: '2', maxlength: '500', placeholder: 'Anything we should know? (optional)' });
    const blk = el(d, 'input', { type: 'checkbox', id: 'b4u-chat-rblock', checked: !t.blocked_by_me ? true : null });
    const form = el(d, 'form', { class: 'b4u-chat-report card', 'aria-label': 'Report', onsubmit: async (e) => {
      e.preventDefault();
      const sel = form.querySelector('input[name="b4u-chat-reason"]:checked');
      if (!sel) { err.textContent = 'Pick a reason.'; return; }
      const b = { thread_id: t.id, reason: sel.value, block: !t.blocked_by_me && blk.checked };
      if (messageId) b.message_id = messageId;
      if (note.value.trim()) b.note = note.value.trim();
      const r = await this.api.report(b);
      if (!r.ok) { err.textContent = errorText(r); return; }
      form.remove();
      this.refocus();
      this.say('Thanks. Your report was sent to the b4u.fish team. The other member is not told.');
      if (b.block) { const x = await this.api.thread(t.id); if (x.ok) { this.thread = x.body.thread; this.applyThread(this.thread); } }
    } }, fs, el(d, 'label', { for: 'b4u-chat-rnote', class: 'muted', text: 'Details' }), note,
    t.blocked_by_me ? null : el(d, 'label', { class: 'switch', for: 'b4u-chat-rblock' }, blk, ' Also block this member'),
    el(d, 'p', { class: 'muted', text: 'We get a copy of the recent messages in this conversation so we can review it.' }),
    el(d, 'div', {}, el(d, 'button', { type: 'submit', class: 'primary', text: 'Send report' }), el(d, 'button', { type: 'button', text: 'Cancel', onclick: () => { form.remove(); this.refocus(); } })), err);
    this.body.prepend(form);
    const first = form.querySelector('input');
    if (first) first.focus();
  }
}

function initial(name) { const c = [...String(name || '?').trim()][0] || '?'; return c.toUpperCase(); }
function cfgEmail(cfg) { const e = cfg && cfg.SUPPORT_EMAIL; return typeof e === 'string' && /^[^@\s]+@[^@\s]+$/.test(e) ? e : ''; }
