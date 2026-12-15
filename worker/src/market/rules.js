// Marketplace listing rules (docs/SOCIAL-MARKET.md section 3): fields, text cleaning, prohibited items,
// contact info, scam signals. Pure functions, no I/O.
import { PLAN_LAKES } from '../plans.js';
import { hasContact, hasStreetAddress, looksLikeAddress, notFamilyFriendly } from './screen.js';
// The text checks (contact info, addresses, prohibited items) live in screen.js.
export { hasContact, looksLikeAddress, hasStreetAddress, checkProhibited, REFUSE, REVIEW } from './screen.js';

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
/** Lake key -> region (the 15 bite-score lakes, PLAN_LAKES). */
export const LAKE_REGION = Object.freeze({
  pleasant: 'central', roosevelt: 'central', apache: 'central', canyon: 'central', saguaro: 'central',
  bartlett: 'central', horseshoe: 'central', alamo: 'west', mead: 'colorado_river', powell: 'colorado_river',
  mohave: 'colorado_river', havasu: 'colorado_river', lyman: 'rim', cragin: 'rim', sancarlos: 'rim',
});
export const LAKES = PLAN_LAKES;
export const REPORT_REASONS = Object.freeze(['prohibited', 'scam', 'wrong_info', 'offensive', 'other']);

export const TITLE_MIN = 4, TITLE_MAX = 80;
export const DESC_MAX = 2000;
export const AREA_MIN = 2, AREA_MAX = 40;
export const PRICE_MAX = 250000;
export const MAX_PHOTOS = 6;
export const NOTE_MAX = 500;

const keys = (pairs) => pairs.map((p) => p[0]);
const CAT_KEYS = keys(CATEGORIES), COND_KEYS = keys(CONDITIONS), REGION_KEYS = keys(REGIONS);
const count = (s) => [...s].length;

// ---------- cleaning ----------
// Invisible characters (format: bidi overrides, zero-width; private use, lone surrogates) are dropped, not turned
// into a space, so "g\u200bun" reads as one word. Controls and line/paragraph separators become a space.
const INVISIBLE = /[\p{Cf}\p{Co}\p{Cs}]/gu;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
// The zero-width joiner stays only inside an emoji (the description keeps 👨‍👩‍👧 whole), never between letters or digits.
const INVISIBLE_EXCEPT_EMOJI = /(?:(?<![\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}])\u200D|\u200D(?!\p{Extended_Pictographic})|(?!\u200D)[\p{Cf}\p{Co}\p{Cs}])/gu;
// Never needed in a listing; everything is shown with textContent anyway (defence in depth). Quotes stay:
// rod lengths are written 7'2" and screens 12".
const ANGLE = /[<>`\\]/g;

/** One line: NFKC, control characters and <>`\ removed, whitespace collapsed, trimmed. */
export function cleanLine(raw) {
  return String(raw).normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ').replace(ANGLE, '').replace(/\s+/g, ' ').trim();
}
/** Several lines (description): like a chat message; up to 2 blank lines in a row. */
export function cleanMultiline(raw) {
  return String(raw).normalize('NFKC')
    .replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(INVISIBLE_EXCEPT_EMOJI, '').replace(/[\p{Zl}\p{Zp}]/gu, '\n').replace(/(?!\n)\p{Cc}/gu, '')
    .replace(ANGLE, '')
    .split('\n').map((l) => l.replace(/[^\S\n]+/g, ' ').replace(/\s+$/u, '')).join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** Lower-case words (accents removed, anything but a-z0-9 a space): text search. */
export function normalizeWords(s) {
  return ' ' + String(s).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/won't|won’t/g, 'wont').replace(/don't|don’t/g, 'dont')
    .replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}

// ---------- fields ----------
const bad = (field, message) => ({ error: 'bad_field', field, message });

/**
 * Validate a create (all fields) or an edit (`cur` = the stored listing, missing fields keep their value).
 * Returns {value: {title, category, condition, price, area, region, lake, description, photos}} or an error
 * object {error, field?, message, rule?}.
 */
export function validateListing(b, cur = null) {
  const pick = (k) => (b[k] !== undefined ? b[k] : cur ? cur[k] : undefined);
  const v = {};

  const title = pick('title');
  if (typeof title !== 'string' || title.length > TITLE_MAX * 4) return bad('title', `Give it a title (${TITLE_MIN}-${TITLE_MAX} characters).`);
  v.title = cleanLine(title);
  if (count(v.title) < TITLE_MIN || count(v.title) > TITLE_MAX || !/[\p{L}\p{N}]/u.test(v.title)) return bad('title', `Titles are ${TITLE_MIN} to ${TITLE_MAX} characters.`);
  if (/^(?:wanted|wtb|iso|looking for|want to buy|in search of)\b/i.test(v.title)) return bad('title', 'Listings are for things you are selling. "Wanted" posts aren\'t allowed.');

  v.category = pick('category');
  if (!CAT_KEYS.includes(v.category)) return bad('category', 'Pick a category.');
  v.condition = pick('condition');
  if (!COND_KEYS.includes(v.condition)) return bad('condition', 'Pick a condition.');

  let price = pick('price');
  // "$1,250" and "1250.00" are fine; "12,50" or "1.250" are not guessed at.
  if (typeof price === 'string' && /^\s*\$?\s*(?:\d{1,6}|\d{1,3},\d{3})(?:\.00)?\s*$/.test(price)) price = Number(price.replace(/[\s$,]/g, ''));
  if (!Number.isInteger(price) || price < 0 || price > PRICE_MAX) return bad('price', `Enter a price in whole dollars (0 for free, up to $${PRICE_MAX.toLocaleString('en-US')}).`);
  v.price = price;

  const area = pick('area');
  if (typeof area !== 'string' || area.length > AREA_MAX * 4) return bad('area', 'Enter your city or area.');
  v.area = cleanLine(area);
  if (count(v.area) < AREA_MIN || count(v.area) > AREA_MAX || !/\p{L}/u.test(v.area)) return bad('area', `City or area, ${AREA_MIN} to ${AREA_MAX} characters.`);
  if (looksLikeAddress(v.area)) return bad('area', 'Just the city or area, never a street address.');

  let lake = pick('lake');
  if (lake === '' || lake === undefined) lake = null;
  if (lake !== null && !LAKES.includes(lake)) return bad('lake', 'Pick a lake from the list, or none.');
  v.lake = lake;
  // Picking another lake in an edit brings its region along unless the region is sent too.
  let region = cur && b.lake !== undefined && b.region === undefined && lake ? LAKE_REGION[lake] : pick('region');
  if ((region === undefined || region === null || region === '') && lake) region = LAKE_REGION[lake];
  if (!REGION_KEYS.includes(region)) return bad('region', 'Pick a region.');
  if (lake && LAKE_REGION[lake] !== region) return bad('region', 'That lake is in a different region.');
  v.region = region;

  const desc = pick('description');
  if (desc !== undefined && desc !== null && typeof desc !== 'string') return bad('description', 'Description must be text.');
  if (desc && desc.length > DESC_MAX * 8) return bad('description', `Descriptions can be up to ${DESC_MAX} characters.`);
  v.description = desc ? cleanMultiline(desc) : '';
  if (count(v.description) > DESC_MAX) return bad('description', `Descriptions can be up to ${DESC_MAX} characters.`);

  // Photos only: a listing never carries video.
  if (['video', 'videos', 'media'].some((k) => b[k] !== undefined && b[k] !== null)) return bad('photos', 'Listings take photos only, no video.');
  let photos = pick('photos');
  if (photos === undefined || photos === null) photos = [];
  if (typeof photos === 'string') { try { photos = JSON.parse(photos); } catch (e) { photos = null; } }
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS || photos.some((p) => typeof p !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(p))) {
    return bad('photos', `Up to ${MAX_PHOTOS} photos.`);
  }
  v.photos = [...new Set(photos)];

  // Contact info: all contact goes through "Message seller" (the main anti-scam rule).
  for (const [field, s] of [['title', v.title], ['area', v.area], ['description', v.description]]) {
    if (hasContact(s)) return { error: 'contact_info', field, message: 'No links, emails, @names or phone numbers. Buyers reach you with "Message seller".' };
  }
  for (const [field, s] of [['title', v.title], ['description', v.description]]) {
    if (hasStreetAddress(s)) return bad(field, 'Leave out street addresses. Agree on a public place to meet in messages.');
  }
  for (const [field, s] of [['title', v.title], ['area', v.area], ['description', v.description]]) {
    if (notFamilyFriendly(s)) return bad(field, 'Please keep it family friendly.');
  }
  return { value: v };
}

/** Text the prohibited-item check and moderation look at. */
export const listingText = (v) => `${v.title}\n${v.area}\n${v.description}`;
/** Lower-case text for LIKE search. */
export const searchText = (v) => normalizeWords(`${v.title} ${v.description} ${v.area}`).trim();
