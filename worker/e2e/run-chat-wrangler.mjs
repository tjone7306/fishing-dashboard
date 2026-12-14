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
      SOCIAL_CHAT: 'on', SOCIAL_CHAT_TRIAL: 'true', SOCIAL_APP_ACCOUNTS: 'on', HMAC_SECRET: 'e2e-local-hmac-not-real-0123456789' },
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
    ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    return { ws, frames, wait: async (pred) => { for (let i = 0; i < 50; i++) { const f = frames.find(pred); if (f) return f; await sleep(50); } return null; } };
  }
  const st = await socket(tim);
  const sa = await socket(ann);
  check(!!(await st.wait((f) => f.type === 'hello')), 'WebSocket upgrade through the Worker to the Durable Object, hello frame');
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
