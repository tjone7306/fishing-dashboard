// Gear and boat marketplace: web client logic without the DOM (docs/SOCIAL-MARKET.md). The page UI is
// paid/js/market.js (paid/market.html), the pass-page button paid/js/market-boot.js and the lake-page strip
// paid/js/market-lake.js.
//
// OFF unless PAID_CONFIG.SOCIAL_MARKET is true (and the Worker var SOCIAL_MARKET = "on"). Free listings, local
// pickup only, no payments, no shipping: b4u.fish is not a party to any sale.
// "Message seller" is the 1:1 chat, so it also waits for PAID_CONFIG.SOCIAL_CHAT (CHAT RELEASE GATE).
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, noteAuthFailure, getToken, passState } from './pass.js';

export const marketOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_MARKET && cfg.WORKER_BASE);
/** Browsing needs a live trial or pass token (the Worker decides who may sell). */
export const marketSignedIn = (token = getToken(), now = Date.now()) => {
  const s = passState(token, now).state;
  return s === 'paid' || s === 'trial';
};
/** "Message seller" shows only when the chat client is on too and the Worker says messaging is open. */
export const messagingOn = (cfg, me) => !!(cfg && cfg.SOCIAL_CHAT && me && me.messaging);

export const NOT_A_PARTY = 'Free listings, local pickup only. No payments, shipping or fees through b4u.fish: '
  + 'b4u.fish is not a party to any sale and does not check items or sellers. Buyers and sellers meet and pay each other directly.';
export const SAFETY_TIPS = Object.freeze([
  'Meet in a busy public place in daylight. Many police stations have a safe-exchange spot.',
  'Bring a friend, and tell someone where you are going.',
  'Inspect and test the item before you pay. For boats, motors and trailers check the HIN or serial number and the title.',
  'Pay in person when you pick it up. Never pay in advance, by wire, gift card or crypto, and never agree to shipping.',
  'Keep the conversation in b4u.fish messages, and report anything that feels wrong.',
]);
export const PROHIBITED = Object.freeze([
  'Firearms, gun parts, ammunition, explosives, fireworks',
  'Alcohol, tobacco, vapes, drugs, cannabis or CBD, medicine',
  'Live animals, including live bait fish and other live bait',
  'Stolen goods, or boats, motors and trailers without the paperwork Arizona requires',
  'Recalled safety gear (life jackets, kill switches, fire extinguishers)',
  'Licenses, tags, permits, tournament entries, services, real estate, wanted ads',
  'Shipping, escrow, wire, gift-card or crypto deals',
]);

// Same lists as worker/src/market/rules.js (GET /market/meta is the source of truth; these are the fallback
// and the words for the lake strip, which does not call /market/meta).
export const CATEGORIES = Object.freeze([
  ['rods_reels', 'Rods and reels'], ['tackle', 'Tackle'], ['electronics', 'Electronics'],
  ['boats_motors_trailers', 'Boats, motors and trailers'], ['kayaks_paddle', 'Kayaks and paddle'],
  ['apparel', 'Apparel'], ['other', 'Other'],
]);
export const CONDITIONS = Object.freeze([
  ['new', 'New'], ['like_new', 'Like new'], ['good', 'Good'], ['fair', 'Fair'], ['for_parts', 'For parts or repair'],
]);
export const REGIONS = Object.freeze([
  ['central', 'Phoenix area and Salt/Verde lakes'], ['colorado_river', 'Colorado River'],
  ['rim', 'Mogollon Rim and White Mountains'], ['north', 'Flagstaff and Prescott'],
  ['south', 'Tucson and southeast'], ['west', 'Western Arizona'],
]);
export const LAKE_NAMES = Object.freeze({
  pleasant: 'Lake Pleasant', roosevelt: 'Roosevelt Lake', apache: 'Apache Lake', canyon: 'Canyon Lake',
  saguaro: 'Saguaro Lake', bartlett: 'Bartlett Lake', alamo: 'Alamo Lake', horseshoe: 'Horseshoe Lake',
  mead: 'Lake Mead', powell: 'Lake Powell', mohave: 'Lake Mohave', lyman: 'Lyman Lake',
  sancarlos: 'San Carlos Lake', havasu: 'Lake Havasu', cragin: 'C.C. Cragin Reservoir',
});
/** Lake -> region (worker/src/market/rules.js LAKE_REGION): picking a lake fills the region in. */
export const LAKE_REGION = Object.freeze({
  pleasant: 'central', roosevelt: 'central', apache: 'central', canyon: 'central', saguaro: 'central',
  bartlett: 'central', horseshoe: 'central', alamo: 'west', mead: 'colorado_river', powell: 'colorado_river',
  mohave: 'colorado_river', havasu: 'colorado_river', lyman: 'rim', cragin: 'rim', sancarlos: 'rim',
});
export const REPORT_REASONS = Object.freeze([
  ['prohibited', 'A prohibited item'], ['scam', 'Looks like a scam'], ['wrong_info', 'Wrong or misleading information'],
  ['offensive', 'Offensive'], ['other', 'Something else'],
]);
export const STATUS_WORDS = Object.freeze({
  active: 'Live', pending: 'In review', sold: 'Sold', removed: 'Removed', expired: 'Expired', taken_down: 'Taken down',
});
const label = (pairs, id) => (pairs.find((p) => p[0] === id) || [null, ''])[1];
export const categoryLabel = (id) => label(CATEGORIES, id) || 'Other';
export const conditionLabel = (id) => label(CONDITIONS, id);
export const regionLabel = (id) => label(REGIONS, id);
export const lakeName = (id) => LAKE_NAMES[id] || '';

export const TITLE_MIN = 4, TITLE_MAX = 80, DESC_MAX = 2000, AREA_MIN = 2, AREA_MAX = 40, PRICE_MAX = 250000;

// ---------- HTTP ----------
/** One Worker call: {ok, status, body}. A 401 signs this device out the usual way (pass.js). */
export async function api(path, { method = 'GET', body, fetchFn = authedFetch } = {}) {
  const opts = { method };
  if (body !== undefined) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetchFn(path, opts); } catch (e) { return { ok: false, status: 0, body: { error: 'offline' } }; }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) noteAuthFailure(401, j);
  return { ok: r.ok, status: r.status, body: j || {} };
}
const enc = encodeURIComponent;
export const marketApi = (fetchFn) => ({
  meta: () => api('/market/meta', { fetchFn }),
  me: () => api('/market/me', { fetchFn }),
  terms: () => api('/market/terms', { method: 'POST', body: { accept: true, adult: true }, fetchFn }),
  search: (f) => api('/market/listings' + searchQuery(f), { fetchFn }),
  listing: (id) => api('/market/listings/' + enc(id), { fetchFn }),
  create: (b) => api('/market/listings', { method: 'POST', body: b, fetchFn }),
  edit: (id, b) => api('/market/listings/' + enc(id), { method: 'POST', body: b, fetchFn }),
  act: (id, what) => api(`/market/listings/${enc(id)}/${what}`, { method: 'POST', body: {}, fetchFn }), // renew|sold|remove|delete
  report: (id, b) => api(`/market/listings/${enc(id)}/report`, { method: 'POST', body: b, fetchFn }),
  mine: () => api('/market/mine', { fetchFn }),
  block: (listingId) => api('/market/blocks', { method: 'POST', body: { listing_id: listingId }, fetchFn }),
  // "Message seller": the normal chat call with the listing id (docs/chat-api.md section 4).
  messageSeller: (handle, listingId) => api('/chat/threads', { method: 'POST', body: { handle, listing_id: listingId }, fetchFn }),
});

/** Query string for GET /market/listings from a filter object (empty values left out, fixed key order). */
export function searchQuery(f = {}) {
  const out = [];
  for (const k of ['category', 'region', 'lake', 'min', 'max', 'q', 'sort', 'cursor', 'limit']) {
    const v = f[k];
    if (v === undefined || v === null || v === '' || (k === 'sort' && v === 'new')) continue;
    out.push(`${k}=${enc(String(v).trim())}`);
  }
  if (f.free) out.push('free=1');
  return out.length ? '?' + out.join('&') : '';
}
/** Filters from a location hash like "#browse?category=tackle&q=jig" (unknown keys dropped). */
export function filtersFromHash(hash) {
  const m = /^#browse\?(.*)$/.exec(hash || '');
  const f = {};
  if (!m) return f;
  for (const part of m[1].split('&')) {
    const [k, v = ''] = part.split('=');
    let val;
    try { val = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { continue; }
    if (['category', 'region', 'lake', 'min', 'max', 'q', 'sort'].includes(k) && val) f[k] = val.slice(0, 200);
    if (k === 'free' && val === '1') f.free = true;
  }
  return f;
}

/** Hash routes of paid/market.html: browse (default), listing detail, new, edit, mine. */
export function route(hash) {
  const h = hash || '';
  let m;
  if ((m = /^#l=(ml_[A-Za-z0-9_-]{10,40})$/.exec(h))) return { view: 'detail', id: m[1] };
  if ((m = /^#edit=(ml_[A-Za-z0-9_-]{10,40})$/.exec(h))) return { view: 'edit', id: m[1] };
  if (h === '#new') return { view: 'new' };
  if (h === '#mine') return { view: 'mine' };
  return { view: 'browse', filters: filtersFromHash(h) };
}

// ---------- words ----------
/**
 * PHOTOS ONLY, second line of defence (the Worker already filters): an https or same-site image link, never a
 * video, page, script or SVG, never javascript:/data:. Anything else -> '' (the card shows its icon instead).
 */
export function photoSrc(u) {
  if (typeof u !== 'string' || !/^(?:https:\/\/|\/(?!\/))[^\s"'<>\\]+$/i.test(u)) return '';
  return /\.(?:mp4|m4v|mov|webm|avi|mkv|m3u8|gifv|html?|svg|js)(?:[?#]|$)/i.test(u) ? '' : u;
}
/** "Free" or "$1,250"; "" for anything that isn't a price (never "$NaN", and a missing price never reads as Free). */
export function priceText(p) {
  if (p === null || p === undefined || p === '' || typeof p === 'boolean') return '';
  const n = Math.round(Number(p)); // round first: 0.4 is Free, never "$0"
  if (!Number.isFinite(n) || n < 0) return '';
  return n === 0 ? 'Free' : '$' + n.toLocaleString('en-US');
}
/** What a seller typed -> whole dollars, or null. "$1,250", "1250" and "1250.00" are 1250; "12,50" or "1.250" are not guessed at. */
export function parsePrice(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim().replace(/^\$\s*/, '');
  if (!/^(?:\d{1,6}|\d{1,3},\d{3})(?:\.00)?$/.test(s)) return null;
  const n = Number(s.replace(/,/g, ''));
  return n <= PRICE_MAX ? n : null;
}
/** "today", "yesterday", "3 days ago", "Nov 2". */
export function agoText(ms, now = Date.now()) {
  const days = Math.floor((now - ms) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
/** "Expires in 5 days" / "Expires tomorrow" / "Expires today" / "Expired". */
export function expiresText(ms, now = Date.now()) {
  const days = Math.ceil((ms - now) / 864e5);
  if (days <= 0) return 'Expired';
  if (new Date(ms).toDateString() === new Date(now).toDateString()) return 'Expires today';
  if (days === 1) return 'Expires tomorrow';
  return `Expires in ${days} days`;
}
/** Where: "North Phoenix · near Lake Pleasant" or "Payson · Mogollon Rim and White Mountains". */
export const whereText = (l) => [l.area, l.lake ? 'near ' + lakeName(l.lake) : regionLabel(l.region)].filter(Boolean).join(' · ');
/** One sentence for screen readers on a card. */
export const cardLabel = (l) => `${l.title}, ${priceText(l.price)}, ${conditionLabel(l.condition) || ''}, ${whereText(l)}${l.status && l.status !== 'active' ? ', ' + (STATUS_WORDS[l.status] || l.status) : ''}`.replace(/, ,/g, ',');

const TEXT = {
  offline: "You're offline. Try again when you're back online.",
  signin: 'Sign in again on your web pass page to use the marketplace.',
  device_removed: 'You were signed out because your pass was used on another device.',
  pass_required: 'The marketplace is for web pass members.',
  paid_only: 'Listing items is for web pass members. Your free trial can browse.',
  banned: 'The marketplace is turned off for this account. Questions? Email us.',
  screen_name_required: 'Pick a screen name first, on your web pass page. Buyers see it with your handle.',
  terms_required: 'Please read and accept the marketplace rules first.',
  rate_limited: 'Slow down a little. Try again in a few minutes.',
  market_paused: 'New listings and edits are paused for a moment. Try again later.',
  market_unavailable: 'The marketplace is not available right now.',
  too_many_listings: 'You have the most listings allowed up at once. Mark one sold or remove one first.',
  duplicate_listing: 'You already have this exact listing up. Edit that one, or say how many you have.',
  handle_unavailable: 'That screen name is taken too many times. Pick another one on your web pass page.',
  photos_unavailable: 'Photos are coming soon. Post it without photos for now.',
  prohibited_item: "That item can't be listed on b4u.fish.",
  contact_info: 'Leave out links, email addresses and phone numbers. Buyers reach you with "Message seller".',
  listing_rejected: "This listing can't be posted because it looks like it breaks the marketplace rules.",
  cannot_renew: 'This listing can\'t be renewed. List it again as a new listing.',
  cannot_edit: "This listing can't be changed any more.",
  bad_filter: 'Check the filters and try again.',
  not_found: 'That listing is no longer available.',
  already_reported: 'You already reported this listing. Thanks.',
  chat_off: 'Messaging opens soon.',
  no_such_member: 'This seller is not taking messages right now.',
  cannot_message: 'This seller is not taking messages right now.',
  age_required: 'Open Messages once to confirm you are 13 or older, then try again.',
  handle_required: 'Open Messages once to set up your handle, then try again.',
};
/** Plain words for a failed call. Server `message` wins when present. */
export function errorText(res) {
  const b = (res && res.body) || {};
  if (typeof b.message === 'string' && b.message) return b.message;
  return TEXT[b.error] || (res && res.status === 0 ? TEXT.offline : 'Something went wrong. Try again.');
}

// ---------- the listing form ----------
const LINKY = /(:\/\/|\bwww\s*\.|[a-z0-9-]\.(?:com|net|org|io|co|us|fish|info|biz|me)\b|(?:^|[^a-z0-9.])@(?=[a-z0-9_.]*[a-z])[a-z0-9_.]{3,}|[a-z0-9._%+-]@[a-z0-9-]+\.[a-z]{2,}|\b\d{3}\)?[\s.-]{0,3}\d{3}[\s.-]{0,3}\d{4}\b)/i;
// Fine in a listing: our own name, and a missing space after a full stop ("Smooth reel.Net included").
const NOT_LINKY = /(?<![a-z0-9.@-])b4u\.fish(?![\w/-]|\.\w)|\.(?=(?:Net|Fish|Me|Us|Info)\b)/g;
const looksLinky = (s) => LINKY.test(s.replace(NOT_LINKY, ' '));
/**
 * Light client-side check before sending (the Worker re-checks everything and is the only authority).
 * Returns {ok:true, body} or {ok:false, field, message}.
 */
export function formBody(v) {
  const title = String(v.title || '').trim().replace(/\s+/g, ' ');
  const area = String(v.area || '').trim().replace(/\s+/g, ' ');
  const description = String(v.description || '').replace(/\r\n?/g, '\n').trim();
  const free = !!v.free;
  const len = (s) => [...s].length;
  if (len(title) < TITLE_MIN || len(title) > TITLE_MAX) return { ok: false, field: 'title', message: `Give it a title of ${TITLE_MIN} to ${TITLE_MAX} characters.` };
  if (!CATEGORIES.some((c) => c[0] === v.category)) return { ok: false, field: 'category', message: 'Pick a category.' };
  if (!CONDITIONS.some((c) => c[0] === v.condition)) return { ok: false, field: 'condition', message: 'Pick the condition.' };
  let price = 0;
  if (!free) {
    price = parsePrice(v.price);
    if (price === null) return { ok: false, field: 'price', message: `Enter a price in whole dollars (up to $${PRICE_MAX.toLocaleString('en-US')}), or tick Free.` };
  }
  if (len(area) < AREA_MIN || len(area) > AREA_MAX) return { ok: false, field: 'area', message: 'Enter your city or area (not a street address).' };
  const lake = v.lake && LAKE_REGION[v.lake] ? v.lake : '';
  const region = lake ? LAKE_REGION[lake] : v.region;
  if (!REGIONS.some((r) => r[0] === region)) return { ok: false, field: 'region', message: 'Pick a region or a nearby lake.' };
  if (len(description) > DESC_MAX) return { ok: false, field: 'description', message: `Keep the description under ${DESC_MAX} characters.` };
  for (const [field, s] of [['title', title], ['area', area], ['description', description]]) {
    if (looksLinky(s)) return { ok: false, field, message: TEXT.contact_info };
  }
  // lake '' = none (also clears it on edit); the region always goes with it.
  return { ok: true, body: { title, category: v.category, condition: v.condition, price, area, region, lake, description } };
}
