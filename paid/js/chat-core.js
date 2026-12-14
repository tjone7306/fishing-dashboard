// 1:1 member chat, web client logic without the DOM (docs/chat-api.md). The page UI is paid/js/chat.js.
// OFF unless PAID_CONFIG.SOCIAL_CHAT is true. CHAT RELEASE GATE (Tim, Dec 13 2026): that flag stays
// false until BOTH this web client and the iOS client work against the same Worker; they launch together.
//
// Everything here is plain functions plus one small class (LiveThread) with injectable fetch,
// WebSocket, timers and random, so paid/test/chat.test.mjs can drive it without a browser.
import { PAID_CONFIG } from './paid-config.js';
import { authedFetch, noteAuthFailure, getToken, passState } from './pass.js';

export const chatOn = (cfg = PAID_CONFIG) => !!(cfg && cfg.SOCIAL_CHAT && cfg.WORKER_BASE);
/** Chat needs a live trial or pass token (the Worker decides who may actually chat). */
export const chatSignedIn = (token = getToken(), now = Date.now()) => {
  const s = passState(token, now).state;
  return s === 'paid' || s === 'trial';
};

export const MAX_LENGTH = 1000;
export const UNREAD_POLL_MS = 60_000;
export const PING_MS = 30_000;
export const REASONS = Object.freeze([
  ['spam', 'Spam'], ['harassment', 'Harassment or bullying'], ['hate', 'Hate'], ['sexual', 'Sexual content'],
  ['scam', 'Scam or fraud'], ['underage', 'May be under 13'], ['other', 'Something else'],
]);
export const SAFETY_NOTE = 'Never share your address, money or passwords. Report anything that feels wrong.';

// ---------- HTTP ----------
/** One Worker call: {ok, status, body}. A 401 signs this device out the usual way (pass.js). */
export async function api(path, { method = 'GET', body, fetchFn = authedFetch } = {}) {
  const opts = { method };
  if (body !== undefined) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetchFn(path, opts); } catch (e) { return { ok: false, status: 0, body: { error: 'offline' } }; }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) noteAuthFailure(401, j);
  return { ok: r.ok, status: r.status, body: j || {} };
}
const enc = encodeURIComponent;
export const chatApi = (fetchFn) => ({
  me: () => api('/chat/me', { fetchFn }),
  settings: (s) => api('/chat/settings', { method: 'POST', body: s, fetchFn }),
  claimHandle: () => api('/chat/handle', { method: 'POST', body: {}, fetchFn }),
  lookup: (h) => api('/chat/handles/lookup?handle=' + enc(h), { fetchFn }),
  threads: (before) => api('/chat/threads' + (before ? '?before=' + enc(before) : ''), { fetchFn }),
  open: (handle) => api('/chat/threads', { method: 'POST', body: { handle }, fetchFn }),
  thread: (id) => api(`/chat/threads/${enc(id)}`, { fetchFn }),
  messages: (id, q = {}) => api(`/chat/threads/${enc(id)}/messages` + qs(q), { fetchFn }),
  send: (id, body, clientId) => api(`/chat/threads/${enc(id)}/messages`, { method: 'POST', body: { body, client_id: clientId }, fetchFn }),
  read: (id, upTo) => api(`/chat/threads/${enc(id)}/read`, { method: 'POST', body: { up_to: upTo }, fetchFn }),
  ticket: (id) => api(`/chat/threads/${enc(id)}/ws-ticket`, { method: 'POST', body: {}, fetchFn }),
  unread: () => api('/chat/unread', { fetchFn }),
  blocks: () => api('/chat/blocks', { fetchFn }),
  block: (b) => api('/chat/blocks', { method: 'POST', body: b, fetchFn }),
  unblock: (handle) => api('/chat/blocks/remove', { method: 'POST', body: { handle }, fetchFn }),
  report: (b) => api('/chat/reports', { method: 'POST', body: b, fetchFn }),
});
function qs(q) {
  const p = Object.entries(q).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${enc(k)}=${enc(v)}`);
  return p.length ? '?' + p.join('&') : '';
}

// ---------- words ----------
const TEXT = {
  offline: "You're offline. We'll keep trying.",
  signin: 'Sign in again to use messages.',
  device_removed: 'You were signed out because your pass was used on another device.',
  pass_required: 'Messages are for web pass members.',
  paid_only: 'Messages are for web pass members. Your free trial includes everything else.',
  banned: 'Messages are turned off for this account. Questions? Email us.',
  age_required: 'Please confirm you are 13 or older first.',
  handle_required: 'Pick a screen name first, on your web pass page.',
  screen_name_required: 'Pick a screen name first, on your web pass page.',
  handle_unavailable: "We couldn't make a handle for that name. Try a slightly different screen name.",
  cannot_message: "This member isn't taking messages right now.",
  you_blocked: 'You blocked this member. Unblock them to send a message.',
  no_such_member: 'No member with that handle. Check the name and the 4 digits.',
  bad_handle: 'Handles look like Name#1234.',
  bad_body: 'Type a message first (up to 1000 characters).',
  message_rejected: "This message can't be sent because it looks like it breaks the community rules.",
  rate_limited: 'Slow down a little. Try again in a moment.',
  chat_paused: 'Messages are paused for a moment. Try again later.',
  chat_unavailable: 'Messages are not available right now.',
  chat_off: 'Messages are not available right now.',
  not_found: 'That conversation is no longer available.',
};
/** Plain words for a failed call. Server `message` wins when present. */
export function errorText(res) {
  const b = (res && res.body) || {};
  if (typeof b.message === 'string' && b.message) return b.message;
  return TEXT[b.error] || (res && res.status === 0 ? TEXT.offline : 'Something went wrong. Try again.');
}
export const sendBlockText = (code) => TEXT[code] || TEXT.cannot_message;

/** "Tim#4821" -> {name:'Tim', disc:'4821'} for display; null if it doesn't look like a handle. */
export function splitHandle(h) {
  if (typeof h !== 'string') return null;
  const i = h.lastIndexOf('#');
  if (i <= 0 || !/^\d{4}$/.test(h.slice(i + 1).trim())) return null;
  return { name: h.slice(0, i).trim(), disc: h.slice(i + 1).trim() };
}
export const looksLikeHandle = (h) => !!splitHandle(String(h || '').trim());

/** Short time for a message or a thread row: "9:41 AM", "Yesterday", "Mon", "Dec 3". */
export function shortTime(ms, now = Date.now(), tz) {
  const d = new Date(ms);
  const opt = tz ? { timeZone: tz } : {};
  const day = (x) => new Date(x).toLocaleDateString('en-US', { ...opt, year: 'numeric', month: 'numeric', day: 'numeric' });
  if (day(ms) === day(now)) return d.toLocaleTimeString('en-US', { ...opt, hour: 'numeric', minute: '2-digit' });
  if (day(ms) === day(now - 864e5)) return 'Yesterday';
  if (now - ms < 6 * 864e5) return d.toLocaleDateString('en-US', { ...opt, weekday: 'short' });
  return d.toLocaleDateString('en-US', { ...opt, month: 'short', day: 'numeric' });
}
/** Day separator in a conversation: "Today", "Yesterday", "Sat, Dec 12" (", 2025" when not this year). */
export function dayLabel(ms, now = Date.now(), tz) {
  const opt = tz ? { timeZone: tz } : {};
  const day = (x) => new Date(x).toLocaleDateString('en-US', { ...opt, year: 'numeric', month: 'numeric', day: 'numeric' });
  if (day(ms) === day(now)) return 'Today';
  if (day(ms) === day(now - 864e5)) return 'Yesterday';
  const year = (x) => new Date(x).toLocaleDateString('en-US', { ...opt, year: 'numeric' });
  return new Date(ms).toLocaleDateString('en-US', { ...opt, weekday: 'short', month: 'short', day: 'numeric', ...(year(ms) !== year(now) ? { year: 'numeric' } : {}) });
}
/** Calendar-day key for grouping (same rules as dayLabel). */
export const dayKey = (ms, tz) => new Date(ms).toLocaleDateString('en-US', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: 'numeric', day: 'numeric' });
export const unreadLabel = (n) => (n > 0 ? (n > 99 ? '99+' : String(n)) : '');

export function newClientId(c = globalThis.crypto) {
  const u8 = new Uint8Array(12);
  c.getRandomValues(u8);
  return 'c_' + [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Characters as the server counts them (code points). */
export const charCount = (s) => [...String(s || '')].length;

// ---------- message list ----------
/**
 * Merge `incoming` messages into `list` (both oldest -> newest). Server messages are unique by id and
 * replace a local pending copy with the same client_id. Pending (local, unsent) messages stay at the end.
 */
export function mergeMessages(list, incoming) {
  const byId = new Map();
  const pending = [];
  for (const m of list) (m.id ? byId.set(m.id, m) : pending.push(m));
  for (const m of incoming) if (m && m.id) byId.set(m.id, m);
  const ids = new Set([...byId.values()].map((m) => m.client_id).filter(Boolean));
  const out = [...byId.values()].sort((a, b) => a.id - b.id);
  return out.concat(pending.filter((p) => !ids.has(p.client_id)));
}
export const newestId = (list) => list.reduce((mx, m) => (m.id > mx ? m.id : mx), 0);
/** Newest id written by the other person (what to mark read). */
export const newestTheirs = (list) => list.reduce((mx, m) => (!m.mine && m.id > mx && m.state === 'sent' ? m.id : mx), 0);

// ---------- reconnect ----------
/** 1 s, 2 s, 4 s ... 30 s, plus up to 30% jitter (docs/chat-api.md section 6). */
export function backoffMs(attempt, rand = Math.random) {
  const base = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
  return Math.round(base + base * 0.3 * rand());
}
/** Close codes after which reconnecting would not help. */
export const FINAL_CLOSE = Object.freeze({ 4001: 'signin', 4003: 'pass_required', 4004: 'not_found' });

/**
 * Live connection for one thread. Opens a WebSocket with a fresh ticket, reconnects with backoff,
 * catches up over HTTP after every (re)connect, pings while visible, falls back to HTTP sends.
 * Callbacks: onMessages(list), onThread(thread), onRead(upTo), onState('live'|'connecting'|'offline'|'closed', code?).
 */
export class LiveThread {
  constructor(threadId, opts) {
    this.id = threadId;
    this.api = opts.api;
    this.WS = opts.WebSocket || globalThis.WebSocket;
    this.timers = opts.timers || globalThis;
    this.rand = opts.rand || Math.random;
    this.cb = opts;
    this.messages = [];
    this.attempt = 0;
    this.ws = null;
    this.stopped = false;
    this.pendingSends = new Map(); // client_id -> body (waiting for ack)
  }

  emit() { if (this.cb.onMessages) this.cb.onMessages(this.messages); }
  state(s, code) { this.st = s; if (this.cb.onState) this.cb.onState(s, code); }
  add(msgs) { this.messages = mergeMessages(this.messages, msgs); this.emit(); }

  /** First page, then connect. */
  async start() {
    const r = await this.api.messages(this.id);
    if (r.ok) { this.hasOlder = !!r.body.has_more; this.add(r.body.messages || []); }
    else if (r.status === 404 || r.status === 403 || r.status === 401) { this.state('closed', r.body.error); return r; }
    this.connect();
    return r;
  }

  async loadOlder() {
    const first = this.messages.find((m) => m.id);
    if (!first || !this.hasOlder) return 0;
    const r = await this.api.messages(this.id, { before: first.id });
    if (!r.ok) return 0;
    this.hasOlder = !!r.body.has_more;
    this.add(r.body.messages || []);
    return (r.body.messages || []).length;
  }

  async catchUp() {
    for (let i = 0; i < 10; i++) {
      const r = await this.api.messages(this.id, { after: newestId(this.messages) });
      if (!r.ok) return;
      this.add(r.body.messages || []);
      if (!r.body.has_more) return;
    }
  }

  async connect() {
    if (this.stopped || !this.WS) return;
    this.state('connecting');
    const t = await this.api.ticket(this.id);
    if (this.stopped) return;
    if (!t.ok) {
      if (t.status === 401 || t.status === 403 || t.status === 404) return this.state('closed', t.body.error);
      return this.retry();
    }
    let ws;
    try { ws = new this.WS(t.body.url); } catch (e) { return this.retry(); }
    this.ws = ws;
    ws.onopen = () => { this.attempt = 0; this.state('live'); this.startPing(); };
    ws.onmessage = (ev) => this.onFrame(ev.data);
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      if (this.stopped) return;
      // The server's close reason is an error code when it has one (device_removed, banned, chat_off…):
      // show those words; else the generic one for the code. 4002 (reauth) is not final: reconnect.
      if (FINAL_CLOSE[ev.code]) return this.state('closed', TEXT[ev.reason] ? ev.reason : FINAL_CLOSE[ev.code]);
      this.retry();
    };
    ws.onerror = () => {};
  }

  retry() {
    if (this.stopped) return;
    this.state('offline');
    const wait = backoffMs(this.attempt++, this.rand);
    this.retryTimer = this.timers.setTimeout(() => this.connect(), wait);
  }

  onFrame(data) {
    let f;
    try { f = JSON.parse(data); } catch (e) { return; }
    if (f.type === 'hello') { if (f.last_id > newestId(this.messages)) this.catchUp(); return; }
    if (f.type === 'message' && f.message) return this.add([f.message]);
    if (f.type === 'ack' && f.message) { this.pendingSends.delete(f.client_id); return this.add([f.message]); }
    if (f.type === 'error' && f.client_id) return this.failPending(f.client_id, { status: f.status, body: f });
    if (f.type === 'read' && this.cb.onRead) return this.cb.onRead(f.up_to);
    if (f.type === 'thread' && f.thread && this.cb.onThread) return this.cb.onThread(f.thread);
  }

  failPending(clientId, res) {
    this.pendingSends.delete(clientId);
    this.messages = this.messages.map((m) => (m.client_id === clientId && !m.id ? { ...m, failed: errorText(res), state: 'failed' } : m));
    this.emit();
  }

  /** Send text: over the socket when live, else over HTTP. Shows a pending bubble at once. */
  async send(body, clientId = newClientId()) {
    this.messages = this.messages.filter((m) => !(m.client_id === clientId && !m.id))
      .concat([{ id: 0, client_id: clientId, body, mine: true, state: 'pending', created_at: Date.now() }]);
    this.emit();
    if (this.ws && this.st === 'live') {
      try {
        this.ws.send(JSON.stringify({ type: 'send', body, client_id: clientId }));
        this.pendingSends.set(clientId, body);
        // No ack in 8 s (socket died quietly): retry over HTTP with the same client_id (idempotent).
        this.timers.setTimeout(() => { if (this.pendingSends.has(clientId)) this.sendHttp(body, clientId); }, 8000);
        return { ok: true, via: 'ws' };
      } catch (e) { /* fall through to HTTP */ }
    }
    return this.sendHttp(body, clientId);
  }

  async sendHttp(body, clientId) {
    this.pendingSends.delete(clientId);
    const r = await this.api.send(this.id, body, clientId);
    if (r.ok && r.body.message) { this.add([r.body.message]); return { ok: true, via: 'http' }; }
    this.failPending(clientId, r);
    return { ok: false, res: r };
  }

  /** Mark everything the other person wrote as read (socket when live, else HTTP). */
  async markRead() {
    const up = newestTheirs(this.messages);
    if (!up || up <= (this.readUpTo || 0)) return false;
    this.readUpTo = up;
    if (this.ws && this.st === 'live') {
      try { this.ws.send(JSON.stringify({ type: 'read', up_to: up })); return true; } catch (e) {}
    }
    await this.api.read(this.id, up);
    return true;
  }

  startPing() {
    this.stopPing();
    this.pingTimer = this.timers.setInterval(() => {
      const hidden = globalThis.document && globalThis.document.visibilityState === 'hidden';
      if (!hidden && this.ws && this.st === 'live') { try { this.ws.send('{"type":"ping"}'); } catch (e) {} }
    }, PING_MS);
  }
  stopPing() { if (this.pingTimer) this.timers.clearInterval(this.pingTimer); this.pingTimer = null; }

  stop() {
    this.stopped = true;
    this.stopPing();
    if (this.retryTimer) this.timers.clearTimeout(this.retryTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(1000, 'bye'); } catch (e) {} }
  }
}
