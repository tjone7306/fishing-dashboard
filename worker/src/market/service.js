// Gear and boat marketplace: everything that touches D1 (docs/SOCIAL-MARKET.md). Same database as chat
// (CHAT_DB): handles, blocks and bans are the chat tables, so a member has one identity, one block list and
// one ban list across chat and the marketplace.
import { entitlement } from '../store.js';
import { randomId } from '../crypto.js';
import { cleanScreenName } from '../profile.js';
import { getHandle, claimHandle, formatHandle } from '../chat/handles.js';
import { isBanned } from '../chat/service.js';
import { moderate } from '../chat/moderation.js';
import * as R from './rules.js';
import { claimPhotos, photoUrls, releasePhotos } from './photos.js';

export const marketEnabled = (env) => !!env && env.SOCIAL_MARKET === 'on';
export const marketReady = (env) => !!(env && env.CHAT_DB);
export const marketPaused = (env) => !!env && env.SOCIAL_MARKET_PAUSED === 'true';
export const messagingOn = (env) => !!env && env.SOCIAL_CHAT === 'on' && !!env.CHAT_THREAD;
const db = (env) => env.CHAT_DB;

export const DAY = 864e5;
export const LISTING_DAYS = 30;
export const RENEW_WINDOW_DAYS = 7;    // renew in the last 7 days before expiry, or after it within retention
export const MAX_RENEWALS = 1;
export const RETAIN_DAYS = 30;         // ended listings (expired, sold, removed) are hard-deleted after this
export const TAKEDOWN_RETAIN_DAYS = 90; // taken-down listings are kept longer (evidence for reports)
export const REPORT_KEEP_DAYS = 90;
export const AUTO_REVIEW_REPORTS = 3;  // distinct open reports that put a live listing in review
export const PAGE_DEFAULT = 24, PAGE_MAX = 50;
export const CARDS_MAX = 50;
export const LIMITS = Object.freeze({
  create: [{ n: 5, win: 3600 }, { n: 15, win: 86400 }],
  edit: [{ n: 30, win: 3600 }],       // edits, renewals, sold / removed (not delete: always allowed)
  report: [{ n: 20, win: 86400 }],
});
export function maxActive(env) {
  const n = Math.floor(Number(env && env.SOCIAL_MARKET_MAX_ACTIVE));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 100) : 10;
}

/** HTTP status for each error code (docs/SOCIAL-MARKET.md section 4). Shared codes match chat. */
export const STATUS = {
  bad_request: 400, bad_field: 400, bad_filter: 400, bad_cursor: 400, bad_reason: 400,
  signin: 401, device_removed: 401, pass_required: 402, paid_only: 403, banned: 403, terms_required: 403,
  not_found: 404, screen_name_required: 409, handle_unavailable: 409, too_many_listings: 409, duplicate_listing: 409,
  photos_unavailable: 409, cannot_renew: 409, cannot_edit: 409,
  prohibited_item: 422, contact_info: 422, listing_rejected: 422,
  rate_limited: 429, market_paused: 503, market_unavailable: 503, server: 500,
};
export const fail = (error, extra = {}) => ({ error, status: STATUS[error] || 400, ...extra });
const limited = (secs) => fail('rate_limited', { retry_after: secs, message: 'Slow down a little. Try again in a moment.' });
const ph = (n) => Array(n).fill('?').join(', ');
export const LISTING_ID = /^ml_[A-Za-z0-9_-]{10,40}$/;

// ---------- who may do what ----------
const appPaid = (acct, now) => Number(acct.app_paid_until) > now;
/** Browsing: any live trial, web pass or App Store member. null = allowed. */
export function browseBlock(env, acct, now) {
  if (!acct || acct.revoked) return 'pass_required';
  const st = entitlement(acct, now).state;
  return st === 'paid' || st === 'trial' || appPaid(acct, now) ? null : 'pass_required';
}
/** Listing: paid web pass or App Store member; trials only with SOCIAL_MARKET_TRIAL="true". */
export function sellMemberBlock(env, acct, now) {
  if (!acct || acct.revoked) return 'pass_required';
  const st = entitlement(acct, now).state;
  if (st === 'paid' || appPaid(acct, now)) return null;
  if (st === 'trial') return env.SOCIAL_MARKET_TRIAL === 'true' ? null : 'paid_only';
  return 'pass_required';
}
export async function termsOf(env, id) {
  return db(env).prepare('SELECT accepted_at, adult FROM market_terms WHERE account_id = ?').bind(id).first();
}
/** The member's handle, claimed / refreshed from the screen name (the same handle chat uses). */
export async function ensureHandle(env, acct, now) {
  if (!acct.screen_name || cleanScreenName(acct.screen_name).name === undefined) return { error: 'screen_name_required' };
  const r = await claimHandle(db(env), acct.id, acct.screen_name, now);
  return r.error ? { error: r.error } : { row: r.row };
}
/** null when `acct` may browse ('browse') or list ('sell'), else an error code. */
export async function gateCode(env, acct, now, level = 'browse') {
  const m = level === 'sell' ? sellMemberBlock(env, acct, now) : browseBlock(env, acct, now);
  if (m) return m;
  if (await isBanned(env, acct.id, now)) return 'banned';
  if (level !== 'sell') return null;
  const t = await termsOf(env, acct.id);
  if (!t || !t.adult) return 'terms_required';
  return null;
}

export async function acceptTerms(env, acct, b, now) {
  if (b.accept !== true || b.adult !== true) return fail('bad_request', { message: 'Accept the marketplace rules and confirm you are 18 or older.' });
  const h = await ensureHandle(env, acct, now);
  if (h.error) return fail(h.error, h.error === 'screen_name_required' ? { message: 'Pick a screen name on your pass page first.' } : {});
  await db(env).prepare(`INSERT INTO market_terms (account_id, accepted_at, adult) VALUES (?, ?, 1)
    ON CONFLICT(account_id) DO UPDATE SET adult = 1`).bind(acct.id, now).run();
  return { ok: true, handle: formatHandle(h.row) };
}

// ---------- rate limits (market_rl, cheap check + re-check after the write, like chat) ----------
async function waitFor(env, kind, id, now, over) {
  for (const { n, win } of LIMITS[kind]) {
    const r = await db(env).prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM market_rl WHERE account_id = ? AND kind = ? AND at > ?')
      .bind(id, kind, now - win * 1000).first();
    if (r && (over ? r.n > n : r.n >= n)) return Math.max(1, Math.ceil(((r.first || now) + win * 1000 - now) / 1000));
  }
  return 0;
}
/** Records one `kind` event. Returns seconds to wait (0 = allowed; nothing is recorded when refused). */
export async function takeSlot(env, kind, id, now) {
  const pre = await waitFor(env, kind, id, now, false);
  if (pre) return pre;
  const ins = await db(env).prepare('INSERT INTO market_rl (account_id, kind, at) VALUES (?, ?, ?)').bind(id, kind, now).run();
  const post = await waitFor(env, kind, id, now, true);
  if (post) {
    await db(env).prepare('DELETE FROM market_rl WHERE rowid = ?').bind(ins.meta.last_row_id).run();
    return post;
  }
  return 0;
}

// ---------- reading ----------
const LIVE = (now) => [`status = 'active' AND expires_at > ?`, now];
/** active/pending past expires_at read as expired (lazy expiry: correct without any cron). */
export const effectiveStatus = (row, now) => ((row.status === 'active' || row.status === 'pending') && row.expires_at <= now ? 'expired' : row.status);

/** Flip overdue active/pending rows matching `where` to expired (lazy expiry on read). */
async function expireDue(env, where, binds, now) {
  await db(env).prepare(`UPDATE market_listings SET status = 'expired', ended_at = expires_at, updated_at = ?
    WHERE status IN ('active', 'pending') AND expires_at <= ? AND ${where}`).bind(now, now, ...binds).run();
}

export async function loadListing(env, id) {
  if (typeof id !== 'string' || !LISTING_ID.test(id)) return null;
  return db(env).prepare('SELECT * FROM market_listings WHERE id = ?').bind(id).first();
}
async function blockedEither(env, x, y) {
  return !!(await db(env).prepare('SELECT 1 AS x FROM chat_blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1')
    .bind(x, y, y, x).first());
}
// Row `l`: a block either way between l.seller_id and ?, ?; a live ban on the seller at ?.
const BLOCKED_SQL = 'EXISTS (SELECT 1 FROM chat_blocks b WHERE (b.blocker_id = ? AND b.blocked_id = l.seller_id) OR (b.blocker_id = l.seller_id AND b.blocked_id = ?))';
const BANNED_SQL = 'EXISTS (SELECT 1 FROM chat_bans x WHERE x.account_id = l.seller_id AND (x.until IS NULL OR x.until > ?))';
/** Live or sold; a sold row that never cleared review stays hidden (defence in depth). */
function statusVisible(row, now) {
  const st = effectiveStatus(row, now);
  return st === 'active' || (st === 'sold' && !row.mod_note);
}
/** May `me` see `row`? The seller always; others: live or sold, no block either way, seller not banned. */
export async function visibleTo(env, me, row, now) {
  if (!row) return false;
  if (row.seller_id === me) return true;
  if (!statusVisible(row, now)) return false;
  if (await blockedEither(env, me, row.seller_id)) return false;
  return !(await isBanned(env, row.seller_id, now));
}

const photosOf = (row) => { try { const a = JSON.parse(row.photos || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } };

export function card(row, urls, now) {
  const ph0 = photosOf(row)[0];
  const u = ph0 && urls.get(ph0);
  return {
    id: row.id, title: row.title, price: row.price, category: row.category, condition: row.condition,
    area: row.area, region: row.region, lake: row.lake || null, photo: u ? u.thumb : null,
    listed_at: row.listed_at, status: effectiveStatus(row, now),
  };
}
async function cardsFor(env, rows, now) {
  const firsts = rows.map((r) => photosOf(r)[0]).filter(Boolean);
  const urls = await photoUrls(env, firsts);
  return rows.map((r) => card(r, urls, now));
}

/** What a listing page shows about its seller: [handle row, live listings]. */
const sellerInfo = (env, id, now) => Promise.all([
  getHandle(db(env), id),
  db(env).prepare(`SELECT COUNT(*) AS n FROM market_listings WHERE seller_id = ? AND ${LIVE(now)[0]}`).bind(id, now).first(),
]);
/** Full listing JSON for `me`. `known` = {seller, urls} when the caller already has them (a list of one seller's rows). */
export async function renderListing(env, me, row, now, known = {}) {
  const st = effectiveStatus(row, now);
  const mine = row.seller_id === me;
  const [[h, active], urls] = await Promise.all([known.seller || sellerInfo(env, row.seller_id, now), known.urls || photoUrls(env, photosOf(row))]);
  const out = {
    ...card(row, urls, now),
    description: row.description,
    photos: photosOf(row).filter((p) => urls.has(p)).map((p) => ({ id: p, ...urls.get(p) })),
    seller: { handle: h ? formatHandle(h) : null, display_name: h ? h.name : 'Former member', active_listings: (active && active.n) || 0 },
    mine,
    created_at: row.created_at,
    expires_at: row.expires_at,
    renewals: row.renewals,
    can_renew: mine && canRenew(row, now),
    can_message: !mine && st === 'active' && messagingOn(env) && !!h,
  };
  if (mine) {
    out.photo_ids = photosOf(row);
    if (st === 'pending' || st === 'taken_down') out.mod_reason = modReason(row.mod_note);
  }
  return out;
}
function modReason(note) {
  if (!note) return 'A moderator is checking it.';
  if (note.startsWith('reports')) return 'A few members reported it; a moderator is checking it.';
  if (note.startsWith('takedown:')) return note.slice('takedown:'.length).trim() || 'It broke the marketplace rules.';
  return 'Our automatic check wasn\'t sure about it; a moderator is checking it.';
}
export function canRenew(row, now) {
  if (row.renewals >= MAX_RENEWALS) return false;
  const st = effectiveStatus(row, now);
  if (st === 'active') return row.expires_at - now <= RENEW_WINDOW_DAYS * DAY;
  if (st === 'expired') return now - (row.ended_at || row.expires_at) < RETAIN_DAYS * DAY;
  return false;
}

export async function getListing(env, me, id, now) {
  let row = await loadListing(env, id);
  if (!row) return fail('not_found');
  if ((row.status === 'active' || row.status === 'pending') && row.expires_at <= now) {
    await expireDue(env, 'id = ?', [row.id], now);
    row = await loadListing(env, id);
  }
  if (!(await visibleTo(env, me, row, now))) return fail('not_found');
  return { listing: await renderListing(env, me, row, now) };
}

export async function myListings(env, me, now) {
  await expireDue(env, 'seller_id = ?', [me], now);
  const rows = (await db(env).prepare('SELECT * FROM market_listings WHERE seller_id = ? ORDER BY updated_at DESC, id DESC LIMIT 200').bind(me).all()).results || [];
  // One seller lookup and one photo call for the whole page: D1 queries per request are limited.
  const known = rows.length ? { seller: await sellerInfo(env, me, now), urls: await photoUrls(env, [...new Set(rows.flatMap(photosOf))]) } : {};
  const out = [];
  for (const r of rows) out.push(await renderListing(env, me, r, now, known));
  return { listings: out, active: out.filter((l) => l.status === 'active' || l.status === 'pending').length, max_active: maxActive(env) };
}

/** Short cards for ids (chat inbox labels). Only listings `me` may see. */
export async function cardsByIds(env, me, raw, now) {
  const ids = [...new Set(String(raw || '').split(',').map((s) => s.trim()).filter((s) => LISTING_ID.test(s)))].slice(0, CARDS_MAX);
  if (!ids.length) return { listings: [] };
  // visibleTo() for many rows in one query (50 ids one by one would be 150 queries).
  const rows = (await db(env).prepare(`SELECT l.*, (${BLOCKED_SQL}) AS hidden_block, (${BANNED_SQL}) AS hidden_ban FROM market_listings l WHERE l.id IN (${ph(ids.length)})`)
    .bind(me, me, now, ...ids).all()).results || [];
  const vis = rows.filter((r) => r.seller_id === me || (statusVisible(r, now) && !r.hidden_block && !r.hidden_ban));
  return { listings: await cardsFor(env, vis, now) };
}

// ---------- search / browse ----------
const SORTS = {
  new: { order: 'l.listed_at DESC, l.id DESC', col: 'listed_at', after: '(l.listed_at < ? OR (l.listed_at = ? AND l.id < ?))' },
  price_asc: { order: 'l.price ASC, l.id ASC', col: 'price', after: '(l.price > ? OR (l.price = ? AND l.id > ?))' },
  price_desc: { order: 'l.price DESC, l.id DESC', col: 'price', after: '(l.price < ? OR (l.price = ? AND l.id < ?))' },
};
const CURSOR = /^(new|price_asc|price_desc)\.(\d{1,15})\.(ml_[A-Za-z0-9_-]{10,40})$/;
const intParam = (v) => (v === undefined || v === null || v === '' ? null : /^\d{1,7}$/.test(String(v)) ? Number(v) : NaN);
const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

export async function search(env, me, q, now) {
  const where = [`l.status = 'active'`, 'l.expires_at > ?'];
  const binds = [now];
  // Never a member you blocked or who blocked you, never a banned seller.
  where.push('NOT ' + BLOCKED_SQL);
  binds.push(me, me);
  where.push('NOT ' + BANNED_SQL);
  binds.push(now);
  const one = (k, allowed) => {
    const v = q[k];
    if (v === undefined || v === null || v === '') return null;
    return allowed.includes(v) ? v : false;
  };
  const cat = one('category', R.CATEGORIES.map((c) => c[0]));
  const region = one('region', R.REGIONS.map((c) => c[0]));
  const lake = one('lake', R.LAKES);
  if (cat === false || region === false || lake === false) return fail('bad_filter');
  if (cat) { where.push('l.category = ?'); binds.push(cat); }
  if (region) { where.push('l.region = ?'); binds.push(region); }
  if (lake) { where.push('l.lake = ?'); binds.push(lake); }
  const min = intParam(q.min), max = intParam(q.max);
  if (Number.isNaN(min) || Number.isNaN(max) || (min !== null && max !== null && min > max)) return fail('bad_filter', { message: 'Check the price range.' });
  if (q.free === '1' || q.free === 'true') where.push('l.price = 0');
  if (min !== null) { where.push('l.price >= ?'); binds.push(min); }
  if (max !== null) { where.push('l.price <= ?'); binds.push(max); }
  if (q.q !== undefined && q.q !== null && q.q !== '') {
    if (typeof q.q !== 'string' || q.q.length > 200) return fail('bad_filter');
    const words = [...new Set(R.normalizeWords(R.cleanLine(q.q)).trim().split(' ').filter(Boolean))];
    const terms = words.filter((t) => t.length >= 2).slice(0, 5);
    // Only single characters ("7'2"): match them as whole words. Punctuation or an emoji alone is ignored.
    if (!terms.length) for (const t of words.slice(0, 5)) { where.push("' ' || l.search || ' ' LIKE ?"); binds.push(`% ${t} %`); }
    for (const t of terms) { where.push("l.search LIKE ? ESCAPE '\\'"); binds.push('%' + likeEscape(t) + '%'); }
  }
  const sortKey = q.sort === undefined || q.sort === '' ? 'new' : q.sort;
  const sort = SORTS[sortKey];
  if (!sort) return fail('bad_filter');
  if (q.cursor) {
    const m = CURSOR.exec(String(q.cursor));
    if (!m || m[1] !== sortKey) return fail('bad_cursor');
    where.push(sort.after);
    binds.push(Number(m[2]), Number(m[2]), m[3]);
  }
  const limit = intParam(q.limit);
  if (Number.isNaN(limit) || limit === 0) return fail('bad_filter');
  const n = Math.min(limit || PAGE_DEFAULT, PAGE_MAX);
  const rows = (await db(env).prepare(`SELECT l.* FROM market_listings l WHERE ${where.join(' AND ')} ORDER BY ${sort.order} LIMIT ?`)
    .bind(...binds, n + 1).all()).results || [];
  const page = rows.slice(0, n);
  const last = page[page.length - 1];
  return {
    listings: await cardsFor(env, page, now),
    next_cursor: rows.length > n ? `${sortKey}.${last[sort.col]}.${last.id}` : null,
  };
}

// ---------- writing ----------
/** Free photos that no other listing of this seller still shows. Call after the listing row is updated or gone. */
async function freePhotos(env, me, ids) {
  if (!ids || !ids.length) return;
  const rows = (await db(env).prepare("SELECT photos FROM market_listings WHERE seller_id = ? AND photos <> '[]'").bind(me).all()).results || [];
  const used = new Set(rows.flatMap(photosOf));
  await releasePhotos(env, me, ids.filter((p) => !used.has(p)));
}
async function liveCount(env, id, now) {
  const r = await db(env).prepare(`SELECT COUNT(*) AS n FROM market_listings WHERE seller_id = ? AND status IN ('active', 'pending') AND expires_at > ?`).bind(id, now).first();
  return (r && r.n) || 0;
}
/** Prohibited-item rules, then the OpenAI hook (SOCIAL_MARKET_MODERATION). {state:'active'|'pending', note} or fail. */
async function screen(env, v, fetchFn) {
  const text = R.listingText(v);
  const p = R.checkProhibited(text);
  if (p.verdict === 'refuse') return fail('prohibited_item', { rule: p.rule, message: p.message });
  // The chat hook, switched by the marketplace's own flag.
  const mod = await moderate({ ...env, SOCIAL_CHAT_MODERATION: env.SOCIAL_MARKET_MODERATION === 'on' ? 'on' : 'off' }, text, fetchFn);
  if (mod.verdict === 'reject') return fail('listing_rejected', { message: 'This listing can\'t be posted because it looks like it breaks the marketplace rules.' });
  if (mod.verdict === 'hold') return { state: 'pending', note: 'mod:' + (mod.note || 'hold') };
  if (p.verdict === 'review') return { state: 'pending', note: 'rule:' + p.rule };
  return { state: 'active', note: null };
}

const DUPLICATE = { message: 'You already have this exact listing up. Edit that one, or say how many you have.' };
/** Live or in-review listings of `me` that say exactly the same thing (a double tap, a retry, or copy-paste spam). Oldest first. */
async function sameListings(env, me, v, now) {
  const r = await db(env).prepare(`SELECT id FROM market_listings WHERE seller_id = ? AND status IN ('active', 'pending') AND expires_at > ?
      AND title = ? AND description = ? AND price = ? AND category = ? AND condition = ? AND area = ? ORDER BY rowid`)
    .bind(me, now, v.title, v.description, v.price, v.category, v.condition, v.area).all();
  return (r.results || []).map((x) => x.id);
}

export async function createListing(env, acct, b, now, fetchFn) {
  if (marketPaused(env)) return fail('market_paused', { message: 'The marketplace is paused for a moment. Try again later.' });
  const me = acct.id;
  const h = await ensureHandle(env, acct, now);
  if (h.error) return fail(h.error);
  const val = R.validateListing(b);
  if (val.error) return fail(val.error, { field: val.field, message: val.message });
  const v = val.value;
  if ((await liveCount(env, me, now)) >= maxActive(env)) return fail('too_many_listings', { message: `You can have up to ${maxActive(env)} listings up at once. Mark one sold or remove one first.` });
  if ((await sameListings(env, me, v, now)).length) return fail('duplicate_listing', DUPLICATE);
  const early = await waitFor(env, 'create', me, now, false); // before the moderation call (it may cost money)
  if (early) return limited(early);
  const s = await screen(env, v, fetchFn);
  if (s.error) return s;
  const id = 'ml_' + randomId(12);
  const photoErr = await claimPhotos(env, me, id, v.photos);
  if (photoErr) { await freePhotos(env, me, photoErr.claimed); return fail(photoErr.error, { field: photoErr.field, message: photoErr.message }); }
  const wait = await takeSlot(env, 'create', me, now);
  if (wait) { await freePhotos(env, me, v.photos); return limited(wait); }
  try {
    await db(env).prepare(`INSERT INTO market_listings (id, seller_id, title, category, condition, price, area, region, lake, description,
        photos, search, status, mod_note, renewals, created_at, listed_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`)
      .bind(id, me, v.title, v.category, v.condition, v.price, v.area, v.region, v.lake, v.description, JSON.stringify(v.photos),
        R.searchText(v), s.state, s.note, now, now, now, now + LISTING_DAYS * DAY).run();
  } catch (e) { await freePhotos(env, me, v.photos).catch(() => {}); throw e; }
  // A double tap sends two at once: the first one stays.
  const same = await sameListings(env, me, v, now);
  if (same.length > 1 && same[0] !== id) {
    await db(env).prepare('DELETE FROM market_listings WHERE id = ?').bind(id).run();
    await freePhotos(env, me, v.photos);
    return fail('duplicate_listing', DUPLICATE);
  }
  // Re-check the cap after the write: parallel creates can't squeeze past it.
  if ((await liveCount(env, me, now)) > maxActive(env)) {
    await db(env).prepare('DELETE FROM market_listings WHERE id = ?').bind(id).run();
    await freePhotos(env, me, v.photos);
    return fail('too_many_listings', { message: `You can have up to ${maxActive(env)} listings up at once.` });
  }
  return { listing: await renderListing(env, me, await loadListing(env, id), now) };
}

/** The seller's own listing, or fail('not_found') (other people's listings look the same as missing ones). */
async function ownListing(env, me, id, now) {
  const row = await loadListing(env, id);
  if (!row || row.seller_id !== me) return { error: fail('not_found') };
  if ((row.status === 'active' || row.status === 'pending') && row.expires_at <= now) {
    await expireDue(env, 'id = ?', [row.id], now);
    return { row: await loadListing(env, id) };
  }
  return { row };
}

export async function editListing(env, acct, id, b, now, fetchFn) {
  if (marketPaused(env)) return fail('market_paused', { message: 'The marketplace is paused for a moment. Try again later.' });
  const me = acct.id;
  const o = await ownListing(env, me, id, now);
  if (o.error) return o.error;
  const row = o.row;
  if (!['active', 'pending', 'expired'].includes(row.status)) return fail('cannot_edit', { message: 'Sold, removed and taken-down listings can\'t be edited. List it again instead.' });
  const cur = { ...row, photos: photosOf(row) };
  const val = R.validateListing(b, cur);
  if (val.error) return fail(val.error, { field: val.field, message: val.message });
  const v = val.value;
  const early = await waitFor(env, 'edit', me, now, false); // before the moderation call (it may cost money)
  if (early) return limited(early);
  const s = await screen(env, v, fetchFn);
  if (s.error) return s;
  const photoErr = await claimPhotos(env, me, id, v.photos, cur.photos);
  if (photoErr) { await freePhotos(env, me, photoErr.claimed); return fail(photoErr.error, { field: photoErr.field, message: photoErr.message }); }
  const fresh = v.photos.filter((p) => !cur.photos.includes(p));
  const wait = await takeSlot(env, 'edit', me, now);
  if (wait) { await freePhotos(env, me, fresh); return limited(wait); }
  // In review stays in review until a moderator looks (an edit can't clear reports); expired stays expired but
  // remembers a review result (mod_note), so renewing it brings it back in review, never straight live.
  let status = row.status, note = row.mod_note;
  if (row.status === 'active' && s.state === 'pending') { status = 'pending'; note = s.note; }
  if ((row.status === 'pending' || row.status === 'expired') && s.state === 'pending' && !String(note || '').startsWith('reports')) note = s.note;
  // Only if nothing changed the row meanwhile (a takedown, a 3rd report or another edit during the moderation call wins).
  const u = await db(env).prepare(`UPDATE market_listings SET title = ?, category = ?, condition = ?, price = ?, area = ?, region = ?, lake = ?,
      description = ?, photos = ?, search = ?, status = ?, mod_note = ?, updated_at = ? WHERE id = ? AND seller_id = ? AND status = ? AND mod_note IS ? AND updated_at = ?`)
    .bind(v.title, v.category, v.condition, v.price, v.area, v.region, v.lake, v.description, JSON.stringify(v.photos),
      R.searchText(v), status, note, Math.max(now, row.updated_at + 1), id, me, row.status, row.mod_note, row.updated_at).run();
  if (!u.meta.changes) {
    await freePhotos(env, me, fresh);
    return fail('cannot_edit', { message: 'This listing changed while you were editing it. Reload and try again.' });
  }
  const dropped = cur.photos.filter((p) => !v.photos.includes(p));
  await freePhotos(env, me, dropped);
  return { listing: await renderListing(env, me, await loadListing(env, id), now) };
}

export async function renewListing(env, acct, id, now) {
  if (marketPaused(env)) return fail('market_paused', { message: 'The marketplace is paused for a moment. Try again later.' });
  const me = acct.id;
  const o = await ownListing(env, me, id, now);
  if (o.error) return o.error;
  const row = o.row;
  if (!canRenew(row, now)) {
    return fail('cannot_renew', { message: row.renewals >= MAX_RENEWALS ? 'Listings can be renewed once. List it again as a new listing.' : `You can renew in the last ${RENEW_WINDOW_DAYS} days before it expires.` });
  }
  if (row.status === 'expired' && (await liveCount(env, me, now)) >= maxActive(env)) return fail('too_many_listings', { message: `You can have up to ${maxActive(env)} listings up at once.` });
  const wait = await takeSlot(env, 'edit', me, now);
  if (wait) return limited(wait);
  // A listing that expired while in review (mod_note set) comes back in review, never straight live.
  const r = await db(env).prepare(`UPDATE market_listings SET status = CASE WHEN mod_note IS NULL THEN 'active' ELSE 'pending' END,
      ended_at = NULL, renewals = renewals + 1, listed_at = ?, expires_at = ?, updated_at = ?
    WHERE id = ? AND seller_id = ? AND renewals < ? AND status IN ('active', 'expired')`).bind(now, now + LISTING_DAYS * DAY, now, id, me, MAX_RENEWALS).run();
  if (!r.meta.changes) return fail('cannot_renew');
  // Re-check the cap after the write (parallel renewals of expired listings can't squeeze past it).
  if (row.status === 'expired' && (await liveCount(env, me, now)) > maxActive(env)) {
    await db(env).prepare(`UPDATE market_listings SET status = 'expired', ended_at = ?, renewals = ?, listed_at = ?, expires_at = ?, updated_at = ? WHERE id = ? AND seller_id = ?`)
      .bind(row.ended_at, row.renewals, row.listed_at, row.expires_at, now, id, me).run();
    return fail('too_many_listings', { message: `You can have up to ${maxActive(env)} listings up at once.` });
  }
  return { listing: await renderListing(env, me, await loadListing(env, id), now) };
}

/** Seller marks it sold or removes it. Always allowed while paused (a seller can always take a listing down). */
export async function endListing(env, acct, id, to, now) {
  const me = acct.id;
  const o = await ownListing(env, me, id, now);
  if (o.error) return o.error;
  const row = o.row;
  if (row.status === to) return { listing: await renderListing(env, me, row, now) };
  // Sold is public (buyers with the link see it), so only a listing that passed review can be marked sold;
  // anything in review (or expired while in review) can only be removed or deleted.
  const ok = to === 'sold' ? (row.status === 'active' || row.status === 'expired') && !row.mod_note : ['active', 'pending', 'expired', 'sold'].includes(row.status);
  if (!ok) return fail('cannot_edit', to === 'sold' && row.mod_note ? { message: 'A listing in review can\'t be marked sold. Remove it instead.' } : {});
  const wait = await takeSlot(env, 'edit', me, now);
  if (wait) return limited(wait);
  const u = await db(env).prepare(`UPDATE market_listings SET status = ?, ended_at = COALESCE(CASE WHEN status IN ('expired', 'sold') THEN ended_at END, ?), updated_at = ? WHERE id = ? AND seller_id = ? AND status = ?`)
    .bind(to, now, now, id, me, row.status).run();
  if (!u.meta.changes) return fail('cannot_edit', { message: 'This listing changed meanwhile. Reload and try again.' });
  return { listing: await renderListing(env, me, await loadListing(env, id), now) };
}

/** Hard delete now (any state). No rate limit: deleting is always allowed. */
export async function deleteListing(env, acct, id) {
  const row = await loadListing(env, id);
  if (!row || row.seller_id !== acct.id) return fail('not_found');
  await db(env).prepare('DELETE FROM market_listings WHERE id = ? AND seller_id = ?').bind(id, acct.id).run();
  await freePhotos(env, acct.id, photosOf(row));
  return { ok: true };
}

// ---------- reports, blocks ----------
export async function reportListing(env, me, id, b, now) {
  const row = await loadListing(env, id);
  if (!row || row.seller_id === me || !(await visibleTo(env, me, row, now))) return fail('not_found');
  if (!R.REPORT_REASONS.includes(b.reason)) return fail('bad_reason');
  let note = null;
  if (b.note !== undefined && b.note !== null && b.note !== '') {
    if (typeof b.note !== 'string') return fail('bad_request');
    note = [...R.cleanLine(b.note)].slice(0, R.NOTE_MAX).join('');
  }
  const prior = await db(env).prepare('SELECT id FROM market_reports WHERE reporter_id = ? AND listing_id = ?').bind(me, id).first();
  let reportId = prior && prior.id;
  if (!reportId) {
    const wait = await takeSlot(env, 'report', me, now);
    if (wait) return limited(wait);
    reportId = 'mr_' + randomId(12);
    const snap = { title: row.title, description: row.description, area: row.area, price: row.price, category: row.category, photos: photosOf(row), status: row.status };
    const ins = await db(env).prepare(`INSERT OR IGNORE INTO market_reports (id, reporter_id, listing_id, seller_id, reason, note, snapshot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(reportId, me, id, row.seller_id, b.reason, note, JSON.stringify(snap), now).run();
    if (!ins.meta.changes) reportId = (await db(env).prepare('SELECT id FROM market_reports WHERE reporter_id = ? AND listing_id = ?').bind(me, id).first()).id;
    // Enough different members reporting a live listing puts it in review until a moderator looks.
    const n = await db(env).prepare("SELECT COUNT(DISTINCT reporter_id) AS n FROM market_reports WHERE listing_id = ? AND status = 'open'").bind(id).first();
    if (n && n.n >= AUTO_REVIEW_REPORTS) {
      await db(env).prepare("UPDATE market_listings SET status = 'pending', mod_note = ?, updated_at = ? WHERE id = ? AND status = 'active'").bind('reports:' + n.n, now, id).run();
    }
  }
  let blocked = false;
  if (b.block === true) blocked = await blockSeller(env, me, row.seller_id, now);
  return { ok: true, report_id: reportId, blocked, target: row.seller_id };
}

/** The chat block list (one list for chat and the marketplace). */
export async function blockSeller(env, me, sellerId, now) {
  if (sellerId === me) return false;
  await db(env).prepare('INSERT OR IGNORE INTO chat_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').bind(me, sellerId, now).run();
  return true;
}
export async function blockByListing(env, me, b, now) {
  const row = await loadListing(env, b.listing_id);
  if (!row || row.seller_id === me || !(await visibleTo(env, me, row, now))) return fail('not_found');
  await blockSeller(env, me, row.seller_id, now);
  return { ok: true, target: row.seller_id };
}

// ---------- the chat listing resolver (chat/service.js openThread) ----------
/**
 * May `buyerId` open a thread about `listingId` with `sellerId`? null = yes, else a fail(). Only for NEW
 * threads (an existing listing thread always reopens). The listing must be live, not the buyer's own, and
 * `sellerId` must be its seller; the rest (blocks, bans, who-can-message, limits) is chat's own checks.
 */
export async function checkListingThread(env, { listingId, buyerId, sellerId, now }) {
  const row = await loadListing(env, listingId);
  if (!row || row.seller_id !== sellerId || row.seller_id === buyerId || effectiveStatus(row, now) !== 'active') {
    return fail('not_found', { message: 'This listing is no longer available.' });
  }
  if (await isBanned(env, sellerId, now)) return fail('not_found', { message: 'This listing is no longer available.' });
  return null;
}

// ---------- admin (CHAT_ADMIN_TOKEN) ----------
export async function adminSetStatus(env, b, action, now) {
  const row = await loadListing(env, b.listing_id);
  if (!row) return fail('not_found');
  if (action === 'takedown') {
    const reason = typeof b.reason === 'string' ? R.cleanLine(b.reason).slice(0, 200) : '';
    await db(env).prepare("UPDATE market_listings SET status = 'taken_down', mod_note = ?, ended_at = ?, updated_at = ? WHERE id = ?").bind('takedown:' + reason, now, now, row.id).run();
  } else {
    if (row.status !== 'pending' && row.status !== 'taken_down') return fail('bad_request', { message: 'Only listings in review or taken down can be restored.' });
    const st = row.expires_at > now ? 'active' : 'expired';
    await db(env).prepare('UPDATE market_listings SET status = ?, mod_note = NULL, ended_at = ?, updated_at = ? WHERE id = ?').bind(st, st === 'expired' ? row.expires_at : null, now, row.id).run();
    await db(env).prepare("UPDATE market_reports SET status = 'closed' WHERE listing_id = ?").bind(row.id).run();
  }
  return { ok: true, listing_status: (await loadListing(env, row.id)).status };
}
export async function adminReports(env, status) {
  const r = await db(env).prepare('SELECT * FROM market_reports WHERE status = ? ORDER BY created_at DESC LIMIT 100').bind(status === 'closed' ? 'closed' : 'open').all();
  return { reports: (r.results || []).map((x) => ({ ...x, snapshot: JSON.parse(x.snapshot || '{}') })) };
}
export async function adminPending(env) {
  const r = await db(env).prepare("SELECT * FROM market_listings WHERE status = 'pending' ORDER BY updated_at ASC LIMIT 100").all();
  return { listings: (r.results || []).map((x) => ({ ...x, photos: photosOf(x) })) };
}

// ---------- sweep + account deletion ----------
/**
 * Expiry + retention sweep (injectable `now`). Lazy expiry on read already keeps every answer correct; this
 * flips overdue rows, hard-deletes ended listings after RETAIN_DAYS (taken-down after TAKEDOWN_RETAIN_DAYS),
 * drops old reports and rate-limit rows. Returns counts.
 */
export async function marketSweep(env, now) {
  const d = db(env);
  const exp = await d.prepare(`UPDATE market_listings SET status = 'expired', ended_at = expires_at, updated_at = ?
    WHERE status IN ('active', 'pending') AND expires_at <= ?`).bind(now, now).run();
  const gone = (await d.prepare(`SELECT id, seller_id, photos FROM market_listings
    WHERE (status IN ('expired', 'sold', 'removed') AND ended_at < ?) OR (status = 'taken_down' AND ended_at < ?) LIMIT 500`)
    .bind(now - RETAIN_DAYS * DAY, now - TAKEDOWN_RETAIN_DAYS * DAY).all()).results || [];
  for (const g of gone) {
    await d.prepare('DELETE FROM market_listings WHERE id = ?').bind(g.id).run();
    await freePhotos(env, g.seller_id, photosOf(g));
  }
  await d.batch([
    d.prepare('DELETE FROM market_reports WHERE created_at < ?').bind(now - REPORT_KEEP_DAYS * DAY),
    d.prepare('DELETE FROM market_rl WHERE at < ?').bind(now - DAY),
  ]);
  return { expired: (exp.meta && exp.meta.changes) || 0, deleted: gone.length };
}

/**
 * POST /account/delete: every listing of the account is hard-deleted (photos released), its terms and
 * rate-limit rows go, reports it filed go; reports about its listings keep their snapshot until the sweep.
 */
export async function purgeMarket(env, id) {
  const d = db(env);
  const rows = (await d.prepare('SELECT id, photos FROM market_listings WHERE seller_id = ?').bind(id).all()).results || [];
  await d.batch([
    d.prepare('DELETE FROM market_listings WHERE seller_id = ?').bind(id),
    d.prepare('DELETE FROM market_terms WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM market_rl WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM market_reports WHERE reporter_id = ?').bind(id),
  ]);
  const photos = rows.flatMap(photosOf);
  await releasePhotos(env, id, photos);
  return rows.length;
}
