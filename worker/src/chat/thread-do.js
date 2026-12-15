// ChatThread Durable Object: one instance per 1:1 thread (idFromName(thread id)), WebSocket Hibernation API.
// It stores nothing of its own: D1 is the source of truth. It holds the thread's sockets (an idle socket
// costs nothing while hibernated) and fans frames out. Every WebSocket send goes through
// service.sendMessage(), the same function the HTTP route uses, so blocks, bans, limits and moderation
// are re-checked from storage at send time.
//
// Internal requests (from the Worker only; the DO has no public route):
//   GET  https://chat-do/connect     Upgrade: websocket, X-Chat-Account, X-Chat-Thread (already verified)
//   POST https://chat-do/broadcast   {to: {<account id>: [frame, ...]}, close?: {account, code, reason}}
import { getAccount } from '../store.js';
import { socketCheck } from './auth.js';
import { chatEnabled, sendMessage, messageFrames, markRead, loadThread, lastVisibleId, gateCode, blockedEither, STATUS } from './service.js';

export const PING = '{"type":"ping"}';
export const PONG = '{"type":"pong"}';
const nowMs = (env) => (env.__now ? env.__now() : Date.now());

function upgradeResponse(env, client) {
  if (env.__wsResponse) return env.__wsResponse(client); // tests: Node's Response can't carry status 101
  return new Response(null, { status: 101, webSocket: client });
}

export class ChatThread {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    try {
      // Answered by the runtime without waking the object.
      if (typeof WebSocketRequestResponsePair !== 'undefined') ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    } catch (e) { /* older runtime: pings then wake the object and are answered below */ }
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/connect') {
      if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected websocket', { status: 426 });
      const account = req.headers.get('X-Chat-Account'), thread = req.headers.get('X-Chat-Thread');
      if (!account || !thread) return new Response('bad request', { status: 400 });
      let auth = {};
      try { auth = JSON.parse(req.headers.get('X-Chat-Auth') || '{}') || {}; } catch (e) { auth = {}; }
      const Pair = this.env.__WebSocketPair || globalThis.WebSocketPair;
      const pair = new Pair();
      const client = pair[0], server = pair[1];
      this.ctx.acceptWebSocket(server, [account]);
      // d/s/x: the sign-in behind the ticket (device, app session, expiry), re-checked by socketCheck().
      server.serializeAttachment({ account, thread, d: auth.d || null, s: auth.s || null, x: auth.x || null });
      const last = await lastVisibleId(this.env, account, thread).catch(() => 0);
      server.send(JSON.stringify({ type: 'hello', thread_id: thread, last_id: last }));
      return upgradeResponse(this.env, client);
    }
    if (url.pathname === '/broadcast' && req.method === 'POST') {
      const payload = await req.json();
      return Response.json({ sent: await this.fanout(payload) });
    }
    return new Response('not found', { status: 404 });
  }

  /**
   * Send each socket the frames meant for its account; optionally close one account's sockets. Before a
   * socket gets anything, the sign-in behind it is re-checked (socketCheck): a device that was signed out
   * or removed, an expired credential, a deleted account or a lapsed pass gets the socket closed instead.
   */
  async fanout({ to = {}, close = null, origin = null }) {
    let n = 0;
    const env = this.env;
    const now = nowMs(env);
    const accts = new Map();
    const acctOf = (id) => {
      if (!accts.has(id)) accts.set(id, getAccount(env, id).catch(() => undefined));
      return accts.get(id);
    };
    for (const ws of this.ctx.getWebSockets()) {
      const att = safeAttachment(ws);
      if (!att) continue;
      const closeMe = close && (close.account === '*' || close.account === att.account);
      const frames = to[att.account] || [];
      if (frames.length) {
        let bad = null;
        if (!chatEnabled(env)) bad = { code: 4003, reason: 'chat_off' };
        else {
          const acct = await acctOf(att.account);
          if (acct === undefined) continue; // storage hiccup: skip this frame, the client catches up from history
          bad = await socketCheck(env, att, acct, now).catch(() => null);
        }
        if (bad) { try { ws.close(bad.code, bad.reason); } catch (e) {} continue; }
        for (const frame of frames) {
          if (origin && ws === origin.ws && frame.type === 'message') continue; // the sending socket gets the ack instead
          try { ws.send(JSON.stringify(frame)); n++; } catch (e) { /* closed meanwhile */ }
        }
      }
      if (closeMe) { try { ws.close(close.code || 4003, close.reason || 'closed'); } catch (e) {} }
    }
    return n;
  }

  async webSocketMessage(ws, data) {
    const att = safeAttachment(ws);
    if (!att) return ws.close(4001, 'signin');
    if (typeof data !== 'string' || data.length > 16000) return send(ws, { type: 'error', error: 'bad_request' });
    if (data === PING) return send(ws, { type: 'pong' });
    let f;
    try { f = JSON.parse(data); } catch (e) { return send(ws, { type: 'error', error: 'bad_request' }); }
    if (!f || typeof f !== 'object') return send(ws, { type: 'error', error: 'bad_request' }); // e.g. "null"
    const env = this.env;
    if (!chatEnabled(env)) return ws.close(4003, 'chat_off');
    const now = nowMs(env);
    try {
      if (f.type === 'ping') return send(ws, { type: 'pong' });
      const acct = await getAccount(env, att.account);
      const bad = await socketCheck(env, att, acct, now);
      if (bad) return ws.close(bad.code, bad.reason);
      if (f.type === 'send') {
        const res = await sendMessage(env, acct, att.thread, f.body, f.client_id, now, env.__fetch);
        if (res.error) {
          send(ws, errFrame(res, f.client_id));
          if (res.error === 'banned' || res.error === 'pass_required' || res.error === 'paid_only') ws.close(4003, res.error);
          return;
        }
        const frames = messageFrames(res);
        const mine = frames.to[acct.id] && frames.to[acct.id][0];
        send(ws, { type: 'ack', client_id: f.client_id || null, message: mine ? mine.message : null });
        if (!res.duplicate) await this.fanout({ ...frames, origin: { ws } });
        return;
      }
      if (f.type === 'read') {
        const g = await gateCode(env, acct, now);
        if (g) return send(ws, errFrame({ error: g }));
        const thread = await loadThread(env, att.thread, acct.id);
        if (!thread) return ws.close(4004, 'not_found');
        const r = await markRead(env, acct.id, thread, Number(f.up_to));
        if (r.error) return send(ws, errFrame(r));
        const other = thread.a_id === acct.id ? thread.b_id : thread.a_id;
        if (await blockedEither(env, acct.id, other)) return; // no read receipts across a block
        await this.fanout({ to: { [other]: [{ type: 'read', up_to: r.up_to }] } });
        return;
      }
      send(ws, { type: 'error', error: 'bad_request' });
    } catch (e) {
      send(ws, { type: 'error', error: 'server' });
    }
  }

  async webSocketClose(ws, code, reason) {
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason); } catch (e) {}
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch (e) {}
  }
}

function safeAttachment(ws) {
  try { return ws.deserializeAttachment(); } catch (e) { return null; }
}
function send(ws, frame) {
  try { ws.send(JSON.stringify(frame)); } catch (e) {}
}
function errFrame(res, clientId) {
  const f = { type: 'error', error: res.error, status: STATUS[res.error] || 400 };
  if (clientId) f.client_id = clientId;
  if (res.retry_after) f.retry_after = res.retry_after;
  if (res.message) f.message = res.message;
  return f;
}

/** Worker side: push frames to a thread's sockets. Best effort (a socket-less thread is fine). */
export async function notifyThread(env, threadId, payload) {
  try {
    const stub = env.CHAT_THREAD.get(env.CHAT_THREAD.idFromName(threadId));
    await stub.fetch('https://chat-do/broadcast', { method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' } });
  } catch (e) { /* history is in D1; clients catch up with ?after= */ }
}
