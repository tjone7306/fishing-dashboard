// Signed-in name for the web pass: the screen name a person picks, the name they typed at Stripe
// Checkout, and a masked email as the last fallback. Pure functions, no I/O.
//
// Record fields (all optional, absent on older records):
//   screen_name    picked on the pass page (POST /account/profile); cleaned by cleanScreenName()
//   checkout_name  customer_details.name from checkout.session.completed (or customer_name on a later
//                  invoice.paid, which is how older accounts fill in); cleaned by cleanCheckoutName()
//   friendly_off   true when the person switched "Friendly messages" off (absent = on). Kept on the
//                  record, not only in the browser, so it follows the person to their second device.
//
// Display order: screen name, then Checkout name, then masked email ("ba…@example.com"). The full
// email is never part of a profile answer. Pages insert every one of these with textContent.
//
// Screen name rules: 2 to 24 characters after cleaning. 2 because a single character is not a name;
// 24 because it holds names like "Roosevelt Bass Chaser" and still fits on one line of a 320 px
// phone inside a sentence such as "<name>, conditions are looking great today."

export const SCREEN_NAME_MIN = 2;
export const SCREEN_NAME_MAX = 24;
export const CHECKOUT_NAME_MAX = 40;

const CONTROL = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu; // control, format (zero-width, bidi), private use
const DANGEROUS = /[<>&"'`\\]/g; // never needed in a name; removed so no later use can be tricked
const count = (s) => [...s].length;

/** NFKC (folds full-width and other look-alike forms), control and HTML-dangerous characters
 *  removed, runs of whitespace collapsed to one space, trimmed. */
export function cleanText(raw) {
  return String(raw).normalize('NFKC').replace(CONTROL, ' ').replace(DANGEROUS, '').replace(/\s+/g, ' ').trim();
}

// ---------- link / email / phone filter ----------
const TLDS = 'com|net|org|io|co|us|fish|info|biz|me|tv|xyz|ly|gg|app|shop|site|online|club|live|link|edu|gov';
const LINKISH = [
  /@/, // an email address or a social handle
  /:\/\//, /\bwww\b/i, /\bhttps?\b/i,
  new RegExp(String.raw`[a-z0-9-]\s*\.\s*(?:${TLDS})\b`, 'i'), // name.com, name . com
  new RegExp(String.raw`\b(?:dot|d0t)\s+(?:${TLDS})\b`, 'i'), // "name dot com"
];
/** 7 or more digits, with or without spaces, dots, dashes or brackets between them. */
const PHONE = /(?:\d[\s().+\-]*){7,}/;
export const looksLikeContact = (s) => LINKISH.some((re) => re.test(s)) || PHONE.test(s);

// ---------- basic profanity filter ----------
// Deliberately small. ANYWHERE words are refused inside any word; WHOLE words only when they stand
// alone, so fishing words stay allowed ("bass", "crappie", "saltwater", "cockpit", "grape").
const ANYWHERE = ['fuck', 'phuck', 'shit', 'bitch', 'cunt', 'asshole', 'nigg', 'faggot', 'whore', 'slut', 'pussy',
  'bastard', 'porn', 'penis', 'vagina', 'nazi', 'hitler', 'dildo', 'jizz', 'wank', 'retard', 'molest', 'rapist'];
// "Dick" is left out on purpose: it is also a first name.
const WHOLE = ['ass', 'arse', 'cock', 'cum', 'tit', 'tits', 'fag', 'twat', 'piss', 'rape', 'kkk', 'sex', 'anal',
  'fuk', 'fck', 'fuc', 'sht', 'btch', 'milf', 'prick'];
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', $: 's', '!': 'i' };

/** Words of `s` in lower case with look-alike digits mapped to letters; single letters in a row are
 *  joined so "f u c k" and "f.u.c.k" read as one word. */
function wordsOf(s) {
  const mapped = s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[013457$!]/g, (c) => LEET[c]);
  const out = [];
  let run = '';
  for (const w of mapped.split(/[^a-z]+/).filter(Boolean)) {
    if (w.length === 1) { run += w; continue; }
    if (run) { out.push(run); run = ''; }
    out.push(w);
  }
  if (run) out.push(run);
  return out;
}
export function hasProfanity(s) {
  return wordsOf(s).some((w) => {
    const base = w.replace(/(.)\1{2,}/g, '$1'); // "fuuuck" -> "fuck"
    return [w, base].some((x) => ANYWHERE.some((bad) => x.includes(bad)) || WHOLE.includes(x) || WHOLE.includes(x.replace(/s$/, '')));
  });
}

// Names that would read as the site speaking. Compared with spaces and punctuation removed.
const RESERVED = ['admin', 'administrator', 'moderator', 'support', 'staff', 'official', 'b4ufish', 'b4u', 'beforeyoufish', 'system'];

export const SCREEN_NAME_MESSAGES = {
  not_text: 'Enter a screen name.',
  too_short: `Screen names need at least ${SCREEN_NAME_MIN} characters.`,
  too_long: `Screen names can be up to ${SCREEN_NAME_MAX} characters.`,
  no_letters: 'Screen names need at least one letter or number.',
  contact: 'Screen names cannot include links, email addresses or phone numbers.',
  profanity: 'Please pick a different screen name (keep it family friendly).',
  reserved: 'That screen name is reserved. Please pick a different one.',
};

/** Clean and check a screen name. Returns {name} or {reason, message}. */
export function cleanScreenName(raw) {
  const fail = (reason) => ({ reason, message: SCREEN_NAME_MESSAGES[reason] });
  if (typeof raw !== 'string') return fail('not_text');
  if (raw.length > 200) return fail('too_long');
  const normal = String(raw).normalize('NFKC');
  const name = cleanText(raw);
  // Checked before AND after cleaning, so removed characters can't be used to split a link.
  if (looksLikeContact(normal) || looksLikeContact(name)) return fail('contact');
  if (count(name) < SCREEN_NAME_MIN) return fail('too_short');
  if (count(name) > SCREEN_NAME_MAX) return fail('too_long');
  if (!/[\p{L}\p{N}]/u.test(name)) return fail('no_letters');
  if (hasProfanity(name)) return fail('profanity');
  if (RESERVED.includes(name.toLowerCase().replace(/[^a-z0-9]/g, ''))) return fail('reserved');
  return { name };
}

/** The name typed at Stripe Checkout: cleaned and capped; null when empty or when it holds an email,
 *  a link or a phone number (the display then falls back to the masked email). No profanity filter:
 *  it is the person's own billing name and is only ever shown back to them. */
export function cleanCheckoutName(raw) {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  const s = cleanText(raw);
  if (!s || looksLikeContact(s) || !/[\p{L}]/u.test(s)) return null;
  return [...s].slice(0, CHECKOUT_NAME_MAX).join('').trim() || null;
}

/** "bassfan22@example.com" -> "ba…@example.com": at most 2 characters of the local part, and never all
 *  of it ("ab@x.com" -> "a…@x.com", "a@x.com" -> "…@x.com"). */
export function maskEmail(email) {
  const s = cleanText(email == null ? '' : email);
  const at = s.lastIndexOf('@');
  if (at < 0) return 'Signed in';
  const local = [...s.slice(0, at)];
  const domain = s.slice(at + 1).toLowerCase();
  const keep = Math.min(2, Math.max(0, local.length - 1));
  return `${local.slice(0, keep).join('')}…@${domain}`;
}

/** What the pages may show for this account. Never contains the full email. */
export function profileOf(acct) {
  const screen = (acct && typeof acct.screen_name === 'string' && acct.screen_name) || null;
  const checkout = (acct && typeof acct.checkout_name === 'string' && acct.checkout_name) || null;
  return {
    screen_name: screen,
    display_name: screen || checkout || maskEmail(acct && acct.email),
    name_source: screen ? 'screen' : checkout ? 'checkout' : 'email',
    friendly: !(acct && acct.friendly_off),
  };
}

/** The name for email greetings ("Hi X,"): the screen name only, and only while "Friendly messages"
 *  is on; null otherwise, and the email then has no greeting line. Never the Checkout name (a full
 *  billing name reads like a bank) and never the masked email (it would greet a person as
 *  "ba…@example.com"). Cleaned again here, so even a record written before the screen-name rules
 *  can't carry markup or line breaks into an email; emails still HTML-escape it on top. */
export function greetingName(acct) {
  if (!acct || acct.friendly_off || typeof acct.screen_name !== 'string') return null;
  const n = [...cleanText(acct.screen_name)].slice(0, SCREEN_NAME_MAX).join('').trim();
  return n || null;
}

/** Remember the Checkout name on the record. Returns true when the record changed. */
export function noteCheckoutName(acct, raw, { onlyIfMissing = false } = {}) {
  if (onlyIfMissing && acct.checkout_name) return false;
  const n = cleanCheckoutName(raw);
  if (!n || n === acct.checkout_name) return false;
  acct.checkout_name = n;
  return true;
}
