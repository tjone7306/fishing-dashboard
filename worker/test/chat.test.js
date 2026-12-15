// 1:1 member chat (worker/src/chat/*, docs/chat-api.md). D1 runs on node:sqlite with the real
// migration; the ChatThread Durable Object runs for real with fake hibernatable sockets (chat-fakes.js).
import { describe, it, expect } from 'vitest';
import worker, { ChatThread } from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { parseHandle, handleName, claimHandle } from '../src/chat/handles.js';
import { cleanBody, cleanClientId } from '../src/chat/text.js';
import { decide, moderate } from '../src/chat/moderation.js';
import { signTicket, verifyTicket, registerAppSessionVerifier, socketCheck } from '../src/chat/auth.js';
import { notifyThread } from '../src/chat/thread-do.js';
import { afterAccountDeleted } from '../src/chat/routes.js';
import { claimHandle as claim2 } from '../src/chat/handles.js';
import { LIMITS } from '../src/chat/limits.js';

const call = (env, r) => worker.fetch(r, env);
let devN = 0;

async function member(t, email, { paid = true, name = null, ready = true } = {}) {
  const dev = 'devCHAT' + String(++devN).padStart(17, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const sent = JSON.parse(t.calls.filter((c) => c.url.includes('resend')).at(-1).init.body);
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(sent.text)[1];
  const c = await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email.toLowerCase());
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * 864e5;
  if (name) a.screen_name = name;
  await putAccount(t.env, a, t.now);
  const j = await c.json();
  const tok = paid ? (await (await call(t.env, req('POST', '/pass/refresh', { token: j.token, headers: { [DEVICE_HEADER]: dev } }))).json()).token : j.token;
  const m = { id, token: tok, dev };
  if (ready && name) {
    await post(t, m, '/chat/settings', { age_confirmed: true });
    m.handle = (await (await post(t, m, '/chat/handle')).json()).handle;
  }
  return m;
}
const post = (t, m, path, b) => call(t.env, req('POST', path, { body: b === undefined ? {} : b, token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));
const get = (t, m, path) => call(t.env, req('GET', path, { token: m.token, headers: { [DEVICE_HEADER]: m.dev } }));
const J = async (r) => ({ status: r.status, ...(await r.json()) });

function chatEnv(over = {}) {
  const t = makeEnv();
  const extra = withChat(t.env, over);
  return Object.assign(t, extra);
}
async function pair(t) {
  const tim = await member(t, 'tim@example.com', { name: 'Tim' });
  const ann = await member(t, 'ann@example.com', { name: 'Ann' });
  const open = await J(await post(t, tim, '/chat/threads', { handle: ann.handle }));
  return { tim, ann, thread: open.thread };
}
async function connect(t, m, threadId) {
  const tk = await J(await post(t, m, `/chat/threads/${threadId}/ws-ticket`));
  expect(tk.status).toBe(200);
  const u = new URL(tk.url);
  const r = await call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev${u.pathname}${u.search}`, { headers: { Upgrade: 'websocket' } }));
  expect(r.status).toBe(200);
  return r.webSocket;
}
const serverSockets = (t, threadId) => t.ns.object(threadId).ctx.sockets;
const wsSend = (t, threadId, m, frame) => {
  const o = t.ns.object(threadId);
  const ws = o.ctx.sockets.find((s) => s.att.account === m.id && !s.closed);
  return o.webSocketMessage(ws, typeof frame === 'string' ? frame : JSON.stringify(frame));
};

describe('chat flag off (default)', () => {
  it('every /chat/* route is a plain 404 and nothing is touched', async () => {
    const t = makeEnv();
    const touched = [];
    t.env.CHAT_DB = new Proxy({}, { get(_, k) { touched.push(k); return () => { throw new Error('touched'); }; } });
    const m = await member(t, 'off@example.com', { name: 'Off', ready: false });
    for (const [meth, path] of [['GET', '/chat/me'], ['POST', '/chat/threads'], ['GET', '/chat/threads'], ['GET', '/chat/unread'],
      ['POST', '/chat/handle'], ['GET', '/chat/ws?ticket=x'], ['POST', '/chat/admin/ban'], ['GET', '/chat/handles/lookup?handle=a%231234']]) {
      const r = await call(t.env, req(meth, path, { token: m.token, headers: { [DEVICE_HEADER]: m.dev }, body: meth === 'POST' ? {} : undefined }));
      expect(r.status, path).toBe(404);
      expect(await r.json()).toEqual({ error: 'not_found' });
    }
    expect(touched).toEqual([]);
  });
  it('the shipped wrangler.toml keeps chat off and the DO class is exported', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_CHAT = "off"/m);
    expect(toml).toMatch(/^SOCIAL_CHAT_MODERATION = "off"/m);
    expect(toml).toMatch(/class_name = "ChatThread"/);
    expect(toml).toMatch(/new_sqlite_classes = \["ChatThread"\]/);
    expect(toml).toMatch(/binding = "CHAT_DB"[\s\S]*database_id = "[0-9a-f]{8}-[0-9a-f]{4}-/i);
    expect(toml).toMatch(/CHAT RELEASE GATE/);
    expect(typeof ChatThread).toBe('function');
  });
  it('profile save and account delete still work with chat off and no bindings', async () => {
    const t = makeEnv();
    const m = await member(t, 'p@example.com', { ready: false });
    expect((await post(t, m, '/account/profile', { screen_name: 'Walleye Wally' })).status).toBe(200);
    expect((await post(t, m, '/account/delete', { confirm: true })).status).toBeLessThan(500);
  });
  it('flag on but bindings missing: 503 chat_unavailable', async () => {
    const t = makeEnv({ SOCIAL_CHAT: 'on' });
    const r = await J(await call(t.env, req('GET', '/chat/me')));
    expect(r).toMatchObject({ status: 503, error: 'chat_unavailable' });
  });
});

describe('chat units', () => {
  it('handles parse case-insensitively and strip #', () => {
    expect(parseHandle('Tim#4821')).toEqual({ name_key: 'tim', disc: '4821' });
    expect(parseHandle(' tim # 4821 ')).toEqual({ name_key: 'tim', disc: '4821' });
    expect(parseHandle('Big  Bass#0001')).toEqual({ name_key: 'big bass', disc: '0001' });
    for (const bad of ['Tim', '#4821', 'Tim#482', 'Tim#48210', 'Tim#abcd', null, 'x'.repeat(90) + '#1234']) expect(parseHandle(bad)).toBeNull();
    expect(handleName('No#Hash')).toBe('NoHash');
  });
  it('claimHandle keeps the number on rename when free and never collides', async () => {
    const t = chatEnv();
    let i = 0;
    const seq = [0.5, 0.5, 0.5, 0.9]; // second claimant first draws the same number, then another
    const rand = () => seq[i++ % seq.length];
    const a = await claimHandle(t.db, 'a'.repeat(32), 'Tim', 1, rand);
    const b = await claimHandle(t.db, 'b'.repeat(32), 'tim', 1, rand);
    expect(a.row.disc).not.toBe(b.row.disc);
    const renamed = await claimHandle(t.db, 'a'.repeat(32), 'Timmy', 2, rand);
    expect(renamed.row).toMatchObject({ name: 'Timmy', disc: a.row.disc });
    expect((await claimHandle(t.db, 'c'.repeat(32), 'x', 1)).error).toBe('screen_name_required');
  });
  it('message text: trimmed, control chars removed, 1000-char cap, text only', () => {
    expect(cleanBody('  hi‮ there​  ')).toEqual({ body: 'hi there' });
    expect(cleanBody('a\r\n\n\n\n\n\nb').body).toBe('a\n\n\nb');
    expect(cleanBody('👨‍👩‍👧').body).toBe('👨‍👩‍👧'); // ZWJ kept
    expect(cleanBody('   ').error).toBe('bad_body');
    expect(cleanBody(42).error).toBe('bad_body');
    expect(cleanBody('x'.repeat(1000)).body.length).toBe(1000);
    expect(cleanBody('x'.repeat(1001)).error).toBe('bad_body');
    expect(cleanBody('🐟'.repeat(1000)).body).toBeTruthy(); // counted in characters, not UTF-16 units
    expect(cleanClientId('c_12345678')).toBe('c_12345678');
    expect(cleanClientId('bad id!')).toBe(false);
    expect(cleanClientId(undefined)).toBeNull();
  });
  it('moderation policy: reject clear, hold unclear, ok clean', () => {
    expect(decide({ flagged: false, categories: {}, category_scores: { harassment: 0.01 } }).verdict).toBe('ok');
    expect(decide({ flagged: true, categories: { harassment: true }, category_scores: { harassment: 0.6 } }).verdict).toBe('hold');
    expect(decide({ flagged: false, categories: {}, category_scores: { violence: 0.55 } }).verdict).toBe('hold');
    expect(decide({ flagged: true, categories: { hate: true }, category_scores: { hate: 0.97 } }).verdict).toBe('reject');
    expect(decide({ flagged: true, categories: { 'sexual/minors': true }, category_scores: { 'sexual/minors': 0.2 } }).verdict).toBe('reject');
    expect(decide(null).verdict).toBe('hold');
  });
  it('moderate(): off = ok without a call; on without key or on failure = hold', async () => {
    let calls = 0;
    const f = async () => { calls++; return new Response('nope', { status: 500 }); };
    expect((await moderate({ SOCIAL_CHAT_MODERATION: 'off' }, 'hi', f)).verdict).toBe('ok');
    expect(calls).toBe(0);
    expect((await moderate({ SOCIAL_CHAT_MODERATION: 'on' }, 'hi', f)).note).toBe('no_key');
    expect((await moderate({ SOCIAL_CHAT_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-fake' }, 'hi', f)).verdict).toBe('hold');
    const thrower = async () => { throw new Error('timeout'); };
    expect((await moderate({ SOCIAL_CHAT_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-fake' }, 'hi', thrower)).verdict).toBe('hold');
    expect(calls).toBe(1);
  });
  it('ws tickets are signed, thread-bound and expire after 60 s', async () => {
    const env = { HMAC_SECRET: 'test-hmac-secret-not-real' };
    const tk = await signTicket(env, 'acct1', 'th_aaaaaaaaaaaaaaaaaaaa', 1000_000);
    expect(await verifyTicket(env, tk, 1000_000)).toMatchObject({ a: 'acct1', t: 'th_aaaaaaaaaaaaaaaaaaaa' });
    expect(await verifyTicket(env, tk, 1000_000 + 61_000)).toBeNull();
    expect(await verifyTicket({ HMAC_SECRET: 'other-secret-not-real-x' }, tk, 1000_000)).toBeNull();
    const [p, b, s] = tk.split('.');
    expect(await verifyTicket(env, `${p}.${b}x.${s}`, 1000_000)).toBeNull();
  });
});

describe('chat setup gate', () => {
  it('walks a member through age + handle; /chat/me reports the blocker', async () => {
    const t = chatEnv();
    const m = await member(t, 'new@example.com', { ready: false });
    let me = await J(await get(t, m, '/chat/me'));
    expect(me).toMatchObject({ status: 200, handle: null, can_chat: false, blocked_reason: 'age_required', limits: { max_length: 1000 } });
    expect((await J(await get(t, m, '/chat/threads'))).error).toBe('age_required');
    expect((await J(await post(t, m, '/chat/settings', { age_confirmed: false }))).error).toBe('bad_setting');
    await post(t, m, '/chat/settings', { age_confirmed: true });
    expect((await J(await get(t, m, '/chat/threads'))).error).toBe('handle_required');
    expect(await J(await post(t, m, '/chat/handle'))).toMatchObject({ status: 409, error: 'screen_name_required' });
    await post(t, m, '/account/profile', { screen_name: 'Crappie Queen' });
    const h = await J(await post(t, m, '/chat/handle'));
    expect(h.handle).toMatch(/^Crappie Queen#\d{4}$/);
    me = await J(await get(t, m, '/chat/me'));
    expect(me).toMatchObject({ can_chat: true, blocked_reason: null, handle: h.handle, settings: { who_can_message: 'anyone', age_confirmed: true } });
    // renaming on the pass page refreshes the handle and keeps the number
    await post(t, m, '/account/profile', { screen_name: 'Crappie King' });
    expect((await J(await get(t, m, '/chat/me'))).handle).toBe('Crappie King#' + h.discriminator);
  });
  it('auth and membership: signin, device, trial, lapsed', async () => {
    const t = chatEnv();
    expect((await J(await call(t.env, req('GET', '/chat/me')))).error).toBe('signin');
    const m = await member(t, 'd@example.com', { name: 'Dee' });
    expect((await J(await call(t.env, req('GET', '/chat/me', { token: m.token, headers: { [DEVICE_HEADER]: 'devOTHERxxxxxxxxxxxxxxxx' } })))).error).toBe('device_removed');
    const trial = await member(t, 'trial@example.com', { paid: false, name: 'Trina' });
    expect(await J(await get(t, trial, '/chat/me'))).toMatchObject({ status: 403, error: 'paid_only' });
    t.env.SOCIAL_CHAT_TRIAL = 'true';
    expect((await get(t, trial, '/chat/me')).status).toBe(200);
  });
  it('an A2 app-session verifier plugs in without changing the routes', async () => {
    const t = chatEnv();
    const m = await member(t, 'app@example.com', { name: 'Appy' });
    registerAppSessionVerifier(async (env, tok) => (tok === 'app-session-test-token' ? m.id : null));
    const r = await call(t.env, req('GET', '/chat/me', { token: 'app-session-test-token', headers: { [DEVICE_HEADER]: m.dev } }));
    expect((await J(r)).handle).toBe(m.handle);
  });
});

describe('threads, messages, read marks', () => {
  it('start by handle, send over HTTP, page history, unread + read', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    expect(thread).toMatchObject({ other: { handle: ann.handle, display_name: 'Ann', gone: false }, listing_id: null, can_send: true, unread: 0, last_message: null });
    // the same pair opens the same thread, from either side, case-insensitive
    const again = await J(await post(t, ann, '/chat/threads', { handle: tim.handle.toLowerCase() }));
    expect(again).toMatchObject({ created: false, thread: { id: thread.id } });
    // an empty thread only shows up for its creator
    expect((await J(await get(t, ann, '/chat/threads'))).threads).toHaveLength(0);
    for (let i = 1; i <= 7; i++) {
      t.advance(1000);
      const s = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: `msg ${i}`, client_id: `c_msg_${i}_xx` }));
      expect(s.message).toMatchObject({ mine: true, sender: tim.handle, body: `msg ${i}`, state: 'sent', client_id: `c_msg_${i}_xx` });
    }
    // idempotent retry
    const dup = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'msg 7', client_id: 'c_msg_7_xx' }));
    expect(dup.status).toBe(200);
    let page = await J(await get(t, ann, `/chat/threads/${thread.id}/messages?limit=3`));
    expect(page.messages.map((x) => x.body)).toEqual(['msg 5', 'msg 6', 'msg 7']);
    expect(page.has_more).toBe(true);
    expect(page.messages[0]).not.toHaveProperty('client_id');
    expect(page.messages[0].mine).toBe(false);
    const older = await J(await get(t, ann, `/chat/threads/${thread.id}/messages?limit=3&before=${page.messages[0].id}`));
    expect(older.messages.map((x) => x.body)).toEqual(['msg 2', 'msg 3', 'msg 4']);
    const after = await J(await get(t, ann, `/chat/threads/${thread.id}/messages?after=${older.messages[0].id}`));
    expect(after.messages.map((x) => x.body)).toEqual(['msg 3', 'msg 4', 'msg 5', 'msg 6', 'msg 7']);
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}/messages?before=x`))).error).toBe('bad_cursor');
    expect(await J(await get(t, ann, '/chat/unread'))).toMatchObject({ unread: 7, threads: 1 });
    const list = await J(await get(t, ann, '/chat/threads'));
    expect(list.threads[0]).toMatchObject({ id: thread.id, unread: 7, last_message: { body: 'msg 7', mine: false } });
    const rd = await J(await post(t, ann, `/chat/threads/${thread.id}/read`, { up_to: page.messages[1].id }));
    expect(rd).toMatchObject({ ok: true, unread: 1 });
    expect((await J(await get(t, tim, '/chat/unread'))).unread).toBe(0);
  });
  it('thread ids are private: a third member gets 404 everywhere', async () => {
    const t = chatEnv();
    const { thread } = await pair(t);
    const eve = await member(t, 'eve@example.com', { name: 'Eve' });
    for (const [meth, path] of [['GET', `/chat/threads/${thread.id}`], ['GET', `/chat/threads/${thread.id}/messages`],
      ['POST', `/chat/threads/${thread.id}/messages`], ['POST', `/chat/threads/${thread.id}/ws-ticket`], ['POST', `/chat/threads/${thread.id}/read`]]) {
      const r = await J(meth === 'GET' ? await get(t, eve, path) : await post(t, eve, path, { body: 'hi', up_to: 1 }));
      expect(r, path).toMatchObject({ status: 404, error: 'not_found' });
    }
    expect((await J(await post(t, eve, '/chat/reports', { thread_id: thread.id, reason: 'spam' }))).status).toBe(404);
  });
  it('lookup finds members, hides yourself and unknowns; listing threads are not available yet', async () => {
    const t = chatEnv();
    const { tim, ann } = await pair(t);
    expect(await J(await get(t, tim, `/chat/handles/lookup?handle=${encodeURIComponent(ann.handle)}`))).toMatchObject({ member: { handle: ann.handle, display_name: 'Ann' } });
    expect((await J(await get(t, tim, `/chat/handles/lookup?handle=${encodeURIComponent(tim.handle)}`))).error).toBe('no_such_member');
    expect((await J(await get(t, tim, '/chat/handles/lookup?handle=Nobody%230000'))).error).toBe('no_such_member');
    expect((await J(await get(t, tim, '/chat/handles/lookup?handle=junk'))).error).toBe('bad_handle');
    expect((await J(await post(t, tim, '/chat/threads', { handle: ann.handle, listing_id: 'L1' }))).status).toBe(400);
  });
  it('bad bodies: empty, too long, not text', async () => {
    const t = chatEnv();
    const { tim, thread } = await pair(t);
    for (const b of ['', '   ', 'x'.repeat(1001), 5, null]) {
      expect((await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: b }))).error).toBe('bad_body');
    }
  });
});

describe('safety', () => {
  it('block stops both directions quietly; unblock restores; lookups hide the blocker', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'hi' });
    expect((await J(await post(t, ann, '/chat/blocks', { thread_id: thread.id }))).ok).toBe(true);
    expect((await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'hello?' }))).error).toBe('cannot_message');
    expect((await J(await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'x' }))).error).toBe('you_blocked');
    expect((await J(await get(t, tim, `/chat/handles/lookup?handle=${encodeURIComponent(ann.handle)}`))).error).toBe('no_such_member');
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}`))).thread).toMatchObject({ blocked_by_me: true, can_send: false, send_block: 'you_blocked' });
    expect((await J(await get(t, tim, `/chat/threads/${thread.id}`))).thread).toMatchObject({ blocked_by_me: false, can_send: false, send_block: 'cannot_message' });
    expect((await J(await get(t, ann, '/chat/unread'))).unread).toBe(0); // blocked senders don't count
    expect((await J(await get(t, ann, '/chat/blocks'))).blocked).toEqual([expect.objectContaining({ handle: tim.handle })]);
    await post(t, ann, '/chat/blocks/remove', { handle: tim.handle });
    expect((await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'back' }))).message.state).toBe('sent');
  });
  it('who can message me: nobody, replied', async () => {
    const t = chatEnv();
    const tim = await member(t, 'tim@example.com', { name: 'Tim' });
    const ann = await member(t, 'ann@example.com', { name: 'Ann' });
    await post(t, ann, '/chat/settings', { who_can_message: 'nobody' });
    expect((await J(await post(t, tim, '/chat/threads', { handle: ann.handle }))).error).toBe('no_such_member');
    await post(t, ann, '/chat/settings', { who_can_message: 'replied' });
    expect((await J(await post(t, tim, '/chat/threads', { handle: ann.handle }))).error).toBe('no_such_member');
    const th = (await J(await post(t, ann, '/chat/threads', { handle: tim.handle }))).thread;
    expect((await J(await post(t, tim, `/chat/threads/${th.id}/messages`, { body: 'hi' }))).error).toBe('cannot_message');
    await post(t, ann, `/chat/threads/${th.id}/messages`, { body: 'hey Tim' });
    expect((await J(await post(t, tim, `/chat/threads/${th.id}/messages`, { body: 'hi Ann' }))).message.state).toBe('sent');
    expect((await J(await post(t, ann, '/chat/settings', { who_can_message: 'everyone' }))).error).toBe('bad_setting');
  });
  it('report stores a snapshot, can block, and is rate limited', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    const sent = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'buy my crypto' }));
    expect((await J(await post(t, ann, '/chat/reports', { thread_id: thread.id, reason: 'nope' }))).error).toBe('bad_reason');
    const rp = await J(await post(t, ann, '/chat/reports', { thread_id: thread.id, message_id: sent.message.id, reason: 'scam', note: 'spam <b>x</b>', block: true }));
    expect(rp).toMatchObject({ ok: true, report_id: expect.stringMatching(/^rp_/) });
    const row = t.db.raw.prepare('SELECT * FROM chat_reports').get();
    expect(row).toMatchObject({ reason: 'scam', reported_id: tim.id, reporter_id: ann.id, note: 'spam bx/b' });
    expect(JSON.parse(row.snapshot)).toEqual([expect.objectContaining({ body: 'buy my crypto', from: 'reported' })]);
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}`))).thread.blocked_by_me).toBe(true);
    for (let i = 1; i < LIMITS.report[0].n; i++) await post(t, ann, '/chat/reports', { thread_id: thread.id, reason: 'spam' });
    const lim = await post(t, ann, '/chat/reports', { thread_id: thread.id, reason: 'spam' });
    expect(lim.status).toBe(429);
    expect(Number(lim.headers.get('Retry-After'))).toBeGreaterThan(0);
  });
  it('message rate limit: 20 per minute, then 429 with retry_after', async () => {
    const t = chatEnv();
    const { tim, thread } = await pair(t);
    for (let i = 0; i < 20; i++) expect((await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'm' + i })).status).toBe(200);
    const r = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'one more' }));
    expect(r).toMatchObject({ status: 429, error: 'rate_limited' });
    expect(r.retry_after).toBeGreaterThan(0);
    t.advance(61_000);
    expect((await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'later' })).status).toBe(200);
  });
  it('limits hold under parallel bursts (re-checked after the write): messages, lookups, threads', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    t.db.jitter = true; // interleave the parallel requests
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'burst ' + i })));
    const ok = rs.filter((r) => r.status === 200).length;
    expect(ok).toBeLessThanOrEqual(LIMITS.msg[0].n); // a burst over the limit may even be refused whole
    expect(rs.filter((r) => r.status === 429).length).toBe(30 - ok);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE sender_id = ?').get(tim.id).n).toBe(ok);
    const look = await Promise.all(Array.from({ length: LIMITS.lookup[0].n + 15 }, () => get(t, ann, '/chat/handles/lookup?handle=' + encodeURIComponent(tim.handle))));
    expect(look.filter((r) => r.status === 200).length).toBeLessThanOrEqual(LIMITS.lookup[0].n);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM chat_rl WHERE account_id = ? AND kind = 'lookup'").get(ann.id).n).toBeLessThanOrEqual(LIMITS.lookup[0].n);
    // threads: a burst of new conversations
    const others = [];
    t.db.jitter = false;
    for (let i = 0; i < LIMITS.thread[0].n + 4; i++) others.push(await member(t, `o${i}@example.com`, { name: 'Other' + i }));
    t.db.jitter = true;
    const ts = await Promise.all(others.map((o) => post(t, ann, '/chat/threads', { handle: o.handle })));
    expect(ts.filter((r) => r.status === 200).length).toBeLessThanOrEqual(LIMITS.thread[0].n);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_threads WHERE created_by = ?').get(ann.id).n).toBeLessThanOrEqual(LIMITS.thread[0].n);
  });
  it('global pause: reading works, sending and new threads answer 503', async () => {
    const t = chatEnv();
    const { tim, thread } = await pair(t);
    t.env.SOCIAL_CHAT_PAUSED = 'true';
    expect((await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'hi' }))).error).toBe('chat_paused');
    expect((await get(t, tim, `/chat/threads/${thread.id}/messages`)).status).toBe(200);
    const eve = await member(t, 'eve@example.com', { name: 'Eve' });
    expect((await J(await post(t, eve, '/chat/threads', { handle: tim.handle }))).error).toBe('chat_paused');
  });
  it('moderation on: clean delivered, unclear held (sender only), clear refused; OpenAI fetch is faked', async () => {
    const t = chatEnv({ SOCIAL_CHAT_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-fake-not-real' });
    const { tim, ann, thread } = await pair(t);
    const verdicts = { clean: { flagged: false, categories: {}, category_scores: { harassment: 0.01 } },
      unclear: { flagged: true, categories: { harassment: true }, category_scores: { harassment: 0.6 } },
      bad: { flagged: true, categories: { hate: true }, category_scores: { hate: 0.99 } } };
    t.respond((url, init) => (url.includes('/v1/moderations') ? Response.json({ results: [verdicts[JSON.parse(init.body).input]] }) : null));
    expect((await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'clean' }))).message.state).toBe('sent');
    const held = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'unclear' }));
    expect(held.message.state).toBe('held');
    expect(await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'bad' }))).toMatchObject({ status: 422, error: 'message_rejected' });
    expect((await J(await get(t, tim, `/chat/threads/${thread.id}/messages`))).messages.map((m) => m.state)).toEqual(['sent', 'held']);
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}/messages`))).messages.map((m) => m.body)).toEqual(['clean']);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE body = 'bad'").get().n).toBe(0);
    const modCalls = t.calls.filter((c) => c.url.includes('moderations'));
    expect(modCalls).toHaveLength(3);
    expect(modCalls[0].init.headers.Authorization).toBe('Bearer sk-test-fake-not-real');
  });
  it('bans: admin route bans by handle, chat answers 403 banned, the handle disappears; unban restores', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: 'admin-test-token-0123456789abcdef' });
    const { tim, ann, thread } = await pair(t);
    const admin = (path, b) => call(t.env, req('POST', path, { body: b, headers: { Authorization: 'Bearer admin-test-token-0123456789abcdef' } }));
    expect((await call(t.env, req('POST', '/chat/admin/ban', { body: { handle: tim.handle }, headers: { Authorization: 'Bearer wrong' } }))).status).toBe(404);
    expect((await admin('/chat/admin/ban', { handle: tim.handle, reason: 'spam' })).status).toBe(200);
    expect((await J(await get(t, tim, '/chat/me'))).error).toBe('banned');
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}`))).thread.other).toMatchObject({ gone: true, display_name: 'Former member', handle: null });
    expect((await J(await get(t, ann, `/chat/handles/lookup?handle=${encodeURIComponent(tim.handle)}`))).error).toBe('no_such_member');
    await admin('/chat/admin/unban', { handle: tim.handle });
    expect((await get(t, tim, '/chat/me')).status).toBe(200);
    // timed ban expires
    await admin('/chat/admin/ban', { handle: tim.handle, days: 1 });
    t.advance(864e5 + 1000);
    expect((await get(t, tim, '/chat/me')).status).toBe(200);
  });
  it('admin routes are 404 without CHAT_ADMIN_TOKEN', async () => {
    const t = chatEnv();
    expect((await call(t.env, req('GET', '/chat/admin/reports', { headers: { Authorization: 'Bearer anything-at-all-xxxxxxxxxxxxxx' } }))).status).toBe(404);
  });
  it('account deletion blanks the sender\'s messages and shows Former member', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'my secret spot' });
    await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'thanks' });
    const del = await post(t, tim, '/account/delete', { confirm: true });
    expect(del.status).toBe(200);
    const page = await J(await get(t, ann, `/chat/threads/${thread.id}/messages`));
    expect(page.messages.map((m) => [m.state, m.body, m.sender])).toEqual([['removed', '', 'Former member'], ['sent', 'thanks', ann.handle]]);
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE body LIKE '%secret%'").get().n).toBe(0);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_handles WHERE account_id = ?').get(tim.id).n).toBe(0);
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}`))).thread).toMatchObject({ other: { gone: true }, can_send: false });
  });
});

describe('account deletion while chat is switched off (A3)', () => {
  it('chat data is still purged when SOCIAL_CHAT is off but the database is bound', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'my secret spot' });
    await post(t, ann, '/chat/blocks', { handle: tim.handle });
    t.env.SOCIAL_CHAT = 'off'; // Tim switches chat off for a while; members can still delete their accounts
    expect((await post(t, tim, '/account/delete', { confirm: true })).status).toBe(200);
    const n = (sql) => t.db.raw.prepare(sql).get(tim.id).n;
    expect(n("SELECT COUNT(*) AS n FROM chat_messages WHERE sender_id = ? AND body != ''")).toBe(0);
    expect(n('SELECT COUNT(*) AS n FROM chat_handles WHERE account_id = ?')).toBe(0);
    expect(n('SELECT COUNT(*) AS n FROM chat_settings WHERE account_id = ?')).toBe(0);
    expect(n('SELECT COUNT(*) AS n FROM chat_blocks WHERE blocker_id = ?')).toBe(0);
    expect(n('SELECT COUNT(*) AS n FROM chat_blocks WHERE blocked_id = ?')).toBe(1); // Ann's block on Tim is Ann's: kept
  });
  it('a bound database without the chat or app tables never blocks a deletion', async () => {
    const t = chatEnv();
    const tim = await member(t, 'tim@example.com', { name: 'Tim' });
    t.env.SOCIAL_CHAT = 'off';
    t.db.raw.exec('DROP TABLE chat_messages');
    t.db.raw.exec('DROP TABLE app_codes'); // migration 0002 not applied (every social flag off): was a 500
    expect((await post(t, tim, '/account/delete', { confirm: true })).status).toBe(200);
  });
});

describe('WebSocket via the ChatThread Durable Object', () => {
  it('hello, live send with ack, fan-out to the other member, read receipts, ping/pong', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'before' });
    const ct = await connect(t, tim, thread.id);
    const ca = await connect(t, ann, thread.id);
    expect(ct.frames()[0]).toMatchObject({ type: 'hello', thread_id: thread.id, last_id: expect.any(Number) });
    expect(serverSockets(t, thread.id)).toHaveLength(2);
    await wsSend(t, thread.id, tim, { type: 'send', body: 'live!', client_id: 'c_live_0001' });
    expect(ct.last()).toMatchObject({ type: 'ack', client_id: 'c_live_0001', message: { body: 'live!', mine: true, state: 'sent' } });
    expect(ct.frames().filter((f) => f.type === 'message')).toHaveLength(0); // ack only, no echo to the sending socket
    expect(ca.last()).toMatchObject({ type: 'message', message: { body: 'live!', mine: false, sender: tim.handle } });
    // HTTP sends reach sockets too (other devices)
    await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'over http' });
    expect(ct.last()).toMatchObject({ type: 'message', message: { body: 'over http', mine: false } });
    await wsSend(t, thread.id, tim, { type: 'read', up_to: ct.last().message.id });
    expect(ca.last()).toMatchObject({ type: 'read', up_to: ct.last().message.id });
    await wsSend(t, thread.id, tim, '{"type":"ping"}');
    expect(ct.last()).toEqual({ type: 'pong' });
    await wsSend(t, thread.id, tim, 'garbage');
    expect(ct.last()).toMatchObject({ type: 'error', error: 'bad_request' });
  });
  it('ws sends get the same checks: block, limits, body', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    const ct = await connect(t, tim, thread.id);
    await wsSend(t, thread.id, tim, { type: 'send', body: '   ', client_id: 'c_empty_001' });
    expect(ct.last()).toMatchObject({ type: 'error', error: 'bad_body', client_id: 'c_empty_001' });
    await post(t, ann, '/chat/blocks', { handle: tim.handle });
    expect(ct.last()).toMatchObject({ type: 'thread', thread: { can_send: false } }); // told live
    await wsSend(t, thread.id, tim, { type: 'send', body: 'hi', client_id: 'c_block_001' });
    expect(ct.last()).toMatchObject({ type: 'error', error: 'cannot_message', status: 403 });
  });
  it('bad tickets are refused before the upgrade; banned members are disconnected with 4003', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: 'admin-test-token-0123456789abcdef' });
    const { tim, thread } = await pair(t);
    expect((await call(t.env, new Request('https://b4ufish-pass.test-acct.workers.dev/chat/ws?ticket=ct1.bad.sig', { headers: { Upgrade: 'websocket' } }))).status).toBe(401);
    await connect(t, tim, thread.id);
    await call(t.env, req('POST', '/chat/admin/ban', { body: { handle: tim.handle }, headers: { Authorization: 'Bearer admin-test-token-0123456789abcdef' } }));
    expect(serverSockets(t, thread.id).find((s) => s.att.account === tim.id).closed).toEqual({ code: 4003, reason: 'banned' });
  });
  it('a held message is acked to the sender only', async () => {
    const t = chatEnv({ SOCIAL_CHAT_MODERATION: 'on' }); // no key -> every message held
    const { tim, ann, thread } = await pair(t);
    const ct = await connect(t, tim, thread.id);
    const ca = await connect(t, ann, thread.id);
    const before = ca.inbox.length;
    await wsSend(t, thread.id, tim, { type: 'send', body: 'hold me', client_id: 'c_hold_0001' });
    expect(ct.last()).toMatchObject({ type: 'ack', message: { state: 'held' } });
    expect(ca.inbox.length).toBe(before);
  });
  it('a live socket stops when its sign-in ends: device removed, credential expired, pass lapsed', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    const ct = await connect(t, tim, thread.id);
    const ca = await connect(t, ann, thread.id);
    const timSock = () => serverSockets(t, thread.id).find((s) => s.att.account === tim.id);
    expect(timSock().att).toMatchObject({ d: tim.dev, s: null, x: expect.any(Number) });
    // Tim's device is bumped off the two-device list (lost phone, "sign out other devices")
    const a = await getAccount(t.env, tim.id);
    a.devices = [{ id: 'devOTHER0000000000000001', at: t.now }];
    await putAccount(t.env, a, t.now);
    const before = ct.inbox.length;
    await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'are you there?' });
    expect(ct.inbox.length).toBe(before); // nothing delivered to the removed device
    expect(timSock().closed).toEqual({ code: 4001, reason: 'device_removed' });
    expect(ca.inbox.length).toBeGreaterThan(0);
    // ...and a ticket it asked for a moment earlier no longer opens a socket
    a.devices = [{ id: tim.dev, at: t.now }];
    await putAccount(t.env, a, t.now);
    const tk = await J(await post(t, tim, `/chat/threads/${thread.id}/ws-ticket`));
    a.devices = [{ id: 'devOTHER0000000000000001', at: t.now }];
    await putAccount(t.env, a, t.now);
    const u = new URL(tk.url);
    const up = await J(await call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev${u.pathname}${u.search}`, { headers: { Upgrade: 'websocket' } })));
    expect(up).toMatchObject({ status: 401, error: 'device_removed' });
  });
  it('expired credential closes with 4002 (reconnect); a lapsed pass with 4003; ws sends re-check too', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await connect(t, tim, thread.id);
    await connect(t, ann, thread.id);
    const sock = (m) => serverSockets(t, thread.id).find((s) => s.att.account === m.id && !s.closed);
    const timWs = sock(tim);
    t.advance(8 * 864e5); // web tokens last at most 7 days
    await notifyThread(t.env, thread.id, { to: { [tim.id]: [{ type: 'read', up_to: 1 }] } });
    expect(timWs.closed).toEqual({ code: 4002, reason: 'reauth' });
    // Ann's pass lapses: her own next frame closes her socket
    const annWs = sock(ann);
    annWs.att.x = null; // isolate the membership check from the token expiry
    const a = await getAccount(t.env, ann.id);
    a.paid_until = t.now - 1000; a.trial_end = null;
    await putAccount(t.env, a, t.now);
    await t.ns.object(thread.id).webSocketMessage(annWs, JSON.stringify({ type: 'send', body: 'hi', client_id: 'c_lapsed_001' }));
    expect(annWs.closed).toEqual({ code: 4003, reason: 'pass_required' });
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE body = 'hi'").get().n).toBe(0);
  });
  it('socketCheck: legacy records without a device list, app sessions, chat switched off', async () => {
    const t = chatEnv();
    const now = t.now;
    const acct = { id: 'x'.repeat(32), paid_until: now + 864e5 };
    expect(await socketCheck(t.env, { d: null }, acct, now)).toBeNull();
    expect(await socketCheck(t.env, { d: null }, null, now)).toEqual({ code: 4001, reason: 'signin' });
    // app session id with the app flag off: never live -> reconnect, which then fails sign-in
    expect(await socketCheck(t.env, { s: 'sid_x' }, acct, now)).toEqual({ code: 4002, reason: 'reauth' });
    const { tim, ann, thread } = await pair(t);
    const ct = await connect(t, tim, thread.id);
    t.env.SOCIAL_CHAT = 'off';
    await notifyThread(t.env, thread.id, { to: { [tim.id]: [{ type: 'read', up_to: 1 }] } });
    expect(serverSockets(t, thread.id)[0].closed).toEqual({ code: 4003, reason: 'chat_off' });
    expect(ct.frames().some((f) => f.type === 'read')).toBe(false);
  });
  it('the DO sets the ping/pong auto-response when the runtime has it', () => {
    globalThis.WebSocketRequestResponsePair = class { constructor(a, b) { this.a = a; this.b = b; } };
    let set = null;
    new ChatThread({ setWebSocketAutoResponse: (p) => { set = p; } }, {});
    delete globalThis.WebSocketRequestResponsePair;
    expect(set).toMatchObject({ a: '{"type":"ping"}', b: '{"type":"pong"}' });
  });
});

// ---------- independent review findings (phase A3) ----------
describe('review fixes (A3): re-created accounts, enumeration, floods, replays, receipts, release', () => {
  const ADMIN = 'admin-test-token-0123456789abcdef';
  const admin = (t, p, b) => call(t.env, req('POST', p, { body: b, headers: { Authorization: 'Bearer ' + ADMIN } }));

  it('delete + sign up again (same id): still blocked, and the old conversation is not reopened or readable', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'my spot is the north cove' });
    await post(t, ann, '/chat/blocks', { thread_id: thread.id });
    expect((await post(t, tim, '/account/delete', { confirm: true })).status).toBe(200);
    const tim2 = await member(t, 'tim@example.com', { name: 'Tim' });
    expect(tim2.id).toBe(tim.id); // ids come from the email
    expect((await get(t, tim2, `/chat/threads/${thread.id}`)).status).toBe(404);
    expect((await get(t, tim2, `/chat/threads/${thread.id}/messages`)).status).toBe(404);
    const again = await J(await post(t, tim2, '/chat/threads', { handle: ann.handle }));
    expect(again).toMatchObject({ status: 404, error: 'no_such_member' }); // Ann's block still holds
    expect((await J(await get(t, ann, '/chat/blocks'))).blocked.map((b) => b.handle)).toEqual([tim2.handle]);
    // Ann still has the old thread, with a former member
    expect((await J(await get(t, ann, `/chat/threads/${thread.id}`))).thread.other).toMatchObject({ gone: true, handle: null });
    // once Ann unblocks, a NEW thread starts; the old messages stay out of reach
    await post(t, ann, '/chat/blocks/remove', { handle: tim2.handle });
    const fresh = await J(await post(t, tim2, '/chat/threads', { handle: ann.handle }));
    expect(fresh.created).toBe(true);
    expect(fresh.thread.id).not.toBe(thread.id);
    expect((await J(await get(t, tim2, `/chat/threads/${fresh.thread.id}/messages`))).messages).toEqual([]);
  });

  it('block / unblock by handle answer the same for unknown and hidden members, and count as lookups', async () => {
    const t = chatEnv();
    const { tim, ann } = await pair(t);
    await post(t, ann, '/chat/settings', { who_can_message: 'nobody' });
    const unknown = await J(await post(t, tim, '/chat/blocks/remove', { handle: 'Nobody#1000' }));
    const hidden = await J(await post(t, tim, '/chat/blocks/remove', { handle: ann.handle }));
    expect(unknown).toEqual({ status: 200, ok: true });
    expect(hidden).toEqual({ status: 200, ok: true });
    expect(await J(await post(t, tim, '/chat/blocks', { handle: 'Nobody#1000' }))).toEqual({ status: 200, ok: true });
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_blocks').get().n).toBe(0);
    for (let i = 3; i < LIMITS.lookup[0].n; i++) await post(t, tim, '/chat/blocks/remove', { handle: `X#${1000 + i}` });
    expect((await post(t, tim, '/chat/blocks/remove', { handle: 'X#9999' })).status).toBe(429);
    expect((await post(t, tim, '/chat/blocks', { handle: 'X#9998' })).status).toBe(429);
    expect((await post(t, tim, '/chat/blocks', { handle: 'bad' })).status).toBe(400);
  });

  it('who-can-message changes are limited (each one notifies threads)', async () => {
    const t = chatEnv();
    const { tim } = await pair(t);
    const vals = ['nobody', 'anyone'];
    for (let i = 0; i < LIMITS.settings[0].n; i++) expect((await post(t, tim, '/chat/settings', { who_can_message: vals[i % 2] })).status).toBe(200);
    expect((await post(t, tim, '/chat/settings', { who_can_message: 'replied' })).status).toBe(429);
    expect((await post(t, tim, '/chat/settings', { who_can_message: 'anyone' })).status).toBe(200); // no change: not counted
  });

  it('a WebSocket ticket works once; a replay of the same URL is refused', async () => {
    const t = chatEnv();
    const { tim, thread } = await pair(t);
    const tk = await J(await post(t, tim, `/chat/threads/${thread.id}/ws-ticket`));
    const u = new URL(tk.url);
    const open = () => call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev${u.pathname}${u.search}`, { headers: { Upgrade: 'websocket' } }));
    expect((await open()).status).toBe(200);
    expect(await J(await open())).toMatchObject({ status: 401, error: 'signin' });
  });

  it('no read receipts across a block (HTTP and WebSocket)', async () => {
    const t = chatEnv();
    const { tim, ann, thread } = await pair(t);
    const m = await J(await post(t, ann, `/chat/threads/${thread.id}/messages`, { body: 'hi' }));
    await connect(t, tim, thread.id);
    const ca = await connect(t, ann, thread.id);
    await post(t, tim, '/chat/blocks', { thread_id: thread.id });
    const before = ca.frames().filter((f) => f.type === 'read').length;
    await post(t, tim, `/chat/threads/${thread.id}/read`, { up_to: m.message.id });
    await wsSend(t, thread.id, tim, { type: 'read', up_to: m.message.id });
    expect(ca.frames().filter((f) => f.type === 'read').length).toBe(before);
  });

  it('a held message is not released into a conversation the recipient has since blocked', async () => {
    const t = chatEnv({ SOCIAL_CHAT_MODERATION: 'on', CHAT_ADMIN_TOKEN: ADMIN }); // no key: every message held
    const { tim, ann, thread } = await pair(t);
    const held = await J(await post(t, tim, `/chat/threads/${thread.id}/messages`, { body: 'held one' }));
    expect(held.message.state).toBe('held');
    await post(t, ann, '/chat/blocks', { thread_id: thread.id });
    const r = await J(await admin(t, '/chat/admin/release', { message_id: held.message.id }));
    expect(r).toMatchObject({ status: 403, error: 'cannot_message' });
    expect(t.db.raw.prepare('SELECT state FROM chat_messages WHERE id = ?').get(held.message.id).state).toBe('held');
    await post(t, ann, '/chat/blocks/remove', { handle: tim.handle });
    expect((await J(await admin(t, '/chat/admin/release', { message_id: held.message.id }))).state).toBe('sent');
  });

  it('a chat write that raced the deletion is purged by the second pass', async () => {
    const t = chatEnv();
    const { tim, thread } = await pair(t);
    expect((await post(t, tim, '/account/delete', { confirm: true })).status).toBe(200);
    // simulate a request that passed its auth check before the record was deleted
    t.db.raw.prepare("INSERT INTO chat_messages (thread_id, sender_id, body, state, created_at) VALUES (?, ?, 'late', 'sent', 1)").run(thread.id, tim.id);
    await claim2(t.db, tim.id, 'Tim', t.now);
    await afterAccountDeleted(t.env, { id: tim.id });
    expect(t.db.raw.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE body = 'late' OR sender_id = ?").get(tim.id).n).toBe(0);
    expect(t.db.raw.prepare('SELECT COUNT(*) AS n FROM chat_handles WHERE account_id = ?').get(tim.id).n).toBe(0);
  });
});
