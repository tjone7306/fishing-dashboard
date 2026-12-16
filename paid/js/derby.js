// Weekly Conditions Derby: the web UI (docs/SOCIAL-DERBY.md). Loaded only by paid/js/derby-boot.js, and only
// when PAID_CONFIG.SOCIAL_DERBY is true. With the flag off nothing here runs: no DOM change, no request.
//
// What it adds (and only then):
//  - pass page: a "This week's Conditions Derby" card under the screen-name card (join, picks, lock
//    countdown, last week's result + a Copy share line, hide-me switch) and a leaderboard card
//    (Last week / Season / All-time, my rank, Report, Show more)
//  - bite page: one line under the selected lake when it's a featured derby lake and picks are open:
//    "<Lake> is in this week's Conditions Derby. Make your pick"
// Every Worker-supplied string is inserted with textContent.
import { PAID_CONFIG } from './paid-config.js';
import {
  derbyOn, derbySignedIn, derbyApi, errorText, BAND_ORDER, BAND_TEXT, lockLine, savedLine, splitLine,
  lakeResultLine, resultSummary, rankText, BOARD_TABS, copyText, boardLine, lastWeekNote,
} from './derby-core.js';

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
const sayNum = (doc, n) => el(doc, 'b', { class: 'derby-num', text: String(n) }); // bite scores: large type
function addStyles(doc) {
  if (doc.getElementById('derby-css')) return;
  let href = 'css/derby.css';
  try { href = new URL('../css/derby.css', import.meta.url).href; } catch (e) { /* keep relative */ }
  doc.head.append(el(doc, 'link', { rel: 'stylesheet', id: 'derby-css', href }));
}

/** Mount on whichever page this is. Returns the controller or null (flag off, signed out, wrong page). */
export async function mountDerby(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  if (!derbyOn(cfg)) return null;
  if (doc.getElementById('profile-card')) {
    if (!(opts.signedIn !== undefined ? opts.signedIn : derbySignedIn())) return null;
    const c = new DerbyCard(doc, opts.api || derbyApi(), opts);
    return (await c.mount()) ? c : null;
  }
  if (doc.getElementById('table') && doc.getElementById('going')) {
    const h = new DerbyHook(doc, opts.publicApi || derbyApi(undefined, false), opts.now);
    return (await h.mount()) ? h : null;
  }
  return null;
}

// ======================================================================= pass page
export class DerbyCard {
  constructor(doc, A, opts = {}) {
    this.doc = doc; this.A = A; this.now = opts.now || (() => Date.now());
    this.timers = opts.timers || globalThis; this.nav = opts.navigator || globalThis.navigator;
    this.board = { kind: 'week', offset: 0, rows: [], total: 0, me: null };
    this.loads = 0; // newest board request; older answers are dropped
  }
  async mount() {
    const r = await this.A.week();
    if (!r.ok || !r.body.me) return false; // Worker off, unreachable or signed out: stay invisible
    this.week = r.body;
    const d = this.doc;
    addStyles(d);
    this.msg = el(d, 'div', { class: 'derby-msg', id: 'derby-msg', role: 'status', 'aria-live': 'polite' });
    this.lock = el(d, 'p', { class: 'derby-lock', id: 'derby-lock' });
    this.body = el(d, 'div', { id: 'derby-body' });
    this.card = el(d, 'section', { class: 'card derby', id: 'derby-card', 'aria-labelledby': 'derby-title' },
      el(d, 'p', { class: 'kicker', text: 'Free weekly game' }),
      el(d, 'h2', { id: 'derby-title', tabindex: '-1', text: 'This week\'s Conditions Derby' }),
      el(d, 'p', { class: 'muted derby-intro', text: `Call the weekend bite at ${this.week.lakes.length} lakes. 3 points for the right band, 1 for the band next to it, plus a small streak bonus. Scored from the site's own bite scores for Saturday and Sunday. Bragging rights only: no money, no prizes.` }),
      this.lock, this.body, this.msg);
    this.boardCard = el(d, 'section', { class: 'card derby-board', id: 'derby-board', 'aria-labelledby': 'derby-board-title' });
    const anchor = d.getElementById('profile-card');
    anchor.after(this.card);
    this.card.after(this.boardCard);
    this.render();
    this.renderBoardShell();
    // pass.html#derby-card (the bite page's "Make your pick"): the card didn't exist when the browser looked for it.
    const loc = d.defaultView && d.defaultView.location;
    if (loc && loc.hash === '#derby-card') {
      if (this.card.scrollIntoView) this.card.scrollIntoView({ block: 'start' });
      d.getElementById('derby-title').focus({ preventScroll: true });
    }
    if (this.week.me.joined) await this.loadBoard('week', true);
    this.tick = this.timers.setInterval(() => this.onTick(), 60e3);
    return true;
  }
  /** Every minute: the countdown; once when the picks lock or a new week starts under an open page, fresh data. */
  async onTick() {
    const w = this.week, now = this.now();
    this.lock.textContent = lockLine(w, now);
    const turned = (!w.locked && now >= w.lock_at) || now >= w.ends_at;
    if (turned && !this.refreshing) await this.refresh();
  }
  /** Re-read the week and redraw. Keyboard focus that was inside the redrawn part moves to the card title. */
  async refresh() {
    this.refreshing = true;
    const r = await this.A.week();
    this.refreshing = false;
    if (!r.ok || !r.body.me) return false;
    this.week = r.body;
    const d = this.doc, inside = this.body.contains(d.activeElement);
    this.render();
    if (inside) d.getElementById('derby-title').focus();
    return true;
  }
  say(text, kind = '') { this.msg.textContent = text; this.msg.dataset.kind = kind; }

  render() {
    const d = this.doc, w = this.week, me = w.me;
    this.lock.textContent = lockLine(w, this.now());
    this.body.replaceChildren();
    if (!me.can_play) { this.body.append(el(d, 'p', { class: 'derby-note', text: errorText({ body: { error: me.blocked_reason } }) })); if (me.joined) this.body.append(this.hideSwitch()); return; }
    if (!me.joined) { this.body.append(this.joinForm()); return; }
    const last = w.last_week && w.last_week.mine;
    if (last && last.points !== undefined) this.body.append(this.lastWeek(w.last_week.week, last));
    const note = lastWeekNote(w.last_week);
    if (note) this.body.append(el(d, 'p', { class: 'derby-note', id: 'derby-last-note', text: note }));
    this.body.append(this.picksForm(), this.hideSwitch());
  }
  hideSwitch() {
    const d = this.doc;
    return el(d, 'label', { class: 'switch derby-hide' },
      el(d, 'input', { type: 'checkbox', id: 'derby-hidden', checked: this.week.me.hidden, onchange: (e) => this.setHidden(e.target) }),
      'Hide me from the leaderboards');
  }

  joinForm() {
    const d = this.doc, me = this.week.me;
    const f = el(d, 'form', { class: 'derby-join', id: 'derby-join' });
    if (!me.screen_name) {
      f.append(el(d, 'p', { class: 'derby-note' }, 'To play, ', el(d, 'a', { href: '#profile-card', text: 'pick a screen name' }),
        ' first. The board shows it with a number, like Tim#4821, and never your email.'));
      return f;
    }
    f.append(el(d, 'p', { text: 'You\'ll show on the board as ' }, el(d, 'b', { class: 'b4u-name', text: `${me.screen_name}#····` }),
      el(d, 'span', { class: 'muted', text: ' (your number is picked when you join)' })));
    if (!me.age_confirmed) {
      f.append(el(d, 'label', { class: 'switch' }, el(d, 'input', { type: 'checkbox', id: 'derby-age', required: true }), 'I am 13 or older'));
    }
    f.append(el(d, 'label', { class: 'switch' }, el(d, 'input', { type: 'checkbox', id: 'derby-join-hidden' }), 'Hide me from the leaderboards'));
    f.append(el(d, 'button', { class: 'primary', type: 'submit', id: 'derby-join-btn', text: 'Join the derby' }));
    f.addEventListener('submit', (e) => { e.preventDefault(); this.join(); });
    return f;
  }
  async join() {
    const d = this.doc;
    const age = d.getElementById('derby-age');
    if (age && !age.checked) { this.say(errorText({ body: { error: 'age_required' } }), 'error'); age.focus(); return; }
    const hid = d.getElementById('derby-join-hidden');
    const btn = d.getElementById('derby-join-btn');
    if (btn.disabled) return;
    btn.disabled = true;
    const r = await this.A.join({ age_confirmed: true, hidden: !!(hid && hid.checked) });
    btn.disabled = false;
    if (!r.ok) { this.say(errorText(r), 'error'); return; }
    if (!(await this.refresh())) { this.say(`You're in as ${r.body.handle}. Reload the page to make your picks.`, 'ok'); return; }
    const first = d.querySelector('#derby-picks input:not([disabled])');
    if (first) first.focus(); // the Join button is gone; carry on where the picks start
    this.say(`You're in as ${r.body.handle}. Make your picks below.`, 'ok');
    await this.loadBoard('week', true);
  }

  picksForm() {
    const d = this.doc, w = this.week, me = w.me;
    const locked = w.locked || this.now() >= w.lock_at;
    const f = el(d, 'form', { class: 'derby-picks', id: 'derby-picks', novalidate: true });
    w.lakes.forEach((lake, i) => {
      const fs = el(d, 'fieldset', { class: 'derby-lake', 'data-lake': lake.key },
        el(d, 'legend', {}, el(d, 'span', { text: lake.name }), i === 0 ? el(d, 'span', { class: 'derby-tag', text: 'Tiebreak lake' }) : null));
      const row = el(d, 'div', { class: 'derby-bands' });
      for (const b of BAND_ORDER) {
        const id = `derby-${lake.key}-${b}`;
        row.append(el(d, 'label', { class: `derby-band derby-band-${b}`, for: id },
          el(d, 'input', { type: 'radio', name: `derby-${lake.key}`, id, value: b, checked: me.picks[lake.key] === b, disabled: locked }),
          el(d, 'span', { class: 'derby-band-label', text: BAND_TEXT[b].label }),
          el(d, 'span', { class: 'derby-band-range', text: BAND_TEXT[b].range })));
      }
      fs.append(row);
      if (locked) {
        const fc = w.forecast_at_lock && w.forecast_at_lock[lake.key];
        const sp = splitLine(w.split && w.split[lake.key]);
        const hasFc = Number.isFinite(fc);
        if (hasFc || sp) fs.append(el(d, 'p', { class: 'muted derby-after' }, hasFc ? 'Forecast at lock: ' : null, hasFc ? sayNum(d, fc) : null, hasFc && sp ? ' · ' : null, sp || null));
      }
      f.append(fs);
    });
    const tb = w.lakes[0];
    f.append(el(d, 'label', { class: 'derby-tiebreak', for: 'derby-tb' },
      `Tiebreak: your weekend score for ${tb.name} (0-100) `,
      el(d, 'input', { type: 'number', id: 'derby-tb', min: '0', max: '100', step: '1', 'aria-describedby': 'derby-msg', inputmode: 'numeric', value: me.tiebreak ?? '', disabled: locked })));
    if (!locked) {
      f.append(el(d, 'button', { class: 'primary', type: 'submit', id: 'derby-save', text: Object.keys(me.picks).length ? 'Update my picks' : 'Save my picks' }));
      f.addEventListener('submit', (e) => { e.preventDefault(); this.save(); });
    } else if (!Object.keys(me.picks).length) {
      f.append(el(d, 'p', { class: 'derby-note', text: 'You didn\'t make picks this week. A new derby opens Monday.' }));
    }
    return f;
  }
  readPicks() {
    const picks = {};
    for (const lake of this.week.lakes) {
      const c = this.doc.querySelector(`input[name="derby-${lake.key}"]:checked`);
      if (c) picks[lake.key] = c.value;
    }
    const raw = this.doc.getElementById('derby-tb').value.trim();
    return { picks, tiebreak: raw === '' ? null : Number(raw) };
  }
  async save() {
    const { picks, tiebreak } = this.readPicks();
    if (!Object.keys(picks).length) { this.say(errorText({ body: { error: 'bad_pick' } }), 'error'); return; }
    if (tiebreak !== null && !(Number.isInteger(tiebreak) && tiebreak >= 0 && tiebreak <= 100)) {
      this.say('The tiebreak is a whole number from 0 to 100.', 'error');
      const tb = this.doc.getElementById('derby-tb');
      tb.setAttribute('aria-invalid', 'true');
      tb.focus();
      return;
    }
    this.doc.getElementById('derby-tb').removeAttribute('aria-invalid');
    const btn = this.doc.getElementById('derby-save');
    if (btn.disabled) return; // Enter in the tiebreak field while a save is on its way
    btn.disabled = true;
    const r = await this.A.save(this.week.week, picks, tiebreak);
    btn.disabled = false;
    if (!r.ok) {
      this.say(errorText(r), 'error');
      if (r.body && (r.body.error === 'locked' || r.body.error === 'bad_week')) await this.refresh();
      return;
    }
    this.week.me.picks = r.body.picks;
    this.week.me.tiebreak = r.body.tiebreak;
    btn.textContent = 'Update my picks';
    this.say(savedLine(this.week.me, Object.keys(r.body.picks).length, this.week.lakes.length), 'ok');
  }
  async setHidden(box) {
    const want = box.checked;
    box.disabled = true;
    const r = await this.A.settings({ hidden: want });
    box.disabled = false;
    if (!r.ok) { box.checked = !want; this.say(errorText(r), 'error'); return; }
    this.week.me.hidden = want;
    this.say(want ? 'You\'re hidden from the leaderboards. You still play and see your own rank.' : 'You\'re back on the leaderboards.', 'ok');
    await this.loadBoard(this.board.kind, true);
  }

  lastWeek(weekId, r) {
    const d = this.doc;
    const box = el(d, 'div', { class: 'derby-last', id: 'derby-last' },
      el(d, 'h3', { text: 'Last week\'s results' }),
      el(d, 'p', { class: 'derby-score', text: resultSummary(r) }));
    const ul = el(d, 'ul', { class: 'derby-results', role: 'list' });
    for (const l of r.lakes || []) ul.append(el(d, 'li', {}, l.result ? sayNum(d, l.result.score) : el(d, 'b', { class: 'derby-num', 'aria-hidden': 'true', text: '–' }),
      el(d, 'span', {}, el(d, 'b', { text: l.name + ': ' }), lakeResultLine(l, false))));
    box.append(ul);
    if (r.share) {
      const share = el(d, 'p', { class: 'derby-share', id: 'derby-share', text: r.share });
      const btn = el(d, 'button', { type: 'button', id: 'derby-copy', text: 'Copy share text', onclick: async () => {
        const ok = await copyText(r.share, this.nav);
        this.say(ok ? 'Copied. Paste it wherever you like.' : 'Select the text above to copy it.', ok ? 'ok' : '');
      } });
      box.append(share, btn);
    }
    return box;
  }

  // ---------- leaderboard ----------
  renderBoardShell() {
    const d = this.doc;
    this.tabs = el(d, 'div', { class: 'derby-tabs', role: 'tablist', 'aria-label': 'Leaderboard' });
    for (const [k, label] of BOARD_TABS) {
      const t = el(d, 'button', { type: 'button', role: 'tab', id: `derby-tab-${k}`, 'aria-controls': 'derby-panel', 'aria-selected': k === this.board.kind ? 'true' : 'false', tabindex: k === this.board.kind ? '0' : '-1', text: label, onclick: () => this.loadBoard(k, true) });
      t.addEventListener('keydown', (e) => this.tabKey(e, k));
      this.tabs.append(t);
    }
    this.list = el(d, 'ol', { class: 'derby-list', id: 'derby-list', role: 'list' }); // role: Safari drops list semantics with list-style none
    this.mine = el(d, 'p', { class: 'derby-mine', id: 'derby-mine' });
    this.more = el(d, 'button', { type: 'button', id: 'derby-more', text: 'Show more', hidden: true, onclick: () => this.loadBoard(this.board.kind, false) });
    this.boardMsg = el(d, 'p', { class: 'muted', id: 'derby-board-msg', role: 'status' });
    this.panel = el(d, 'div', { id: 'derby-panel', role: 'tabpanel', tabindex: '0', 'aria-labelledby': `derby-tab-${this.board.kind}` }, this.mine, this.list, this.more, this.boardMsg);
    this.boardCard.replaceChildren(
      el(d, 'h2', { id: 'derby-board-title', text: 'Derby leaderboard' }),
      el(d, 'p', { class: 'muted', text: 'Screen names and numbers only. Ties share a rank; the tiebreak guess, then the earlier entry, sets the order.' }),
      this.tabs, this.panel);
    this.showBoardGate();
  }
  canSeeBoard() { return !!(this.week.me.joined && this.week.me.can_play); } // the Worker refuses everyone else
  /** Without a board to show there are no tabs, only the reason. */
  showBoardGate() {
    const open = this.canSeeBoard();
    this.tabs.hidden = !open;
    if (!open) {
      this.mine.textContent = ''; this.list.replaceChildren(); this.more.hidden = true;
      this.boardMsg.textContent = this.week.me.can_play ? 'Join the derby to see the leaderboards.' : 'The leaderboards are for members who can play.';
    }
  }
  tabKey(e, k) {
    const keys = BOARD_TABS.map((t) => t[0]);
    const i = keys.indexOf(k);
    const j = e.key === 'ArrowRight' ? (i + 1) % keys.length : e.key === 'ArrowLeft' ? (i - 1 + keys.length) % keys.length : e.key === 'Home' ? 0 : e.key === 'End' ? keys.length - 1 : -1;
    if (j < 0) return;
    e.preventDefault();
    this.doc.getElementById(`derby-tab-${keys[j]}`).focus();
    this.loadBoard(keys[j], true);
  }
  async loadBoard(kind, reset) {
    this.showBoardGate();
    if (!this.canSeeBoard()) return;
    const d = this.doc, load = ++this.loads;
    if (reset) this.board = { kind, offset: 0, rows: [], total: 0, me: null };
    for (const [k] of BOARD_TABS) {
      const t = d.getElementById(`derby-tab-${k}`);
      t.setAttribute('aria-selected', k === kind ? 'true' : 'false');
      t.tabIndex = k === kind ? 0 : -1;
    }
    this.panel.setAttribute('aria-labelledby', `derby-tab-${kind}`);
    const r = await this.A.board(kind, { offset: this.board.offset });
    if (load !== this.loads) return; // another tab (or a second "Show more") was tapped meanwhile
    if (!r.ok) {
      if (reset) { this.mine.textContent = ''; this.list.replaceChildren(); this.more.hidden = true; } // never the other tab's rows
      this.boardMsg.textContent = errorText(r);
      return;
    }
    const shown = this.board.rows.length, byMore = d.activeElement === this.more;
    const b = r.body;
    this.board.rows.push(...b.rows);
    this.board.total = b.total;
    this.board.me = b.me;
    this.board.offset += b.rows.length;
    this.renderBoard(b);
    // The button just went away under the keyboard: continue at the first new row.
    if (byMore && this.more.hidden && this.list.children[shown]) { const li = this.list.children[shown]; li.tabIndex = -1; li.focus(); }
  }
  renderBoard(b) {
    const d = this.doc, myHandle = this.week.me.handle;
    this.list.replaceChildren();
    for (const row of this.board.rows) {
      const mine = row.handle === myHandle;
      const li = el(d, 'li', { class: mine ? 'derby-row me' : 'derby-row' },
        el(d, 'span', { class: 'derby-rank', text: rankText(row) }),
        this.handleCell(row.handle),
        el(d, 'span', { class: 'derby-pts', text: `${row.points} pts` }));
      if (!mine) li.append(el(d, 'button', { type: 'button', class: 'derby-report', 'aria-label': `Report the name ${row.handle}`, text: 'Report', onclick: (e) => this.reportFlow(li, row.handle, e.target) }));
      this.list.append(li);
    }
    const m = this.board.me;
    this.mine.textContent = m ? (m.hidden ? `You'd be #${m.rank} with ${m.points} pts (you're hidden from the board).` : `You: #${m.rank}, ${m.points} pts.`) : '';
    this.more.hidden = !b.rows.length || this.board.offset >= this.board.total;
    this.boardMsg.textContent = boardLine({ kind: this.board.kind, id: b.id, total: this.board.total });
  }
  /** "Tim#4821": the name may wrap, the number never breaks apart. */
  handleCell(handle) {
    const i = handle.lastIndexOf('#');
    if (i < 0) return el(this.doc, 'span', { class: 'derby-handle', text: handle });
    return el(this.doc, 'span', { class: 'derby-handle' }, handle.slice(0, i), el(this.doc, 'span', { class: 'derby-disc', text: handle.slice(i) }));
  }
  reportFlow(li, handle, btn) {
    const d = this.doc;
    if (li.querySelector('.derby-report-box')) return;
    const box = el(d, 'div', { class: 'derby-report-box', role: 'group', 'aria-label': `Report ${handle}` },
      el(d, 'span', { text: `Report the name ${handle}? Tim reviews every report.` }));
    const go = el(d, 'button', { type: 'button', class: 'primary', text: 'Report', onclick: async () => {
      go.disabled = true;
      const r = await this.A.report(handle);
      box.replaceChildren(el(d, 'span', { role: 'status', text: r.ok ? 'Thanks. The report was sent.' : errorText(r) }));
    } });
    const no = el(d, 'button', { type: 'button', text: 'Cancel', onclick: () => { box.remove(); btn.focus(); } });
    box.append(go, no);
    li.append(box);
    go.focus();
  }
  destroy() { if (this.tick) this.timers.clearInterval(this.tick); this.card.remove(); this.boardCard.remove(); }
}

// ======================================================================= bite page
export class DerbyHook {
  constructor(doc, A, now = () => Date.now()) { this.doc = doc; this.A = A; this.now = now; }
  async mount() {
    const r = await this.A.week();
    if (!r.ok || !Array.isArray(r.body.lakes) || r.body.locked) return false;
    this.week = r.body;
    const d = this.doc;
    addStyles(d);
    this.line = el(d, 'p', { class: 'derby-hook', id: 'derby-hook', hidden: true });
    d.getElementById('going').after(this.line);
    this.update();
    const Obs = d.defaultView && d.defaultView.MutationObserver;
    if (Obs) {
      this.obs = new Obs(() => this.update());
      this.obs.observe(d.getElementById('table'), { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    return true;
  }
  selectedKey() {
    const b = this.doc.querySelector('#table button.row.sel');
    return b ? b.dataset.key : null;
  }
  update() {
    const key = this.selectedKey();
    const lake = this.week.lakes.find((l) => l.key === key);
    if (!lake || this.now() >= this.week.lock_at) { this.line.hidden = true; return; } // also when the lock passes under an open page
    const d = this.doc;
    this.line.replaceChildren(
      el(d, 'span', { text: `${lake.name} is in this week's Conditions Derby. ` }),
      el(d, 'a', { href: 'pass.html#derby-card', text: 'Make your pick' }));
    this.line.hidden = false;
  }
}
