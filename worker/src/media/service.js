// Catch photos: everything that touches D1 and R2 (docs/SOCIAL-MEDIA.md). Routes are in routes.js.
// D1 = CHAT_DB (shared with chat: handles, blocks, bans, reports). R2 = MEDIA (keys p/<photo id>).
import { entitlement } from '../store.js';
import { randomId } from '../crypto.js';
import { cleanText, looksLikeContact, hasProfanity } from '../profile.js';
import { PLAN_LAKES } from '../plans.js';
import { getHandle, claimHandle, formatHandle } from '../chat/handles.js';
import { REPORT_REASONS, LIMITS as CHAT_LIMITS } from '../chat/limits.js';
import { sniff, declaredVideo } from './sniff.js';
import { stripMetadata, StripError } from './strip.js';
import { sizeProblem } from './dimensions.js';
import { moderatePhoto, REJECTED_REASON, HELD_REASON } from './moderation.js';
import {
  MAX_BYTES, MAX_PHOTOS, MAX_TOTAL_BYTES, UPLOAD_LIMITS, AWAITING_TTL_MS, PENDING_TTL_MS, STRIKE_WINDOW_MS, STRIKES_FOR_BAN,
  STRIKE_BAN_MS, DEFAULT_REPORT_HOLD, PAGE, SPECIES_MAX, NOTE_MAX, MAX_LENGTH_IN, OLDEST_DAYS, VISIBILITY,
} from './limits.js';

export const mediaEnabled = (env) => !!env && env.SOCIAL_MEDIA === 'on';
export const mediaReady = (env) => !!(env && env.CHAT_DB && env.MEDIA);
export const mediaPaused = (env) => !!env && env.SOCIAL_MEDIA_PAUSED === 'true';
const db = (env) => env.CHAT_DB;

export const STATUS = {
  bad_request: 400, bad_lake: 400, bad_visibility: 400, bad_species: 400, bad_length: 400, bad_date: 400,
  bad_reason: 400, bad_cursor: 400, unsupported_type: 415, video_not_supported: 415, animated_not_supported: 415, unreadable_image: 422,
  signin: 401, device_removed: 401, pass_required: 402, paid_only: 403, banned: 403, age_required: 403,
  handle_required: 409, screen_name_required: 409, handle_unavailable: 409, already_uploaded: 409,
  already_appealed: 409, cannot_appeal: 409, not_found: 404, too_large: 413, too_many_pixels: 413, quota_full: 429,
  rate_limited: 429, media_paused: 503, media_unavailable: 503,
};
export const MESSAGES = {
  video_not_supported: "Videos aren't supported. Share a photo instead (JPEG, PNG, WebP or HEIC).",
  animated_not_supported: "Animated images aren't supported. Share a still photo instead.",
  unsupported_type: 'That file type isn\'t supported. Use a JPEG, PNG, WebP or HEIC photo.',
  unreadable_image: "We couldn't read that photo. Try saving it as a JPEG and uploading again.",
  too_large: 'That photo is over 10 MB. Try a smaller one.',
  too_many_pixels: 'That picture has too many pixels to show on a phone. Save a smaller copy and try again.',
  quota_full: "You've reached the photo limit for now.",
  rate_limited: "You've added a lot of photos today. Try again tomorrow.",
  media_paused: 'Photo sharing is paused for a little while.',
  banned: "You can't post photos right now.",
};
export const fail = (error, extra = {}) => ({ error, status: STATUS[error] || 400, ...(MESSAGES[error] ? { message: MESSAGES[error] } : {}), ...extra });

const ph = (n) => Array(n).fill('?').join(', ');
const phxDate = (ms) => new Date(ms - 7 * 3600e3).toISOString().slice(0, 10);

// ---------- membership, bans, gate ----------
/** null when `acct` may post photos, else 'pass_required' | 'paid_only'. Same rule as chat, own trial switch. */
export function memberCode(env, acct, now) {
  if (!acct || acct.revoked) return 'pass_required';
  const ent = entitlement(acct, now);
  if (ent.state === 'paid' || Number(acct.app_paid_until) > now) return null;
  if (ent.state === 'trial') return env.SOCIAL_MEDIA_TRIAL === 'true' ? null : 'paid_only';
  return 'pass_required';
}

/** Active photo ban or chat ban: {until} or null. */
export async function banOf(env, id, now) {
  for (const t of ['media_bans', 'chat_bans']) {
    const r = await db(env).prepare(`SELECT until FROM ${t} WHERE account_id = ?`).bind(id).first();
    if (r && (r.until === null || r.until === undefined || r.until > now)) return { until: r.until ?? null };
  }
  return null;
}

/** null when `acct` may post, else an error code. level 'basic' skips age + handle. */
export async function gateCode(env, acct, now, level = 'full') {
  const m = memberCode(env, acct, now);
  if (m) return m;
  if (await banOf(env, acct.id, now)) return 'banned';
  if (level === 'basic') return null;
  const s = await db(env).prepare('SELECT age_confirmed_at FROM chat_settings WHERE account_id = ?').bind(acct.id).first();
  if (!s || !s.age_confirmed_at) return 'age_required';
  if (!(await getHandle(db(env), acct.id))) return 'handle_required';
  return null;
}

/** POST /media/setup {age_confirmed: true}: 13+ and the handle (shared with chat). */
export async function setup(env, acct, b, now) {
  if (b.age_confirmed !== true) return fail('bad_request', { message: 'Confirm you are 13 or older.' });
  await db(env).prepare(`INSERT INTO chat_settings (account_id, age_confirmed_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET age_confirmed_at = COALESCE(chat_settings.age_confirmed_at, excluded.age_confirmed_at), updated_at = excluded.updated_at`)
    .bind(acct.id, now, now).run();
  const h = await claimHandle(db(env), acct.id, acct.screen_name, now);
  if (h.error) return fail(h.error, h.error === 'screen_name_required' ? { message: 'Pick a screen name first.' } : {});
  return { ok: true, handle: formatHandle(h.row) };
}

// ---------- counters ----------
async function windowWait(env, id, now, over) {
  for (const { n, win } of UPLOAD_LIMITS) {
    const r = await db(env).prepare("SELECT COUNT(*) AS n, MIN(at) AS first FROM media_rl WHERE account_id = ? AND kind = 'up' AND at > ?").bind(id, now - win * 1000).first();
    if (r && (over ? r.n > n : r.n >= n)) return Math.max(1, Math.ceil(((r.first || now) + win * 1000 - now) / 1000));
  }
  return 0;
}
/** Records one upload event, or returns the seconds to wait (re-checked after the write, like chat). */
async function takeUpload(env, id, now) {
  const pre = await windowWait(env, id, now, false);
  if (pre) return pre;
  const ins = await db(env).prepare("INSERT INTO media_rl (account_id, kind, at) VALUES (?, 'up', ?)").bind(id, now).run();
  const post = await windowWait(env, id, now, true);
  if (post) {
    await db(env).prepare('DELETE FROM media_rl WHERE rowid = ?').bind(ins.meta.last_row_id).run();
    return post;
  }
  return 0;
}
export async function usage(env, id) {
  const r = await db(env).prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM media_photos WHERE owner_id = ? AND state != 'rejected'").bind(id).first();
  return { photos: r ? r.n : 0, bytes: r ? r.bytes : 0 };
}
export async function uploadsLeftToday(env, id, now) {
  const r = await db(env).prepare("SELECT COUNT(*) AS n FROM media_rl WHERE account_id = ? AND kind = 'up' AND at > ?").bind(id, now - 86400e3).first();
  return Math.max(0, UPLOAD_LIMITS[0].n - (r ? r.n : 0));
}

// ---------- field validation ----------
function cleanFields(b, now, partial = false) {
  const out = {};
  if (!partial || 'lake' in b) {
    if (typeof b.lake !== 'string' || !PLAN_LAKES.includes(b.lake)) return { error: 'bad_lake' };
    out.lake = b.lake;
  }
  if ('species' in b) {
    if (b.species === null || b.species === '') out.species = null;
    else {
      if (typeof b.species !== 'string') return { error: 'bad_species' };
      const s = [...cleanText(b.species)].slice(0, SPECIES_MAX).join('');
      if (!s || looksLikeContact(s) || hasProfanity(s)) return { error: 'bad_species' };
      out.species = s;
    }
  }
  if ('length_in' in b) {
    if (b.length_in === null || b.length_in === '') out.length_in = null;
    else {
      const n = Number(b.length_in);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_LENGTH_IN) return { error: 'bad_length' };
      out.length_in = Math.round(n * 4) / 4; // quarter inches
    }
  }
  if ('caught_on' in b) {
    if (b.caught_on === null || b.caught_on === '') out.caught_on = null;
    else {
      const d = b.caught_on;
      if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z'))
        || new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) !== d) return { error: 'bad_date' };
      if (d > phxDate(now) || d < phxDate(now - OLDEST_DAYS * 864e5)) return { error: 'bad_date' };
      out.caught_on = d;
    }
  }
  if ('visibility' in b) {
    if (!VISIBILITY.includes(b.visibility)) return { error: 'bad_visibility' };
    out.visibility = b.visibility;
  }
  return { fields: out };
}

// ---------- friends (chat contacts) ----------
/**
 * True when x and y share a plain 1:1 chat thread in which BOTH sent at least one delivered message, and
 * neither blocked the other. Any error (chat tables missing...) = false: "friends" fails closed to private.
 */
export async function isFriend(env, x, y) {
  if (!x || !y || x === y) return false;
  if (!env || env.SOCIAL_CHAT !== 'on') return false; // chat off: "friends" behaves as private
  try {
    const [a, c] = x < y ? [x, y] : [y, x];
    const t = await db(env).prepare("SELECT id FROM chat_threads WHERE a_id = ? AND b_id = ? AND listing_key = ''").bind(a, c).first();
    if (!t) return false;
    const blk = await db(env).prepare('SELECT 1 AS x FROM chat_blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1').bind(x, y, y, x).first();
    if (blk) return false;
    const r = await db(env).prepare("SELECT COUNT(DISTINCT sender_id) AS n FROM chat_messages WHERE thread_id = ? AND state = 'sent' AND sender_id IN (?, ?)").bind(t.id, x, y).first();
    return !!r && r.n === 2;
  } catch (e) {
    return false;
  }
}

// ---------- visibility ----------
/** 'owner' | 'viewer' | null (not visible: answer 404). */
export async function access(env, row, viewerId, now) {
  if (!row) return null;
  if (viewerId && row.owner_id === viewerId) return 'owner';
  if (row.state !== 'approved' || row.urgent) return null;
  if (row.visibility === 'private') return null;
  if (await banOf(env, row.owner_id, now)) return null; // a banned member's photos leave the galleries
  if (row.visibility === 'public') return 'viewer';
  if (row.visibility === 'friends') return (await isFriend(env, viewerId, row.owner_id)) ? 'viewer' : null;
  return null;
}

const imagePath = (id) => `/media/photos/${id}/image`;
/** Public shape. The owner also sees state, reasons, visibility, appeal. Never the owner's account id. */
export function render(row, as, handle) {
  const o = {
    id: row.id, lake: row.lake, species: row.species || null, length_in: row.length_in ?? null,
    caught_on: row.caught_on || null, by: handle || null, shared_at: row.decided_at || null,
    image_url: null,
  };
  if (as === 'viewer') { o.image_url = imagePath(row.id); return o; }
  // owner
  o.visibility = row.visibility;
  o.keep_location = !!row.keep_location;
  o.state = row.state;
  o.created_at = row.created_at;
  o.bytes = row.bytes || 0;
  o.image_url = row.r2_key && !row.urgent && row.state !== 'rejected' ? imagePath(row.id) : null;
  o.status_text = statusText(row);
  o.can_appeal = (row.state === 'held' || row.state === 'rejected') && !row.appeal_at;
  o.appealed = !!row.appeal_at;
  return o;
}
export function statusText(row) {
  switch (row.state) {
    case 'awaiting_upload': return 'Waiting for the photo';
    case 'pending': return 'Checking';
    case 'approved': return row.visibility === 'private' ? 'Only you can see this' : 'Shared';
    case 'held': return 'Under review. ' + HELD_REASON;
    case 'rejected': return 'Removed. ' + REJECTED_REASON;
    default: return '';
  }
}
async function handlesFor(env, ids) {
  const out = {};
  const u = [...new Set(ids)];
  for (let i = 0; i < u.length; i += 50) {
    const part = u.slice(i, i + 50);
    const r = await db(env).prepare(`SELECT account_id, name, disc FROM chat_handles WHERE account_id IN (${ph(part.length)})`).bind(...part).all();
    for (const x of r.results || []) out[x.account_id] = formatHandle(x);
  }
  return out;
}
export const loadPhoto = (env, id) => (typeof id === 'string' && /^ph_[A-Za-z0-9_-]{16,32}$/.test(id)
  ? db(env).prepare('SELECT * FROM media_photos WHERE id = ?').bind(id).first() : null);

// ---------- create + upload ----------
export async function createPhoto(env, acct, b, now) {
  if (mediaPaused(env)) return fail('media_paused');
  if (declaredVideo(b.content_type)) return fail('video_not_supported');
  const v = cleanFields({ visibility: 'private', ...b }, now);
  if (v.error) return fail(v.error);
  if (b.keep_location !== undefined && typeof b.keep_location !== 'boolean') return fail('bad_request');
  const use = await usage(env, acct.id);
  if (use.photos >= MAX_PHOTOS || use.bytes >= MAX_TOTAL_BYTES) return fail('quota_full');
  const wait = await takeUpload(env, acct.id, now);
  if (wait) return fail('rate_limited', { retry_after: wait });
  const f = v.fields;
  const id = 'ph_' + randomId(15);
  await db(env).prepare(`INSERT INTO media_photos (id, owner_id, lake, species, length_in, caught_on, visibility, keep_location, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_upload', ?)`)
    .bind(id, acct.id, f.lake, f.species ?? null, f.length_in ?? null, f.caught_on ?? null, f.visibility, b.keep_location === true ? 1 : 0, now).run();
  const row = await loadPhoto(env, id);
  return { photo: render(row, 'owner', null), upload: { url: `/media/photos/${id}/upload`, method: 'POST', max_bytes: MAX_BYTES } };
}

/** Reads at most MAX_BYTES of the request body. {bytes} or {error}. */
export async function readCapped(req, max = MAX_BYTES) {
  const cl = req.headers.get('Content-Length');
  if (cl !== null && cl !== '' && Number(cl) > max) return { error: 'too_large' };
  if (!req.body) return { error: 'unsupported_type' };
  const reader = req.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { try { await reader.cancel(); } catch (e) { /* ignore */ } return { error: 'too_large' }; }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return { bytes: out };
}

/**
 * PUT /media/photos/<id>/upload. Sniff, strip, store, moderate. Third parties (OpenAI/xAI) only ever get
 * the stripped bytes.
 */
export async function uploadPhoto(env, acct, id, req, now, opts = {}) {
  if (mediaPaused(env)) return fail('media_paused');
  const row = await loadPhoto(env, id);
  if (!row || row.owner_id !== acct.id) return fail('not_found');
  if (row.state !== 'awaiting_upload') return fail('already_uploaded');
  const r = await readCapped(req);
  if (r.error) return fail(r.error);
  const kind = sniff(r.bytes);
  if (kind.kind === 'video') return fail('video_not_supported');
  if (kind.kind !== 'image') return fail('unsupported_type');
  let bytes, strippedBytes;
  try {
    strippedBytes = stripMetadata(r.bytes, kind.mime);
    // The stored file is always the stripped one. With keep_location the rebuilt Exif also carries the
    // GPS tags (JPEG only): nothing else of the original (no thumbnails, extra images or trailing data)
    // is ever stored, so what is served is what moderation saw, plus a few location numbers.
    bytes = row.keep_location ? stripMetadata(r.bytes, kind.mime, { keepGps: true }) : strippedBytes;
  } catch (e) {
    if (e instanceof StripError) return fail(e.code === 'animated' ? 'animated_not_supported' : 'unreadable_image');
    throw e;
  }
  const tooBig = sizeProblem(strippedBytes, kind.mime);
  if (tooBig) return fail(tooBig);
  const use = await usage(env, acct.id);
  if (use.bytes + bytes.length > MAX_TOTAL_BYTES) return fail('quota_full');
  const key = 'p/' + row.id;
  // Claim the record first (one upload per record, even with parallel PUTs).
  const claim = await db(env).prepare("UPDATE media_photos SET state = 'pending', r2_key = ?, mime = ?, bytes = ?, uploaded_at = ? WHERE id = ? AND state = 'awaiting_upload'")
    .bind(key, kind.mime, bytes.length, now, row.id).run();
  if (!claim.meta || claim.meta.changes !== 1) return fail('already_uploaded');
  try {
    await env.MEDIA.put(key, bytes, { httpMetadata: { contentType: kind.mime } });
  } catch (e) {
    await db(env).prepare("UPDATE media_photos SET state = 'awaiting_upload', r2_key = NULL, mime = NULL, bytes = 0 WHERE id = ?").bind(row.id).run();
    return fail('media_unavailable');
  }
  // The account was deleted while the bytes were on their way: don't leave an orphan object behind.
  if (!(await loadPhoto(env, row.id))) { await env.MEDIA.delete(key); return fail('not_found'); }
  // Moderation sees exactly what was stored, minus metadata even when the owner kept the location.
  const m = await moderatePhoto(env, strippedBytes, kind.mime, opts);
  // Only a photo still 'pending' takes the result: an admin decision or a delete meanwhile wins.
  const out = await applyDecision(env, row.id, m.state, { note: m.note, urgent: m.urgent, from: 'pending' }, now);
  const cur = out || (await loadPhoto(env, row.id));
  if (!cur) return fail('not_found');
  return { photo: render(cur, 'owner', null) };
}

/**
 * Moves a photo to approved / held / rejected. Rejection deletes the R2 object and adds a strike.
 * `from`: only when the row is in that state (null = from any state). Returns the new row, or null when
 * the row is gone or no longer in `from`. `resolve`: an admin decision also closes an open appeal.
 */
export async function applyDecision(env, id, state, { note = null, urgent = false, from = null, resolve = false } = {}, now) {
  const row = await loadPhoto(env, id);
  if (!row || (from && row.state !== from)) return null;
  const guard = from ? ' AND state = ?' : '';
  const g = from ? [from] : [];
  const done = resolve ? ', appeal_done = 1' : '';
  if (state === 'rejected') {
    const u = await db(env).prepare(`UPDATE media_photos SET state = 'rejected', urgent = 0, mod_note = ?, decided_at = ?${done} WHERE id = ?${guard}`).bind(note, now, id, ...g).run();
    if (!u.meta || u.meta.changes !== 1) return null;
    await addStrike(env, row.owner_id, id, now);
    await dropRejectedFile(env, row);
  } else {
    const u = await db(env).prepare(`UPDATE media_photos SET state = ?, urgent = ?, mod_note = ?, decided_at = ?${done} WHERE id = ?${guard}`).bind(state, urgent ? 1 : 0, note, now, id, ...g).run();
    if (!u.meta || u.meta.changes !== 1) return null;
  }
  return loadPhoto(env, id);
}

/**
 * Deletes a rejected photo's file. The row keeps its key until the delete worked, so when R2 is down the
 * hourly housekeeping tries again instead of leaving the file behind for good. Nobody is served the file
 * meanwhile (imageOf refuses every rejected photo).
 */
async function dropRejectedFile(env, row) {
  if (!row.r2_key) return;
  try { await env.MEDIA.delete(row.r2_key); } catch (e) { return; }
  await db(env).prepare("UPDATE media_photos SET r2_key = NULL WHERE id = ? AND state = 'rejected'").bind(row.id).run();
}

export async function addStrike(env, accountId, photoId, now) {
  await db(env).prepare('INSERT OR IGNORE INTO media_strikes (account_id, photo_id, at) VALUES (?, ?, ?)').bind(accountId, photoId, now).run();
  const n = await strikeCount(env, accountId, now);
  if (n >= STRIKES_FOR_BAN) {
    const until = now + STRIKE_BAN_MS;
    // Never shortens a longer (or permanent) ban.
    await db(env).prepare(`INSERT INTO media_bans (account_id, reason, until, created_at) VALUES (?, 'strikes', ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET until = excluded.until, reason = excluded.reason, created_at = excluded.created_at
      WHERE media_bans.until IS NOT NULL AND media_bans.until < excluded.until`).bind(accountId, until, now).run();
  }
}
export async function strikeCount(env, accountId, now) {
  const r = await db(env).prepare('SELECT COUNT(*) AS n FROM media_strikes WHERE account_id = ? AND at > ?').bind(accountId, now - STRIKE_WINDOW_MS).first();
  return r ? r.n : 0;
}

// ---------- reading ----------
const CURSOR = /^(\d{1,15})_(ph_[A-Za-z0-9_-]{16,32})$/;
export async function listMine(env, me, q) {
  let cur = null, cid = null;
  if (q.cursor) {
    const m = CURSOR.exec(String(q.cursor));
    if (!m) return fail('bad_cursor');
    cur = Number(m[1]); cid = m[2];
  }
  const r = await db(env).prepare(`SELECT * FROM media_photos WHERE owner_id = ? AND state != 'awaiting_upload'
      AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(me, cur, cur, cur, cid, PAGE + 1).all();
  const rows = r.results || [];
  const h = await getHandle(db(env), me);
  const page = rows.slice(0, PAGE);
  return { photos: page.map((x) => render(x, 'owner', formatHandle(h))), next_cursor: rows.length > PAGE ? `${page[page.length - 1].created_at}_${page[page.length - 1].id}` : null };
}

/** Public lake gallery: approved + public, owners not banned, newest decision first. */
export async function gallery(env, lake, q, now) {
  if (!PLAN_LAKES.includes(lake)) return fail('not_found');
  let at = null, cid = null;
  if (q.cursor) {
    const m = CURSOR.exec(String(q.cursor));
    if (!m) return fail('bad_cursor');
    at = Number(m[1]); cid = m[2];
  }
  const r = await db(env).prepare(`SELECT p.* FROM media_photos p
    WHERE p.lake = ? AND p.state = 'approved' AND p.visibility = 'public' AND p.urgent = 0
      AND (? IS NULL OR p.decided_at < ? OR (p.decided_at = ? AND p.id < ?))
      AND NOT EXISTS (SELECT 1 FROM media_bans b WHERE b.account_id = p.owner_id AND (b.until IS NULL OR b.until > ?))
      AND NOT EXISTS (SELECT 1 FROM chat_bans c WHERE c.account_id = p.owner_id AND (c.until IS NULL OR c.until > ?))
    ORDER BY p.decided_at DESC, p.id DESC LIMIT ?`).bind(lake, at, at, at, cid, now, now, PAGE + 1).all();
  const rows = r.results || [];
  const page = rows.slice(0, PAGE);
  const handles = await handlesFor(env, page.map((x) => x.owner_id));
  const last = page[page.length - 1];
  return { lake, photos: page.map((x) => render(x, 'viewer', handles[x.owner_id])), next_cursor: rows.length > PAGE ? `${last.decided_at}_${last.id}` : null };
}

export async function getOne(env, id, viewerId, now) {
  const row = await loadPhoto(env, id);
  const as = await access(env, row, viewerId, now);
  if (!as) return fail('not_found');
  const h = await getHandle(db(env), row.owner_id);
  return { photo: render(row, as, formatHandle(h)), as, row };
}

/** {obj, row, as} or fail. The owner never gets a rejected (gone) or urgent image. */
export async function imageOf(env, id, viewerId, now) {
  const row = await loadPhoto(env, id);
  const as = await access(env, row, viewerId, now);
  if (!as || !row.r2_key || row.urgent || row.state === 'rejected') return fail('not_found');
  const obj = await env.MEDIA.get(row.r2_key);
  if (!obj) return fail('not_found');
  return { obj, row, as };
}

// ---------- owner changes ----------
export async function updatePhoto(env, me, id, b, now) {
  const row = await loadPhoto(env, id);
  if (!row || row.owner_id !== me) return fail('not_found');
  if (row.state === 'rejected') return fail('not_found');
  const v = cleanFields(b, now, true);
  if (v.error) return fail(v.error);
  const f = v.fields;
  if (f.visibility && f.visibility !== 'private' && f.visibility !== row.visibility && mediaPaused(env)) return fail('media_paused');
  const sets = [], args = [];
  for (const k of ['species', 'length_in', 'caught_on', 'visibility']) if (k in f) { sets.push(`${k} = ?`); args.push(f[k]); }
  if (sets.length) await db(env).prepare(`UPDATE media_photos SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
  return { photo: render(await loadPhoto(env, id), 'owner', null) };
}

export async function deletePhoto(env, me, id) {
  const row = await loadPhoto(env, id);
  if (!row || row.owner_id !== me) return fail('not_found');
  if (row.r2_key) await env.MEDIA.delete(row.r2_key);
  await db(env).prepare('DELETE FROM media_photos WHERE id = ?').bind(id).run();
  return { ok: true };
}

export async function appeal(env, me, id, b, now) {
  const row = await loadPhoto(env, id);
  if (!row || row.owner_id !== me) return fail('not_found');
  if (row.state !== 'held' && row.state !== 'rejected') return fail('cannot_appeal');
  if (row.appeal_at) return fail('already_appealed');
  let note = null;
  if (b.note !== undefined && b.note !== null && b.note !== '') {
    if (typeof b.note !== 'string') return fail('bad_request');
    note = [...cleanText(b.note)].slice(0, NOTE_MAX).join('');
  }
  const r = await db(env).prepare('UPDATE media_photos SET appeal_note = ?, appeal_at = ? WHERE id = ? AND appeal_at IS NULL').bind(note, now, id).run();
  if (!r.meta || r.meta.changes !== 1) return fail('already_appealed');
  return { ok: true };
}

// ---------- reports (the chat report table and limits) ----------
export const reportHold = (env) => {
  const n = Number(env && env.MEDIA_REPORT_HOLD);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : DEFAULT_REPORT_HOLD;
};
const reportLimit = CHAT_LIMITS.report[0];
async function reportsToday(env, me, now) {
  return db(env).prepare('SELECT COUNT(*) AS n, MIN(created_at) AS first FROM chat_reports WHERE reporter_id = ? AND created_at > ?').bind(me, now - reportLimit.win * 1000).first();
}
export async function reportPhoto(env, me, id, b, now) {
  const row = await loadPhoto(env, id);
  const as = await access(env, row, me, now);
  if (!as || as === 'owner') return fail('not_found');
  if (!REPORT_REASONS.includes(b.reason)) return fail('bad_reason');
  let note = null;
  if (b.note !== undefined && b.note !== null && b.note !== '') {
    if (typeof b.note !== 'string') return fail('bad_request');
    note = [...cleanText(b.note)].slice(0, NOTE_MAX).join('');
  }
  const dup = await db(env).prepare('SELECT id FROM chat_reports WHERE reporter_id = ? AND thread_id = ?').bind(me, id).first();
  if (dup) return { ok: true, report_id: dup.id };
  const pre = await reportsToday(env, me, now);
  const wait = (r) => Math.max(1, Math.ceil(((r.first || now) + reportLimit.win * 1000 - now) / 1000));
  if (pre && pre.n >= reportLimit.n) return fail('rate_limited', { retry_after: wait(pre), message: 'Slow down a little. Try again later.' });
  const rid = 'rp_' + randomId(12);
  const snapshot = [{ photo: id, lake: row.lake, species: row.species, length_in: row.length_in, caught_on: row.caught_on, visibility: row.visibility, state: row.state, r2_key: row.r2_key }];
  await db(env).prepare('INSERT INTO chat_reports (id, reporter_id, reported_id, thread_id, message_id, reason, note, snapshot, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)')
    .bind(rid, me, row.owner_id, id, b.reason, note, JSON.stringify(snapshot), now).run();
  const post = await reportsToday(env, me, now);
  if (post && post.n > reportLimit.n) {
    await db(env).prepare('DELETE FROM chat_reports WHERE id = ?').bind(rid).run();
    return fail('rate_limited', { retry_after: wait(post), message: 'Slow down a little. Try again later.' });
  }
  const c = await db(env).prepare('SELECT COUNT(DISTINCT reporter_id) AS n FROM chat_reports WHERE thread_id = ?').bind(id).first();
  const n = c ? c.n : 0;
  await db(env).prepare('UPDATE media_photos SET report_count = ? WHERE id = ?').bind(n, id).run();
  // Only reports made since the last decision count toward hiding it: once Tim has looked and approved, the
  // old reports (or one more on top of them) don't take it down again.
  const c2 = await db(env).prepare('SELECT COUNT(DISTINCT reporter_id) AS n FROM chat_reports WHERE thread_id = ? AND created_at >= ?').bind(id, row.decided_at || 0).first();
  if (c2 && c2.n >= reportHold(env)) {
    await db(env).prepare("UPDATE media_photos SET state = 'held', mod_note = 'reports', decided_at = ? WHERE id = ? AND state = 'approved'").bind(now, id).run();
  }
  return { ok: true, report_id: rid };
}

// ---------- admin ----------
export async function adminQueue(env) {
  const r = await db(env).prepare(`SELECT * FROM media_photos WHERE state = 'held' OR (state = 'rejected' AND appeal_at IS NOT NULL AND appeal_done = 0)
    ORDER BY urgent DESC, created_at ASC LIMIT 100`).all();
  const rows = r.results || [];
  const handles = await handlesFor(env, rows.map((x) => x.owner_id));
  return { photos: rows.map((x) => ({ ...render(x, 'owner', handles[x.owner_id]), by: handles[x.owner_id] || null, owner_id: x.owner_id, mod_note: x.mod_note, urgent: !!x.urgent, report_count: x.report_count, appeal_note: x.appeal_note, appeal_at: x.appeal_at, image_url: x.r2_key ? `/media/admin/photos/${x.id}/image` : null })) };
}
export async function adminDecide(env, b, now) {
  const row = await loadPhoto(env, b.photo_id);
  if (!row) return fail('not_found');
  if (b.action === 'approve') {
    if (row.state !== 'held' || !row.r2_key) return fail('bad_request', { message: 'Only held photos can be approved.' });
    const x = await applyDecision(env, row.id, 'approved', { note: 'admin', from: 'held', resolve: true }, now);
    return x ? { ok: true, photo: render(x, 'owner', null) } : fail('bad_request');
  }
  if (b.action === 'reject') {
    if (row.state === 'rejected' || row.state === 'awaiting_upload') return fail('bad_request');
    const x = await applyDecision(env, row.id, 'rejected', { note: 'admin', from: row.state, resolve: true }, now);
    return x ? { ok: true, photo: render(x, 'owner', null) } : fail('bad_request');
  }
  if (b.action === 'clear_strike') {
    await db(env).prepare('DELETE FROM media_strikes WHERE photo_id = ?').bind(row.id).run();
    await db(env).prepare('UPDATE media_photos SET appeal_done = 1, mod_note = ? WHERE id = ?').bind('strike_cleared', row.id).run();
    return { ok: true };
  }
  return fail('bad_request');
}
export async function adminBan(env, id, b, now) {
  const days = b.days === undefined || b.days === null ? null : Number(b.days);
  if (days !== null && !(days > 0 && days <= 3650)) return fail('bad_request');
  const until = days ? now + days * 864e5 : null;
  const reason = typeof b.reason === 'string' ? cleanText(b.reason).slice(0, 200) : 'admin';
  await db(env).prepare(`INSERT INTO media_bans (account_id, reason, until, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET reason = excluded.reason, until = excluded.until, created_at = excluded.created_at`).bind(id, reason, until, now).run();
  return { ok: true, until };
}
export async function adminUnban(env, id) {
  await db(env).prepare('DELETE FROM media_bans WHERE account_id = ?').bind(id).run();
  return { ok: true };
}

// ---------- deletion + housekeeping ----------
/** Every photo (rows + R2 objects), strikes and counters of the account. Bans stay (opaque id). */
export async function purgeMedia(env, id) {
  const rows = (await db(env).prepare('SELECT id, r2_key FROM media_photos WHERE owner_id = ?').bind(id).all()).results || [];
  if (env.MEDIA) {
    const keys = rows.map((r) => r.r2_key).filter(Boolean);
    for (let i = 0; i < keys.length; i += 500) await env.MEDIA.delete(keys.slice(i, i + 500));
  }
  const d = db(env);
  await d.batch([
    d.prepare('DELETE FROM media_photos WHERE owner_id = ?').bind(id),
    d.prepare('DELETE FROM media_strikes WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM media_rl WHERE account_id = ?').bind(id),
  ]);
  return rows.length;
}

/**
 * Photos whose check never finished (the Worker was stopped between storing the file and the answer). Held
 * for a person, never approved; a record whose file never arrived is removed.
 */
async function rescueStuck(env, now) {
  const rows = (await db(env).prepare("SELECT id, r2_key FROM media_photos WHERE state = 'pending' AND uploaded_at < ? LIMIT 100").bind(now - PENDING_TTL_MS).all()).results || [];
  for (const r of rows) {
    if (r.r2_key && (await env.MEDIA.head(r.r2_key))) await applyDecision(env, r.id, 'held', { note: 'check_interrupted', from: 'pending' }, now);
    else await db(env).prepare("DELETE FROM media_photos WHERE id = ? AND state = 'pending'").bind(r.id).run();
  }
}
async function retryRejectedFiles(env) {
  const rows = (await db(env).prepare("SELECT id, r2_key FROM media_photos WHERE state = 'rejected' AND r2_key IS NOT NULL LIMIT 100").all()).results || [];
  for (const r of rows) await dropRejectedFile(env, r);
}

/**
 * Hourly: interrupted checks, rejected files still in R2, records that never got their upload, old
 * counters, expired bans, old photo reports.
 */
export async function housekeeping(env, now) {
  await rescueStuck(env, now).catch(() => {}); // R2 trouble must not stop the rest; the next hour tries again
  await retryRejectedFiles(env).catch(() => {});
  const stale = (await db(env).prepare("SELECT id, r2_key FROM media_photos WHERE state = 'awaiting_upload' AND created_at < ?").bind(now - AWAITING_TTL_MS).all()).results || [];
  for (const s of stale) if (s.r2_key) await env.MEDIA.delete(s.r2_key);
  const d = db(env);
  await d.batch([
    d.prepare("DELETE FROM media_photos WHERE state = 'awaiting_upload' AND created_at < ?").bind(now - AWAITING_TTL_MS),
    d.prepare('DELETE FROM media_rl WHERE at < ?').bind(now - 8 * 864e5),
    d.prepare('DELETE FROM media_bans WHERE until IS NOT NULL AND until < ?').bind(now),
    d.prepare("DELETE FROM chat_reports WHERE thread_id LIKE 'ph\\_%' ESCAPE '\\' AND created_at < ?").bind(now - 90 * 864e5),
  ]);
  return stale.length;
}
