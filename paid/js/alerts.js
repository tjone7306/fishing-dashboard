// "Your lake turned on" alerts: the web UI (docs/SOCIAL-ALERTS.md). Loaded only by paid/js/alerts-boot.js,
// and only when PAID_CONFIG.SOCIAL_ALERTS is true. Signed-out visitors and accounts that can't have alerts
// see nothing at all.
//
//  - bite.html: a bell button on the lake card ("Alert me when it turns on" / "Alert on: 70+") that opens a
//    small inline panel: how good (threshold), how (email / this browser), Save, Remove. It follows the lake
//    picked in the table. #lake=<key> in the URL (the link in every alert) selects that lake.
//  - pass.html: a "Lake alerts" card after the pass status: every alert (threshold, how, pause, remove),
//    add a lake, quiet hours, pause all, browser notifications on/off, send a test, stop all.
// Every string from the Worker is inserted with textContent.
import { PAID_CONFIG } from './paid-config.js';
import {
  alertsOn, alertsSignedIn, alertsApi, errorText, thresholdOptions, halfHours, quietText, bellText, subFor, lakeName,
  channelsText, pushSupported, enablePush, disablePush, pushActive,
} from './alerts-core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_BELL = 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0';
const PRIVACY = 'Alerts go only to you. We never sell or share your email or anything else, and every alert has a one-tap way to stop it.';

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
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '18', height: '18', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  const p = doc.createElementNS(SVG_NS, 'path');
  for (const [k, v] of Object.entries({ d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) p.setAttribute(k, v);
  s.append(p);
  return s;
}
function select(doc, id, options, value) {
  const s = el(doc, 'select', { id });
  for (const o of options) s.append(el(doc, 'option', { value: String(o.value), text: o.label }));
  s.value = String(value);
  return s;
}

/** Mount on `doc`. Returns the controller, or null (flag off, signed out, not allowed). */
export async function mountAlerts(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  if (!alertsOn(cfg)) return null;
  if (!(opts.signedIn !== undefined ? opts.signedIn : alertsSignedIn())) return null;
  const api = opts.api || alertsApi();
  const me = await api.me();
  if (!me.ok || !me.body.can_subscribe) return null;
  const ui = new AlertsUI(doc, api, me.body, { win: opts.win || doc.defaultView || globalThis });
  ui.mount();
  return ui;
}

export class AlertsUI {
  constructor(doc, api, me, o) { this.doc = doc; this.api = api; this.me = me; this.o = o; this.lake = null; }

  mount() {
    const d = this.doc;
    if (!d.getElementById('b4u-alerts-css')) d.head.append(el(d, 'link', { id: 'b4u-alerts-css', rel: 'stylesheet', href: './css/alerts.css' }));
    if (d.getElementById('lakename')) this.bitePage();
    if (d.getElementById('status-card')) this.passCard();
  }
  async refresh() {
    const r = await this.api.me();
    if (r.ok) this.me = r.body;
    return r.ok;
  }
  pushReady() { return !!(this.me.channels && this.me.channels.push && this.me.push.vapid_public_key && pushSupported(this.o.win)); }

  // ---------- bite page: the bell ----------
  bitePage() {
    const d = this.doc;
    const h2 = d.getElementById('lakename').closest('h2');
    this.bell = el(d, 'button', { type: 'button', class: 'b4u-alert-bell', id: 'b4u-alert-bell', 'aria-expanded': 'false', 'aria-controls': 'b4u-alert-panel', onclick: () => this.togglePanel() },
      icon(d, ICON_BELL), el(d, 'span', { class: 'b4u-alert-bell-text' }));
    this.panel = el(d, 'div', { class: 'b4u-alert-panel', id: 'b4u-alert-panel', role: 'group', 'aria-label': 'Lake alert', hidden: true });
    this.status = el(d, 'p', { class: 'b4u-alert-status', role: 'status', 'aria-live': 'polite' });
    h2.after(this.bell, this.panel, this.status);
    const table = d.getElementById('table');
    const sync = () => {
      const sel = table && table.querySelector('button.row.sel');
      const key = sel ? sel.getAttribute('data-key') : null;
      if (key && key !== this.lake) { this.lake = key; this.closePanel(); this.status.textContent = ''; this.renderBell(); }
    };
    this.deepLink(table);
    if (table && this.o.win.MutationObserver) new this.o.win.MutationObserver(sync).observe(table, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    sync();
    this.renderBell();
  }
  /** #lake=<key> (the link in every alert): pick that lake once the table has rendered. */
  deepLink(table) {
    const m = /(?:^#|&)lake=([a-z]{3,12})(?:&|$)/.exec((this.o.win.location && this.o.win.location.hash) || '');
    if (!m || !table) return;
    const want = m[1];
    const tryPick = () => {
      const b = table.querySelector(`button.row[data-key="${want}"]`);
      if (!b) return false;
      if (!b.classList.contains('sel')) b.click();
      return true;
    };
    if (tryPick() || !this.o.win.MutationObserver) return;
    const mo = new this.o.win.MutationObserver(() => { if (tryPick()) mo.disconnect(); });
    mo.observe(table, { childList: true });
  }
  renderBell() {
    if (!this.bell) return;
    const has = !!this.lake && this.me.lakes.some((l) => l.key === this.lake);
    this.bell.hidden = !has;
    if (!has) return;
    const t = bellText(subFor(this.me, this.lake), lakeName(this.me, this.lake));
    this.bell.querySelector('.b4u-alert-bell-text').textContent = t.text;
    this.bell.setAttribute('aria-label', t.label);
    this.bell.classList.toggle('on', t.on);
  }
  togglePanel() { if (this.panel.hidden) this.openPanel(); else this.closePanel(); }
  closePanel() { if (!this.panel) return; this.panel.hidden = true; this.bell.setAttribute('aria-expanded', 'false'); }
  openPanel() {
    const d = this.doc;
    const sub = subFor(this.me, this.lake);
    const name = lakeName(this.me, this.lake);
    const thr = select(d, 'b4u-alert-threshold', thresholdOptions(this.me), sub ? sub.threshold : this.me.threshold.default);
    const chosen = new Set(sub ? sub.channels : ['email']);
    const box = (id, ch, label, enabled) => {
      const i = el(d, 'input', { type: 'checkbox', id, disabled: !enabled });
      i.checked = enabled && chosen.has(ch);
      return { i, row: el(d, 'label', { class: 'switch', for: id }, i, ' ', label) };
    };
    const em = box('b4u-alert-email', 'email', 'Email me', !!this.me.channels.email);
    const pu = box('b4u-alert-push', 'push', 'Notify this browser', this.pushReady());
    const err = el(d, 'p', { class: 'b4u-alert-err', role: 'alert' });
    const save = el(d, 'button', { type: 'button', class: 'primary', onclick: async () => {
      const channels = [em.i.checked && 'email', pu.i.checked && 'push'].filter(Boolean);
      if (!channels.length) { err.textContent = 'Pick email, this browser, or both.'; return; }
      save.disabled = true;
      if (pu.i.checked) {
        const p = await enablePush(this.api, this.me.push.vapid_public_key, this.o.win).catch(() => ({ ok: false }));
        if (!p.ok) { save.disabled = false; err.textContent = p.reason === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : 'This browser could not turn on notifications.'; return; }
      }
      const b = { threshold: Number(thr.value), channels };
      const r = sub ? await this.api.update(sub.id, { ...b, paused: false }) : await this.api.create({ lake: this.lake, ...b });
      save.disabled = false;
      if (!r.ok) { err.textContent = errorText(r); return; }
      await this.refresh();
      this.closePanel(); this.renderBell();
      this.status.textContent = `Done. We'll tell you when ${name} reaches ${b.threshold}.`;
      this.bell.focus();
    } }, sub ? 'Save' : 'Turn on alert');
    const remove = sub && el(d, 'button', { type: 'button', onclick: async () => {
      const r = await this.api.remove(sub.id);
      if (!r.ok) { err.textContent = errorText(r); return; }
      await this.refresh();
      this.closePanel(); this.renderBell();
      this.status.textContent = `${name} alert removed.`;
      this.bell.focus();
    } }, 'Remove alert');
    this.panel.textContent = '';
    this.panel.append(
      el(d, 'p', { class: 'b4u-alert-lead', text: `Tell me when ${name}'s bite score reaches` }),
      el(d, 'label', { for: 'b4u-alert-threshold', class: 'b4u-alert-sr', text: 'Bite score' }), thr,
      em.row, pu.row,
      !this.pushReady() && this.me.channels.push && !pushSupported(this.o.win) ? el(d, 'p', { class: 'muted', text: 'This browser cannot show notifications. On iPhone, add b4u.fish to your Home Screen first.' }) : null,
      err,
      el(d, 'div', { class: 'b4u-alert-actions' }, save, remove || null, el(d, 'button', { type: 'button', onclick: () => { this.closePanel(); this.bell.focus(); } }, 'Cancel')),
      el(d, 'p', { class: 'muted', text: `One alert when it crosses the line, not every hour. At most ${this.me.limits.alerts_per_day} a day. ${quietText(this.me.prefs.quiet)}; change that on your pass page.` }),
    );
    this.panel.hidden = false;
    this.bell.setAttribute('aria-expanded', 'true');
    thr.focus();
  }

  // ---------- pass page: the "Lake alerts" card ----------
  passCard() {
    const d = this.doc;
    this.card = el(d, 'section', { class: 'card b4u-alerts-card', id: 'alerts', 'aria-labelledby': 'b4u-alerts-h' });
    d.getElementById('status-card').after(this.card);
    this.renderCard();
    const hash = (this.o.win.location && this.o.win.location.hash) || '';
    if (hash === '#alerts' && this.card.scrollIntoView) this.card.scrollIntoView();
  }
  async renderCard(msg = '') {
    const d = this.doc, me = this.me;
    const c = this.card;
    c.textContent = '';
    const say = el(d, 'p', { class: 'b4u-alert-status', role: 'status', 'aria-live': 'polite', text: msg });
    const act = async (fn, done) => { const r = await fn(); if (!r.ok) { say.textContent = errorText(r); return; } await this.refresh(); this.renderCard(done); };
    c.append(el(d, 'h2', { id: 'b4u-alerts-h' }, icon(d, ICON_BELL), ' Lake alerts'),
      el(d, 'p', { class: 'muted', text: 'Get one heads-up when a lake turns on: its bite score for today (from 3 PM, tomorrow) reaches the number you pick.' }));
    // list
    const list = el(d, 'ul', { class: 'b4u-alerts-list' });
    for (const s of me.subscriptions) {
      const nm = lakeName(me, s.lake);
      const thr = select(d, `b4u-alert-t-${s.id}`, thresholdOptions(me), s.threshold);
      thr.setAttribute('aria-label', `${nm}: bite score`);
      thr.addEventListener('change', () => act(() => this.api.update(s.id, { threshold: Number(thr.value) }), `${nm}: alert at ${thr.value}+.`));
      list.append(el(d, 'li', { class: 'b4u-alerts-row' + (s.paused ? ' paused' : '') },
        el(d, 'span', { class: 'b4u-alerts-lake' }, el(d, 'b', { text: nm }), el(d, 'span', { class: 'muted', text: ` ${channelsText(s.channels)}${s.paused ? ', paused' : ''}` })),
        thr,
        el(d, 'button', { type: 'button', 'aria-label': `${s.paused ? 'Resume' : 'Pause'} ${nm} alert`, onclick: () => act(() => this.api.update(s.id, { paused: !s.paused }), `${nm} alert ${s.paused ? 'resumed' : 'paused'}.`) }, s.paused ? 'Resume' : 'Pause'),
        el(d, 'button', { type: 'button', 'aria-label': `Remove ${nm} alert`, onclick: () => act(() => this.api.remove(s.id), `${nm} alert removed.`) }, 'Remove')));
    }
    if (!me.subscriptions.length) list.append(el(d, 'li', { class: 'muted', text: 'No lake alerts yet. Add one below, or tap the bell on a lake in Bite scores.' }));
    c.append(list);
    // add
    const free = me.lakes.filter((l) => !subFor(me, l.key));
    if (free.length && me.subscriptions.length < me.limits.max_subscriptions) {
      const lk = select(d, 'b4u-alert-add-lake', free.map((l) => ({ value: l.key, label: l.name })), free[0].key);
      const th = select(d, 'b4u-alert-add-t', thresholdOptions(me), me.threshold.default);
      c.append(el(d, 'form', { class: 'b4u-alerts-add', onsubmit: (e) => { e.preventDefault(); act(() => this.api.create({ lake: lk.value, threshold: Number(th.value), channels: this.defaultChannels() }), `Alert added for ${lakeName(me, lk.value)}.`); } },
        el(d, 'label', { for: 'b4u-alert-add-lake', text: 'Add a lake' }), lk,
        el(d, 'label', { for: 'b4u-alert-add-t', text: 'When the bite score reaches' }), th,
        el(d, 'button', { type: 'submit', class: 'primary' }, 'Add alert')));
    }
    // how
    const how = el(d, 'div', { class: 'b4u-alerts-how' }, el(d, 'h3', { text: 'How you hear about it' }));
    how.append(el(d, 'p', { class: 'muted', text: me.channels.email ? 'Email goes to the address you sign in with.' : 'Email is not available for this account.' }));
    if (me.channels.push) {
      const on = await pushActive(this.o.win);
      if (!pushSupported(this.o.win)) how.append(el(d, 'p', { class: 'muted', text: 'This browser cannot show notifications. On iPhone, add b4u.fish to your Home Screen first.' }));
      else how.append(el(d, 'button', { type: 'button', id: 'b4u-alert-push-toggle', 'aria-pressed': on ? 'true' : 'false', onclick: async () => {
        if (on) { await disablePush(this.api, this.o.win); await this.refresh(); return this.renderCard('Notifications are off on this browser.'); }
        const p = await enablePush(this.api, me.push.vapid_public_key, this.o.win).catch(() => ({ ok: false }));
        if (!p.ok) { say.textContent = p.reason === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : 'This browser could not turn on notifications.'; return; }
        const upd = me.subscriptions.filter((s) => !s.channels.includes('push'));
        for (const s of upd) await this.api.update(s.id, { channels: [...s.channels, 'push'] });
        await this.refresh();
        this.renderCard('Notifications are on for this browser.');
      } }, on ? 'Turn off notifications on this browser' : 'Turn on notifications on this browser'));
    }
    const tests = el(d, 'div', { class: 'b4u-alert-actions' });
    if (me.channels.email) tests.append(el(d, 'button', { type: 'button', onclick: async () => { const r = await this.api.test('email'); say.textContent = r.ok && r.body.sent ? 'Test email sent.' : errorText(r); } }, 'Send me a test email'));
    if (me.channels.push && pushSupported(this.o.win)) tests.append(el(d, 'button', { type: 'button', onclick: async () => { const r = await this.api.test('push'); say.textContent = r.ok && r.body.sent ? 'Test notification sent.' : r.ok ? 'Turn on notifications on this browser first.' : errorText(r); } }, 'Send a test notification'));
    how.append(tests);
    c.append(how);
    // quiet hours + pause all
    const q = me.prefs.quiet;
    const qOn = el(d, 'input', { type: 'checkbox', id: 'b4u-alert-quiet-on' });
    qOn.checked = !!q;
    const qs = select(d, 'b4u-alert-quiet-start', halfHours(), q ? q.start : 1260);
    const qe = select(d, 'b4u-alert-quiet-end', halfHours(), q ? q.end : 360);
    const saveQuiet = () => act(() => this.api.prefs({ quiet: qOn.checked ? { start: Number(qs.value), end: Number(qe.value) } : null }), 'Quiet hours saved.');
    qOn.addEventListener('change', saveQuiet); qs.addEventListener('change', saveQuiet); qe.addEventListener('change', saveQuiet);
    qs.disabled = qe.disabled = !qOn.checked;
    const pause = el(d, 'input', { type: 'checkbox', id: 'b4u-alert-pause' });
    pause.checked = !!me.prefs.paused;
    pause.addEventListener('change', () => act(() => this.api.prefs({ paused: pause.checked }), pause.checked ? 'All alerts paused.' : 'Alerts are back on.'));
    c.append(el(d, 'div', { class: 'b4u-alerts-quiet' },
      el(d, 'label', { class: 'switch', for: 'b4u-alert-quiet-on' }, qOn, ' Quiet hours (Arizona time)'),
      el(d, 'div', { class: 'b4u-alerts-times' }, el(d, 'label', { for: 'b4u-alert-quiet-start', text: 'From' }), qs, el(d, 'label', { for: 'b4u-alert-quiet-end', text: 'to' }), qe),
      el(d, 'p', { class: 'muted', text: 'An alert that lands in quiet hours waits until they end.' }),
      el(d, 'label', { class: 'switch', for: 'b4u-alert-pause' }, pause, ' Pause all alerts')));
    if (me.subscriptions.length) c.append(el(d, 'button', { type: 'button', onclick: () => act(() => this.api.stopAll(), 'All lake alerts removed.') }, 'Stop all alerts'));
    c.append(say, el(d, 'p', { class: 'muted', text: `At most ${me.limits.alerts_per_day} alerts a day. ${PRIVACY}` }));
  }
  defaultChannels() {
    const ch = [];
    if (this.me.channels.email) ch.push('email');
    if (this.me.push && this.me.push.devices > 0 && this.me.channels.push) ch.push('push');
    return ch.length ? ch : ['email'];
  }
}
