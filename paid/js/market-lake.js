// "Gear for sale near here": a quiet strip on the public lake pages (lake/az/<slug>/) with up to 3 member
// listings tagged with that lake, and "See all" (docs/SOCIAL-MARKET.md section 8).
//
// OFF unless PAID_CONFIG.SOCIAL_MARKET is true. The lake pages do not even load this file while the flag is
// off: scripts/market_hook.py adds the <script> tag to the published copy (_site) only when the flag is on, so
// the shipped pages stay byte-identical. Loaded anyway with the flag off, it returns before touching the page
// or the network. Signed-in members only (the marketplace is not public): signed out = nothing, no request.
// Nothing is shown when there are no listings or the Worker is off, slow or unreachable.
import { PAID_CONFIG } from './paid-config.js';
import { marketOn, marketSignedIn, marketApi, priceText, lakeName, LAKE_NAMES } from './market-core.js';

const SLUG_TO_LAKE = { 'lake-pleasant': 'pleasant' };
export function lakeFromPath(pathname) {
  const m = /^\/lake\/az\/([a-z0-9-]+)\/?(?:index\.html)?$/.exec(pathname || '');
  const k = m ? SLUG_TO_LAKE[m[1]] || m[1] : null;
  return k && LAKE_NAMES[k] ? k : null;
}

/** Where the strip goes: before the "Other ... lakes" heading, else before the footer, else the end of the page. */
function anchor(doc) {
  const sib = doc.querySelector('.siblings');
  const h = sib && sib.previousElementSibling;
  if (h && /^H[23]$/.test(h.tagName)) return { node: h, before: true };
  const f = doc.querySelector('footer');
  if (f) return { node: f, before: true };
  return { node: doc.body, before: false };
}

/** Add the strip. Returns the element, or null when nothing is shown. */
export async function mountLakeStrip(doc = document, opts = {}) {
  const cfg = opts.config || PAID_CONFIG;
  if (!marketOn(cfg)) return null;
  if (!(opts.signedIn !== undefined ? opts.signedIn : marketSignedIn())) return null;
  const lake = lakeFromPath(opts.pathname !== undefined ? opts.pathname : doc.defaultView.location.pathname);
  if (!lake) return null;
  const A = opts.api || marketApi();
  const r = await A.search({ lake, limit: 3 });
  const ls = r.ok && Array.isArray(r.body.listings) ? r.body.listings.slice(0, 3) : [];
  if (!ls.length) return null;
  const mk = (tag, attrs = {}, text) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const base = opts.base || '/paid/market.html';
  const sec = mk('section', { class: 'card b4u-market-strip', 'aria-labelledby': 'b4u-market-h', style: 'padding:14px 18px' });
  const head = mk('div', { style: 'display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap' });
  head.append(mk('strong', { id: 'b4u-market-h' }, 'Gear for sale near here'),
    mk('a', { href: `${base}#browse?lake=${lake}`, 'aria-label': `See all gear for sale near ${lakeName(lake)}`, style: 'font-size:.88rem' }, 'See all'));
  const ul = mk('ul', { style: 'list-style:none;margin:8px 0 0;padding:0;display:grid;gap:6px' });
  for (const l of ls) {
    const li = mk('li');
    const a = mk('a', { href: `${base}#l=${l.id}`, style: 'display:flex;justify-content:space-between;gap:12px;min-height:44px;align-items:center;color:inherit' });
    a.append(mk('span', { style: 'overflow-wrap:anywhere' }, l.title), mk('b', { style: 'color:#ffc56b;white-space:nowrap' }, priceText(l.price)));
    li.append(a);
    ul.append(li);
  }
  const foot = mk('p', { style: 'margin:8px 0 0;font-size:.78rem;color:var(--muted,#8ea6be)' },
    'From b4u.fish members. Local pickup only; b4u.fish is not a party to sales.');
  sec.append(head, ul, foot);
  const at = anchor(doc);
  if (at.before) at.node.before(sec); else at.node.append(sec);
  return sec;
}

if (!globalThis.__B4U_MARKET_NO_AUTORUN && typeof document !== 'undefined') {
  setTimeout(() => { mountLakeStrip(document).catch(() => {}); }, 0);
}
