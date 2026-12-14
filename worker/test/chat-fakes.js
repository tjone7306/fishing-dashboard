// Test fakes for the chat backend: D1 on Node's built-in SQLite (node:sqlite, in memory, the real
// migration SQL) and a Durable Object namespace that runs the real ChatThread class with fake
// hibernatable WebSockets. Nothing here talks to the network or to Cloudflare.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ChatThread } from '../src/chat/thread-do.js';

const MIGRATIONS = ['0001_chat.sql', '0002_app.sql', '0003_chat_tickets.sql'].map((f) => new URL('../migrations/' + f, import.meta.url));

function toSql(v) {
  if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined bound'); // D1 refuses undefined too
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args.map(toSql)); }
  _p() { return this.db.raw.prepare(this.sql); }
  async first(col) {
    await this.db.tick();
    const r = this._p().get(...this.args);
    if (!r) return null;
    const o = { ...r };
    return col ? o[col] : o;
  }
  async all() { await this.db.tick(); return { results: this._p().all(...this.args).map((r) => ({ ...r })), success: true, meta: {} }; }
  async run() {
    await this.db.tick();
    const r = this._p().run(...this.args);
    return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
  }
  _sync() {
    const p = this._p();
    if (/^\s*(SELECT|WITH)/i.test(this.sql)) return { results: p.all(...this.args).map((r) => ({ ...r })), success: true, meta: {} };
    const r = p.run(...this.args);
    return { results: [], success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } };
  }
}

export class FakeD1 {
  constructor() {
    this.raw = new DatabaseSync(':memory:');
    for (const m of MIGRATIONS) this.raw.exec(readFileSync(m, 'utf8'));
  }
  prepare(sql) { return new Stmt(this, sql); }
  /** With db.jitter = true every query waits a random 0-2 ms, so parallel requests interleave like on real D1. */
  tick() { return this.jitter ? new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3))) : null; }
  async batch(stmts) {
    await this.tick();
    this.raw.exec('BEGIN');
    try {
      const out = stmts.map((s) => s._sync());
      this.raw.exec('COMMIT');
      return out;
    } catch (e) { this.raw.exec('ROLLBACK'); throw e; }
  }
  async exec(sql) { this.raw.exec(sql); return { count: 1 }; }
}

// ---------- WebSockets ----------
export class FakeSocket {
  constructor() { this.sent = []; this.closed = null; this.peer = null; this.att = null; this.tags = []; }
  send(s) { if (this.closed) throw new Error('closed'); this.sent.push(s); if (this.peer) this.peer.inbox.push(s); }
  close(code, reason) { if (!this.closed) this.closed = { code, reason }; }
  serializeAttachment(v) { this.att = JSON.parse(JSON.stringify(v)); }
  deserializeAttachment() { return this.att; }
}
class ClientSocket {
  constructor() { this.inbox = []; }
  frames() { return this.inbox.map((s) => JSON.parse(s)); }
  last() { return JSON.parse(this.inbox[this.inbox.length - 1]); }
}
export class FakePair {
  constructor() {
    const client = new ClientSocket();
    const server = new FakeSocket();
    server.peer = client;
    this[0] = client; this[1] = server;
  }
}

class FakeState {
  constructor() { this.sockets = []; this.autoResponse = null; }
  acceptWebSocket(ws, tags = []) { ws.tags = tags; this.sockets.push(ws); }
  getWebSockets(tag) { return this.sockets.filter((w) => !w.closed && (!tag || w.tags.includes(tag))); }
  setWebSocketAutoResponse(p) { this.autoResponse = p; }
}

/** DO namespace: one ChatThread instance per name, created on first use with the test env. */
export class FakeDONamespace {
  constructor() { this.objects = new Map(); this.env = null; }
  idFromName(name) { return { name, toString: () => 'id:' + name }; }
  get(id) {
    const ns = this;
    return {
      async fetch(url, init = {}) {
        let o = ns.objects.get(id.name);
        if (!o) { o = new ChatThread(new FakeState(), ns.env); ns.objects.set(id.name, o); }
        const r = url instanceof Request ? url : new Request(url, init);
        return o.fetch(r);
      },
    };
  }
  object(name) { return this.objects.get(name); }
}

/** Add chat bindings to a makeEnv() env. Returns {db, ns}. */
export function withChat(env, over = {}) {
  const db = new FakeD1();
  const ns = new FakeDONamespace();
  Object.assign(env, {
    SOCIAL_CHAT: 'on', CHAT_DB: db, CHAT_THREAD: ns,
    __WebSocketPair: FakePair,
    // Node's Response can't carry 101; hand the client socket back on a 200 for the tests.
    __wsResponse: (client) => { const r = new Response(null, { status: 200 }); r.webSocket = client; return r; },
    ...over,
  });
  ns.env = env;
  return { db, ns };
}
