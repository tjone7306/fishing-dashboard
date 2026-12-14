// Chat smoke test in local `wrangler dev` (workerd + miniflare): the REAL ChatThread Durable Object with
// WebSocket hibernation and a REAL local D1 (the migration in worker/migrations applied to a throwaway
// folder). No Cloudflare login, nothing deployed, no remote D1. Emails go to the local mock only.
//   cd worker && npm run e2e:chat
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { unstable_dev } from 'wrangler';
import { startStripeMock } from './stripe-mock.mjs';
import { makeClient } from './scenario.mjs';
import { E2E_TEST_ENV } from './env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
process.env.WRANGLER_SEND_METRICS = 'false';
const persist = mkdtempSync(path.join(tmpdir(), 'b4u-chat-e2e-'));
// Local only: --local + --persist-to a temp folder. Never --remote.
execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'CHAT_DB', '--local', '--persist-to', persist], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, CI: '1' } });

const mock = await startStripeMock({ priceId: E2E_TEST_ENV.STRIPE_PRICE_ID, webhookSecret: E2E_TEST_ENV.STRIPE_WEBHOOK_SECRET });
let dev, failed = 0, passed = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); ok ? passed++ : failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  dev = await unstable_dev(path.join(ROOT, 'src/index.js'), {
    config: path.join(ROOT, 'wrangler.toml'), local: true, persistTo: persist, ip: '127.0.0.1',
    vars: { ...E2E_TEST_ENV, RESEND_API_BASE: mock.url, TURNSTILE_API_BASE: mock.url, STRIPE_API_BASE: mock.url,
      SOCIAL_CHAT: 'on', SOCIAL_CHAT_TRIAL: 'true', SOCIAL_APP_ACCOUNTS: 'on', HMAC_SECRET: 'e2e-local-hmac-not-real-0123456789',
      CHAT_ADMIN_TOKEN: 'e2e-local-admin-not-real-0123456789' },
    logLevel: 'warn', experimental: { disableExperimentalWarning: true, testMode: true },
  });
  const base = `http://${dev.address}:${dev.port}`;
  const W = makeClient(base);
  console.log(`wrangler dev (local) on ${base}`);

  async function member(email, name, dev) {
    await W('POST', '/auth/start', { body: { email, turnstile: 'ok', intent: 'trial' } });
    const mails = (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === email);
    const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mails.at(-1).text)[1];
    const headers = { 'X-B4U-Device': dev };
    const token = (await W('POST', '/auth/confirm', { body: { nonce }, headers })).json.token;
    const m = { token, headers, call: (meth, p, body) => W(meth, p, { body, token, headers }) };
    await m.call('POST', '/account/profile', { screen_name: name });
    await m.call('POST', '/chat/settings', { age_confirmed: true });
    m.handle = (await m.call('POST', '/chat/handle', {})).json.handle;
    return m;
  }
  const tim = await member('tim.chat@example.com', 'Tim', 'devE2ECHATTIMxxxxxxxxxxx');
  const ann = await member('ann.chat@example.com', 'Ann', 'devE2ECHATANNxxxxxxxxxxx');
  check(/^Tim#\d{4}$/.test(tim.handle) && /^Ann#\d{4}$/.test(ann.handle), `handles claimed in real D1 (${tim.handle}, ${ann.handle})`);
  const th = (await tim.call('POST', '/chat/threads', { handle: ann.handle })).json.thread;
  check(th && /^th_/.test(th.id), 'thread started by handle');

  async function socket(m) {
    const tk = (await m.call('POST', `/chat/threads/${th.id}/ws-ticket`, {})).json;
    const ws = new WebSocket(tk.url.replace(/^wss?:\/\/[^/]+/, base.replace(/^http/, 'ws')));
    const frames = [];
    const out = { ws, frames, closed: null, url: tk.url };
    ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
    ws.addEventListener('close', (e) => { out.closed = { code: e.code, reason: e.reason }; });
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    out.wait = async (pred) => { for (let i = 0; i < 50; i++) { const f = frames.find(pred); if (f) return f; await sleep(50); } return null; };
    // local workerd can take a few seconds to finish a server-initiated close handshake
    out.waitClose = async () => { for (let i = 0; i < 300 && !out.closed; i++) await sleep(50); return out.closed; };
    return out;
  }
  const st = await socket(tim);
  const sa = await socket(ann);
  check(!!(await st.wait((f) => f.type === 'hello')), 'WebSocket upgrade through the Worker to the Durable Object, hello frame');
  const replay = await new Promise((res) => {
    const w = new WebSocket(st.url.replace(/^wss?:\/\/[^/]+/, base.replace(/^http/, 'ws')));
    w.addEventListener('open', () => { w.close(); res('opened'); });
    w.addEventListener('error', () => res('refused'));
    setTimeout(() => res('timeout'), 5000);
  });
  check(replay === 'refused', `a used ticket can't open a second socket (${replay})`);
  st.ws.send(JSON.stringify({ type: 'send', body: 'Fish are up shallow', client_id: 'c_e2e_000001' }));
  const ack = await st.wait((f) => f.type === 'ack');
  check(ack && ack.message.state === 'sent' && ack.message.mine === true, 'ws send stored in D1 and acked');
  const got = await sa.wait((f) => f.type === 'message');
  check(got && got.message.body === 'Fish are up shallow' && got.message.mine === false, 'other member receives it live');
  await ann.call('POST', `/chat/threads/${th.id}/messages`, { body: 'over http', client_id: 'c_e2e_000002' });
  check(!!(await st.wait((f) => f.type === 'message' && f.message.body === 'over http')), 'HTTP send fans out to open sockets');
  st.ws.send('{"type":"ping"}');
  check(!!(await st.wait((f) => f.type === 'pong')), 'ping -> pong (auto-response)');
  const hist = (await ann.call('GET', `/chat/threads/${th.id}/messages`)).json;
  check(hist.messages.map((m) => m.body).join('|') === 'Fish are up shallow|over http', 'history from D1');
  check((await tim.call('GET', '/chat/unread')).json.unread === 1, 'unread count');
  await ann.call('POST', '/chat/blocks', { thread_id: th.id });
  check(!!(await st.wait((f) => f.type === 'thread' && f.thread.can_send === false)), 'block pushes can_send:false live');
  st.ws.send(JSON.stringify({ type: 'send', body: 'hello?', client_id: 'c_e2e_000003' }));
  check(!!(await st.wait((f) => f.type === 'error' && f.error === 'cannot_message')), 'blocked ws send refused');
  st.ws.close(); sa.ws.close();

  // App account (src/app/): the app signs in with a 6-digit email code to Tim's web account and chats
  // with the SAME account and handle, using an app session token (real workerd crypto + KV).
  const appDev = { 'X-B4U-Device': 'devE2EAPPTIMxxxxxxxxxxxx' };
  const started = await W('POST', '/app/auth/email/start', { body: { email: 'tim.chat@example.com' }, headers: appDev });
  const codeMail = (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === 'tim.chat@example.com').at(-1);
  const code = /code: (\d{6})/.exec(codeMail.text)?.[1];
  const signed = (await W('POST', '/app/auth/email/verify', { body: { email: 'tim.chat@example.com', code }, headers: appDev })).json;
  check(started.status === 200 && /^as1\./.test(signed.token || '') && signed.linked === 'email' && signed.account.handle === tim.handle,
    'app email-code sign-in reaches the web account (same handle)');
  const appMe = (await W('GET', '/chat/me', { token: signed.token, headers: appDev })).json;
  check(appMe.handle === tim.handle, 'app session token accepted by /chat/me');
  const unblock = await ann.call('POST', '/chat/blocks/remove', { handle: tim.handle });
  const appSend = await W('POST', `/chat/threads/${th.id}/messages`, { body: { body: 'from the app', client_id: 'c_e2e_app_0001' }, token: signed.token, headers: appDev });
  check(unblock.status === 200 && appSend.status === 200 && appSend.json.message.sender === tim.handle, 'app session sends in the same thread as the web member');

  // ---- hardening (phase A3): authz, block both ways, ban switch, live sockets, limits, deletion ----
  const eve = await member('eve.chat@example.com', 'Eve', 'devE2ECHATEVExxxxxxxxxxx');
  const peek = await Promise.all([
    eve.call('GET', `/chat/threads/${th.id}`), eve.call('GET', `/chat/threads/${th.id}/messages`),
    eve.call('POST', `/chat/threads/${th.id}/messages`, { body: 'let me in' }), eve.call('POST', `/chat/threads/${th.id}/ws-ticket`, {}),
    eve.call('POST', `/chat/threads/${th.id}/read`, { up_to: 1 }), eve.call('POST', '/chat/reports', { thread_id: th.id, reason: 'spam' }),
  ]);
  check(peek.every((r) => r.status === 404), 'a third member gets 404 on every route of a thread she is not in');

  await ann.call('POST', '/chat/blocks', { handle: tim.handle });
  const annSend = await ann.call('POST', `/chat/threads/${th.id}/messages`, { body: 'x' });
  const timSend = await tim.call('POST', `/chat/threads/${th.id}/messages`, { body: 'x' });
  const timLook = await tim.call('GET', '/chat/handles/lookup?handle=' + encodeURIComponent(ann.handle));
  check(annSend.json.error === 'you_blocked' && timSend.json.error === 'cannot_message' && timLook.status === 404,
    'block works both ways (blocker and blocked can\'t send; lookup hides the blocker)');
  await ann.call('POST', '/chat/blocks/remove', { handle: tim.handle });

  const admin = (p, body) => W('POST', p, { body, headers: { Authorization: 'Bearer e2e-local-admin-not-real-0123456789' } });
  const sTim = await socket(tim);
  await admin('/chat/admin/ban', { handle: tim.handle, reason: 'e2e' });
  const banClose = await sTim.waitClose();
  const banned = await tim.call('GET', '/chat/me');
  check(banClose && banClose.code === 4003 && banned.status === 403 && banned.json.error === 'banned', `ban switch: open socket closed (${banClose && banClose.code}), chat answers 403 banned`);
  await admin('/chat/admin/unban', { handle: tim.handle });
  check((await tim.call('GET', '/chat/me')).status === 200, 'unban restores chat');

  // Ann's browser is bumped off the two-device list while its socket is open: it stops receiving at once
  const sAnn = await socket(ann);
  let annNew;
  for (const d of ['devE2EANNNEW1xxxxxxxxxxx', 'devE2EANNNEW2xxxxxxxxxxx']) {
    await W('POST', '/auth/start', { body: { email: 'ann.chat@example.com', turnstile: 'ok', intent: 'signin' } });
    const mails = (await (await fetch(mock.url + '/__mock/emails')).json()).filter((m) => m.to[0] === 'ann.chat@example.com');
    const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(mails.at(-1).text)[1];
    const headers = { 'X-B4U-Device': d };
    const token = (await W('POST', '/auth/confirm', { body: { nonce }, headers })).json.token;
    annNew = { token, headers, call: (meth, p, body) => W(meth, p, { body, token, headers }) };
  }
  await tim.call('POST', `/chat/threads/${th.id}/messages`, { body: 'are you still there?' });
  const bumped = await sAnn.waitClose();
  check(bumped && bumped.code === 4001 && !sAnn.frames.some((f) => f.type === 'message'), `a removed device's open socket is closed (${bumped && bumped.code} ${bumped && bumped.reason}) and gets nothing`);
  check((await ann.call('GET', '/chat/me')).json.error === 'device_removed', 'the removed device gets device_removed over HTTP too');

  const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => tim.call('POST', `/chat/threads/${th.id}/messages`, { body: 'burst ' + i })));
  const timTotal = (await annNew.call('GET', `/chat/threads/${th.id}/messages?limit=100`)).json.messages.filter((m) => m.sender === tim.handle).length;
  check(burst.some((r) => r.status === 429) && timTotal <= 20, `parallel burst of 30 stays within 20 a minute in real D1 (${timTotal} stored)`);

  const sTim2 = await socket(tim);
  const del = await tim.call('POST', '/account/delete', { confirm: true });
  const delClose = await sTim2.waitClose();
  const after = (await annNew.call('GET', `/chat/threads/${th.id}/messages?limit=100`)).json.messages;
  const gone = (await annNew.call('GET', `/chat/threads/${th.id}`)).json.thread;
  check(del.status === 200 && delClose && delClose.code === 4001 && gone.other.gone === true
    && after.filter((m) => m.sender === 'Former member').every((m) => m.body === '' && m.state === 'removed')
    && !after.some((m) => m.sender === tim.handle),
  'deletion: socket closed, messages blanked, the other side sees Former member');
  check((await W('GET', '/chat/me', { token: signed.token, headers: appDev })).status === 401, "deletion ends the account's app session too");
} catch (e) {
  console.error(e);
  failed++;
} finally {
  if (dev) await dev.stop();
  await mock.close?.();
  rmSync(persist, { recursive: true, force: true });
}
console.log(`\nchat wrangler e2e: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
