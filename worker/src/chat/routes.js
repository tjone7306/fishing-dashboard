// /chat/* HTTP routes (docs/chat-api.md). Called from src/index.js with its json/body helpers.
// Flag OFF (SOCIAL_CHAT != "on"): every /chat/* path answers 404 not_found before anything else runs:
// no auth, no D1, no Durable Object.
import { safeEqual } from '../crypto.js';
import { getAccount } from '../store.js';
import { chatPrincipal, signTicket, verifyTicket, socketCheck } from './auth.js';
import { claimHandle, getHandle, formatHandle } from './handles.js';
import { MAX_BODY } from './limits.js';
import * as S from './service.js';
import { notifyThread } from './thread-do.js';

const NOTIFY_MAX = 30; // threads told live about one settings change / deletion (subrequest budget)
const THREAD_PATH = /^\/chat\/threads\/(th_[A-Za-z0-9_-]{16,32})(?:\/(messages|read|ws-ticket))?$/;

/** Frames telling both members of `thread` its new state (block, unblock, ban, deletion). */
async function threadFrames(env, thread, now) {
  const to = {};
  for (const id of [thread.a_id, thread.b_id]) {
    const acct = await getAccount(env, id).catch(() => null);
    if (!acct) continue;
    to[id] = [{ type: 'thread', thread: await S.renderThread(env, id, thread, now) }];
  }
  return to;
}
async function notifyPair(env, x, y, now) {
  for (const t of await S.threadsBetween(env, x, y)) await notifyThread(env, t.id, { to: await threadFrames(env, t, now) });
}

export async function chatRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const send = (r) => json(env, req, r.status || 200, stripInternal(r), r.retry_after ? { 'Retry-After': String(r.retry_after) } : {});
  const err = (code, extra) => send(S.fail(code, extra));
  if (!S.chatEnabled(env)) return json(env, req, 404, { error: 'not_found' });
  if (!S.chatReady(env)) return err('chat_unavailable');

  // ---- admin (Tim only) ----
  if (p.startsWith('/chat/admin/')) return adminRoute(env, req, p, url, h);

  // ---- WebSocket upgrade (ticket auth, see auth.js) ----
  if (p === '/chat/ws' && req.method === 'GET') {
    const t = await verifyTicket(env, url.searchParams.get('ticket'), now);
    if (!t) return err('signin');
    // Single use: the ticket travels in the URL (and so in logs); a replay within its 60 s is refused.
    if (!(await S.spendTicket(env, t.n, t.exp * 1000))) return err('signin');
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return json(env, req, 426, { error: 'bad_request', message: 'WebSocket upgrade expected.' });
    const acct = await getAccount(env, t.a);
    if (!acct) return err('signin');
    // The ticket is tied to the sign-in that asked for it (device, app session, expiry): refuse it if that
    // sign-in ended in the last 60 seconds. The Durable Object re-checks the same on every frame.
    const bad = await socketCheck(env, { d: t.d, s: t.s, x: t.x }, acct, now);
    if (bad) return err(bad.code === 4003 ? bad.reason : bad.reason === 'device_removed' ? 'device_removed' : 'signin');
    const g = await S.gateCode(env, acct, now);
    if (g) return err(g);
    const thread = await S.loadThread(env, t.t, acct.id);
    if (!thread) return err('not_found');
    const hd = new Headers(req.headers);
    hd.set('X-Chat-Account', acct.id);
    hd.set('X-Chat-Thread', thread.id);
    hd.set('X-Chat-Auth', JSON.stringify({ d: t.d, s: t.s, x: t.x }));
    const stub = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(thread.id));
    return stub.fetch('https://chat-do/connect', { headers: hd });
  }

  const who = await chatPrincipal(env, req, now);
  if (who.error) return err(who.error);
  const acct = who.acct;
  const me = acct.id;
  const basic = await S.gateCode(env, acct, now, 'basic');
  if (basic) return err(basic);

  // ---- setup routes (membership + ban checked; age and handle not yet) ----
  if (p === '/chat/me' && req.method === 'GET') {
    const [hrow, settings, unread, full] = await Promise.all([
      getHandle(env.CHAT_DB, me), S.getSettings(env, me), S.unreadCount(env, me), S.gateCode(env, acct, now),
    ]);
    return json(env, req, 200, {
      handle: formatHandle(hrow), screen_name: acct.screen_name || null, settings: S.publicSettings(settings),
      can_chat: !full, blocked_reason: full, unread: unread.unread, paused: S.chatPaused(env), limits: { max_length: MAX_BODY },
    });
  }
  if (p === '/chat/settings' && req.method === 'POST') {
    const b = await body(req);
    const before = await S.getSettings(env, me);
    const changing = 'who_can_message' in b && b.who_can_message !== before.who_can_message;
    if (changing) { // each change notifies open threads: limited so it can't be used to flood
      const wait = await S.retryAfter(env, 'settings', me, now);
      if (wait) return send(S.fail('rate_limited', { retry_after: wait }));
    }
    const r = await S.saveSettings(env, me, b, now);
    if (!r.error && before.who_can_message !== r.settings.who_can_message) {
      // can_send may have changed in my threads: tell the open sockets of the most recent ones (others
      // see the new state the next time they load the thread).
      const ts = (await env.CHAT_DB.prepare(`SELECT * FROM chat_threads WHERE a_id = ?1 OR b_id = ?1
        ORDER BY COALESCE(last_message_at, created_at) DESC LIMIT ?2`).bind(me, NOTIFY_MAX).all()).results || [];
      for (const t of ts) await notifyThread(env, t.id, { to: await threadFrames(env, t, now) });
    }
    return send(r);
  }
  if (p === '/chat/handle' && req.method === 'POST') {
    const r = await claimHandle(env.CHAT_DB, me, acct.screen_name, now);
    if (r.error) return err(r.error, r.error === 'screen_name_required' ? { message: 'Pick a screen name first.' } : {});
    return json(env, req, 200, { handle: formatHandle(r.row), name: r.row.name, discriminator: r.row.disc });
  }

  // ---- everything else needs the full gate (age confirmed, handle) ----
  const g = await S.gateCode(env, acct, now);
  if (g) return err(g);

  if (p === '/chat/unread' && req.method === 'GET') return json(env, req, 200, await S.unreadCount(env, me));
  if (p === '/chat/handles/lookup' && req.method === 'GET') {
    const r = await S.lookupMember(env, me, url.searchParams.get('handle'), now);
    if (r.error) return send(r);
    return json(env, req, 200, { member: { handle: formatHandle(r.row), display_name: r.row.name } });
  }
  if (p === '/chat/threads' && req.method === 'GET') return send(await S.listThreads(env, me, Object.fromEntries(url.searchParams), now));
  if (p === '/chat/threads' && req.method === 'POST') return send(await S.openThread(env, me, await body(req), now));
  if (p === '/chat/blocks' && req.method === 'GET') return json(env, req, 200, await S.listBlocks(env, me));
  if (p === '/chat/blocks' && req.method === 'POST') {
    const r = await S.block(env, me, await body(req), now);
    if (!r.error && r.target) await notifyPair(env, me, r.target, now);
    return send(r.error ? r : { ok: true });
  }
  if (p === '/chat/blocks/remove' && req.method === 'POST') {
    const r = await S.unblock(env, me, await body(req), now);
    if (!r.error && r.target) await notifyPair(env, me, r.target, now);
    return send(r.error ? r : { ok: true });
  }
  if (p === '/chat/reports' && req.method === 'POST') {
    const r = await S.report(env, me, await body(req), now);
    if (!r.error && r.blocked) await notifyPair(env, me, r.target, now);
    return send(r.error ? r : { ok: true, report_id: r.report_id });
  }

  const m = THREAD_PATH.exec(p);
  if (m) {
    const thread = await S.loadThread(env, m[1], me);
    if (!thread) return err('not_found');
    const sub = m[2];
    if (!sub && req.method === 'GET') return json(env, req, 200, { thread: await S.renderThread(env, me, thread, now) });
    if (sub === 'messages' && req.method === 'GET') return send(await S.history(env, me, thread, Object.fromEntries(url.searchParams)));
    if (sub === 'messages' && req.method === 'POST') {
      const b = await body(req);
      const r = await S.sendMessage(env, acct, thread.id, b.body, b.client_id, now, h.fx);
      if (r.error) return send(r);
      const frames = S.messageFrames(r);
      if (!r.duplicate) await notifyThread(env, thread.id, frames);
      return json(env, req, 200, { message: frames.to[me][0].message });
    }
    if (sub === 'read' && req.method === 'POST') {
      const b = await body(req);
      const r = await S.markRead(env, me, thread, b.up_to);
      if (r.error) return send(r);
      const other = S.otherId(thread, me);
      // No read receipts across a block (they would tell a blocked member when the blocker is active).
      if (!(await S.blockedEither(env, me, other))) await notifyThread(env, thread.id, { to: { [other]: [{ type: 'read', up_to: r.up_to }] } });
      return json(env, req, 200, { ok: true, unread: r.unread });
    }
    if (sub === 'ws-ticket' && req.method === 'POST') {
      const wait = await S.retryAfter(env, 'ticket', me, now);
      if (wait) return send(S.fail('rate_limited', { retry_after: wait }));
      const ticket = await signTicket(env, me, thread.id, now, who);
      const origin = new URL(req.url).origin.replace(/^http/, 'ws');
      return json(env, req, 200, { ticket, url: `${origin}/chat/ws?ticket=${encodeURIComponent(ticket)}`, expires_in: 60 });
    }
  }
  return json(env, req, 404, { error: 'not_found' });
}

function stripInternal(r) {
  const o = { ...r };
  delete o.status; delete o.target; delete o.row; delete o.thread_row;
  return o;
}

/** Also used by /derby/admin/* (src/derby/routes.js), which must work while chat is off. */
export async function adminRoute(env, req, p, url, h) {
  const { json, body } = h;
  const now = h.now;
  const tok = env.CHAT_ADMIN_TOKEN;
  if (!tok || String(tok).length < 24) return json(env, req, 404, { error: 'not_found' });
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') || '');
  if (!m || !safeEqual(m[1], tok)) return json(env, req, 404, { error: 'not_found' });
  const send = (r) => json(env, req, r.status || 200, stripInternal(r));
  if (p === '/chat/admin/reports' && req.method === 'GET') return json(env, req, 200, await S.listReports(env, url.searchParams.get('status')));
  if (req.method !== 'POST') return json(env, req, 404, { error: 'not_found' });
  const b = await body(req);
  if (p === '/chat/admin/ban' || p === '/chat/admin/unban') {
    const id = await S.adminTarget(env, b);
    if (!id) return send(S.fail('not_found'));
    const r = p.endsWith('/ban') ? await S.ban(env, id, b, now) : await S.unban(env, id);
    if (!r.error) {
      const ts = (await env.CHAT_DB.prepare('SELECT * FROM chat_threads WHERE a_id = ? OR b_id = ?').bind(id, id).all()).results || [];
      for (const t of ts) {
        await notifyThread(env, t.id, { to: await threadFrames(env, t, now), close: p.endsWith('/ban') ? { account: id, code: 4003, reason: 'banned' } : null });
      }
    }
    return send(r);
  }
  if (p === '/chat/admin/release' || p === '/chat/admin/remove') {
    const r = await S.moderateMessage(env, b.message_id, p.endsWith('/release') ? 'release' : 'remove', now);
    if (r.error) return send(r);
    const frames = S.messageFrames(r);
    await notifyThread(env, r.thread.id, frames);
    return json(env, req, 200, { ok: true, state: r.row.state });
  }
  if (p === '/chat/admin/close-report' && typeof b.report_id === 'string') {
    await env.CHAT_DB.prepare("UPDATE chat_reports SET status = 'closed' WHERE id = ?").bind(b.report_id).run();
    return json(env, req, 200, { ok: true });
  }
  return json(env, req, 404, { error: 'not_found' });
}

// ---------- hooks used by src/index.js ----------
/** After POST /account/profile saved a new screen name: refresh an existing handle. */
export async function onScreenNameSaved(env, acct, now) {
  if (!S.chatEnabled(env) || !env.CHAT_DB || !acct.screen_name) return;
  if (await getHandle(env.CHAT_DB, acct.id)) await claimHandle(env.CHAT_DB, acct.id, acct.screen_name, now);
}

/**
 * POST /account/delete: remove the account's chat data, close its sockets. Runs whenever the chat database
 * is bound, even while SOCIAL_CHAT is switched off (a pause must not leave a deleted member's messages,
 * handle or blocks behind). A bound database without the chat tables (migration not applied yet) is skipped
 * so it can never block a deletion; any other storage error still fails the deletion so it can be retried.
 */
export async function onAccountDeleted(env, acct, now) {
  if (!env.CHAT_DB) return;
  let threads;
  try {
    threads = await S.purgeChat(env, acct.id);
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return;
    throw e;
  }
  if (!S.chatEnabled(env) || !env.CHAT_THREAD) return;
  // Best effort, never fails the deletion: close the deleted member's sockets and tell the other side.
  // Sockets beyond NOTIFY_MAX threads close at their next frame anyway (socketCheck: no account).
  for (const { id, other } of threads.slice(0, NOTIFY_MAX)) {
    try {
      const t = await env.CHAT_DB.prepare('SELECT * FROM chat_threads WHERE id = ?').bind(id).first();
      const to = {};
      if (t && (await getAccount(env, other).catch(() => null))) to[other] = [{ type: 'thread', thread: await S.renderThread(env, other, t, now) }];
      await notifyThread(env, id, { to, close: { account: acct.id, code: 4001, reason: 'deleted' } });
    } catch (e) { /* the purge itself is done */ }
  }
}

/**
 * After the account record is gone: purge once more, for a chat request that was already past its auth
 * check while the first purge ran (it could have written a message or claimed a handle in between).
 */
export async function afterAccountDeleted(env, acct) {
  if (!env.CHAT_DB) return;
  try { await S.purgeChat(env, acct.id); } catch (e) { /* first purge succeeded; nothing more to do */ }
}

/** Hourly cron while chat is on. */
export async function chatCron(env, now) {
  if (!S.chatEnabled(env) || !env.CHAT_DB) return;
  await S.housekeeping(env, now);
}
