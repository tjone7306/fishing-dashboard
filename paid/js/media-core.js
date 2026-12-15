// Catch photos, web side: flag, Worker calls and every user-facing word (docs/SOCIAL-MEDIA.md section 10).
// No DOM here, so all of it is testable in plain node. The UI is paid/js/media.js, loaded only by
// paid/js/media-boot.js when PAID_CONFIG.SOCIAL_MEDIA is true. PHOTOS ONLY: no video of any kind.
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, workerFetch, workerUrl, noteAuthFailure, getToken, passState } from './pass.js';

export const mediaOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_MEDIA && cfg.WORKER_BASE);
/** "People I've messaged" is only offered while web chat is on (otherwise nobody could be a contact). */
export const friendsOffered = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_CHAT);
export const mediaSignedIn = (token = getToken(), now = Date.now()) => {
  const s = passState(token, now).state;
  return s === 'paid' || s === 'trial';
};

export const MAX_BYTES = 10 * 1024 * 1024;
// What the file picker offers. The Worker sniffs the bytes and never trusts this list.
export const ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif';

export const LAKE_NAMES = Object.freeze({
  pleasant: 'Lake Pleasant', roosevelt: 'Roosevelt Lake', apache: 'Apache Lake', canyon: 'Canyon Lake',
  saguaro: 'Saguaro Lake', bartlett: 'Bartlett Lake', alamo: 'Alamo Lake', horseshoe: 'Horseshoe Lake',
  mead: 'Lake Mead', powell: 'Lake Powell', mohave: 'Lake Mohave', lyman: 'Lyman Lake',
  sancarlos: 'San Carlos Lake', havasu: 'Lake Havasu', cragin: 'C.C. Cragin Reservoir',
});
export const lakeName = (k) => LAKE_NAMES[k] || k;

export const VISIBILITY = Object.freeze([
  { value: 'private', label: 'Only me', help: 'Nobody else can see it.' },
  { value: 'friends', label: "People I've messaged", help: 'Members you have chatted with, both ways.' },
  { value: 'public', label: 'Everyone on b4u.fish', help: "Shown in this lake's catches once it's checked." },
]);
export const visibilityChoices = (cfg = PAID_CONFIG) => VISIBILITY.filter((v) => v.value !== 'friends' || friendsOffered(cfg));
export const visibilityLabel = (v) => (VISIBILITY.find((x) => x.value === v) || VISIBILITY[0]).label;

export const KEEP_LOCATION_LABEL = "Keep the photo's location";
export const KEEP_LOCATION_HELP = 'Off by default. People who can see the photo could find where it was taken.';
export const MODERATION_NOTE = 'Every photo is checked (automatically, sometimes by a person) before anyone else can see it.';

export const REPORT_REASONS = Object.freeze([
  ['sexual', 'Nudity or sexual content'], ['hate', 'Hate or violence'], ['harassment', 'Harassment or bullying'],
  ['spam', 'Spam or advertising'], ['scam', 'Scam or fraud'], ['underage', 'Shows someone under 13'], ['other', 'Something else'],
]);

// ---------- HTTP ----------
/** One Worker call: {ok, status, body}. A 401 signs this device out the usual way (pass.js). */
export async function api(path, { method = 'GET', body, raw, fetchFn = authedFetch } = {}) {
  const opts = { method };
  if (raw !== undefined) { opts.headers = { 'Content-Type': 'application/octet-stream' }; opts.body = raw; }
  else if (body !== undefined) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetchFn(path, opts); } catch (e) { return { ok: false, status: 0, body: { error: 'offline' } }; }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) noteAuthFailure(401, j);
  return { ok: r.ok, status: r.status, body: j || {} };
}
const enc = encodeURIComponent;
export const mediaApi = (fetchFn = authedFetch, publicFetch = workerFetch) => ({
  me: () => api('/media/me', { fetchFn }),
  setup: () => api('/media/setup', { method: 'POST', body: { age_confirmed: true }, fetchFn }),
  create: (b) => api('/media/photos', { method: 'POST', body: b, fetchFn }),
  upload: (id, blob) => api(`/media/photos/${enc(id)}/upload`, { method: 'POST', raw: blob, fetchFn }),
  mine: (cursor) => api('/media/photos' + (cursor ? '?cursor=' + enc(cursor) : ''), { fetchFn }),
  update: (id, b) => api(`/media/photos/${enc(id)}`, { method: 'POST', body: b, fetchFn }),
  remove: (id) => api(`/media/photos/${enc(id)}/delete`, { method: 'POST', body: {}, fetchFn }),
  report: (id, reason, note) => api(`/media/photos/${enc(id)}/report`, { method: 'POST', body: { reason, ...(note ? { note } : {}) }, fetchFn }),
  appeal: (id, note) => api(`/media/photos/${enc(id)}/appeal`, { method: 'POST', body: note ? { note } : {}, fetchFn }),
  // The public gallery needs no sign-in: no token is sent.
  gallery: (lake, cursor) => api(`/media/lakes/${enc(lake)}/photos` + (cursor ? '?cursor=' + enc(cursor) : ''), { fetchFn: publicFetch }),
  // Image bytes for the owner's own (non-public) photos: an <img> can't send the token.
  image: async (url) => {
    try {
      const r = await fetchFn(url, { method: 'GET' });
      return r.ok ? await r.blob() : null;
    } catch (e) { return null; }
  },
});
/** Absolute URL for a public image (served with the sniffed type and nosniff). */
export const publicImageUrl = (photo, cfg = PAID_CONFIG) => (photo && photo.image_url
  ? (cfg && cfg.WORKER_BASE ? String(cfg.WORKER_BASE).replace(/\/$/, '') + photo.image_url : workerUrl(photo.image_url)) : '');

// ---------- words ----------
const ERRORS = {
  offline: "You're offline. Try again when you have a connection.",
  pass_required: 'Sharing catches is for web pass members.',
  paid_only: 'Sharing catches opens up when your trial becomes a web pass.',
  banned: "You can't post photos right now.",
  age_required: 'Confirm you are 13 or older first.',
  screen_name_required: 'Pick a screen name on the pass page first. It is shown with your photos.',
  handle_required: 'Pick a screen name on the pass page first. It is shown with your photos.',
  video_not_supported: "Videos aren't supported. Share a photo instead (JPEG, PNG, WebP or HEIC).",
  animated_not_supported: "Animated images aren't supported. Share a still photo instead.",
  unsupported_type: "That file type isn't supported. Use a JPEG, PNG, WebP or HEIC photo.",
  unreadable_image: "We couldn't read that photo. Try saving it as a JPEG and uploading again.",
  too_large: 'That photo is over 10 MB. Try a smaller one.',
  too_many_pixels: 'That picture has too many pixels to show on a phone. Save a smaller copy and try again.',
  quota_full: "You've reached the photo limit. Delete a few old ones to add more.",
  rate_limited: "You've added a lot of photos today. Try again tomorrow.",
  media_paused: 'Photo sharing is paused for a little while.',
  media_unavailable: 'Photos are unavailable right now. Try again later.',
  bad_lake: 'Pick a lake.', bad_species: 'Check the species name.', bad_length: 'Length must be between 0 and 120 inches.',
  bad_date: 'Pick a date in the last two years, not in the future.', bad_reason: 'Pick a reason.',
  already_uploaded: 'That photo is already saved. You can find it under "Your catches" on the pass page.',
  already_appealed: 'You already asked for a second look.', not_found: 'That photo is no longer here.',
};
export function errorText(res) {
  const b = (res && res.body) || {};
  if (res && res.status === 401) return 'Sign in again to share catches.';
  return ERRORS[b.error] || b.message || 'Something went wrong. Try again.';
}

/** Owner-facing status chip: {text, tone: ok|wait|warn|bad}. */
export function stateChip(photo) {
  switch (photo && photo.state) {
    case 'pending': return { text: 'Checking', tone: 'wait' };
    case 'approved': return photo.visibility === 'private' ? { text: 'Only you', tone: 'ok' } : { text: 'Shared', tone: 'ok' };
    case 'held': return { text: photo.appealed ? 'Under review (appealed)' : 'Under review', tone: 'warn' };
    case 'rejected': return { text: photo.appealed ? 'Removed (appealed)' : 'Removed', tone: 'bad' };
    case 'awaiting_upload': return { text: 'Not uploaded', tone: 'wait' };
    default: return { text: '', tone: 'wait' };
  }
}

/** What to tell the owner right after an upload. */
export function afterUploadText(photo) {
  if (!photo) return '';
  if (photo.state === 'approved') {
    if (photo.visibility === 'private') return 'Saved. Only you can see it.';
    return photo.visibility === 'public' ? `Shared on ${lakeName(photo.lake)}.` : "Shared with people you've messaged.";
  }
  if (photo.state === 'held') return 'Saved. A person will look at it before anyone else can see it.';
  if (photo.state === 'rejected') return "This photo was removed because it doesn't meet the community rules.";
  return 'Saved. It is being checked.';
}

/** "Largemouth bass, 18.5 in, Saguaro Lake, Dec 12" (only the parts that exist). */
export function caption(photo, { withLake = true } = {}) {
  if (!photo) return '';
  const parts = [];
  if (photo.species) parts.push(photo.species);
  if (photo.length_in) parts.push(`${fmtLength(photo.length_in)} in`);
  if (withLake && photo.lake) parts.push(lakeName(photo.lake));
  if (photo.caught_on) parts.push(shortDate(photo.caught_on));
  return parts.join(', ');
}
/** Alt text for the image: "Catch photo: largemouth bass, 18.5 in, at Saguaro Lake, by Tim#4821". */
export function altText(photo) {
  if (!photo) return 'Catch photo';
  const what = [photo.species, photo.length_in ? `${fmtLength(photo.length_in)} in` : null].filter(Boolean).join(', ');
  return ['Catch photo' + (what ? ': ' + what : ''), photo.lake ? 'at ' + lakeName(photo.lake) : null, photo.by ? 'by ' + photo.by : null].filter(Boolean).join(', ');
}
export const fmtLength = (n) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));
export function shortDate(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return '';
  return new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
/** Arizona "today" (UTC-7, no DST), for the date field's max. */
export const phxToday = (nowMs = Date.now()) => new Date(nowMs - 7 * 3600e3).toISOString().slice(0, 10);

/**
 * Checks a picked File before any request. '' = fine, else the message. The Worker re-checks the bytes.
 * Videos are named so the person knows why (photos only).
 */
export function pickProblem(file) {
  if (!file) return 'Pick a photo.';
  const t = String(file.type || '').toLowerCase();
  const n = String(file.name || '').toLowerCase();
  if (t.startsWith('video/') || /\.(mov|mp4|m4v|avi|webm|mkv|3gp|3g2|wmv|mpe?g|mts|m2ts|ogv|flv)$/.test(n)) return ERRORS.video_not_supported;
  if (file.size > MAX_BYTES) return ERRORS.too_large;
  if (t && !/^image\/(jpeg|png|webp|heic|heif)$/.test(t)) return ERRORS.unsupported_type;
  return '';
}
const isHeic = (file) => /^image\/hei[cf]$/i.test(file.type || '') || /\.hei[cf]$/i.test(file.name || '');
/**
 * HEIC can't be read by the first moderation pass, so a browser that can decode it (Safari) re-encodes it
 * as JPEG first; the re-encode also drops every metadata block. Any failure = send the original (the
 * Worker strips it and moderation holds it for a person).
 */
export async function prepareFile(file, g = globalThis) {
  if (!isHeic(file) || typeof g.createImageBitmap !== 'function' || typeof g.OffscreenCanvas !== 'function') return file;
  try {
    const bmp = await g.createImageBitmap(file);
    const c = new g.OffscreenCanvas(bmp.width, bmp.height);
    c.getContext('2d').drawImage(bmp, 0, 0);
    const out = await c.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    return out && out.size && out.size <= MAX_BYTES ? out : file;
  } catch (e) { return file; }
}

/** Validates the optional fields locally (same rules as the Worker). {body} or {error: message}. */
export function buildCreate({ lake, species, length, caught_on, visibility, keep_location }, nowMs = Date.now()) {
  if (!LAKE_NAMES[lake]) return { error: ERRORS.bad_lake };
  const b = { lake, visibility: VISIBILITY.some((v) => v.value === visibility) ? visibility : 'private', keep_location: keep_location === true };
  const s = String(species || '').trim();
  if (s) { if (s.length > 40) return { error: ERRORS.bad_species }; b.species = s; }
  const l = String(length ?? '').trim();
  if (l) {
    const n = Number(l);
    if (!Number.isFinite(n) || n <= 0 || n > 120) return { error: ERRORS.bad_length };
    b.length_in = n;
  }
  const d = String(caught_on || '').trim();
  if (d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > phxToday(nowMs)) return { error: ERRORS.bad_date };
    b.caught_on = d;
  }
  return { body: b };
}
