// 1:1 chat: everything that touches D1 (docs/chat-api.md). Used by the HTTP routes (routes.js) AND by the
// ChatThread Durable Object (thread-do.js), so a WebSocket send and an HTTP send run the very same checks.
// D1 is the single source of truth; the Durable Object only holds sockets and fans frames out.
import { getAccount } from '../store.js';
import { randomId } from '../crypto.js';
import { memberBlock } from './auth.js';
import { cleanBody, cleanClientId } from './text.js';
import { moderate, REJECT_MESSAGE } from './moderation.js';
import { getHandle, findHandle, parseHandle, formatHandle } from './handles.js';
import {
  LIMITS, PAGE_DEFAULT, PAGE_MAX, THREADS_DEFAULT, THREADS_MAX, SNAPSHOT_MESSAGES, REPORT_REASONS,
  WHO_CAN_MESSAGE, MAX_NOTE, MAX_BODY, REPORT_KEEP_DAYS,
} from './limits.js';
import { cleanText } from '../profile.js';

export const chatEnabled = (env) => !!env && env.SOCIAL_CHAT === 'on';
export const chatReady = (env) => !!(env && env.CHAT_DB && env.CHAT_THREAD);
export const chatPaused = (env) => !!env && env.SOCIAL_CHAT_PAUSED === 'true';
const db = (env) => env.CHAT_DB;
const FORMER = 'Former member';

/** HTTP status for each error code (docs/chat-api.md section 9). */
export const STATUS = {
  bad_request: 400, bad_body: 400, bad_handle: 400, bad_setting: 400, bad_reason: 400, bad_cursor: 400,
  signin: 401, device_removed: 401, pass_required: 402,
  paid_only: 403, banned: 403, age_required: 403, cannot_message: 403, you_blocked: 403,
  not_found: 404, no_such_member: 404, handle_required: 409, screen_name_required: 409, handle_unavailable: 409,
  message_rejected: 422, rate_limited: 429, chat_paused: 503, chat_unavailable: 503, server: 500,
};
export const fail = (error, extra = {}) => ({ error, status: STATUS[error] || 400, ...extra });

const ph = (n) => Array(n).fill('?').join(', ');
const intOr = (v, d) => (v === null || v === undefined || v === '' ? d : /^\d{1,15}$/.test(String(v)) ? Number(v) : NaN);

// ---------- settings, bans, gate ----------
export async function getSettings(env, id) {
  const r = await db(env).prepare('SELECT who_can_message, age_confirmed_at FROM chat_settings WHERE account_id = ?').bind(id).first();
  return { who_can_message: (r && r.who_can_message) || 'anyone', age_confirmed_at: (r && r.age_confirmed_at) || null };
}
export const publicSettings = (s) => ({ who_can_message: s.who_can_message, age_confirmed: !!s.age_confirmed_at });

export async function saveSettings(env, id, b, now) {
  const cur = await getSettings(env, id);
  const next = { ...cur };
  if ('who_can_message' in b) {
    if (!WHO_CAN_MESSAGE.includes(b.who_can_message)) return fail('bad_setting');
    next.who_can_message = b.who_can_message;
  }
  if ('age_confirmed' in b) {
    if (b.age_confirmed !== true) return fail('bad_setting', { message: 'To withdraw, delete your account.' });
    if (!next.age_confirmed_at) next.age_confirmed_at = now;
  }
  await db(env).prepare(`INSERT INTO chat_settings (account_id, who_can_message, age_confirmed_at, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET who_can_message = excluded.who_can_message, age_confirmed_at = excluded.age_confirmed_at, updated_at = excluded.updated_at`)
    .bind(id, next.who_can_message, next.age_confirmed_at, now).run();
  return { settings: publicSettings(next) };
}

export async function isBanned(env, id, now) {
  const r = await db(env).prepare('SELECT until FROM chat_bans WHERE account_id = ?').bind(id).first();
  return !!r && (r.until === null || r.until === undefined || r.until > now);
}

/** null when `acct` may use chat, else an error code. level 'basic' skips the age + handle checks. */
export async function gateCode(env, acct, now, level = 'full') {
  const m = memberBlock(env, acct, now);
  if (m) return m;
  if (await isBanned(env, acct.id, now)) return 'banned';
  if (level === 'basic') return null;
  const s = await getSettings(env, acct.id);
  if (!s.age_confirmed_at) return 'age_required';
  if (!(await getHandle(db(env), acct.id))) return 'handle_required';
  return null;
}

// ---------- rate limits (counted in D1) ----------
async function oldestInWindow(env, kind, id, since) {
  const q = {
    msg: 'SELECT COUNT(*) AS n, MIN(created_at) AS first FROM chat_messages WHERE sender_id = ? AND created_at > ?',
    thread: 'SELECT COUNT(*) AS n, MIN(created_at) AS first FROM chat_threads WHERE created_by = ? AND created_at > ?',
    report: 'SELECT COUNT(*) AS n, MIN(created_at) AS first FROM chat_reports WHERE reporter_id = ? AND created_at > ?',
  }[kind];
  if (q) return db(env).prepare(q).bind(id, since).first();
  return db(env).prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM chat_rl WHERE account_id = ? AND kind = ? AND at > ?').bind(id, kind, since).first();
}
/** Seconds to wait when `id` has `cmp` the limit of `kind` events (0 = under it). */
async function waitFor(env, kind, id, now, over) {
  for (const { n, win } of LIMITS[kind]) {
    const r = await oldestInWindow(env, kind, id, now - win * 1000);
    if (r && (over ? r.n > n : r.n >= n)) return Math.max(1, Math.ceil(((r.first || now) + win * 1000 - now) / 1000));
  }
  return 0;
}
/**
 * Seconds to wait (0 = allowed). A cheap check before the work; parallel requests can all pass it, so every
 * caller re-checks with overLimit() AFTER writing its row and undoes the write when the window is over
 * (requests racing at the edge may both be refused, never both allowed past the limit).
 * Kinds without their own table (lookup, ticket) record one event here and undo it themselves.
 */
export async function retryAfter(env, kind, id, now) {
  const pre = await waitFor(env, kind, id, now, false);
  if (pre) return pre;
  if (kind === 'lookup' || kind === 'ticket' || kind === 'settings') {
    const ins = await db(env).prepare('INSERT INTO chat_rl (account_id, kind, at) VALUES (?, ?, ?)').bind(id, kind, now).run();
    const post = await waitFor(env, kind, id, now, true);
    if (post) {
      await db(env).prepare('DELETE FROM chat_rl WHERE rowid = ?').bind(ins.meta.last_row_id).run();
      return post;
    }
    await db(env).prepare('DELETE FROM chat_rl WHERE account_id = ? AND kind = ? AND at < ?').bind(id, kind, now - 86400e3).run();
  }
  return 0;
}
/** After-write re-check for the kinds counted in their own table (msg, thread, report). */
export const overLimit = (env, kind, id, now) => waitFor(env, kind, id, now, true);
const limited = (secs) => fail('rate_limited', { retry_after: secs, message: 'Slow down a little. Try again in a moment.' });

// ---------- reachability (blocks, settings, bans) ----------
/** null when `from` may message `to` (in `threadId`, if any), else 'you_blocked' | 'cannot_message'. */
export async function reachCode(env, fromId, toId, threadId, now) {
  const blocks = await db(env).prepare('SELECT blocker_id FROM chat_blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)')
    .bind(fromId, toId, toId, fromId).all();
  const rows = blocks.results || [];
  if (rows.some((r) => r.blocker_id === fromId)) return 'you_blocked';
  if (rows.length) return 'cannot_message';
  if (await isBanned(env, toId, now)) return 'cannot_message';
  if (!(await getHandle(db(env), toId))) return 'cannot_message'; // deleted account (handle removed)
  const s = await getSettings(env, toId);
  if (!s.age_confirmed_at || s.who_can_message === 'nobody') return 'cannot_message';
  if (s.who_can_message === 'replied') {
    const q = threadId
      ? db(env).prepare('SELECT 1 AS x FROM chat_messages WHERE thread_id = ? AND sender_id = ? LIMIT 1').bind(threadId, toId)
      : db(env).prepare(`SELECT 1 AS x FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
          WHERE m.sender_id = ? AND ((t.a_id = ? AND t.b_id = ?) OR (t.a_id = ? AND t.b_id = ?)) LIMIT 1`).bind(toId, fromId, toId, toId, fromId);
    if (!(await q.first())) return 'cannot_message';
  }
  return null;
}

// ---------- threads ----------
const pairOf = (x, y) => (x < y ? [x, y] : [y, x]);
export const otherId = (t, me) => (t.a_id === me ? t.b_id : t.a_id);
export const THREAD_ID = /^th_[A-Za-z0-9_-]{16,32}$/;

/** The thread row when `me` is one of its two members, else null. */
export async function loadThread(env, threadId, me) {
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) return null;
  const t = await db(env).prepare('SELECT * FROM chat_threads WHERE id = ?').bind(threadId).first();
  return t && (t.a_id === me || t.b_id === me) ? t : null;
}

/** Handle rows for ids, as a Map (absent = deleted account). */
async function handlesFor(env, ids) {
  const uniq = [...new Set(ids)];
  const m = new Map();
  if (!uniq.length) return m;
  const r = await db(env).prepare(`SELECT account_id, name, disc FROM chat_handles WHERE account_id IN (${ph(uniq.length)})`).bind(...uniq).all();
  for (const row of r.results || []) m.set(row.account_id, row);
  return m;
}
async function bannedSet(env, ids, now) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Set();
  const r = await db(env).prepare(`SELECT account_id, until FROM chat_bans WHERE account_id IN (${ph(uniq.length)})`).bind(...uniq).all();
  return new Set((r.results || []).filter((x) => x.until == null || x.until > now).map((x) => x.account_id));
}

/** Message row -> Message JSON for `viewer`. */
export function renderMessage(row, viewer, handles) {
  const h = handles.get(row.sender_id);
  const mine = row.sender_id === viewer;
  const out = {
    id: row.id, thread_id: row.thread_id, mine,
    sender: h ? formatHandle(h) : FORMER,
    body: row.state === 'removed' ? '' : row.body,
    created_at: row.created_at,
    state: row.state === 'removed' ? 'removed' : row.state === 'held' ? 'held' : 'sent',
  };
  if (mine && row.client_id) out.client_id = row.client_id;
  return out;
}
const VISIBLE = "(m.state IN ('sent', 'removed') OR m.sender_id = ?)";

/** Thread rows -> Thread JSON for `me` (few queries for the whole list, one batch for per-thread bits). */
export async function renderThreads(env, me, rows, now) {
  if (!rows.length) return [];
  const others = rows.map((t) => otherId(t, me));
  const [handles, banned, blocks] = await Promise.all([
    handlesFor(env, [me, ...others]), bannedSet(env, others, now),
    db(env).prepare('SELECT blocker_id, blocked_id FROM chat_blocks WHERE blocker_id = ? OR blocked_id = ?').bind(me, me).all(),
  ]);
  const uniqOthers = [...new Set(others)];
  const sres = await db(env).prepare(`SELECT account_id, who_can_message, age_confirmed_at FROM chat_settings WHERE account_id IN (${ph(uniqOthers.length)})`).bind(...uniqOthers).all();
  const settings = new Map((sres.results || []).map((s) => [s.account_id, s]));
  const iBlocked = new Set(), blockedMe = new Set();
  for (const b of blocks.results || []) {
    if (b.blocker_id === me) iBlocked.add(b.blocked_id); else blockedMe.add(b.blocker_id);
  }
  const stmts = [];
  for (const t of rows) {
    const lastRead = t.a_id === me ? t.a_last_read : t.b_last_read;
    stmts.push(db(env).prepare(`SELECT * FROM chat_messages m WHERE m.thread_id = ? AND ${VISIBLE} ORDER BY m.id DESC LIMIT 1`).bind(t.id, me));
    stmts.push(db(env).prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id = ? AND sender_id != ? AND state = 'sent' AND id > ?").bind(t.id, me, lastRead || 0));
    stmts.push(db(env).prepare('SELECT 1 AS x FROM chat_messages WHERE thread_id = ? AND sender_id = ? LIMIT 1').bind(t.id, otherId(t, me)));
  }
  const res = await db(env).batch(stmts);
  return rows.map((t, i) => {
    const o = otherId(t, me);
    const h = handles.get(o);
    const gone = !h || banned.has(o);
    const last = (res[i * 3].results || [])[0] || null;
    const unread = ((res[i * 3 + 1].results || [])[0] || { n: 0 }).n;
    const otherWrote = !!(res[i * 3 + 2].results || [])[0];
    const s = settings.get(o) || { who_can_message: 'anyone', age_confirmed_at: null };
    let sendBlock = null;
    if (iBlocked.has(o)) sendBlock = 'you_blocked';
    else if (gone || blockedMe.has(o) || !s.age_confirmed_at || s.who_can_message === 'nobody' || (s.who_can_message === 'replied' && !otherWrote)) sendBlock = 'cannot_message';
    return {
      id: t.id,
      other: { handle: gone ? null : formatHandle(h), display_name: gone ? FORMER : h.name, gone },
      listing_id: t.listing_key || null,
      last_message: last ? renderMessage(last, me, handles) : null,
      unread,
      blocked_by_me: iBlocked.has(o),
      can_send: !sendBlock,
      send_block: sendBlock,
      created_at: t.created_at,
      updated_at: t.last_message_at || t.created_at,
    };
  });
}
export async function renderThread(env, me, row, now) { return (await renderThreads(env, me, [row], now))[0]; }

export async function listThreads(env, me, q, now) {
  const before = intOr(q.before, null);
  const limit = intOr(q.limit, THREADS_DEFAULT);
  if (Number.isNaN(before) || Number.isNaN(limit) || limit < 1) return fail('bad_cursor');
  const n = Math.min(limit, THREADS_MAX);
  const r = await db(env).prepare(`SELECT t.*, COALESCE(t.last_message_at, t.created_at) AS upd FROM chat_threads t
    WHERE (t.a_id = ?1 OR t.b_id = ?1)
      AND (t.last_message_at IS NOT NULL OR t.created_by = ?1 OR EXISTS (SELECT 1 FROM chat_messages m WHERE m.thread_id = t.id AND m.sender_id = ?1))
      AND (?2 IS NULL OR COALESCE(t.last_message_at, t.created_at) < ?2)
    ORDER BY upd DESC, t.id DESC LIMIT ?3`).bind(me, before, n + 1).all();
  const rows = r.results || [];
  const page = rows.slice(0, n);
  return {
    threads: await renderThreads(env, me, page, now),
    has_more: rows.length > n,
    next_before: rows.length > n ? page[page.length - 1].upd : null,
  };
}

/** Look a member up by handle for `me`. Returns the handle row or a fail(). */
export async function lookupMember(env, me, raw, now) {
  const parsed = parseHandle(raw);
  if (!parsed) return fail('bad_handle', { message: 'Handles look like Name#1234.' });
  const wait = await retryAfter(env, 'lookup', me, now);
  if (wait) return limited(wait);
  const row = await findHandle(db(env), parsed);
  if (!row || row.account_id === me) return fail('no_such_member');
  if (await reachCode(env, me, row.account_id, null, now)) {
    // You may still open (read) an existing thread with someone you can't message; lookups stay quiet.
    return fail('no_such_member');
  }
  return { row };
}

// ---------- marketplace listing threads (docs/SOCIAL-MARKET.md section 5) ----------
// The marketplace (src/market/) registers a resolver; chat itself knows nothing about listings. Without one,
// or while it is not enabled (SOCIAL_MARKET off), a listing_id gets exactly the old answer.
// resolver = { enabled(env) -> bool, check(env, {listingId, buyerId, sellerId, now}) -> null | fail() }
let LISTING_RESOLVER = null;
export function registerListingResolver(r) {
  LISTING_RESOLVER = r && typeof r.enabled === 'function' && typeof r.check === 'function' ? r : null;
}
const LISTING_KEY = /^ml_[A-Za-z0-9_-]{10,40}$/;

export async function openThread(env, me, b, now) {
  let key = ''; // '' = a plain DM (the only kind before the marketplace)
  if (b.listing_id !== undefined && b.listing_id !== null) {
    if (!LISTING_RESOLVER || !LISTING_RESOLVER.enabled(env)) return fail('bad_request', { message: 'Listing threads are not available yet.' });
    if (typeof b.listing_id !== 'string' || !LISTING_KEY.test(b.listing_id)) return fail('bad_request', { message: 'Unknown listing.' });
    key = b.listing_id;
  }
  const parsed = parseHandle(b.handle);
  if (!parsed) return fail('bad_handle', { message: 'Handles look like Name#1234.' });
  const target = await findHandle(db(env), parsed);
  if (!target || target.account_id === me) return fail('no_such_member');
  const [a, bb] = pairOf(me, target.account_id);
  const existing = await db(env).prepare('SELECT * FROM chat_threads WHERE a_id = ? AND b_id = ? AND listing_key = ?').bind(a, bb, key).first();
  if (existing) {
    // An existing thread always opens (to read it), even when sending is no longer possible.
    if (await isBanned(env, target.account_id, now)) return fail('no_such_member');
    return { thread: await renderThread(env, me, existing, now), created: false };
  }
  if (await reachCode(env, me, target.account_id, null, now)) return fail('no_such_member');
  if (key) {
    // New listing thread: the listing must be live, not yours, and the handle must be its seller.
    const bad = await LISTING_RESOLVER.check(env, { listingId: key, buyerId: me, sellerId: target.account_id, now });
    if (bad) return bad;
  }
  if (chatPaused(env)) return fail('chat_paused');
  const wait = await retryAfter(env, 'thread', me, now);
  if (wait) return limited(wait);
  const id = 'th_' + randomId(15);
  try {
    await db(env).prepare('INSERT INTO chat_threads (id, a_id, b_id, listing_key, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, a, bb, key, me, now).run();
  } catch (e) {
    const again = await db(env).prepare('SELECT * FROM chat_threads WHERE a_id = ? AND b_id = ? AND listing_key = ?').bind(a, bb, key).first();
    if (!again) throw e;
    return { thread: await renderThread(env, me, again, now), created: false };
  }
  const over = await overLimit(env, 'thread', me, now);
  if (over) {
    await db(env).prepare('DELETE FROM chat_threads WHERE id = ?').bind(id).run();
    return limited(over);
  }
  const row = await db(env).prepare('SELECT * FROM chat_threads WHERE id = ?').bind(id).first();
  return { thread: await renderThread(env, me, row, now), created: true };
}

// ---------- messages ----------
export async function history(env, me, thread, q) {
  const before = intOr(q.before, null), after = intOr(q.after, null), limit = intOr(q.limit, PAGE_DEFAULT);
  if (Number.isNaN(before) || Number.isNaN(after) || Number.isNaN(limit) || limit < 1 || (before !== null && after !== null)) return fail('bad_cursor');
  const n = Math.min(limit, PAGE_MAX);
  let rows;
  if (after !== null) {
    rows = (await db(env).prepare(`SELECT * FROM chat_messages m WHERE m.thread_id = ? AND ${VISIBLE} AND m.id > ? ORDER BY m.id ASC LIMIT ?`).bind(thread.id, me, after, n + 1).all()).results || [];
  } else {
    rows = (await db(env).prepare(`SELECT * FROM chat_messages m WHERE m.thread_id = ? AND ${VISIBLE} AND (? IS NULL OR m.id < ?) ORDER BY m.id DESC LIMIT ?`).bind(thread.id, me, before, before, n + 1).all()).results || [];
  }
  const hasMore = rows.length > n;
  rows = rows.slice(0, n);
  if (after === null) rows.reverse();
  const handles = await handlesFor(env, [thread.a_id, thread.b_id]);
  return { messages: rows.map((r) => renderMessage(r, me, handles)), has_more: hasMore };
}

export async function lastVisibleId(env, me, threadId) {
  const r = await db(env).prepare(`SELECT MAX(m.id) AS id FROM chat_messages m WHERE m.thread_id = ? AND ${VISIBLE}`).bind(threadId, me).first();
  return (r && r.id) || 0;
}

/**
 * Store one message from `acct` in thread `threadId`. Same path for HTTP and WebSocket sends.
 * Returns {row, thread, handles, duplicate} or a fail().
 */
export async function sendMessage(env, acct, threadId, rawBody, rawClientId, now, fetchFn) {
  if (chatPaused(env)) return fail('chat_paused', { message: 'Chat is paused for a moment. Try again later.' });
  const g = await gateCode(env, acct, now);
  if (g) return fail(g);
  const me = acct.id;
  const thread = await loadThread(env, threadId, me);
  if (!thread) return fail('not_found');
  const clientId = cleanClientId(rawClientId);
  if (clientId === false) return fail('bad_request', { message: 'client_id must be 8-64 letters, digits, - or _.' });
  const handles = await handlesFor(env, [thread.a_id, thread.b_id]);
  if (clientId) {
    const dup = await db(env).prepare('SELECT * FROM chat_messages WHERE thread_id = ? AND sender_id = ? AND client_id = ?').bind(thread.id, me, clientId).first();
    if (dup) return { row: dup, thread, handles, duplicate: true };
  }
  const reach = await reachCode(env, me, otherId(thread, me), thread.id, now);
  if (reach) return fail(reach);
  const c = cleanBody(rawBody);
  if (c.error) return fail(c.error, { message: c.message });
  const wait = await retryAfter(env, 'msg', me, now);
  if (wait) return limited(wait);
  const mod = await moderate(env, c.body, fetchFn);
  if (mod.verdict === 'reject') return fail('message_rejected', { message: REJECT_MESSAGE });
  const state = mod.verdict === 'hold' ? 'held' : 'sent';
  let id;
  try {
    const r = await db(env).prepare('INSERT INTO chat_messages (thread_id, sender_id, body, client_id, state, mod_note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(thread.id, me, c.body, clientId, state, mod.note, now).run();
    id = r.meta && r.meta.last_row_id;
  } catch (e) {
    if (!clientId) throw e; // a concurrent retry with the same client_id won the race
    const dup = await db(env).prepare('SELECT * FROM chat_messages WHERE thread_id = ? AND sender_id = ? AND client_id = ?').bind(thread.id, me, clientId).first();
    if (!dup) throw e;
    return { row: dup, thread, handles, duplicate: true };
  }
  const over = await overLimit(env, 'msg', me, now);
  if (over) {
    await db(env).prepare('DELETE FROM chat_messages WHERE id = ?').bind(id).run();
    return limited(over);
  }
  if (state === 'sent') await db(env).prepare('UPDATE chat_threads SET last_message_at = ? WHERE id = ?').bind(now, thread.id).run();
  const row = await db(env).prepare('SELECT * FROM chat_messages WHERE id = ?').bind(id).first();
  return { row, thread, handles, duplicate: false };
}

/** Frames for the thread's sockets, keyed by account id (see thread-do.js). */
export function messageFrames(res, origin = null) {
  const { row, thread, handles } = res;
  const to = {};
  for (const id of [thread.a_id, thread.b_id]) {
    if (row.state === 'held' && id !== row.sender_id) continue; // held: only the sender ever sees it
    to[id] = [{ type: 'message', message: renderMessage(row, id, handles) }];
  }
  return { to, origin };
}

export async function markRead(env, me, thread, upTo) {
  if (!Number.isInteger(upTo) || upTo < 0) return fail('bad_request');
  const max = await db(env).prepare('SELECT MAX(id) AS id FROM chat_messages WHERE thread_id = ?').bind(thread.id).first();
  const v = Math.min(upTo, (max && max.id) || 0);
  const col = thread.a_id === me ? 'a_last_read' : 'b_last_read';
  await db(env).prepare(`UPDATE chat_threads SET ${col} = MAX(${col}, ?) WHERE id = ?`).bind(v, thread.id).run();
  return { ok: true, up_to: v, unread: (await unreadCount(env, me)).unread };
}

export async function unreadCount(env, me) {
  const r = await db(env).prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT m.thread_id) AS t FROM chat_messages m
    JOIN chat_threads t ON t.id = m.thread_id
    WHERE (t.a_id = ?1 OR t.b_id = ?1) AND m.sender_id != ?1 AND m.state = 'sent'
      AND m.id > CASE WHEN t.a_id = ?1 THEN t.a_last_read ELSE t.b_last_read END
      AND NOT EXISTS (SELECT 1 FROM chat_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = m.sender_id)`).bind(me).first();
  return { unread: (r && r.n) || 0, threads: (r && r.t) || 0 };
}

// ---------- blocks, reports ----------
export async function threadsBetween(env, x, y) {
  const [a, b] = pairOf(x, y);
  return (await db(env).prepare('SELECT * FROM chat_threads WHERE a_id = ? AND b_id = ?').bind(a, b).all()).results || [];
}

/**
 * Block by {thread_id} (a thread you are in) or by {handle}. By handle it counts against the lookup limit
 * and answers ok whether or not the handle exists, so block / unblock can't be used to enumerate members
 * (lookups hide members who don't take messages; these routes must not reveal them either).
 */
export async function block(env, me, b, now) {
  let target = null;
  if (b.thread_id !== undefined) {
    const t = await loadThread(env, b.thread_id, me);
    if (!t) return fail('not_found');
    target = otherId(t, me);
  } else {
    const parsed = parseHandle(b.handle);
    if (!parsed) return fail('bad_handle', { message: 'Handles look like Name#1234.' });
    const wait = await retryAfter(env, 'lookup', me, now);
    if (wait) return limited(wait);
    const row = await findHandle(db(env), parsed);
    if (!row || row.account_id === me) return { ok: true, target: null };
    target = row.account_id;
  }
  await db(env).prepare('INSERT OR IGNORE INTO chat_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').bind(me, target, now).run();
  return { ok: true, target };
}

/** Unblock by handle. Only touches your own block rows; same answer whether or not the handle exists. */
export async function unblock(env, me, b, now) {
  const parsed = parseHandle(b.handle);
  if (!parsed) return fail('bad_handle', { message: 'Handles look like Name#1234.' });
  const wait = await retryAfter(env, 'lookup', me, now);
  if (wait) return limited(wait);
  const row = await findHandle(db(env), parsed);
  if (!row) return { ok: true, target: null };
  const r = await db(env).prepare('DELETE FROM chat_blocks WHERE blocker_id = ? AND blocked_id = ?').bind(me, row.account_id).run();
  return { ok: true, target: r.meta && r.meta.changes ? row.account_id : null };
}

/** True when either of the two has blocked the other (read receipts are not sent then). */
export async function blockedEither(env, x, y) {
  return !!(await db(env).prepare('SELECT 1 AS x FROM chat_blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1')
    .bind(x, y, y, x).first());
}

export async function listBlocks(env, me) {
  const r = await db(env).prepare(`SELECT b.blocked_id, b.created_at, h.name, h.disc FROM chat_blocks b
    LEFT JOIN chat_handles h ON h.account_id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.created_at DESC`).bind(me).all();
  return {
    blocked: (r.results || []).filter((x) => x.name).map((x) => ({ handle: `${x.name}#${x.disc}`, display_name: x.name, since: x.created_at })),
  };
}

export async function report(env, me, b, now) {
  const thread = await loadThread(env, b.thread_id, me);
  if (!thread) return fail('not_found');
  if (!REPORT_REASONS.includes(b.reason)) return fail('bad_reason');
  let note = null;
  if (b.note !== undefined && b.note !== null && b.note !== '') {
    if (typeof b.note !== 'string') return fail('bad_request');
    note = [...cleanText(b.note)].slice(0, MAX_NOTE).join('');
  }
  let mid = null;
  if (b.message_id !== undefined && b.message_id !== null) {
    if (!Number.isInteger(b.message_id)) return fail('bad_request');
    const m = await db(env).prepare(`SELECT id FROM chat_messages m WHERE m.id = ? AND m.thread_id = ? AND ${VISIBLE}`).bind(b.message_id, thread.id, me).first();
    if (!m) return fail('not_found');
    mid = m.id;
  }
  const wait = await retryAfter(env, 'report', me, now);
  if (wait) return limited(wait);
  const other = otherId(thread, me);
  const snap = (await db(env).prepare(`SELECT m.id, m.sender_id, m.body, m.state, m.created_at FROM chat_messages m
    WHERE m.thread_id = ? AND ${VISIBLE} AND (? IS NULL OR m.id <= ?) ORDER BY m.id DESC LIMIT ?`).bind(thread.id, me, mid, mid, SNAPSHOT_MESSAGES).all()).results || [];
  const snapshot = snap.reverse().map((m) => ({ id: m.id, from: m.sender_id === me ? 'reporter' : 'reported', body: m.body, state: m.state, at: m.created_at }));
  const id = 'rp_' + randomId(12);
  await db(env).prepare('INSERT INTO chat_reports (id, reporter_id, reported_id, thread_id, message_id, reason, note, snapshot, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, me, other, thread.id, mid, b.reason, note, JSON.stringify(snapshot), now).run();
  const over = await overLimit(env, 'report', me, now);
  if (over) {
    await db(env).prepare('DELETE FROM chat_reports WHERE id = ?').bind(id).run();
    return limited(over);
  }
  if (b.block === true) await db(env).prepare('INSERT OR IGNORE INTO chat_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').bind(me, other, now).run();
  return { ok: true, report_id: id, target: other, blocked: b.block === true };
}

// ---------- admin (Tim only, CHAT_ADMIN_TOKEN) ----------
export async function adminTarget(env, b) {
  if (typeof b.account_id === 'string' && /^[0-9a-f]{32}$/.test(b.account_id)) return b.account_id;
  const row = await findHandle(db(env), parseHandle(b.handle));
  return row ? row.account_id : null;
}
export async function ban(env, id, b, now) {
  const days = b.days === undefined || b.days === null ? null : Number(b.days);
  if (days !== null && !(days > 0 && days <= 3650)) return fail('bad_request');
  const until = days ? now + days * 864e5 : null;
  const reason = typeof b.reason === 'string' ? cleanText(b.reason).slice(0, 200) : null;
  await db(env).prepare(`INSERT INTO chat_bans (account_id, reason, until, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET reason = excluded.reason, until = excluded.until, created_at = excluded.created_at`).bind(id, reason, until, now).run();
  return { ok: true, until };
}
export async function unban(env, id) {
  await db(env).prepare('DELETE FROM chat_bans WHERE account_id = ?').bind(id).run();
  return { ok: true };
}
/** Deliver a held message ('release') or blank one ('remove'). Returns {row, thread, handles} or fail. */
export async function moderateMessage(env, messageId, action, now) {
  if (!Number.isInteger(messageId)) return fail('bad_request');
  const m = await db(env).prepare('SELECT * FROM chat_messages WHERE id = ?').bind(messageId).first();
  if (!m) return fail('not_found');
  if (action === 'release') {
    if (m.state !== 'held') return fail('bad_request', { message: 'Only held messages can be released.' });
    // A block, ban or "who can message me" change made while it was held wins over the release.
    const t = await db(env).prepare('SELECT * FROM chat_threads WHERE id = ?').bind(m.thread_id).first();
    if (!t) return fail('not_found');
    const reach = await reachCode(env, m.sender_id, otherId(t, m.sender_id), t.id, now);
    if (reach) return fail('cannot_message', { message: 'The recipient blocked the sender or no longer takes messages; the message stays held.' });
    await db(env).prepare("UPDATE chat_messages SET state = 'sent' WHERE id = ?").bind(m.id).run();
    await db(env).prepare('UPDATE chat_threads SET last_message_at = MAX(COALESCE(last_message_at, 0), ?) WHERE id = ?').bind(now, m.thread_id).run();
  } else {
    await db(env).prepare("UPDATE chat_messages SET state = 'removed', body = '' WHERE id = ?").bind(m.id).run();
  }
  const row = await db(env).prepare('SELECT * FROM chat_messages WHERE id = ?').bind(m.id).first();
  const thread = await db(env).prepare('SELECT * FROM chat_threads WHERE id = ?').bind(m.thread_id).first();
  return { row, thread, handles: await handlesFor(env, [thread.a_id, thread.b_id]) };
}
export async function listReports(env, status) {
  const r = await db(env).prepare('SELECT * FROM chat_reports WHERE status = ? ORDER BY created_at DESC LIMIT 100').bind(status === 'closed' ? 'closed' : 'open').all();
  return { reports: (r.results || []).map((x) => ({ ...x, snapshot: JSON.parse(x.snapshot || '[]') })) };
}

// ---------- account deletion + housekeeping ----------
/**
 * Delete the account's chat data (POST /account/delete): handle, settings, the blocks it made, rate
 * counters; every message it sent becomes state 'removed' with an empty body (the other person keeps a
 * thread that reads "Former member"). Reports keep their snapshot until housekeeping (90 days); bans stay.
 *
 * Account ids are derived from the email (or Apple id), so the same person signing up again gets the
 * same id. Therefore:
 *  - blocks OTHER members placed on this account are kept (they are those members' data, an opaque id
 *    only): someone who deleted and re-created their account is still blocked;
 *  - in its threads and messages the id is replaced by a one-off tombstone ("gone_…"), so a re-created
 *    account never gets back into, or reads, its old conversations: it starts fresh ones.
 * Returns [{id, other}] for the threads it was in (other = the remaining member).
 */
export async function purgeChat(env, id) {
  const d = db(env);
  const threads = ((await d.prepare('SELECT id, a_id, b_id FROM chat_threads WHERE a_id = ? OR b_id = ?').bind(id, id).all()).results || [])
    .map((t) => ({ id: t.id, other: otherId(t, id) }));
  const tomb = 'gone_' + randomId(12);
  await d.batch([
    d.prepare("UPDATE chat_messages SET body = '', state = 'removed', client_id = NULL, sender_id = ? WHERE sender_id = ?").bind(tomb, id),
    d.prepare('UPDATE chat_threads SET a_id = ? WHERE a_id = ?').bind(tomb, id),
    d.prepare('UPDATE chat_threads SET b_id = ? WHERE b_id = ?').bind(tomb, id),
    d.prepare('UPDATE chat_threads SET created_by = ? WHERE created_by = ?').bind(tomb, id),
    d.prepare('DELETE FROM chat_handles WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM chat_settings WHERE account_id = ?').bind(id),
    d.prepare('DELETE FROM chat_blocks WHERE blocker_id = ?').bind(id),
    d.prepare('DELETE FROM chat_rl WHERE account_id = ?').bind(id),
  ]);
  return threads;
}

/** Single use for WebSocket tickets: true only for the first upgrade with nonce `n`. */
export async function spendTicket(env, n, expMs) {
  if (!n) return false;
  const r = await db(env).prepare('INSERT OR IGNORE INTO chat_ticket_uses (n, exp) VALUES (?, ?)').bind(n, expMs).run();
  return !!(r && r.meta && r.meta.changes === 1);
}

/** Hourly cron while chat is on: old reports and rate-limit rows. */
export async function housekeeping(env, now) {
  const d = db(env);
  await d.batch([
    d.prepare('DELETE FROM chat_reports WHERE created_at < ?').bind(now - REPORT_KEEP_DAYS * 864e5),
    d.prepare('DELETE FROM chat_rl WHERE at < ?').bind(now - 86400e3),
    d.prepare('DELETE FROM chat_bans WHERE until IS NOT NULL AND until < ?').bind(now),
    d.prepare('DELETE FROM chat_ticket_uses WHERE exp < ?').bind(now),
  ]);
}

export { MAX_BODY };
