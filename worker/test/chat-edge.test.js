// Chat edges (src/chat/*): input checks, paging, limits, admin routes, storage races, and the socket side of
// the ChatThread Durable Object. Real SQL on in-memory SQLite, fake sockets, no network.
import { describe, it, expect } from 'vitest';
import { DEVICE_HEADER } from '../src/devices.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { ChatThread, notifyThread, PING } from '../src/chat/thread-do.js';
import { claimHandle, getHandle, findHandle, parseHandle, handleName, formatHandle } from '../src/chat/handles.js';
import { cleanBody } from '../src/chat/text.js';
import { decide, moderate } from '../src/chat/moderation.js';
import { signTicket, verifyTicket, socketCheck, memberBlock, chatPrincipal, registerAppSessionVerifier } from '../src/chat/auth.js';
import { chatCron, onAccountDeleted, afterAccountDeleted, onScreenNameSaved } from '../src/chat/routes.js';
import * as S from '../src/chat/service.js';
import { LIMITS, THREADS_MAX, PAGE_MAX, REPORT_KEEP_DAYS } from '../src/chat/limits.js';
import { b64url, hmac } from '../src/crypto.js';
import { req } from './helpers.js';
import { withChat, FakePair, FakeSocket, FakeD1 } from './chat-fakes.js';
import { strictEnv, signIn, call, J, DAY, HOUR } from './edge-helpers.js';

const ADMIN = 'fake-admin-token-for-tests-only-0001';
let devN = 0;
function chatEnv(over = {}) { const t = strictEnv(); return Object.assign(t, withChat(t.env, over)); }
async function member(t, name, { ready = true, paid = true } = {}) {
  const dev = 'devCHED' + String(++devN).padStart(17, 'A');
  const email = `${name.toLowerCase()}@example.com`;
  const { token } = await signIn(t, email, { headers: { [DEVICE_HEADER]: dev } });
  const id = await accountId(t.env, email);
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * DAY;
  a.screen_name = name;
  await putAccount(t.env, a, t.now);
  const m = { id, token, dev, name };
  if (ready) {
    await post(t, m, '/chat/settings', { age_confirmed: true });
    m.handle = (await post(t, m, '/chat/handle')).handle;
  }
  return m;
}
const hit = async (t, m, method, path, body, headers = {}) => J(await call(t.env, req(method, path, { token: m && m.token, body: method === 'GET' ? undefined : body || {}, headers: { ...(m ? { [DEVICE_HEADER]: m.dev } : {}), ...headers } })));
const post = (t, m, path, body) => hit(t, m, 'POST', path, body);
const get = (t, m, path) => hit(t, m, 'GET', path);
const admin = (t, method, path, body, token = ADMIN) => hit(t, null, method, path, body, token ? { Authorization: 'Bearer ' + token } : {});
async function pair(t) {
  const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
  const { thread } = await post(t, tim, '/chat/threads', { handle: ann.handle });
  return { tim, ann, th: thread.id, path: '/chat/threads/' + thread.id };
}
const say = (t, m, path, body, client_id) => post(t, m, path + '/messages', { body, client_id });
async function connect(t, m, path) {
  const tk = await post(t, m, path + '/ws-ticket');
  const u = new URL(tk.url);
  const r = await call(t.env, new Request(`https://w.example${u.pathname}${u.search}`, { headers: { Upgrade: 'websocket' } }));
  expect(r.status).toBe(200);
  return r.webSocket;
}
const server = (t, th, m) => t.ns.object(th).ctx.sockets.findLast((s) => s.att && s.att.account === m.id);
const frame = (t, th, m, f) => t.ns.object(th).webSocketMessage(server(t, th, m), typeof f === 'string' ? f : JSON.stringify(f));

describe('input checks', () => {
  it('threads: handle shape, yourself, unknown, listing threads', async () => {
    const t = chatEnv();
    const { tim } = await pair(t);
    for (const handle of [undefined, null, 5, '', 'Tim', '#1234', 'Tim#12', 'Tim#12345', 'Tim#abcd', 'x'.repeat(81) + '#1234']) expect((await post(t, tim, '/chat/threads', { handle })).error, String(handle)).toBe('bad_handle');
    expect((await post(t, tim, '/chat/threads', { handle: tim.handle })).error).toBe('no_such_member');
    expect((await post(t, tim, '/chat/threads', { handle: 'Nobody#1234' })).error).toBe('no_such_member');
    expect((await post(t, tim, '/chat/threads', { handle: 'Ann#1234', listing_id: 'x' })).error).toBe('bad_request');
  });
  it('paging values: junk, negative, zero, or both directions at once', async () => {
    const t = chatEnv();
    const { tim, path } = await pair(t);
    for (const q of ['before=x', 'limit=0', 'limit=-1', 'limit=1.5', 'before=1e3', 'before=' + '9'.repeat(16)]) {
      expect((await get(t, tim, '/chat/threads?' + q)).error, q).toBe('bad_cursor');
      expect((await get(t, tim, `${path}/messages?${q}`)).error, q).toBe('bad_cursor');
    }
    expect((await get(t, tim, `${path}/messages?before=5&after=1`)).error).toBe('bad_cursor');
    expect((await get(t, tim, `${path}/messages?before=&limit=`)).status).toBe(200);
  });
  it('messages: client id shape; a retry with the same id is the same message', async () => {
    const t = chatEnv();
    const { tim, path } = await pair(t);
    for (const id of ['short', 'has space1', 5, {}, 'x'.repeat(65)]) expect((await say(t, tim, path, 'hi', id)).error, String(id)).toBe('bad_request');
    const a = await say(t, tim, path, 'hi', 'client-0001'), b = await say(t, tim, path, 'changed text', 'client-0001');
    expect(b.message).toEqual(a.message);
    expect((await get(t, tim, path + '/messages')).messages).toHaveLength(1);
  });
  it('read marks: whole numbers from 0; never past the newest message, never backwards', async () => {
    const t = chatEnv();
    const { tim, ann, path } = await pair(t);
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await say(t, tim, path, 'm' + i)).message.id);
    for (const up_to of [undefined, null, -1, 1.5, '2', NaN]) expect((await post(t, ann, path + '/read', { up_to })).error, String(up_to)).toBe('bad_request');
    expect((await post(t, ann, path + '/read', { up_to: ids[1] })).unread).toBe(1);
    expect((await post(t, ann, path + '/read', { up_to: 0 })).unread).toBe(1);
    expect((await post(t, ann, path + '/read', { up_to: 1e9 })).unread).toBe(0);
    await say(t, tim, path, 'later');
    expect((await get(t, ann, '/chat/unread'))).toMatchObject({ unread: 1, threads: 1 });
  });
  it('reports: reason, note, message id; a note is cleaned and cut; the message must be in the thread', async () => {
    const t = chatEnv();
    const { tim, ann, th, path } = await pair(t);
    const { message } = await say(t, tim, path, 'hello');
    const rep = (b) => post(t, ann, '/chat/reports', { thread_id: th, reason: 'spam', ...b });
    for (const [b, e] of [[{ thread_id: 'th_' + 'x'.repeat(20) }, 'not_found'], [{ thread_id: 5 }, 'not_found'], [{ reason: 'boring' }, 'bad_reason'], [{ reason: undefined }, 'bad_reason'], [{ note: 5 }, 'bad_request'], [{ message_id: 'x' }, 'bad_request'], [{ message_id: 999 }, 'not_found']]) expect((await rep(b)).error, JSON.stringify(b)).toBe(e);
    expect((await rep({ message_id: message.id, note: '<b>' + 'n'.repeat(600) })).status).toBe(200);
    const row = t.db.raw.prepare('SELECT * FROM chat_reports').get();
    expect(row.note).toHaveLength(500);
    expect(row.note).not.toContain('<');
    expect(JSON.parse(row.snapshot)).toMatchObject([{ from: 'reported', body: 'hello' }]);
    expect((await rep({ note: '', message_id: null })).status).toBe(200);
  });
  it('blocks: by thread, by handle, bad handles, not your thread', async () => {
    const t = chatEnv();
    const { tim, ann, th } = await pair(t);
    const eve = await member(t, 'Eve');
    expect((await post(t, eve, '/chat/blocks', { thread_id: th })).error).toBe('not_found');
    for (const p of ['/chat/blocks', '/chat/blocks/remove']) expect((await post(t, tim, p, { handle: 'x' })).error).toBe('bad_handle');
    expect(await post(t, tim, '/chat/blocks', { thread_id: th })).toEqual({ status: 200, ok: true });
    expect((await get(t, tim, '/chat/blocks')).blocked).toMatchObject([{ handle: ann.handle, display_name: 'Ann' }]);
    expect((await post(t, tim, '/chat/blocks/remove', { handle: ann.handle })).status).toBe(200);
    expect((await get(t, tim, '/chat/blocks')).blocked).toEqual([]);
  });
  it('settings: unknown values refused; the age answer can not be withdrawn', async () => {
    const t = chatEnv();
    const tim = await member(t, 'Tim');
    for (const who_can_message of ['friends', null, 5]) expect((await post(t, tim, '/chat/settings', { who_can_message })).error).toBe('bad_setting');
    for (const age_confirmed of [false, 'true', 1, null]) expect((await post(t, tim, '/chat/settings', { age_confirmed })).error).toBe('bad_setting');
    expect((await post(t, tim, '/chat/settings')).settings).toEqual({ who_can_message: 'anyone', age_confirmed: true });
  });
  it('unknown chat paths and wrong methods are 404', async () => {
    const t = chatEnv();
    const { tim, path } = await pair(t);
    for (const [m, p] of [['GET', '/chat/nope'], ['POST', path], ['GET', path + '/read'], ['GET', path + '/ws-ticket'], ['GET', '/chat/reports'], ['GET', '/chat/threads/short'], ['POST', path + '/other'], ['POST', '/chat/ws']]) expect((await hit(t, tim, m, p)).status, `${m} ${p}`).toBe(404);
    expect((await get(t, tim, path)).thread.id).toBe(path.split('/').pop());
  });
});

describe('paging', () => {
  it('thread list: newest first, pages join up, the limit is capped', async () => {
    const t = chatEnv();
    const tim = await member(t, 'Tim');
    const names = [];
    for (let i = 0; i < 5; i++) {
      const m = await member(t, 'Pal' + i);
      const { thread } = await post(t, tim, '/chat/threads', { handle: m.handle });
      t.advance(1000);
      await say(t, tim, '/chat/threads/' + thread.id, 'hi');
      names.unshift('Pal' + i);
    }
    const one = await get(t, tim, '/chat/threads?limit=2');
    const two = await get(t, tim, `/chat/threads?limit=2&before=${one.next_before}`);
    const three = await get(t, tim, `/chat/threads?limit=2&before=${two.next_before}`);
    expect([one, two, three].flatMap((p) => p.threads.map((x) => x.other.display_name))).toEqual(names);
    expect([one.has_more, two.has_more, three.has_more, three.next_before]).toEqual([true, true, false, null]);
    expect((await get(t, tim, `/chat/threads?limit=${THREADS_MAX + 999}`)).threads).toHaveLength(5);
  });
  it('an opened but empty thread shows only to the person who opened it', async () => {
    const t = chatEnv();
    const { tim, ann } = await pair(t);
    expect((await get(t, tim, '/chat/threads')).threads).toHaveLength(1);
    expect(await get(t, ann, '/chat/threads')).toMatchObject({ threads: [], has_more: false, next_before: null });
  });
  it('history: before, after, and the page cap', async () => {
    const t = chatEnv();
    const { tim, ann, th, path } = await pair(t);
    const ins = t.db.raw.prepare('INSERT INTO chat_messages (thread_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)');
    for (let i = 1; i <= PAGE_MAX + 5; i++) ins.run(th, tim.id, 'm' + i, t.now - DAY * 2);
    const cap = await get(t, ann, `${path}/messages?limit=${PAGE_MAX + 50}`);
    expect([cap.messages.length, cap.has_more, cap.messages.at(-1).body]).toEqual([PAGE_MAX, true, 'm' + (PAGE_MAX + 5)]);
    const older = await get(t, ann, `${path}/messages?before=${cap.messages[0].id}`);
    expect([older.messages.map((m) => m.body), older.has_more]).toEqual([['m1', 'm2', 'm3', 'm4', 'm5'], false]);
    const newer = await get(t, ann, `${path}/messages?after=${older.messages[0].id}&limit=2`);
    expect([newer.messages.map((m) => m.body), newer.has_more]).toEqual([['m2', 'm3'], true]);
  });
});

describe('limits', () => {
  it('new threads per hour and socket tickets per hour answer 429 with a wait', async () => {
    const t = chatEnv();
    const { tim, path } = await pair(t);
    const [{ n }] = LIMITS.thread;
    const ins = t.db.raw.prepare("INSERT INTO chat_threads (id, a_id, b_id, listing_key, created_by, created_at) VALUES (?, ?, ?, '', ?, ?)");
    for (let i = 1; i < n; i++) ins.run('th_fill' + String(i).padStart(16, '0'), tim.id, 'zz' + i, tim.id, t.now);
    const eve = await member(t, 'Eve');
    const r = await post(t, tim, '/chat/threads', { handle: eve.handle });
    expect(r).toMatchObject({ status: 429, error: 'rate_limited' });
    expect(r.retry_after).toBeGreaterThan(0);
    const rl = t.db.raw.prepare('INSERT INTO chat_rl (account_id, kind, at) VALUES (?, ?, ?)');
    for (let i = 0; i < LIMITS.ticket[0].n; i++) rl.run(tim.id, 'ticket', t.now - HOUR / 2);
    const tk = await call(t.env, req('POST', path + '/ws-ticket', { token: tim.token, body: {}, headers: { [DEVICE_HEADER]: tim.dev } }));
    expect([tk.status, tk.headers.get('Retry-After')]).toEqual([429, String(HOUR / 2000)]);
    t.advance(HOUR / 2 + 1000);
    expect((await post(t, tim, path + '/ws-ticket')).status).toBe(200);
  });
  it('the daily message limit holds after the minute limit clears', async () => {
    const t = chatEnv();
    const { tim, th, path } = await pair(t);
    const ins = t.db.raw.prepare('INSERT INTO chat_messages (thread_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < LIMITS.msg[1].n; i++) ins.run(th, tim.id, 'x', t.now - 12 * HOUR);
    expect(await say(t, tim, path, 'one more')).toMatchObject({ status: 429, retry_after: 12 * 3600 });
    t.advance(12 * HOUR);
    expect((await say(t, tim, path, 'next day')).status).toBe(200);
  });
  it('unblocking counts as a lookup', async () => {
    const t = chatEnv();
    const tim = await member(t, 'Tim');
    const rl = t.db.raw.prepare('INSERT INTO chat_rl (account_id, kind, at) VALUES (?, ?, ?)');
    for (let i = 0; i < LIMITS.lookup[0].n; i++) rl.run(tim.id, 'lookup', t.now);
    for (const [m, p] of [['POST', '/chat/blocks/remove'], ['POST', '/chat/blocks'], ['GET', '/chat/handles/lookup?handle=Ann%231234']]) expect((await hit(t, tim, m, p, { handle: 'Ann#1234' })).status, p).toBe(429);
  });
});

describe('handles', () => {
  it('parsing and the name rules', () => {
    expect(parseHandle(' Big  Tim # 4821 ')).toEqual({ name_key: 'big tim', disc: '4821' });
    expect(parseHandle('##1234')).toBeNull();
    expect(handleName('#1 Angler#')).toBe('1 Angler');
    expect(handleName(null)).toBe('');
    expect(formatHandle(null)).toBeNull();
  });
  it('a full name is refused politely; a too-short one asks for a screen name; storage errors surface', async () => {
    const db = new FakeD1();
    const fixed = () => 0; // always draws 1000
    expect((await claimHandle(db, 'a', 'Tim', 1, fixed)).row.disc).toBe('1000');
    expect(await claimHandle(db, 'b', 'tim', 1, fixed)).toEqual({ error: 'handle_unavailable' });
    expect((await claimHandle(db, 'a', 'Tim', 2, fixed)).row.name).toBe('Tim'); // unchanged: no write
    for (const n of ['', '#', 'T#', null]) expect(await claimHandle(db, 'c', n, 1)).toEqual({ error: 'screen_name_required' });
    expect(await findHandle(db, null)).toBeNull();
    const broken = { prepare: (sql) => ({ bind: () => ({ first: async () => null, run: async () => { throw new Error('D1_ERROR: overloaded'); } }) }) };
    await expect(claimHandle(broken, 'a', 'Tim', 1)).rejects.toThrow('overloaded');
  });
  it('saving a new screen name renames an existing handle and never creates one', async () => {
    const t = chatEnv();
    const tim = await member(t, 'Tim'), bo = await member(t, 'Bob', { ready: false });
    await post(t, tim, '/account/profile', { screen_name: 'Timmy' });
    await post(t, bo, '/account/profile', { screen_name: 'Bobby' });
    expect((await getHandle(t.db, tim.id)).name).toBe('Timmy');
    expect(await getHandle(t.db, bo.id)).toBeNull();
    await onScreenNameSaved({ SOCIAL_CHAT: 'on' }, { id: 'x', screen_name: 'X Y' }, 1); // no database: no-op
  });
});

describe('moderation and text units', () => {
  it('verdicts on thin or odd results', () => {
    expect(decide({})).toEqual({ verdict: 'ok', note: null });
    expect(decide({ flagged: true })).toEqual({ verdict: 'hold', note: 'flagged' });
    expect(decide('junk').verdict).toBe('hold');
    expect(decide({ category_scores: { 'sexual/minors': 0.5 } })).toEqual({ verdict: 'reject', note: 'sexual/minors' });
    expect(decide({ category_scores: { a: 0.85, b: 0.9, c: 0.6 } }).note).toBe('a,b');
    expect(decide({ category_scores: { a: 0.4999 } }).verdict).toBe('ok');
  });
  it('an answer without results, or an API base that is not local, holds the message', async () => {
    const env = { SOCIAL_CHAT_MODERATION: 'on', OPENAI_API_KEY: 'sk-test-fake' };
    for (const j of [null, {}, { results: 'x' }, { results: [] }]) expect((await moderate(env, 'hi', async () => Response.json(j))).verdict, JSON.stringify(j)).toBe('hold');
    let n = 0;
    expect((await moderate({ ...env, OPENAI_API_BASE: 'https://evil.example' }, 'hi', async () => { n++; return Response.json({ results: [{}] }); })).verdict).toBe('hold');
    expect(n).toBe(0);
  });
  it('a huge body is refused before any cleaning', () => {
    expect(cleanBody('x'.repeat(8001))).toMatchObject({ error: 'bad_body' });
    expect(cleanBody('a\tb \u0007c  \n d').body).toBe('a b c\n d');
  });
});

describe('tickets and who is calling', () => {
  it('well-signed junk tickets are refused', async () => {
    const env = { HMAC_SECRET: 'k' };
    const sign = async (text) => { const b = b64url(new TextEncoder().encode(text)); return `ct1.${b}.${b64url(await hmac('k', 'chatws1.' + b))}`; };
    for (const p of ['{', 'null', '{}', '{"a":1,"t":"x","exp":99}', '{"a":"x","exp":99}', '{"a":"x","t":"y"}']) expect(await verifyTicket(env, await sign(p), 1000), p).toBeNull();
    expect(await verifyTicket(env, await sign('{"a":"x","t":"y","exp":99}'), 1000)).toEqual({ n: null, exp: 99, a: 'x', t: 'y', d: null, s: null, x: null });
    for (const bad of [null, 5, 'ct1.a', 'v1.a.b', 'ct1.' + 'a'.repeat(400) + '.b']) expect(await verifyTicket(env, bad, 1)).toBeNull();
    expect(await S.spendTicket({}, null, 1)).toBe(false);
  });
  it('the socket route: no ticket, not an upgrade, lapsed pass, ban, thread or account gone', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: ADMIN });
    const { tim, ann, th } = await pair(t);
    const ws = async (id, thread = th, { up = 'websocket', auth = {} } = {}) => {
      const tk = await signTicket(t.env, id, thread, t.now, auth);
      return J(await call(t.env, new Request('https://w.example/chat/ws?ticket=' + tk, { headers: up ? { Upgrade: up } : {} })));
    };
    const good = { dev: tim.dev };
    expect((await J(await call(t.env, new Request('https://w.example/chat/ws')))).error).toBe('signin');
    expect((await ws(tim.id, th, { up: null, auth: good })).status).toBe(426);
    expect((await ws('f'.repeat(32))).error).toBe('signin');
    expect((await ws(tim.id, th, { auth: { dev: 'devOTHER' + 'A'.repeat(12) } })).error).toBe('device_removed');
    expect((await ws(tim.id, th, { auth: { ...good, exp: 1 } })).error).toBe('signin');
    expect((await ws(tim.id, 'th_' + 'z'.repeat(20), { auth: good })).error).toBe('not_found');
    const eve = await member(t, 'Eve');
    expect((await ws(eve.id, th, { auth: { dev: eve.dev } })).error).toBe('not_found');
    await admin(t, 'POST', '/chat/admin/ban', { handle: ann.handle });
    expect((await ws(ann.id, th, { auth: { dev: ann.dev } })).error).toBe('banned');
    const a = await getAccount(t.env, tim.id);
    a.paid_until = null; a.trial_end = null;
    await putAccount(t.env, a, t.now);
    expect((await ws(tim.id, th, { auth: good })).error).toBe('pass_required');
  });
  it('membership rules and a failing plug-in verifier', async () => {
    expect(memberBlock({}, null, 1)).toBe('pass_required');
    expect(memberBlock({}, { revoked: true, app_paid_until: 9 }, 1)).toBe('pass_required');
    expect(memberBlock({}, { trial_end: 9 }, 1)).toBe('paid_only');
    expect(memberBlock({ SOCIAL_CHAT_TRIAL: 'true' }, { trial_end: 9 }, 1)).toBeNull();
    registerAppSessionVerifier(async (env, tok) => { if (tok === 'boom') throw new Error('x'); return null; });
    registerAppSessionVerifier('not a function');
    const t = chatEnv();
    expect(await chatPrincipal(t.env, req('GET', '/chat/me', { token: 'boom' }), t.now)).toEqual({ status: 401, error: 'signin' });
    expect(await socketCheck(t.env, { s: 'gone-session' }, { id: 'x', app_paid_until: t.now + 1 }, t.now)).toEqual({ code: 4002, reason: 'reauth' });
  });
});

describe('admin routes', () => {
  it('hidden without the exact token, with a short configured token, or on unknown paths', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: ADMIN });
    for (const tok of [null, 'wrong', ADMIN + 'x', ADMIN.slice(0, -1)]) expect((await admin(t, 'GET', '/chat/admin/reports', null, tok)).status, String(tok)).toBe(404);
    for (const [m, p] of [['GET', '/chat/admin/ban'], ['PUT', '/chat/admin/ban'], ['POST', '/chat/admin/nope'], ['POST', '/chat/admin/reports'], ['POST', '/chat/admin/close-report']]) expect((await admin(t, m, p)).status, p).toBe(404);
    t.env.CHAT_ADMIN_TOKEN = 'short';
    expect((await admin(t, 'GET', '/chat/admin/reports', null, 'short')).status).toBe(404);
  });
  it('reports can be listed and closed', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: ADMIN });
    const { tim, ann, th, path } = await pair(t);
    await say(t, tim, path, 'hello');
    const { report_id } = await post(t, ann, '/chat/reports', { thread_id: th, reason: 'spam' });
    expect((await admin(t, 'GET', '/chat/admin/reports')).reports).toMatchObject([{ id: report_id, reason: 'spam', snapshot: [{ body: 'hello' }] }]);
    expect(await admin(t, 'POST', '/chat/admin/close-report', { report_id })).toEqual({ status: 200, ok: true });
    expect((await admin(t, 'GET', '/chat/admin/reports?status=open')).reports).toEqual([]);
    expect((await admin(t, 'GET', '/chat/admin/reports?status=closed')).reports).toHaveLength(1);
  });
  it('bans: by account id, for some days, bad lengths refused, unknown member', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: ADMIN });
    const tim = await member(t, 'Tim');
    for (const days of ['x', 0, -1, 3651]) expect((await admin(t, 'POST', '/chat/admin/ban', { account_id: tim.id, days })).error, String(days)).toBe('bad_request');
    expect((await admin(t, 'POST', '/chat/admin/ban', { handle: 'Nobody#1234' })).error).toBe('not_found');
    expect((await admin(t, 'POST', '/chat/admin/ban', { account_id: 'short' })).error).toBe('not_found');
    expect((await admin(t, 'POST', '/chat/admin/ban', { account_id: tim.id, days: 2, reason: 'spam' })).until).toBe(t.now + 2 * DAY);
    expect((await get(t, tim, '/chat/me')).error).toBe('banned');
    t.advance(2 * DAY);
    expect((await get(t, tim, '/chat/me')).can_chat).toBe(true);
    await chatCron(t.env, t.now + 1);
    expect(t.db.raw.prepare('SELECT COUNT(*) n FROM chat_bans').get().n).toBe(0);
  });
  it('moderating a message: remove blanks it for both; release only works on held ones', async () => {
    const t = chatEnv({ CHAT_ADMIN_TOKEN: ADMIN });
    const { tim, ann, path } = await pair(t);
    const { message } = await say(t, tim, path, 'rude words');
    for (const message_id of [undefined, 'x', 1.5]) expect((await admin(t, 'POST', '/chat/admin/remove', { message_id })).error).toBe('bad_request');
    expect((await admin(t, 'POST', '/chat/admin/remove', { message_id: 999 })).error).toBe('not_found');
    expect((await admin(t, 'POST', '/chat/admin/release', { message_id: message.id })).error).toBe('bad_request');
    const c = await connect(t, ann, path);
    expect(await admin(t, 'POST', '/chat/admin/remove', { message_id: message.id })).toMatchObject({ ok: true, state: 'removed' });
    expect(c.last()).toMatchObject({ type: 'message', message: { state: 'removed', body: '' } });
    for (const m of [tim, ann]) expect((await get(t, m, path + '/messages')).messages[0]).toMatchObject({ state: 'removed', body: '' });
  });
  it('a held message whose thread vanished can not be released', async () => {
    const t = chatEnv();
    t.db.raw.prepare("INSERT INTO chat_messages (thread_id, sender_id, body, state, created_at) VALUES ('th_gone', 'a', 'x', 'held', 1)").run();
    expect((await S.moderateMessage(t.env, 1, 'release', t.now)).error).toBe('not_found');
  });
});

describe('storage races and deletion', () => {
  /** Make the next statement matching `re` fail once, after `before()` ran (as if another request won). */
  function failOnce(db, re, before) {
    const real = db.prepare.bind(db);
    let armed = true;
    db.prepare = (sql) => {
      if (!armed || !re.test(sql)) return real(sql);
      armed = false;
      return { bind: () => ({ run: async () => { if (before) before(); throw new Error('D1_ERROR: UNIQUE constraint failed'); } }) };
    };
  }
  it('two requests open the same thread: the loser gets the winner\'s thread', async () => {
    const t = chatEnv();
    const tim = await member(t, 'Tim'), ann = await member(t, 'Ann');
    const [a, b] = [tim.id, ann.id].sort();
    failOnce(t.db, /^INSERT INTO chat_threads/, () => t.db.raw.prepare("INSERT INTO chat_threads (id, a_id, b_id, listing_key, created_by, created_at) VALUES ('th_winnerwinnerwinner', ?, ?, '', ?, ?)").run(a, b, ann.id, t.now));
    expect(await post(t, tim, '/chat/threads', { handle: ann.handle })).toMatchObject({ status: 200, created: false, thread: { id: 'th_winnerwinnerwinner' } });
  });
  it('two sends with one client id: the loser gets the stored message; a real failure is a plain 500', async () => {
    const t = chatEnv();
    const { tim, th, path } = await pair(t);
    failOnce(t.db, /^INSERT INTO chat_messages/, () => t.db.raw.prepare("INSERT INTO chat_messages (thread_id, sender_id, body, client_id, created_at) VALUES (?, ?, 'first', 'client-0001', ?)").run(th, tim.id, t.now));
    expect((await say(t, tim, path, 'first', 'client-0001')).message.body).toBe('first');
    for (const id of [undefined, 'client-0002']) {
      failOnce(t.db, /^INSERT INTO chat_messages/);
      expect(await say(t, tim, path, 'x', id)).toEqual({ status: 500, error: 'server' });
    }
    failOnce(t.db, /^INSERT INTO chat_threads/);
    const eve = await member(t, 'Eve');
    expect(await post(t, tim, '/chat/threads', { handle: eve.handle })).toEqual({ status: 500, error: 'server' });
  });
  it('a member whose handle is gone reads as a former member and can not be written to', async () => {
    const t = chatEnv();
    const { tim, ann, path } = await pair(t);
    await say(t, ann, path, 'bye');
    t.db.raw.prepare('DELETE FROM chat_handles WHERE account_id = ?').run(ann.id);
    const { thread } = await get(t, tim, path);
    expect(thread).toMatchObject({ other: { handle: null, display_name: 'Former member', gone: true }, can_send: false, send_block: 'cannot_message' });
    expect((await get(t, tim, path + '/messages')).messages[0].sender).toBe('Former member');
    expect((await say(t, tim, path, 'hello?')).error).toBe('cannot_message');
  });
  it('deletion: a storage failure is reported so it can be retried; a dead socket layer does not stop it', async () => {
    const t = chatEnv();
    const { tim, ann } = await pair(t);
    const acct = await getAccount(t.env, tim.id);
    const boom = { ...t.env, CHAT_DB: { prepare: () => ({ bind: () => ({ all: async () => { throw new Error('D1_ERROR: overloaded'); } }) }) } };
    await expect(onAccountDeleted(boom, acct, t.now)).rejects.toThrow('overloaded');
    await afterAccountDeleted(boom, acct); // the second pass is best effort
    t.env.CHAT_THREAD = { idFromName: () => { throw new Error('DO down'); } };
    await onAccountDeleted(t.env, acct, t.now);
    expect(await getHandle(t.db, tim.id)).toBeNull();
    await afterAccountDeleted({}, acct);
    await onAccountDeleted({}, await getAccount(t.env, ann.id), t.now);
  });
  it('an existing thread with a banned member no longer opens; "replied only" shows as not sendable', async () => {
    const t = chatEnv();
    const { tim, ann, path } = await pair(t);
    await post(t, ann, '/chat/settings', { who_can_message: 'replied' });
    expect((await get(t, tim, path)).thread).toMatchObject({ can_send: false, send_block: 'cannot_message' });
    expect((await say(t, tim, path, 'hi')).error).toBe('cannot_message');
    await say(t, ann, path, 'hello'); // Ann wrote first: now Tim may answer
    expect((await get(t, tim, path)).thread.can_send).toBe(true);
    expect((await say(t, tim, path, 'hi')).status).toBe(200);
    await S.ban(t.env, ann.id, {}, t.now);
    expect((await post(t, tim, '/chat/threads', { handle: ann.handle })).error).toBe('no_such_member');
    expect((await get(t, tim, path)).thread.other.gone).toBe(true);
  });
  it('a report that loses a race at the daily limit is undone', async () => {
    const t = chatEnv();
    const { ann, th } = await pair(t);
    t.db.jitter = true;
    const [{ n }] = LIMITS.report;
    const ins = t.db.raw.prepare("INSERT INTO chat_reports (id, reporter_id, reported_id, thread_id, reason, snapshot, created_at) VALUES (?, ?, 'b', 'c', 'spam', '[]', ?)");
    for (let i = 0; i < n - 1; i++) ins.run('r' + i, ann.id, t.now);
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => post(t, ann, '/chat/reports', { thread_id: th, reason: 'spam' })));
    expect(rs.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    expect(t.db.raw.prepare('SELECT COUNT(*) n FROM chat_reports WHERE reporter_id = ?').get(ann.id).n).toBeLessThanOrEqual(n);
  });
  it('hourly cleanup: old reports and limits go, recent ones stay; off = nothing', async () => {
    const t = chatEnv();
    const ins = t.db.raw.prepare("INSERT INTO chat_reports (id, reporter_id, reported_id, thread_id, reason, snapshot, created_at) VALUES (?, 'a', 'b', 'c', 'spam', '[]', ?)");
    ins.run('old', t.now - REPORT_KEEP_DAYS * DAY - 1); ins.run('new', t.now - REPORT_KEEP_DAYS * DAY + 1);
    const ids = () => t.db.raw.prepare('SELECT id FROM chat_reports ORDER BY id').all().map((r) => r.id);
    await chatCron({ ...t.env, SOCIAL_CHAT: 'off' }, t.now);
    expect(ids()).toEqual(['new', 'old']);
    await chatCron(t.env, t.now);
    expect(ids()).toEqual(['new']);
  });
});

describe('the thread object', () => {
  const ctx = () => ({ list: [], acceptWebSocket(w) { this.list.push(w); }, getWebSockets() { return this.list; } });
  it('internal requests: not an upgrade, missing identity, broken auth header, unknown path', async () => {
    const t = chatEnv();
    const c = ctx();
    const o = new ChatThread(c, t.env);
    const go = (path, headers = {}, method = 'GET') => o.fetch(new Request('https://chat-do' + path, { method, headers }));
    expect((await go('/connect')).status).toBe(426);
    expect((await go('/connect', { Upgrade: 'websocket' })).status).toBe(400);
    expect((await go('/broadcast')).status).toBe(404);
    expect((await go('/other')).status).toBe(404);
    for (const h of [undefined, '{', 'null']) {
      const r = await go('/connect', { Upgrade: 'WebSocket', 'X-Chat-Account': 'a', 'X-Chat-Thread': 'th_x', ...(h ? { 'X-Chat-Auth': h } : {}) });
      expect(r.status).toBe(200);
      expect(c.list.at(-1).att).toEqual({ account: 'a', thread: 'th_x', d: null, s: null, x: null });
      expect(r.webSocket.last()).toEqual({ type: 'hello', thread_id: 'th_x', last_id: 0 });
    }
  });
  it('frames that are not valid requests get an error, not a crash or a close', async () => {
    const t = chatEnv();
    const { tim, th, path } = await pair(t);
    const c = await connect(t, tim, path);
    for (const f of ['{', 'null', '5', '"x"', '[]', '{}', '{"type":"dance"}', 'x'.repeat(16001)]) {
      const n = c.frames().length;
      await frame(t, th, tim, f);
      expect(c.frames().length, f.slice(0, 20)).toBe(n + 1);
      expect(c.last(), f.slice(0, 20)).toEqual({ type: 'error', error: 'bad_request' });
    }
    await t.ns.object(th).webSocketMessage(server(t, th, tim), new ArrayBuffer(4)); // a binary frame
    expect(c.last()).toEqual({ type: 'error', error: 'bad_request' });
    for (const f of [PING, '{ "type": "ping" }']) { await frame(t, th, tim, f); expect(c.last()).toEqual({ type: 'pong' }); }
    expect(server(t, th, tim).closed).toBeNull();
  });
  it('reads over the socket: bad numbers, a ban, no handle, a thread that is gone', async () => {
    const t = chatEnv();
    const { tim, ann, th, path } = await pair(t);
    const c = await connect(t, ann, path), other = await connect(t, tim, path);
    const { message } = await say(t, tim, path, 'hi');
    await frame(t, th, ann, { type: 'read', up_to: 'x' });
    expect(c.last()).toMatchObject({ type: 'error', error: 'bad_request', status: 400 });
    await frame(t, th, ann, { type: 'read', up_to: message.id });
    expect(other.last()).toEqual({ type: 'read', up_to: message.id });
    t.db.raw.prepare('DELETE FROM chat_handles WHERE account_id = ?').run(ann.id);
    await frame(t, th, ann, { type: 'read', up_to: 1 });
    expect(c.last()).toMatchObject({ error: 'handle_required', status: 409 });
    await claimHandle(t.db, ann.id, 'Ann', t.now);
    t.db.raw.prepare('DELETE FROM chat_threads').run();
    await frame(t, th, ann, { type: 'read', up_to: 1 });
    expect(server(t, th, ann).closed).toEqual({ code: 4004, reason: 'not_found' });
  });
  it('a ban during a live chat answers the next send and closes the socket', async () => {
    const t = chatEnv();
    const { tim, th, path } = await pair(t);
    const c = await connect(t, tim, path);
    await S.ban(t.env, tim.id, {}, t.now);
    await frame(t, th, tim, { type: 'send', body: 'hi', client_id: 'client-0001' });
    expect(c.last()).toMatchObject({ type: 'error', error: 'banned', status: 403, client_id: 'client-0001' });
    expect(server(t, th, tim).closed).toEqual({ code: 4003, reason: 'banned' });
  });
  it('a rate-limited send says how long to wait; storage trouble is a plain server error', async () => {
    const t = chatEnv();
    const { tim, th, path } = await pair(t);
    const c = await connect(t, tim, path);
    for (let i = 0; i < LIMITS.msg[0].n; i++) await frame(t, th, tim, { type: 'send', body: 'm' + i });
    expect(c.last()).toMatchObject({ type: 'ack', client_id: null });
    await frame(t, th, tim, { type: 'send', body: 'too many' });
    expect(c.last()).toMatchObject({ error: 'rate_limited', status: 429, retry_after: 60 });
    expect(c.last().message).toBeTruthy();
    t.env.CHAT_DB = { prepare() { throw new Error('D1_ERROR: secret detail'); } };
    await frame(t, th, tim, { type: 'send', body: 'x' });
    expect(c.last()).toEqual({ type: 'error', error: 'server' });
  });
  it('chat switched off closes sockets at their next frame, in either direction', async () => {
    const t = chatEnv();
    const { tim, ann, th, path } = await pair(t);
    await connect(t, tim, path); await connect(t, ann, path);
    t.env.SOCIAL_CHAT = 'off';
    await frame(t, th, tim, { type: 'send', body: 'x' });
    expect(server(t, th, tim).closed).toEqual({ code: 4003, reason: 'chat_off' });
    await notifyThread(t.env, th, { to: { [ann.id]: [{ type: 'x' }] } });
    expect(server(t, th, ann).closed).toEqual({ code: 4003, reason: 'chat_off' });
  });
  it('fan-out survives broken sockets and a storage hiccup; "*" closes everyone with the default code', async () => {
    const t = chatEnv();
    const { tim, ann, th, path } = await pair(t);
    await connect(t, tim, path); const good = await connect(t, ann, path);
    const o = t.ns.object(th);
    const noAtt = new FakeSocket(); noAtt.deserializeAttachment = () => { throw new Error('gone'); };
    const deaf = new FakeSocket(); deaf.att = { account: ann.id, thread: th, d: ann.dev, s: null, x: null };
    deaf.send = () => { throw new Error('closed'); }; deaf.close = () => { throw new Error('closed'); };
    o.ctx.sockets.unshift(noAtt, deaf);
    expect(await o.fanout({ to: { [ann.id]: [{ type: 'x' }] } })).toBe(1);
    expect(good.last()).toEqual({ type: 'x' });
    const real = t.env.ACCOUNTS;
    t.env.ACCOUNTS = { get: async () => { throw new Error('KV'); } };
    expect(await o.fanout({ to: { [ann.id]: [{ type: 'y' }] } })).toBe(0);
    expect(server(t, th, ann).closed).toBeNull();
    t.env.ACCOUNTS = real;
    expect(await o.fanout({ close: { account: '*' } })).toBe(0);
    for (const m of [tim, ann]) expect(server(t, th, m).closed).toEqual({ code: 4003, reason: 'closed' });
    expect(await o.fanout({})).toBe(0);
  });
  it('socket housekeeping: no identity, close codes that can not be echoed, errors', async () => {
    const t = chatEnv();
    const o = new ChatThread(ctx(), t.env);
    const ws = () => new FakeSocket();
    const a = ws(); await o.webSocketMessage(a, '{}'); expect(a.closed).toEqual({ code: 4001, reason: 'signin' });
    for (const [code, want] of [[1005, 1000], [1006, 1000], [1001, 1001]]) { const s = ws(); await o.webSocketClose(s, code, 'r'); expect(s.closed.code).toBe(want); }
    const e = ws(); await o.webSocketError(e); expect(e.closed.code).toBe(1011);
    const bad = { close() { throw new Error('x'); } };
    await o.webSocketClose(bad, 1000, ''); await o.webSocketError(bad);
    expect(new ChatThread({ setWebSocketAutoResponse() { throw new Error('old runtime'); } }, t.env)).toBeTruthy();
    expect(new FakePair()[0]).toBeTruthy();
  });
});
