// "Anglers heading here": the quiet one-line count on the public lake pages (lake/az/<slug>/), plus the
// "I'm going" control for signed-in web pass / trial members. Docs: docs/SOCIAL-COUNTS.md, SOCIAL.md.
//
// OFF unless PAID_CONFIG.SOCIAL_PLANS is true (and the Worker var SOCIAL_PLANS = "on"). The lake pages
// do not even load this file while the flag is off: scripts/anglers_hook.py adds the <script> tag to the
// published copy (_site) only when the flag is on, so the shipped pages stay byte-identical. If it is
// loaded anyway with the flag off, it returns before touching the page or the network.
//
// Reads the anonymous public counts (GET /plans/public: no token, no cookie, exact numbers only at 3+).
// Nothing is shown under 3, and nothing is shown at all when the Worker is off, slow or unreachable.
import { PAID_CONFIG } from './paid-config.js';
import { plansOn, fetchMine, markGoing, cancelGoing, refusalText } from './plans.js';
import { getToken, passState } from './pass.js';

export const MIN_PUBLIC = 3;

// Public lake page slug -> plan lake key (worker/src/plans.js PLAN_LAKES).
const SLUG_TO_LAKE = { 'lake-pleasant': 'pleasant' };
export function lakeFromPath(pathname) {
  const m = /^\/lake\/az\/([a-z0-9-]+)\/?(?:index\.html)?$/.exec(pathname || '');
  return m ? SLUG_TO_LAKE[m[1]] || m[1] : null;
}

const addDays = (date, n) => {
  const t = new Date(date + 'T12:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const weekday = (date) => new Date(date + 'T12:00:00Z').getUTCDay(); // 0 Sun .. 6 Sat
const goodCount = (n) => Number.isInteger(n) && n >= MIN_PUBLIC;
export const dayLabel = (date, today) => date === today ? 'Today' : date === addDays(today, 1) ? 'Tomorrow'
  : new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** The one most useful moment for this lake: today, else tomorrow, else this weekend.
 *  Returns {n, when} or null. "This weekend" is the bigger of the coming Sat / Sun (never their sum:
 *  one angler may plan both days, so a sum could overstate the crowd). */
export function pickMoment(pub, lake) {
  const days = (pub && pub.days) || {};
  const today = pub && pub.today;
  if (!today || !lake) return null;
  const at = (d) => { const n = (days[d] || {})[lake]; return goodCount(n) ? n : 0; };
  const tomorrow = addDays(today, 1);
  if (at(today)) return { n: at(today), when: 'today' };
  if (at(tomorrow)) return { n: at(tomorrow), when: 'tomorrow' };
  const wd = weekday(today);
  const sat = addDays(today, wd === 6 ? 7 : 6 - wd); // the coming Saturday (next week's when today is Sat)
  const wk = Math.max(...[sat, addDays(sat, 1)].filter((d) => d !== today && d !== tomorrow).map(at), 0);
  return wk ? { n: wk, when: 'this weekend' } : null;
}

/** "5 anglers heading here this weekend" (or "... heading to Saguaro ..." with a name); '' = show nothing. */
export function anglersLine(pub, lake, name) {
  const m = pickMoment(pub, lake);
  return m ? `${m.n} anglers heading ${name ? 'to ' + name : 'here'} ${m.when}` : '';
}

let cached = null;
/** GET /plans/public once per page (the Worker and the edge cache it for 5 minutes). null on any failure. */
export function loadPublic(cfg = PAID_CONFIG, f = globalThis.fetch) {
  if (!plansOn(cfg)) return Promise.resolve(null);
  if (!cached) {
    cached = f(cfg.WORKER_BASE.replace(/\/$/, '') + '/plans/public', { method: 'GET', credentials: 'omit' })
      .then((r) => (r && r.ok ? r.json() : null))
      .then((j) => (j && j.v === 1 && j.days ? j : null))
      .catch(() => null);
  }
  return cached;
}
export const _resetCache = () => { cached = null; };

const LINE_CSS = 'margin:10px 0 0;font-size:.86rem;color:var(--muted,#9aa7b4);line-height:1.5';
const BTN_CSS = 'margin-left:8px;min-height:44px;padding:8px 14px;border-radius:999px;border:1px solid rgba(245,180,76,.45);'
  + 'background:transparent;color:#ffc56b;font:600 12px/1.6 system-ui,sans-serif;cursor:pointer';

/** Where the line goes: inside the "Today's live conditions" card, after the facts list. */
function anchor(doc) {
  const stats = doc.getElementById('live-stats');
  return stats || doc.querySelector('.card.live') || doc.querySelector('p.lead');
}

/** Render (or re-render) the line and, for members, the control. Returns the host element or null. */
export async function mountLakeLine(doc = document, opts = {}) {
  const cfg = opts.cfg || PAID_CONFIG;
  if (!plansOn(cfg)) return null; // flag off: no DOM change, no request
  const lake = opts.lake || lakeFromPath(doc.defaultView && doc.defaultView.location.pathname);
  const at = anchor(doc);
  if (!lake || !at) return null;
  const pub = await (opts.load || (() => loadPublic(cfg)))();
  const member = ['paid', 'trial'].includes(passState(opts.token !== undefined ? opts.token : getToken(), opts.nowMs).state);
  const text = anglersLine(pub, lake);
  if (!text && !member) return null; // nothing to say: the page stays exactly as it was
  let host = doc.querySelector('p.b4u-anglers');
  if (!host) {
    host = doc.createElement('p');
    host.className = 'b4u-anglers';
    host.style.cssText = LINE_CSS;
    host.setAttribute('aria-live', 'polite');
    at.after(host);
  }
  host.textContent = text;
  if (member) await mountControl(doc, host, lake, pub, opts);
  if (!host.textContent && !host.childElementCount) { host.remove(); return null; }
  return host;
}

/** "I'm going" for members: pick a day (today .. +6), or see your plan here with Cancel. */
async function mountControl(doc, host, lake, pub, opts) {
  const api = opts.api || { fetchMine, markGoing, cancelGoing };
  const mineR = await api.fetchMine().catch(() => null);
  if (!mineR || !mineR.ok) return; // Worker off or signed out elsewhere: the line alone
  const today = (pub && pub.today) || new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);
  const plans = (mineR.body && mineR.body.plans) || [];
  const mineHere = plans.find((p) => p.lake === lake);
  const span = doc.createElement('span');
  span.className = 'b4u-going-ctl';
  const reload = async (msg) => {
    _resetCache();
    const again = await mountLakeLine(doc, opts);
    if (msg && again) { const n = doc.createElement('span'); n.className = 'b4u-going-msg'; n.textContent = ' ' + msg; again.appendChild(n); }
  };
  if (mineHere) {
    const you = doc.createElement('span');
    you.textContent = `${host.textContent ? ' · ' : ''}You're going ${dayLabel(mineHere.date, today).replace(/^(Today|Tomorrow)$/, (s) => s.toLowerCase())} ✓`;
    const cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'b4u-going-cancel';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = BTN_CSS;
    cancel.onclick = async () => {
      cancel.disabled = true;
      const r = await api.cancelGoing(mineHere.date).catch(() => null);
      await reload(r && r.ok ? '' : refusalText(r ? r.status : 0, r && r.body));
    };
    span.append(you, cancel);
  } else {
    const sel = doc.createElement('select');
    sel.className = 'b4u-going-day';
    sel.setAttribute('aria-label', "I'm going: pick a day");
    sel.style.cssText = BTN_CSS + ';background:var(--surface,#13202e);color-scheme:dark';
    sel.add(new (doc.defaultView.Option)("I'm going…", ''));
    for (let i = 0; i < 7; i++) { const d = addDays(today, i); sel.add(new (doc.defaultView.Option)(dayLabel(d, today), d)); }
    sel.onchange = async () => {
      if (!sel.value) return;
      sel.disabled = true;
      const r = await api.markGoing(lake, sel.value).catch(() => null);
      await reload(r && r.ok ? '' : refusalText(r ? r.status : 0, r && r.body));
    };
    span.append(sel);
  }
  host.appendChild(span);
}

/** Paid pages with a lake picker (3D viewer): append " · 5 anglers heading here today" to a one-line
 *  summary element. Flag off or nothing at 3+: the element is left exactly as it was. */
export async function appendLakeChip(el, lake, opts = {}) {
  const cfg = opts.cfg || PAID_CONFIG;
  if (!el || !plansOn(cfg)) return '';
  const ticket = (appendLakeChip.n = (appendLakeChip.n || 0) + 1);
  const pub = await (opts.load || (() => loadPublic(cfg)))();
  const text = anglersLine(pub, lake);
  if (!text || ticket !== appendLakeChip.n) return ''; // a newer lake was picked meanwhile
  const old = el.querySelector('.b4u-anglers-chip');
  if (old) old.remove();
  const span = el.ownerDocument.createElement('span');
  span.className = 'b4u-anglers-chip';
  span.style.cssText = 'color:var(--muted,#9aa7b4)';
  span.textContent = ' · ' + text;
  el.appendChild(span);
  return text;
}

if (typeof document !== 'undefined' && !globalThis.__B4U_ANGLERS_NO_AUTORUN) {
  const run = () => { mountLakeLine(document).catch(() => {}); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
}
