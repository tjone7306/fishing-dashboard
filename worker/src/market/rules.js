// Marketplace listing rules (docs/SOCIAL-MARKET.md section 3): fields, text cleaning, prohibited items,
// contact info, scam signals. Pure functions, no I/O.
import { hasProfanity } from '../profile.js';
import { PLAN_LAKES } from '../plans.js';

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
// Control, format (bidi overrides, zero-width), private use, surrogates, line/paragraph separators.
const STRIP = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu;
// Never needed in a listing; everything is shown with textContent anyway (defence in depth). Quotes stay:
// rod lengths are written 7'2" and screens 12".
const ANGLE = /[<>`\\]/g;

/** One line: NFKC, control characters and <>`\ removed, whitespace collapsed, trimmed. */
export function cleanLine(raw) {
  return String(raw).normalize('NFKC').replace(STRIP, ' ').replace(ANGLE, '').replace(/\s+/g, ' ').trim();
}
/** Several lines (description): like a chat message; up to 2 blank lines in a row. */
export function cleanMultiline(raw) {
  return String(raw).normalize('NFKC')
    .replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .replace(STRIP, (c) => (c === '\n' || c === '‍' ? c : ''))
    .replace(ANGLE, '')
    .split('\n').map((l) => l.replace(/[^\S\n]+/g, ' ').replace(/\s+$/u, '')).join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

// ---------- contact info ----------
const TLDS = 'com|net|org|io|co|us|fish|info|biz|me|tv|xyz|ly|gg|app|shop|site|online|club|live|link|edu|gov';
const LINK = [
  /:\/\//, /\bwww\s*\./i, /\bhttps?\b/i,
  new RegExp(String.raw`[a-z0-9-]\.(?:${TLDS})\b`, 'i'),              // name.com
  new RegExp(String.raw`\b(?:dot|d0t)\s+(?:${TLDS})\b`, 'i'),         // "name dot com"
];
const EMAIL = /[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*(?:\.|\bdot\b)\s*[a-z]{2,}/i;
const SOCIAL = /(?:^|\s)@[a-z0-9_.]{3,}/i;                              // @someone
const PHONE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;  // US numbers: 602 555 1234
const SPELLED = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine)(?:[\s,.-]+(?:zero|one|two|three|four|five|six|seven|eight|nine)){6,}\b/i;
/** True when `s` holds a link, email, @handle or phone number. Model and serial numbers pass. */
export function hasContact(s) {
  return LINK.some((re) => re.test(s)) || EMAIL.test(s) || SOCIAL.test(s) || PHONE.test(s) || SPELLED.test(s);
}
const STREET = /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|cir|circle|hwy|highway|pkwy|parkway|trl|trail)\b/i;
/** An area must not be a street address ("1234 W Main St"). */
export const looksLikeAddress = (s) => /^\s*\d{2,6}\s+\p{L}/u.test(s) || (/\d/.test(s) && STREET.test(s));

// ---------- prohibited items and scam signals ----------
// Matched on whole words of a normalized copy (lower case, accents removed, anything but a-z0-9 a space).
// Phrases that are fine (gear) are blanked out first; a match right after "no", "not", "never", "won't",
// "don't", "without" ("No shipping, local pickup only") doesn't count.
const ALLOW = ['live bait tank', 'live bait tanks', 'live bait bucket', 'live bait buckets', 'live bait well', 'live bait cooler',
  'live bait container', 'live bait aerator', 'live bait pump', 'live bait net', 'live bait trap', 'shotgun rig', 'spear gun', 'speargun', 'flare gun', 'glue gun', 'heat gun', 'grease gun', 'caulk gun',
  'staple gun', 'paint gun', 'ammo can', 'ammo cans', 'ammo box', 'ammo boxes', 'ammo crate', 'gun metal', 'gunmetal',
  'weed guard', 'weedless', 'beer cooler', 'wine cooler', 'can cooler', 'live well', 'livewell', 'live scope',
  'livescope', 'live sonar', 'live view', 'live imaging', 'bait well', 'baitwell'];
export const REFUSE = Object.freeze([
  { rule: 'firearms', message: 'Firearms, gun parts and ammunition can\'t be listed.',
    words: ['gun', 'guns', 'firearm', 'firearms', 'handgun', 'handguns', 'pistol', 'pistols', 'rifle', 'rifles', 'shotgun',
      'shotguns', 'revolver', 'revolvers', 'ar15', 'ar 15', 'ak47', 'ak 47', 'glock', 'ammo', 'ammunition', 'bullets',
      'gunpowder', 'gun powder', 'suppressor', 'silencer', 'explosive', 'explosives', 'dynamite', 'fireworks'] },
  { rule: 'drugs', message: 'Drugs, cannabis and prescription medicine can\'t be listed.',
    words: ['marijuana', 'cannabis', 'thc', 'cbd', 'kratom', 'cocaine', 'meth', 'heroin', 'fentanyl', 'xanax', 'adderall',
      'oxycodone', 'oxy', 'percocet', 'psilocybin', 'shrooms'] },
  { rule: 'live_animals', message: 'Live animals and live bait can\'t be listed (Arizona restricts moving live baitfish and crayfish).',
    words: ['live bait', 'live fish', 'live minnow', 'live minnows', 'live shiners', 'live shad', 'live crayfish', 'live crawdads',
      'live crawdad', 'live crawfish', 'live waterdogs', 'live goldfish', 'live bluegill', 'puppy', 'puppies', 'kitten', 'kittens'] },
  { rule: 'licenses', message: 'Fishing licenses, tags and permits can\'t be sold.',
    words: ['fishing license', 'fishing licenses', 'hunting license', 'hunting tag', 'big game tag'] },
  { rule: 'shipping', message: 'Local pickup only: no shipping, escrow, wire transfers, gift cards or crypto.',
    words: ['will ship', 'can ship', 'shipping', 'ship it', 'ships free', 'ship to you', 'escrow', 'western union',
      'moneygram', 'wire transfer', 'wire the', 'gift card', 'gift cards', 'bitcoin', 'crypto', 'cryptocurrency', 'usdt'] },
]);
export const REVIEW = Object.freeze([
  { rule: 'payment_signal', words: ['zelle only', 'venmo only', 'paypal only', 'cash app only', 'cashapp only', 'deposit to hold',
    'deposit required', 'cashier s check', 'cashiers check', 'certified check', 'money order', 'my agent', 'pickup agent',
    'overpay', 'overpayment', 'paypal friends', 'out of state', 'out of town', 'deployed'] },
  { rule: 'alcohol_tobacco', words: ['beer', 'wine', 'liquor', 'whiskey', 'whisky', 'vodka', 'tequila', 'moonshine', 'alcohol',
    'tobacco', 'cigar', 'cigars', 'cigarettes', 'vape', 'vapes', 'edibles'] },
  { rule: 'recall', words: ['recall', 'recalled'] },
]);
const NEG = new Set(['no', 'not', 'never', 'wont', 'dont', 'without', 'nor']);

export function normalizeWords(s) {
  return ' ' + String(s).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/won't|won’t/g, 'wont').replace(/don't|don’t/g, 'dont')
    .replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}
function stripAllowed(n) {
  let s = n;
  for (const a of ALLOW) s = s.split(' ' + a + ' ').join(' _ ');
  return s;
}
/** Does normalized text `n` contain `phrase` as whole words, not negated? */
function hasPhrase(n, phrase) {
  const needle = ' ' + phrase + ' ';
  let i = n.indexOf(needle);
  while (i >= 0) {
    // Negated when one of the 3 words before it is a negation ("no shipping", "will not ship", "no trades or shipping").
    const before = n.slice(0, i).trim().split(' ').slice(-3);
    if (!before.some((w) => NEG.has(w))) return true;
    i = n.indexOf(needle, i + 1);
  }
  return false;
}
/** {verdict:'ok'} | {verdict:'refuse', rule, message} | {verdict:'review', rule} for listing text. */
export function checkProhibited(text) {
  const n = stripAllowed(normalizeWords(text));
  for (const r of REFUSE) if (r.words.some((w) => hasPhrase(n, w))) return { verdict: 'refuse', rule: r.rule, message: r.message };
  for (const r of REVIEW) if (r.words.some((w) => hasPhrase(n, w))) return { verdict: 'review', rule: r.rule };
  return { verdict: 'ok' };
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
  if (/^(?:wanted|wtb|iso|looking for)\b/i.test(v.title)) return bad('title', 'Listings are for things you are selling. "Wanted" posts aren\'t allowed.');

  v.category = pick('category');
  if (!CAT_KEYS.includes(v.category)) return bad('category', 'Pick a category.');
  v.condition = pick('condition');
  if (!COND_KEYS.includes(v.condition)) return bad('condition', 'Pick a condition.');

  let price = pick('price');
  if (typeof price === 'string' && /^\s*\$?\s*\d{1,6}\s*$/.test(price)) price = Number(price.replace(/[\s$]/g, ''));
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
  let region = pick('region');
  if ((region === undefined || region === null || region === '') && lake) region = LAKE_REGION[lake];
  if (!REGION_KEYS.includes(region)) return bad('region', 'Pick a region.');
  if (lake && LAKE_REGION[lake] !== region) return bad('region', 'That lake is in a different region.');
  v.region = region;

  const desc = pick('description');
  if (desc !== undefined && desc !== null && typeof desc !== 'string') return bad('description', 'Description must be text.');
  if (desc && desc.length > DESC_MAX * 8) return bad('description', `Descriptions can be up to ${DESC_MAX} characters.`);
  v.description = desc ? cleanMultiline(desc) : '';
  if (count(v.description) > DESC_MAX) return bad('description', `Descriptions can be up to ${DESC_MAX} characters.`);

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
  for (const [field, s] of [['title', v.title], ['area', v.area], ['description', v.description]]) {
    if (hasProfanity(s)) return bad(field, 'Please keep it family friendly.');
  }
  return { value: v };
}

/** Text the prohibited-item check and moderation look at. */
export const listingText = (v) => `${v.title}\n${v.area}\n${v.description}`;
/** Lower-case text for LIKE search. */
export const searchText = (v) => normalizeWords(`${v.title} ${v.description} ${v.area}`).trim();
