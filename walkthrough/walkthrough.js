// b4u.fish walkthrough: the "?" help button and the first-run tour (spotlight + coach card).
// Loaded only through the hook that scripts/walkthrough_hook.py adds at deploy time, and it checks the
// switch again here, so with the walkthrough off this file never runs. docs/WALKTHROUGH.md.
//
// Rules this file keeps:
//   - never blocks the page: Skip on every step, Escape or a tap outside closes, the page still scrolls;
//   - a step whose target is missing or hidden is skipped; if nothing is left the tour does not open;
//   - no network request of its own beyond its own CSS/JS modules, no tracking, one localStorage key;
//   - any error here is swallowed: the dashboard must keep working exactly as before.
import { WALKTHROUGH_CONFIG } from './walkthrough-config.js';
import {
  PREVIEW_KEY, REPLAY_HASH, GUIDE_URL, pageKind, tourSteps, isEnabled, shouldAutoStart, markSeen, loadFlags,
} from './walkthrough-data.js';

const doc = document;
const reduceMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
const store = () => { try { return window.localStorage; } catch (e) { return null; } };
const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

function visible(node) {
  if (!node || !node.getBoundingClientRect) return false;
  const r = node.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const s = getComputedStyle(node);
  if (s.display === 'none' || s.visibility === 'hidden') return false;
  // Inside a closed <details> (outside its summary) an element still has a size but is not on screen.
  for (let d = node.parentElement && node.parentElement.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) {
    if (!d.open) { const sum = d.querySelector(':scope > summary'); if (!sum || !sum.contains(node)) return false; }
  }
  if (typeof node.checkVisibility === 'function') { try { return node.checkVisibility(); } catch (e) { return true; } }
  return true;
}

// First visible match of the step's selectors, or null. A step with no selectors is a centered card.
export function findTarget(step) {
  if (step.present) { try { if (!doc.querySelector(step.present)) return null; } catch (e) { return null; } }
  for (const sel of step.targets || []) {
    let list = [];
    try { list = doc.querySelectorAll(sel); } catch (e) { list = []; }
    for (const n of list) if (visible(n)) return n;
  }
  return null;
}
const available = step => !(step.targets && step.targets.length) || !!findTarget(step);

let root = null;
function ensureRoot() {
  if (root && root.isConnected) return root;
  root = el('div', 'b4u-wt-root');
  root.setAttribute('data-b4u-walkthrough', '');
  doc.body.appendChild(root);
  return root;
}

function loadCss() {
  return new Promise(resolve => {
    if (doc.querySelector('link[data-b4u-walkthrough-css]')) return resolve();
    const link = el('link');
    link.rel = 'stylesheet';
    link.href = new URL('./walkthrough.css', import.meta.url).href;
    link.setAttribute('data-b4u-walkthrough-css', '');
    link.onload = () => resolve();
    link.onerror = () => resolve();
    doc.head.appendChild(link);
    setTimeout(resolve, 3000);
  });
}

// ---------------------------------------------------------------- help button
function addHelpButton() {
  if (doc.querySelector('.b4u-wt-help')) return;
  const a = el('a', 'b4u-wt-help');
  a.href = GUIDE_URL;
  a.setAttribute('aria-label', 'Help: how to use b4u.fish');
  a.title = 'How to use b4u.fish';
  const q = el('span', 'b4u-wt-help-q', '?');
  q.setAttribute('aria-hidden', 'true');
  const t = el('span', 'b4u-wt-help-t', 'Help');
  t.setAttribute('aria-hidden', 'true');
  a.append(q, t);
  ensureRoot().appendChild(a);
}

// ---------------------------------------------------------------- tour
let active = null;

export function startTour(kind, flags, opts = {}) {
  if (active) return false;
  const steps = tourSteps(kind, flags).filter(available);
  if (!steps.length) return false;
  const version = WALKTHROUGH_CONFIG.TOUR_VERSION;
  const host = ensureRoot();
  const backdrop = el('div', 'b4u-wt-backdrop');
  const hole = el('div', 'b4u-wt-hole');
  hole.setAttribute('aria-hidden', 'true');
  const card = el('div', 'b4u-wt-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'b4u-wt-title');
  card.setAttribute('aria-describedby', 'b4u-wt-desc');
  card.tabIndex = -1;

  const top = el('div', 'b4u-wt-top');
  const progress = el('div', 'b4u-wt-progress');
  const progressText = el('span', 'b4u-wt-progress-text');
  const dots = el('span', 'b4u-wt-dots');
  dots.setAttribute('aria-hidden', 'true');
  progress.append(progressText, dots);
  const skip = el('button', 'b4u-wt-btn skip', 'Skip');
  skip.type = 'button';
  skip.setAttribute('aria-label', 'Skip the tour');
  top.append(progress, skip);
  const title = el('h2', 'b4u-wt-title');
  title.id = 'b4u-wt-title';
  const desc = el('div');
  desc.id = 'b4u-wt-desc';
  const body = el('p', 'b4u-wt-body');
  const tip = el('p', 'b4u-wt-tip');
  desc.append(body, tip);
  const actions = el('div', 'b4u-wt-actions');
  const back = el('button', 'b4u-wt-btn back', 'Back');
  back.type = 'button';
  back.setAttribute('aria-label', 'Back to the previous step');
  const next = el('button', 'b4u-wt-btn primary next', 'Next');
  next.type = 'button';
  actions.append(back, next);
  card.append(top, title, desc, actions);
  host.append(backdrop, hole, card);

  markSeen(store(), version, kind, 'shown');     // remembered as soon as it shows, even if the tab is closed mid-tour
  const returnFocus = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
  const state = { steps, i: 0, target: null, raf: 0, kind, closed: false };
  active = state;

  function place() {
    state.raf = 0;
    if (state.closed) return;
    const vw = doc.documentElement.clientWidth, vh = window.innerHeight;
    const cw = card.offsetWidth, chh = card.offsetHeight, gap = 12, m = 10;
    const t = state.target && state.target.isConnected && visible(state.target) ? state.target : null;
    if (!t) {
      hole.hidden = true;
      backdrop.classList.add('b4u-wt-nohole');
      card.style.left = Math.max(m, (vw - cw) / 2) + 'px';
      card.style.top = Math.max(m, (vh - chh) / 2) + 'px';
      return;
    }
    backdrop.classList.remove('b4u-wt-nohole');
    const r = t.getBoundingClientRect(), pad = 6;
    const hx = Math.max(4, r.left - pad), hy = Math.max(4, r.top - pad);
    const hr = Math.min(vw - 4, r.right + pad), hb = Math.min(vh - 4, r.bottom + pad);
    if (hb - hy < 8 || hr - hx < 8) hole.hidden = true;         // scrolled out of view: dim only
    else {
      hole.hidden = false;
      hole.style.left = hx + 'px'; hole.style.top = hy + 'px';
      hole.style.width = (hr - hx) + 'px'; hole.style.height = (hb - hy) + 'px';
    }
    let left = Math.min(Math.max(m, r.left + r.width / 2 - cw / 2), vw - cw - m);
    left = Math.max(m, left);
    let topPx;
    const below = vh - hb - gap - m, above = hy - gap - m;
    if (hole.hidden) topPx = vh - chh - m;
    else if (below >= chh) topPx = hb + gap;
    else if (above >= chh) topPx = hy - gap - chh;
    else {
      // Target too tall for the card to sit beside it: card at the bottom edge, and the spotlight
      // stops just above the card so the two never overlap.
      topPx = vh - chh - m;
      const cut = topPx - gap;
      if (cut - hy >= 40) hole.style.height = (cut - hy) + 'px';
    }
    card.style.left = left + 'px';
    card.style.top = Math.max(m, Math.min(topPx, vh - chh - m)) + 'px';
  }
  const schedule = () => { if (!state.raf) state.raf = requestAnimationFrame(place); };

  // Scroll so the target and the card both fit; a target taller than the space left goes to the top.
  function bringIntoView(t) {
    for (let n = t; n && n.nodeType === 1; n = n.parentElement) if (getComputedStyle(n).position === 'fixed') return;   // already pinned to the screen
    const vh = window.innerHeight, r = t.getBoundingClientRect(), chh = card.offsetHeight;
    const block = r.height + chh + 12 + 6;
    const wantTop = block + 24 <= vh ? Math.max(16, (vh - block) / 2) : 16;
    const y = Math.max(0, window.scrollY + r.top - wantTop);
    if (Math.abs(y - window.scrollY) < 2) return;
    try { window.scrollTo({ top: y, behavior: reduceMotion() ? 'auto' : 'smooth' }); } catch (e) { window.scrollTo(0, y); }
  }

  function render(dir) {
    // Skip steps whose target has gone away since the tour started.
    while (state.i >= 0 && state.i < state.steps.length && !available(state.steps[state.i])) {
      state.steps.splice(state.i, 1);
      if (dir < 0) state.i -= 1;
    }
    if (!state.steps.length) return close('empty');
    state.i = Math.max(0, Math.min(state.i, state.steps.length - 1));
    const s = state.steps[state.i], n = state.steps.length, last = state.i === n - 1;
    state.target = findTarget(s);
    progressText.textContent = `${state.i + 1} of ${n}`;
    progressText.setAttribute('aria-label', `Step ${state.i + 1} of ${n}`);
    dots.textContent = '';
    for (let k = 0; k < n; k++) dots.appendChild(el('span', 'b4u-wt-dot' + (k === state.i ? ' on' : '')));
    title.textContent = s.title;
    body.textContent = s.body;
    tip.textContent = s.tip || '';
    tip.hidden = !s.tip;
    back.hidden = state.i === 0;
    next.textContent = last ? 'Done' : 'Next';
    next.setAttribute('aria-label', last ? 'Finish the tour' : `Next: step ${state.i + 2} of ${n}`);
    card.setAttribute('data-step', s.id);
    if (state.target) bringIntoView(state.target);
    place();
    try { card.focus({ preventScroll: true }); } catch (e) { card.focus(); }
  }

  function close(reason) {
    if (state.closed) return;
    state.closed = true;
    active = null;
    if (state.raf) cancelAnimationFrame(state.raf);
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    doc.removeEventListener('keydown', onKey, true);
    backdrop.remove(); hole.remove(); card.remove();
    markSeen(store(), version, kind, reason === 'done' ? 'done' : 'skipped');
    // Give focus back to whatever had it. On a first-run tour nothing did, so leave focus at the top of the page.
    if (returnFocus && returnFocus.isConnected && returnFocus.focus) { try { returnFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    if (typeof opts.onClose === 'function') opts.onClose(reason);
  }
  state.close = close;

  function go(d) {
    if (d > 0 && state.i >= state.steps.length - 1) return close('done');
    state.i = Math.max(0, state.i + d);
    render(d);
  }

  function onKey(e) {
    if (state.closed) return;
    if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); e.stopPropagation(); return close('escape'); }
    if (e.key === 'Tab') {                    // keep keyboard focus inside the card while it is open
      const f = [skip, back, next].filter(b => !b.hidden);
      const at = f.indexOf(doc.activeElement);
      e.preventDefault();
      const to = e.shiftKey ? (at <= 0 ? f.length - 1 : at - 1) : (at < 0 || at === f.length - 1 ? 0 : at + 1);
      f[to].focus();
      return;
    }
    if (!card.contains(doc.activeElement)) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    else if (e.key === 'ArrowLeft' && state.i > 0) { e.preventDefault(); go(-1); }
  }

  skip.addEventListener('click', () => close('skip'));
  back.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
  backdrop.addEventListener('click', () => close('outside'));
  doc.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  render(1);
  return true;
}

// ---------------------------------------------------------------- boot
async function boot() {
  const ls = store();
  if (!isEnabled(WALKTHROUGH_CONFIG, ls)) return;
  const kind = pageKind(location.pathname);
  if (!kind) return;
  const [flags] = await Promise.all([loadFlags(), loadCss()]);
  addHelpButton();
  // "Replay the tour" on the guide page links to /#replay-tour. Drop the hash so a reload does not replay again.
  const replay = kind === 'home' && location.hash === REPLAY_HASH;
  if (replay) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ } }
  if (!replay && !shouldAutoStart(ls, WALKTHROUGH_CONFIG.TOUR_VERSION, kind)) return;
  // Give the page's own scripts a moment to draw the things the steps point at (pass previews, angler line).
  const begin = () => setTimeout(() => { try { startTour(kind, flags); } catch (e) { /* never break the page */ } }, 900);
  if (doc.readyState === 'complete') begin(); else window.addEventListener('load', begin, { once: true });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.b4uWalkthrough = {
    start: async kind => { await loadCss(); return startTour(kind || pageKind(location.pathname) || 'home', await loadFlags()); },
    close: () => { if (active) active.close('api'); },
    previewKey: PREVIEW_KEY,
  };
  boot().catch(() => {});
}
