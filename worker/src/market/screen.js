// Text checks for marketplace listings (docs/SOCIAL-MARKET.md section 3.3): contact info, street addresses,
// family-friendly words, prohibited items, scam signals. Pure functions, no I/O. Used by rules.js.
import { hasProfanity } from '../profile.js';

// ---------- folding (for CHECKS only; what is stored and shown is the cleaned original) ----------
// Cyrillic and Greek letters that look like Latin ones, so "gmаil" (Cyrillic a) reads as "gmail".
const LOOKALIKE = { а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', ё: 'e', һ: 'h', і: 'i', ї: 'i', ј: 'j', к: 'k', ӏ: 'l', м: 'm', н: 'h', о: 'o', р: 'p',
  ѕ: 's', т: 't', ԛ: 'q', у: 'y', ѵ: 'v', ԝ: 'w', х: 'x', α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ı: 'i' };
const ND = /\p{Nd}/u;
/** Any script's decimal digit -> 0-9 (digits come in runs of ten consecutive code points). */
function digit(c) {
  let cp = c.codePointAt(0), n = 0;
  while (ND.test(String.fromCodePoint(cp - 1 - n))) n++;
  return String(n % 10);
}
/** Compatibility forms, accents, invisible characters, look-alike letters and other digits folded to plain text. */
export function fold(s) {
  return String(s).normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '')
    .replace(/[^\x00-\x7f]/gu, (c) => {
      const low = c.toLowerCase();
      if (LOOKALIKE[low]) return c === low ? LOOKALIKE[low] : LOOKALIKE[low].toUpperCase();
      return ND.test(c) ? digit(c) : c;
    })
    .replace(/[‘’ʼ′]/g, "'").replace(/[‐‑‒–—―−]/g, '-');
}

// ---------- contact info ----------
const TLDS = 'com|net|org|io|co|us|fish|info|biz|me|tv|xyz|ly|gg|app|shop|site|online|club|live|link|edu|gov';
const DOTTED = new RegExp(String.raw`[a-z0-9-]\.(${TLDS})\b`, 'gi');                 // name.com
// "Smooth reel.Net included": a missing space after a full stop, not a link.
const SENTENCE = new Set(['Net', 'Live', 'Fish', 'Link', 'Club', 'App', 'Shop', 'Site', 'Online', 'Me', 'Us', 'Info']);
const LINK = [/:\/\//, /\bwww\s*\./i, /\bhttps?\b/i,
  /[a-z0-9-]\s*(?:\.|\(\.\)|\[\.\])\s*com\b/i,                                         // "name . com", "name[.]com"
  new RegExp(String.raw`\b(?:dot|d0t)\s+(?:${TLDS})\b`, 'i'),                          // "name dot com"
  new RegExp(String.raw`[([]\s*(?:dot|d0t)\s*[)\]]\s*(?:${TLDS})\b`, 'i')];            // "name (dot) com"
const EMAIL = /[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*(?:\.|\bdot\b)\s*[a-z]{2,}/i;
const MAILBOX = /\b(?:gmail|hotmail|ymail|protonmail)\b/i;                             // "timjones at gmail"
const SOCIAL = /(?:^|[^a-z0-9.@])@(?=[a-z0-9_.]*[a-z])[a-z0-9_.]{3,}/i;                // @someone, IG:@someone; not "@5000 rpm"
const APPS = /\b(?:whats\s?app|telegram)\b|\b(?:instagram|insta|ig|facebook|fb|snapchat|tiktok)\s*(?:[:=]|\b(?:is|at|me)\b)\s*[a-z0-9_.]{3,}/i;
const SEP = String.raw`[\s.\-_/·•|*~()]{0,3}`;
// US numbers (area code and exchange never start with 0 or 1, so part numbers like 000-15982-001 pass).
const PHONE = new RegExp(String.raw`(?<!\d)(?:\+?1${SEP})?[2-9]\d{2}${SEP}[2-9]\d{2}${SEP}\d{4}(?!\d)`);
const ONE_BY_ONE = /(?<!\d)(?:\d[\s.\-_/]{1,3}){9}\d(?!\d)/;                           // 6 0 2 5 5 5 1 2 3 4
const ANY_TEN = /(?<!\d)[2-9](?:[\s.\-_/]{0,2}\d){9}(?!\d)/;                            // "six 0 2 five five five 1234"
const CALL = String.raw`\b(?:call|text|txt|tel|reach me|my (?:cell|phone|number)|(?:cell|phone)\s*[:#])[^\d\n]{0,12}`;
const CALL_ME = new RegExp(String.raw`${CALL}(?:\d{3}[\s.-]?\d{4}(?!\d)|(?:\d${SEP}){10})`, 'i'); // "text 555-1234"
const WORD_DIGIT = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const NUMBER_WORDS = new RegExp(String.raw`\b(?:${Object.keys(WORD_DIGIT).join('|')})\b`, 'gi');
const SPELLED = /\b(?:zero|one|two|three|four|five|six|seven|eight|nine)(?:[\s,.-]+(?:zero|one|two|three|four|five|six|seven|eight|nine)){6,}\b/i;
const OUR_SITE = /(?<![a-z0-9.@-])b4u\.fish(?![\w/-]|\.\w)/gi;                         // "message me on b4u.fish" is fine

/** True when `s` holds a link, email, @handle, messaging-app id or phone number. Model and serial numbers pass. */
export function hasContact(raw) {
  const s = fold(raw).replace(OUR_SITE, ' ');
  for (const m of s.matchAll(DOTTED)) if (!SENTENCE.has(m[1])) return true;
  if (LINK.some((re) => re.test(s)) || EMAIL.test(s) || MAILBOX.test(s) || SOCIAL.test(s) || APPS.test(s) || SPELLED.test(s)) return true;
  // Numbers: "602-555-O123", "six02 555 1234", "602 five five five 1234".
  let words = 0;
  const n = s.replace(NUMBER_WORDS, (w) => { words++; return String(WORD_DIGIT[w.toLowerCase()]); })
    .replace(/(?<=\d)[oO](?=[\d-])|(?<=[\d-])[oO](?=\d)/g, '0').replace(/(?<=\d)[lI](?=\d)/g, '1');
  if (words >= 3 && ANY_TEN.test(n)) return true;
  return [s, n].some((x) => PHONE.test(x) || ONE_BY_ONE.test(x) || CALL_ME.test(x));
}

// ---------- street addresses ----------
const STREET = /\b(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|cir|circle|hwy|highway|pkwy|parkway|trl|trail)\b/i;
/** The area field must not be a street address ("1234 W Main St"). */
export const looksLikeAddress = (s) => /^\s*\d{2,6}\s+\p{L}/u.test(s) || (/\d/.test(s) && STREET.test(s));
// In a title or description only a full house number + street counts: "1234 W Main St", "4521 Desert Willow Lane".
// Ambiguous words (drive, way, place) need a compass direction, so "115 hp direct drive" passes.
const HOUSE = [
  /(?<![\w$.-])\d{2,6}\s+(?:n|s|e|w|north|south|east|west)\.?\s+(?:[a-z0-9']+\s+){1,3}(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|ct|court|pl|place|cir|circle|pkwy|parkway|trl|trail)\b/i,
  /(?<![\w$.-])\d{3,6}\s+(?:[A-Z][a-z']+\s+){1,3}(?:St|Street|Ave|Avenue|Blvd|Boulevard|Ln|Lane|Rd|Road|Pkwy|Ct|Cir)\b/,
];
export const hasStreetAddress = (raw) => { const s = fold(raw); return HOUSE.some((re) => re.test(s)); };

// ---------- family friendly ----------
// The screen-name filter reads look-alike digits as letters, so plain numbers spell words: 455 (the most common
// sonar frequency, 455 kHz) is "ass". Numbers and a few real product words are blanked first.
const PLAIN_NUMBER = /(?<![\p{L}\d])\$?[a-z]?\d{2,}(?:[.,/x-]\d+)*\s?(?:[a-z]|khz|hz|lbs?|hp)?(?![\p{L}\d])|(?<![\p{L}\d])\d(?:[\s.,/x-]+\d)*(?![\p{L}\d])/giu;
const FINE_WORDS = /\b(?:fire|flame)?[\s-]?retardants?\b|\bmatsushita\b/gi;
export const notFamilyFriendly = (s) => hasProfanity(String(s).replace(PLAIN_NUMBER, ' ').replace(FINE_WORDS, ' '));

// ---------- prohibited items and scam signals ----------
// Matched on whole words of a folded copy split into clauses. Gear phrases (ALLOW) are blanked first.
const ALLOW = [
  'live bait (?:tanks?|buckets?|wells?|coolers?|containers?|aerators?|pumps?|nets?|traps?|rods?|reels?|rigs?|hooks?|fishing|setups?|systems?|bags?|box(?:es)?|cages?|timers?|combos?)',
  '(?:for|using|fish|fishing|used with|fished with) live bait',
  '(?:keep|keeps|keeping|see|seeing|watch|watching|shows?|find|finds) (?:your |the |my )?live fish', 'live fish (?:finders?|imaging|sonar|views?|targets?|cameras?)',
  'shotgun rigs?', 'spearguns?', 'pistol grips?',
  '(?:spear|flare|glue|heat|grease|caulk|caulking|staple|paint|spray|nail|rivet|solder|soldering|massage|radar|water|squirt|nerf) guns?',
  'ammo (?:cans?|box(?:es)?|crates?)', 'gun ?metal', 'explosive (?:top ?water|strikes?|hits?|bites?|action|hooksets?|power|speed|fun|fishing)', 'dynamite baits?',
  'weed ?guards?', 'weedless', '(?:beer|wine|can) coolers?', 'cigar (?:minnows?|floats?|weights?)',
  'live ?wells?', 'live ?scope', 'live (?:sonar|view|imaging)', 'bait ?wells?', 'shipping (?:containers?|box(?:es)?|labels?|weight)',
].map((p) => new RegExp(` ${p}(?= )`, 'g'));

// negate: 'list'  = "no shipping", "no trades or shipping", "no escrow, gift cards or crypto" don't count
//         'near'  = only right after the negation ("no guns", "not a gun"): "never fired pistol" still counts
export const REFUSE = Object.freeze([
  { rule: 'firearms', negate: 'near', message: 'Firearms, gun parts and ammunition can\'t be listed.',
    words: ['gun', 'guns', 'firearm', 'firearms', 'handgun', 'handguns', 'pistol', 'pistols', 'rifle', 'rifles', 'shotgun',
      'shotguns', 'revolver', 'revolvers', 'ar15', 'ar 15', 'ak47', 'ak 47', 'glock', 'glocks', 'ammo', 'ammunition', 'bullets',
      'gunpowder', 'gun powder', 'suppressor', 'silencer', 'explosive', 'explosives', 'dynamite', 'fireworks'] },
  { rule: 'drugs', negate: 'near', message: 'Drugs, cannabis and prescription medicine can\'t be listed.',
    words: ['marijuana', 'cannabis', 'thc', 'cbd', 'kratom', 'cocaine', 'meth', 'heroin', 'fentanyl', 'xanax', 'adderall',
      'oxycodone', 'oxy', 'percocet', 'psilocybin', 'shrooms'] },
  { rule: 'live_animals', negate: 'list', message: 'Live animals and live bait can\'t be listed (Arizona restricts moving live baitfish and crayfish).',
    words: ['live bait', 'live fish', 'live minnow', 'live minnows', 'live shiners', 'live shad', 'live crayfish', 'live crawdads',
      'live crawdad', 'live crawfish', 'live waterdogs', 'live goldfish', 'live bluegill', 'puppy', 'puppies', 'kitten', 'kittens'] },
  { rule: 'licenses', negate: 'near', message: 'Fishing licenses, tags and permits can\'t be sold.',
    words: ['fishing license', 'fishing licenses', 'hunting license', 'hunting licenses', 'hunting tag', 'hunting tags', 'big game tag'] },
  { rule: 'shipping', negate: 'list', message: 'Local pickup only: no shipping, escrow, wire transfers, gift cards or crypto.',
    words: ['will ship', 'can ship', 'willing to ship', 'happy to ship', 'shipping', 'ship it', 'ships free', 'ship to you', 'ship anywhere', 'ship nationwide',
      'escrow', 'western union', 'moneygram', 'wire transfer', 'wire transfers', 'wire money', 'wire the money', 'wire the funds', 'wire the payment', 'wire me',
      'gift card', 'gift cards', 'bitcoin', 'crypto', 'cryptocurrency', 'usdt'] },
]);
export const REVIEW = Object.freeze([
  { rule: 'payment_signal', negate: 'list', words: ['zelle only', 'venmo only', 'paypal only', 'cash app only', 'cashapp only', 'deposit to hold',
    'deposit required', 'cashier s check', 'cashiers check', 'certified check', 'money order', 'my agent', 'pickup agent',
    'overpay', 'overpayment', 'paypal friends', 'out of state', 'out of town', 'deployed'] },
  { rule: 'alcohol_tobacco', negate: 'list', words: ['beer', 'wine', 'liquor', 'whiskey', 'whisky', 'vodka', 'tequila', 'moonshine', 'alcohol',
    'tobacco', 'cigar', 'cigars', 'cigarettes', 'vape', 'vapes', 'edibles'] },
  { rule: 'recall', negate: 'list', words: ['recall', 'recalled'] },
]);

const NEG = new Set(['no', 'not', 'never', 'without', 'nor', 'cannot', 'cant', 'wont', 'dont', 'doesnt', 'isnt', 'arent', 'wouldnt']);
const NEAR_FILL = new Set(['a', 'an', 'any', 'for', 'or', 'the', 'trade', 'trades']);
const JOIN = new Set(['or', 'and', 'nor', 'any', '_']);
// After a comma these show the seller DOES offer it: "no trades, shipping available", "no holds, shipping $20".
const OFFERED = new Set(['available', 'free', 'ok', 'okay', 'possible', 'included', 'includes', 'extra', 'offered', 'accepted', 'accept', 'welcome', 'pay', 'pays',
  'paid', 'cost', 'costs', 'buyer', 'negotiable', 'yes', 'only', 'fine', 'preferred', 'can', 'will', 'is', 'for']);
const NOT_AFTER = /^ (?:(?:is|are) )?(?:(?:not|isnt|arent) (?:available|offered|possible|an option|provided)|unavailable) /;

/** Lower-case words with " . " between sentences / lines and " , " at commas. */
function clauses(s) {
  return ' ' + fold(s).toLowerCase().replace(/n't\b/g, 'nt')
    .replace(/[.;:!?]+(?=\s|$)|[\n()|•]|\s-+\s/g, ' \u0001 ').replace(/,(?!\d)/g, ' \u0002 ')
    .replace(/[^a-z0-9\u0001\u0002]+/g, ' ').replace(/\u0001/g, '.').replace(/\u0002/g, ',').trim() + ' ';
}
function negated(before, after, phrase, mode) {
  const back = before.trim().split(' ').filter(Boolean);
  const own = [];
  while (back.length && back.at(-1) !== '.' && back.at(-1) !== ',') own.unshift(back.pop());
  if (mode === 'near') {
    let i = own.length - 1;
    while (i >= 0 && NEAR_FILL.has(own[i])) i--;
    return i >= 0 && ['no', 'not', 'without', 'nor'].includes(own[i]);
  }
  if (NOT_AFTER.test(after)) return true;
  const verb = /^(?:will|can|willing|happy) /.test(phrase);
  if (verb) return NEG.has(own.at(-1)); // "no holds can ship" is an offer
  if (own.slice(-3).some((w) => NEG.has(w))) return true;
  // "no shipping, escrow, gift cards or crypto": a plain list that started with a negation.
  if (!own.every((w) => JOIN.has(w) || /^(?:gift|cards?|wires?|transfers?|escrow|crypto|bitcoin|shipping|trades?|holds?|checks?)$/.test(w))) return false;
  const rest = after.trim().split(' ');
  const end = rest.findIndex((w) => w === '.' || w === ',');
  if ((end < 0 ? rest : rest.slice(0, end)).some((w) => OFFERED.has(w) || /^\d/.test(w))) return false;
  while (back.at(-1) === ',') {
    back.pop();
    const seg = [];
    while (back.length && back.at(-1) !== '.' && back.at(-1) !== ',') seg.unshift(back.pop());
    if (seg.length > 4) return false;
    if (seg.slice(0, 2).some((w) => NEG.has(w))) return true;
  }
  return false;
}
function hasPhrase(n, phrase, mode) {
  const needle = ' ' + phrase + ' ';
  for (let i = n.indexOf(needle); i >= 0; i = n.indexOf(needle, i + 1)) {
    if (!negated(n.slice(0, i + 1), n.slice(i + needle.length - 1), phrase, mode)) return true;
  }
  return false;
}
/** {verdict:'ok'} | {verdict:'refuse', rule, message} | {verdict:'review', rule} for listing text. */
export function checkProhibited(text) {
  let n = clauses(text);
  for (const a of ALLOW) n = n.replace(a, ' _');
  for (const r of REFUSE) if (r.words.some((w) => hasPhrase(n, w, r.negate))) return { verdict: 'refuse', rule: r.rule, message: r.message };
  for (const r of REVIEW) if (r.words.some((w) => hasPhrase(n, w, r.negate))) return { verdict: 'review', rule: r.rule };
  return { verdict: 'ok' };
}
