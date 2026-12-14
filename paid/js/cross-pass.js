// Cross-platform pass on the pass page (docs/CROSS-PLATFORM-PASS.md): "Your devices" card listing the account's
// 2 devices, web browsers AND B4UFish iPhone app installs, each removable; the status line says when the pass
// comes from the App Store; the terms line gets the one-account wording.
// PAID_CONFIG.CROSS_PLATFORM_PASS false (default): mountCross() does nothing at all (no request, no DOM change).
// Everything from the Worker is inserted with textContent only.

export const crossOn = (cfg) => !!cfg && cfg.CROSS_PLATFORM_PASS === true;

export const STATUS_BY_SOURCE = {
  app: 'Your pass is active through your B4UFish App Store subscription.',
  both: 'Your pass is active (web pass and App Store subscription).',
};
export const ONE_ACCOUNT_LINE = 'One B4UFish subscription, bought here or in the B4UFish iPhone app, unlocks both the '
  + 'web pass and the app when you sign in with the same account. The app counts as one of your 2 devices.';
export const DEVICES_INTRO = 'Your pass works on up to 2 devices at a time, web browsers and the B4UFish iPhone app '
  + 'together. Signing in on a third signs out the one that signed in longest ago.';
export const REMOVE_ERRORS = {
  this_device: 'To sign out this device, use "Sign out on this device".',
  unknown_device: 'That device was already signed out.',
  bad_handle: 'Could not remove that device; reload the page and try again.',
};

// DECISIONS 2: the Worker refuses Stripe checkout while an App Store subscription (or its 7-day trial) is active.
export const CHECKOUT_REFUSED_APP = "You already have B4UFish through the App Store, so you're all set.";
/** Message for a refused POST /checkout answer, or null (keep the page's own wording). Only the cross pass
 *  Worker answers 409 with source "app", so with the flag off this is always null. */
export const checkoutRefusal = (status, j) => (status === 409 && j && j.source === 'app' ? CHECKOUT_REFUSED_APP : null);

const fmtDate = (ms) => {
  try { return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch (e) { return ''; }
};

/** Rows to show for a GET /devices answer. Pure (tested without a DOM). */
export function deviceRows(data) {
  const list = data && Array.isArray(data.devices) ? data.devices : [];
  return list
    .filter((d) => d && typeof d.handle === 'string' && /^[0-9a-f]{22}$/.test(d.handle))
    .map((d) => ({
      handle: d.handle,
      title: (d.kind === 'app' ? 'iPhone app' : 'Web browser') + (d.this_device ? ' (this device)' : ''),
      detail: d.last_sign_in ? `Signed in ${fmtDate(d.last_sign_in)}` : '',
      removable: !d.this_device,
      kind: d.kind === 'app' ? 'app' : 'web',
    }));
}

/** Status line for a paid pass, by source; null = keep the page's own line. */
export const statusFor = (source) => STATUS_BY_SOURCE[source] || null;

function el(doc, tag, attrs = {}, text) {
  const e = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Build/refresh the card inside `card` from a GET /devices answer. */
export function renderDevices(doc, card, data, onRemove) {
  while (card.firstChild) card.removeChild(card.firstChild);
  card.appendChild(el(doc, 'h2', {}, 'Your devices'));
  card.appendChild(el(doc, 'p', { class: 'muted' }, DEVICES_INTRO));
  const rows = deviceRows(data);
  const ul = el(doc, 'ul', { id: 'cross-devices-list' });
  for (const r of rows) {
    const li = el(doc, 'li', { 'data-kind': r.kind });
    li.appendChild(el(doc, 'b', {}, r.title));
    if (r.detail) li.appendChild(el(doc, 'span', { class: 'muted' }, ' · ' + r.detail));
    if (r.removable) {
      const b = el(doc, 'button', { type: 'button', 'data-handle': r.handle }, 'Sign out');
      b.addEventListener('click', () => onRemove(r));
      li.appendChild(doc.createTextNode(' '));
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
  card.appendChild(ul);
  card.appendChild(el(doc, 'div', { id: 'cross-devices-msg', role: 'status', 'aria-live': 'polite' }));
  return rows;
}

/**
 * Hook for paid/js/pass-page.js render(). `ctx`: {doc, cfg, authedFetch, noteAuthFailure, rerender, signedIn,
 * paid, confirmFn}. Returns a promise (the device list load) or null when the flag is off.
 */
export function mountCross(ctx) {
  const { doc, cfg, signedIn } = ctx;
  if (!crossOn(cfg)) return null;
  const terms = doc.getElementById('cross-terms-line');
  const anchor = doc.getElementById('status-card');
  if (!terms) {
    const t = doc.getElementById('terms');
    if (t) {
      // Replace the "this web pass is separate" sentence only (the rest of the card stays as it is).
      for (const n of [...t.childNodes]) {
        if (n.nodeType === 3 && /B4UFish app has its own App Store subscription; this web pass is separate\./.test(n.textContent)) {
          const span = el(doc, 'span', { id: 'cross-terms-line' }, ONE_ACCOUNT_LINE);
          const [before, after] = n.textContent.split(/On iPhone, the B4UFish app has its own App Store subscription; this web pass is separate\./);
          t.insertBefore(doc.createTextNode(before), n);
          t.insertBefore(span, n);
          t.insertBefore(doc.createTextNode(after || ''), n);
          t.removeChild(n);
          break;
        }
      }
    }
  }
  let card = doc.getElementById('cross-devices-card');
  if (!card && anchor && anchor.parentNode) {
    card = el(doc, 'div', { class: 'card', id: 'cross-devices-card' });
    anchor.parentNode.insertBefore(card, anchor.nextSibling);
  }
  if (!card) return null;
  card.hidden = !signedIn;
  if (!signedIn) return Promise.resolve(null);
  return loadAndRender(ctx, card);
}

async function call(ctx, path, opts) {
  const r = await ctx.authedFetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { ctx.noteAuthFailure(401, j); ctx.rerender(); return null; }
  return { ok: r.ok, status: r.status, j };
}

async function loadAndRender(ctx, card) {
  let r;
  try { r = await call(ctx, '/devices', { method: 'GET' }); } catch (e) { r = null; }
  if (!r) return null;
  if (!r.ok) { card.hidden = true; return null; } // older Worker / flag off on the Worker: no card
  const status = ctx.doc.getElementById('status-text');
  const line = ctx.paid && statusFor(r.j.source);
  if (status && line) status.textContent = line;
  const onRemove = async (row) => {
    const ask = ctx.confirmFn || ((q) => globalThis.confirm(q));
    if (!ask(`Sign out the ${row.kind === 'app' ? 'iPhone app' : 'web browser'}? It will need to sign in again.`)) return;
    const x = await call(ctx, '/devices/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: row.handle }) });
    if (!x) return;
    if (x.ok) {
      renderDevices(ctx.doc, card, x.j, onRemove);
      ctx.doc.getElementById('cross-devices-msg').textContent = row.kind === 'app' ? 'The iPhone app was signed out.' : 'That browser was signed out.';
    } else {
      if (x.j.error === 'unknown_device') await loadAndRender(ctx, card);
      const m = ctx.doc.getElementById('cross-devices-msg');
      if (m) m.textContent = REMOVE_ERRORS[x.j.error] || 'Could not sign out that device; try again.';
    }
  };
  renderDevices(ctx.doc, card, r.j, onRemove);
  return r.j;
}
