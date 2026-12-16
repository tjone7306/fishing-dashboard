// b4u.fish gated core lake data on the free pages (docs/GATED-DATA.md).
//
// OFF unless PAID_CONFIG.GATE_CORE_LAKE_DATA is true. While it is false no page even loads this file:
// scripts/gated_hook.py adds the tag (plus the CSS and the prompt card) to the published copies of
// index.html and lake/az/<slug>/ only when the flag is on. Loaded anyway with the flag off, it returns
// before touching the page or the network.
//
// With the flag on, the hook's CSS keeps the data sections hidden and its static card shows the trial
// prompt, so a page without JavaScript, or where this file fails to load, is never blank. Then:
//   no token           the prompt stays (no request is made);
//   token accepted     data comes from the Worker, the card goes away, the sections appear;
//   token refused      the card says why (trial ended, pass ended, signed out, ...) with the right link;
//   Worker unreachable a signed-in member sees the copy already in the page, if it still has one, else
//                      a "try again" card.
// Free for everyone: lake names, the bite word, weather alerts, lake closure notes, directions, guides.
import { PAID_CONFIG } from './paid-config.js';
import { getToken, passState, signedOutReason, noteAuthFailure, authedFetch, readPayload, refreshPass, DEVICE_REMOVED_MESSAGE } from './pass.js';
import { ctaTarget, placeholderBox } from './placeholders.js';

export const READY_CLASS = 'b4u-data-ok';  // on <html>: the hook's CSS stops hiding the data sections
export const CARD_ID = 'b4u-gated-card';   // scripts/gated_hook.py writes the static version
const TIMEOUT_MS = 12000;
const PASS = '/paid/pass.html';

export const gateOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.GATE_CORE_LAKE_DATA === true);

/** The hook adds the card only when the flag was on for this deploy, so a page with the card is gated even if
 *  paid-config.js came from an older copy (service worker or CDN cache): otherwise a member would look at the
 *  locked card on the first visit after the switch. Only the page's own start uses this. */
export const liveConfig = (doc, cfg = PAID_CONFIG) => (card(doc) ? { ...cfg, GATE_CORE_LAKE_DATA: true } : cfg);

/** {kind: 'home'} | {kind: 'lake', slug} | null (not a gated page). */
export function pageFrom(pathname) {
  if (pathname === '/' || pathname === '/index.html') return { kind: 'home' };
  const m = /^\/lake\/az\/([a-z0-9-]+)\/?(?:index\.html)?$/.exec(pathname || '');
  return m && m[1] !== 'index' ? { kind: 'lake', slug: m[1] } : null;
}

// ---------- prompt ----------
const WHAT = 'Water level, inflow and outflow, air temperature, bite score and the hourly forecast.';
/** Card copy for a refusal reason (worker/src/lakedata.js) or a local state. link null = the trial link. */
export function promptFor(reason, cfg = PAID_CONFIG) {
  const signin = { href: PASS, text: 'Sign in' };
  switch (reason) {
    case 'trial_ended': return { title: 'Your free trial has ended', text: `${WHAT} Keep all of it for ${cfg.PRICE_TEXT}.`, link: { href: PASS + '#buy', text: `Keep it for ${cfg.PRICE_TEXT}` } };
    case 'pass_ended': return { title: 'Your pass has ended', text: WHAT, link: { href: PASS, text: 'Renew or restore' } };
    case 'signin': return { title: 'Please sign in again', text: 'Your sign-in on this browser has run out. We email you a link, no password needed.', link: signin };
    case 'device_removed': return { title: 'Please sign in again', text: DEVICE_REMOVED_MESSAGE + '.', link: signin };
    case 'unavailable': return { title: 'Lake data is not loading right now', text: 'Your pass is fine. Please try again in a minute.', link: { href: '', text: 'Try again' } };
    default: return { title: "Today's lake data", text: WHAT, link: null, restore: true };
  }
}

/** Worker refusal -> prompt reason. 401 "expired" is an old sign-in on a live pass; 402 "expired" is an ended pass. */
export function reasonOf(status, body) {
  const r = body && body.reason;
  if (status === 402) return r === 'trial_ended' ? 'trial_ended' : r === 'expired' ? 'pass_ended' : 'no_pass';
  if (status === 401) return r === 'device_removed' ? 'device_removed' : 'signin';
  return 'unavailable';
}

function card(doc) { return doc.getElementById(CARD_ID); }
export function showPrompt(doc, reason, cfg = PAID_CONFIG, nav = globalThis.navigator) {
  const host = card(doc);
  if (!host) return null;
  const p = promptFor(reason, cfg);
  const box = placeholderBox(doc, p, p.link && reason !== 'trial_ended' ? 'web-pass' : ctaTarget(nav, cfg), cfg, p.link);
  if (p.restore) {
    const a = doc.createElement('a');
    a.href = PASS; a.textContent = 'Already have a pass? Sign in';
    a.style.cssText = 'display:block;margin-top:8px;font-size:14px;color:#eaf1f8;text-decoration:underline';
    box.append(a);
  }
  host.replaceChildren(box);
  host.hidden = false;
  return box;
}

// ---------- air temperature "now" ----------
// Same honesty rules as B4UAirNow in index.html: a station reading is "now" for 90 minutes at most, then
// the forecast hour that contains now (labelled), then a dash. Never an old number without saying so.
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const phx = (ms) => new Date(ms - 7 * 3600e3); // Arizona, UTC-7 all year
export function clock(ms, minutes = true) {
  const d = phx(ms), h = d.getUTCHours();
  return `${h % 12 || 12}${minutes ? ':' + String(d.getUTCMinutes()).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`;
}
export function airNow(lake, nowMs) {
  const air = lake.air || {}, o = air.observed || {}, st = air.station || {};
  const at = Date.parse(o.time);
  if (num(o.temp_f) !== null && nowMs - at <= 90 * 60e3) {
    const mi = num(st.distance_mi);
    return { text: `${Math.round(o.temp_f)}°`, label: `${clock(at)}${st.name ? ` · ${st.name}` : ''}${mi === null ? '' : `, ${Math.round(mi)} mi`}` };
  }
  const h = (lake.hourly || []).find((x) => { const t = Date.parse(x.time); return num(x.temp_f) !== null && nowMs >= t && nowMs - t < 3600e3; });
  return h ? { text: `${Math.round(h.temp_f)}°`, label: `forecast, ${clock(Date.parse(h.time), false)}` } : { text: '—', label: 'no current reading' };
}

// ---------- lake panel ----------
const fmt = (v, d = 0) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export function levelText(l) {
  if (num(l.elevation_ft) === null) return null;
  const b = num(l.below_full_ft);
  return { text: `${fmt(l.elevation_ft, 2)} ft`, label: b === null ? '' : b >= 0 ? `${fmt(b, 2)} ft below full` : `${fmt(-b, 2)} ft above full` };
}
/** [{k, text, label}] in display order. Rows without a number say so; nothing is guessed. */
export function keyFacts(l, nowMs) {
  const f = l.flows || {};
  const flow = (v) => (num(v) === null ? { text: '—', label: 'not reported' } : { text: `${fmt(v)} cfs`, label: f.stale ? `as of ${String(f.as_of || '').slice(0, 10)}` : '' });
  const b = l.bite;
  const rows = [
    { k: 'Water level', ...(levelText(l) || { text: '—', label: 'not reported' }) },
    { k: 'Percent full', ...(num(l.percent_full) === null ? { text: '—', label: 'not reported' } : { text: `${fmt(l.percent_full)}%`, label: l.status || '' }) },
    { k: 'Air temperature', ...airNow(l, nowMs) },
    // A saved score belongs to its own date: never shown as today's once the day has changed.
    { k: 'Bite score', ...(b && num(b.score) !== null && b.date === phx(nowMs).toISOString().slice(0, 10)
      ? { text: String(Math.round(b.score)), label: [b.verdict, b.best_window].filter(Boolean).join(' · ') } : { text: '—', label: l.bite_unavailable || "today's score is not in yet" }) },
    { k: 'Inflow', ...flow(f.inflow_cfs) },
    { k: 'Outflow', ...flow(f.outflow_cfs) },
  ];
  return rows;
}
export function warningsOf(l) {
  const a = (l.alerts || []).map((x) => (typeof x === 'string' ? x : x && (x.headline || x.event))).filter((x) => typeof x === 'string' && x);
  if (l.level_note) a.push(l.level_note);
  if (l.stale) a.push('The water level reading is older than usual.');
  return a;
}
export function windText(l) {
  const w = l.wind;
  if (!w || num(w.speed_mph) === null) return '';
  if (Math.round(w.speed_mph) === 0 && !(num(w.gust_mph) > 0)) return `Wind calm${w.as_of ? ` (${clock(Date.parse(w.as_of))})` : ''}`;
  return `Wind ${[w.dir_text, `${Math.round(w.speed_mph)} mph`].filter(Boolean).join(' ')}${num(w.gust_mph) === null ? '' : `, gusts ${Math.round(w.gust_mph)}`}${w.as_of ? ` (${clock(Date.parse(w.as_of))})` : ''}${w.windward_bank ? ` · blowing onto the ${w.windward_bank}` : ''}`;
}

const CSS = `.b4u-gd{margin:12px 0}
.b4u-gd-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin:0}
.b4u-gd-facts dt{font-size:.85rem;color:#8ea6be}
.b4u-gd-facts dd{margin:0;font-size:1.75rem;font-weight:700;line-height:1.2;overflow-wrap:anywhere}
.b4u-gd-facts small{display:block;font-size:.85rem;font-weight:500;color:#8ea6be;line-height:1.35}
.b4u-gd p{margin:12px 0 0;font-size:1rem}
.b4u-gd .b4u-gd-warn{padding:10px 12px;border-radius:10px;border:1px solid #f5b44c;background:rgba(245,180,76,.14);font-weight:600;animation:b4ugdpulse 3.4s ease-in-out infinite}
@keyframes b4ugdpulse{50%{opacity:.62}}
@media(prefers-reduced-motion:reduce){.b4u-gd .b4u-gd-warn{animation:none}}
.b4u-gd-hours{display:flex;gap:8px;overflow-x:auto;list-style:none;margin:12px 0 0;padding:0 0 6px}
.b4u-gd-hours li{flex:0 0 auto;min-width:74px;padding:8px;border-radius:10px;background:rgba(255,255,255,.05);text-align:center;font-size:.85rem}
.b4u-gd-hours b{display:block;font-size:1.2rem}`;
function addCss(doc) {
  if (doc.getElementById('b4u-gd-css')) return;
  const s = doc.createElement('style');
  s.id = 'b4u-gd-css'; s.textContent = CSS;
  doc.head.append(s);
}

/** Key facts (large), warnings, conditions and the next 24 hours for one lake. Text nodes only. */
export function lakePanel(doc, lake, nowMs = Date.now()) {
  addCss(doc);
  const el = (tag, cls, text) => { const e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const root = el('div', 'b4u-gd');
  for (const w of warningsOf(lake)) root.append(el('p', 'b4u-gd-warn', w));
  const dl = el('dl', 'b4u-gd-facts');
  for (const r of keyFacts(lake, nowMs)) {
    const d = el('div'), dd = el('dd', '', r.text);
    if (r.label) dd.append(el('small', '', r.label));
    d.append(el('dt', '', r.k), dd);
    dl.append(d);
  }
  root.append(dl);
  const wind = windText(lake);
  if (wind) root.append(el('p', '', wind));
  const hours = (lake.hourly || []).filter((h) => num(h.temp_f) !== null && Date.parse(h.time) > nowMs - 3600e3).slice(0, 24);
  if (hours.length) {
    const ul = el('ul', 'b4u-gd-hours');
    ul.setAttribute('aria-label', 'Hourly forecast, air temperature and wind');
    ul.tabIndex = 0;
    for (const h of hours) {
      const li = el('li', '', clock(Date.parse(h.time), false));
      li.append(el('b', '', `${Math.round(h.temp_f)}°`), num(h.wind_mph) === null ? '' : `${[h.wind_dir, Math.round(h.wind_mph)].filter((x) => x != null).join(' ')} mph`);
      ul.append(li);
    }
    root.append(ul);
  }
  return root;
}

// ---------- pages ----------
/** Put the Worker's copy of #bs-data in the page and redraw the dial and the hourly graph with the page's
 *  own two scripts. Both only draw (no listeners), so running them again is safe. */
export const REDRAW_MARKS = ['Bite score 0-100 in the dial', 'hourlyGraphV11'];
export function applyPageData(doc, bs) {
  const el = doc.getElementById('bs-data');
  if (!el || !bs || !Array.isArray(bs.by_day)) return 0;
  el.textContent = JSON.stringify(bs).replace(/</g, '\\u003c');
  let n = 0;
  for (const mark of REDRAW_MARKS) {
    const old = [...doc.querySelectorAll('script:not([src])')].find((s) => s.textContent.includes(mark));
    if (!old) continue;
    const s = doc.createElement('script');
    s.textContent = old.textContent;
    old.replaceWith(s);
    n++;
  }
  return n;
}

export function renderHome(doc, data, loadLake, nowMs = Date.now()) {
  if (data.page) applyPageData(doc, data.page.bs);
  for (const l of data.lakes || []) {
    const c = doc.querySelector(`details.lake-card[data-lake="${l.key}"]`);
    if (!c) continue;
    const pct = c.querySelector('.lk-pct'), elev = c.querySelector('.lk-elev'), lv = levelText(l);
    if (pct && num(l.percent_full) !== null) pct.textContent = `${Math.round(l.percent_full)}%`;
    if (elev && lv) { const b = doc.createElement('b'); b.textContent = lv.text; elev.replaceChildren(b, lv.label ? ` · ${lv.label}` : ''); }
    const hab = c.querySelector('[data-habitat]'); // the fish-structure map works its depths out from this level
    if (hab && num(l.elevation_ft) !== null) hab.dataset.surface = fmt(l.elevation_ft, 2);
    let busy = false;
    const open = async () => { // one lake's hourly rows are fetched when its card is opened
      if (!c.open || busy || c.querySelector('.b4u-gd')) return;
      busy = true;
      const one = await loadLake(l.slug).catch(() => null);
      const body = c.querySelector('.lk-body');
      if (body) body.insertBefore(lakePanel(doc, one || l, nowMs), body.querySelector('.fish-row'));
      busy = false;
    };
    c.addEventListener('toggle', open);
    open();
  }
}

export function renderLakePage(doc, lake, nowMs = Date.now()) {
  const list = doc.getElementById('live-stats');
  if (!list) return false;
  const set = (k, v) => { const e = list.querySelector(`[data-live="${k}"]`); if (e && v) e.textContent = v; };
  const lv = levelText(lake);
  set('elev', lv && [lv.text, lv.label && `(${lv.label})`].filter(Boolean).join(' '));
  set('pct', num(lake.percent_full) !== null && `${Math.round(lake.percent_full)}%`);
  set('stor', num(lake.storage_af) !== null && `${fmt(lake.storage_af)} AF`);
  list.before(lakePanel(doc, lake, nowMs));
  return true;
}

// ---------- run ----------
async function getJson(path) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await authedFetch(path, { signal: ctl.signal });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (e) { return { status: 0, body: null }; } finally { clearTimeout(t); }
}

/** Is the page's own copy of the data still there? (It is until the last cutover step strips it.) */
export function hasPageCopy(doc, page) {
  if (page.kind === 'lake') { const e = doc.querySelector('#live-stats [data-live="elev"]'); return !!e && /\d/.test(e.textContent); }
  try { return JSON.parse(doc.getElementById('bs-data').textContent).by_day.some((d) => num(d.score) !== null); } catch (e) { return false; }
}

const reveal = (doc) => { doc.documentElement.classList.add(READY_CLASS); const c = card(doc); if (c) c.remove(); };

/** Web sign-ins last 7 days and only the paid pages renewed them. Renew here too, at most once a day, so a
 *  member who only ever opens the free pages is not signed out every week. */
export const needsRenewal = (token, nowMs) => { const p = readPayload(token); return !!p && !(nowMs / 1000 - p.iat < 86400); };

/** Returns 'off' | 'not_gated' | 'data' | 'page_copy' | the prompt reason shown. */
export async function runGate({ doc = document, path = location.pathname, cfg = PAID_CONFIG, nav = navigator, load = getJson, renew = refreshPass, nowMs = Date.now() } = {}) {
  if (!gateOn(cfg)) return 'off';
  const page = pageFrom(path);
  if (!page || !card(doc)) return 'not_gated';
  const ask = (reason) => { showPrompt(doc, reason, cfg, nav); return reason; };
  const token = getToken();
  if (!token) return ask(signedOutReason() === 'device_removed' ? 'device_removed' : 'no_token');
  const st = passState(token, nowMs), local = st.state;
  const note = doc.createElement('p');
  note.setAttribute('role', 'status'); note.textContent = 'Loading your lake data…';
  card(doc).replaceChildren(note);
  const r = await load(page.kind === 'home' ? '/data/lakes' : `/data/lake/${page.slug}`);
  if (r.status === 200 && r.body) {
    try {
      if (page.kind === 'home') renderHome(doc, r.body, async (slug) => { const o = await load(`/data/lake/${slug}`); return o.status === 200 && o.body ? o.body.lake : null; }, nowMs);
      else renderLakePage(doc, r.body.lake, nowMs);
      reveal(doc);
      if (needsRenewal(token, nowMs)) Promise.resolve(renew()).catch(() => {});
      return 'data';
    } catch (e) { /* unexpected document: same as unreachable, below */ }
  }
  if (r.status === 401 || r.status === 402) {
    if (r.status === 401) noteAuthFailure(401, r.body);
    return ask(reasonOf(r.status, r.body));
  }
  // Worker down, or its flag is off: a member is never locked out of what the page already holds.
  if ((local === 'paid' || local === 'trial') && hasPageCopy(doc, page)) { reveal(doc); return 'page_copy'; }
  return ask(local !== 'expired' ? 'unavailable' : st.kind === 'trial' ? 'trial_ended' : 'signin');
}

if (typeof document !== 'undefined' && !globalThis.__B4U_GATE_NO_AUTORUN) {
  const run = () => { runGate({ cfg: liveConfig(document) }).catch(() => {}); }; // the static card stays if anything goes wrong
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
}
