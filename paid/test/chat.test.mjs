// 1:1 member chat, web client (paid/js/chat-core.js, chat.js, chat-boot.js; docs/chat-api.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch (e) { console.error('chat.test: jsdom missing. Run: cd paid/test && npm install'); }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');

globalThis.__B4U_CHAT_NO_AUTORUN = true;
const { PAID_CONFIG } = await import('../js/paid-config.js');
const C = await import('../js/chat-core.js');
const { shouldLoad } = await import('../js/chat-boot.js');
const { mountChat } = await import('../js/chat.js');

const ON = { ...PAID_CONFIG, SOCIAL_CHAT: true, WORKER_BASE: 'https://w.example' };
const ok = (body) => ({ ok: true, status: 200, body });
const no = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

// ---------- flags ----------
test('ships OFF everywhere, with the release gate next to each flag', () => {
  assert.equal(PAID_CONFIG.SOCIAL_CHAT, false);
  assert.equal(C.chatOn(PAID_CONFIG), false);
  assert.equal(shouldLoad(PAID_CONFIG), false);
  assert.equal(shouldLoad({ SOCIAL_CHAT: true, WORKER_BASE: '' }), false, 'local demo mode: no Worker, no chat');
  assert.equal(shouldLoad(ON), true);
  assert.match(read('paid/js/paid-config.js'), /CHAT RELEASE GATE[\s\S]*SOCIAL_CHAT: false/);
  assert.match(read('worker/wrangler.toml'), /CHAT RELEASE GATE[\s\S]*^SOCIAL_CHAT = "off"/m);
  assert.match(read('docs/chat-api.md'), /CHAT RELEASE GATE/);
  for (const f of ['paid/pass.html', 'paid/bite.html', 'paid/3d.html']) assert.match(read(f), /<script type="module" src="\.\/js\/chat-boot\.js"><\/script>/, f);
});

test('flag off: mountChat changes nothing and makes no request', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(read('paid/bite.html'));
  const before = dom.window.document.body.innerHTML;
  let calls = 0;
  const api = new Proxy({}, { get: () => async () => { calls++; return ok({}); } });
  assert.equal(await mountChat(dom.window.document, { config: PAID_CONFIG, api, signedIn: true }), null);
  assert.equal(await mountChat(dom.window.document, { config: ON, api, signedIn: false }), null, 'signed out: nothing');
  assert.equal(calls, 0);
  assert.equal(dom.window.document.body.innerHTML, before);
});

test('not allowed to chat (trial while trials are off, banned): stays invisible', { skip: !JSDOM }, async () => {
  const dom = new JSDOM(read('paid/bite.html'));
  const before = dom.window.document.body.innerHTML;
  const api = { me: async () => no(403, 'paid_only') };
  assert.equal(await mountChat(dom.window.document, { config: ON, api, signedIn: true }), null);
  assert.equal(dom.window.document.body.innerHTML, before);
});

// ---------- pure helpers ----------
test('words, handles, times, badge', () => {
  assert.equal(C.errorText({ status: 429, body: { error: 'rate_limited' } }), 'Slow down a little. Try again in a moment.');
  assert.equal(C.errorText({ status: 422, body: { error: 'message_rejected', message: 'Server words' } }), 'Server words');
  assert.equal(C.errorText({ status: 0, body: {} }), "You're offline. We'll keep trying.");
  assert.match(C.errorText({ status: 500, body: { error: 'whatever' } }), /Something went wrong/);
  assert.deepEqual(C.splitHandle('Big Bass#0042'), { name: 'Big Bass', disc: '0042' });
  assert.equal(C.splitHandle('Tim'), null);
  assert.equal(C.looksLikeHandle(' Tim#4821 '), true);
  assert.equal(C.looksLikeHandle('Tim#48'), false);
  assert.equal(C.unreadLabel(0), '');
  assert.equal(C.unreadLabel(7), '7');
  assert.equal(C.unreadLabel(150), '99+');
  const now = Date.UTC(2026, 11, 13, 19, 30); // 12:30 PM Arizona
  assert.equal(C.shortTime(Date.UTC(2026, 11, 13, 16, 41), now, 'America/Phoenix'), '9:41 AM');
  assert.equal(C.shortTime(Date.UTC(2026, 11, 12, 16, 0), now, 'America/Phoenix'), 'Yesterday');
  assert.equal(C.shortTime(Date.UTC(2026, 11, 9, 16, 0), now, 'America/Phoenix'), 'Wed');
  assert.equal(C.shortTime(Date.UTC(2026, 11, 1, 16, 0), now, 'America/Phoenix'), 'Dec 1');
  assert.match(C.newClientId(), /^c_[0-9a-f]{24}$/);
  assert.equal(C.charCount('🐟🐟'), 2);
});

test('mergeMessages: unique by id, pending replaced by its ack, order kept', () => {
  let l = C.mergeMessages([], [{ id: 2, body: 'b' }, { id: 1, body: 'a' }]);
  l = C.mergeMessages(l, []).concat([{ id: 0, client_id: 'c_x', body: 'p', state: 'pending' }]);
  l = C.mergeMessages(l, [{ id: 3, body: 'c' }]);
  assert.deepEqual(l.map((m) => m.body), ['a', 'b', 'c', 'p']);
  l = C.mergeMessages(l, [{ id: 4, body: 'p', client_id: 'c_x', mine: true }, { id: 2, body: 'b2' }]);
  assert.deepEqual(l.map((m) => m.body), ['a', 'b2', 'c', 'p']);
  assert.equal(l.at(-1).id, 4);
  assert.equal(C.newestId(l), 4);
  assert.equal(C.newestTheirs([{ id: 5, mine: false, state: 'sent' }, { id: 6, mine: true, state: 'sent' }, { id: 7, mine: false, state: 'held' }]), 5);
});

test('backoff: 1 s doubling to 30 s with up to 30% jitter', () => {
  assert.equal(C.backoffMs(0, () => 0), 1000);
  assert.equal(C.backoffMs(1, () => 0), 2000);
  assert.equal(C.backoffMs(3, () => 0), 8000);
  assert.equal(C.backoffMs(10, () => 0), 30000);
  assert.equal(C.backoffMs(10, () => 1), 39000);
});

// ---------- LiveThread ----------
class FakeWS {
  static all = [];
  constructor(url) { this.url = url; this.sent = []; FakeWS.all.push(this); }
  send(s) { this.sent.push(s); }
  close(code) { this.closedWith = code; }
  open() { this.onopen && this.onopen(); }
  frame(f) { this.onmessage({ data: JSON.stringify(f) }); }
  drop(code = 1006, reason = '') { this.onclose({ code, reason }); }
}
function fakeTimers() {
  const q = [];
  return {
    q,
    setTimeout: (fn, ms) => { q.push({ fn, ms }); return q.length; },
    clearTimeout: () => {},
    setInterval: () => 1, clearInterval: () => {},
    async runNext() { const t = q.shift(); await t.fn(); return t.ms; },
  };
}
function fakeApi(over = {}) {
  const log = [];
  const base = {
    messages: async (id, q = {}) => { log.push(['messages', q]); return ok({ messages: q.after ? [{ id: 12, body: 'missed', mine: false, state: 'sent' }] : [{ id: 10, body: 'hi', mine: false, state: 'sent' }], has_more: false }); },
    ticket: async () => { log.push(['ticket']); return ok({ url: 'wss://w.example/chat/ws?ticket=t' }); },
    send: async (id, body, cid) => { log.push(['send', body, cid]); return ok({ message: { id: 20, body, client_id: cid, mine: true, state: 'sent' } }); },
    read: async (id, up) => { log.push(['read', up]); return ok({ ok: true, unread: 0 }); },
  };
  return { api: { ...base, ...over }, log };
}

test('LiveThread: first page, connect, hello catch-up, live frames, ws send + ack', async () => {
  FakeWS.all = [];
  const { api, log } = fakeApi();
  const states = [];
  let shown = [];
  const lt = new C.LiveThread('th_x', { api, WebSocket: FakeWS, timers: fakeTimers(), onMessages: (m) => { shown = m; }, onState: (s) => states.push(s) });
  await lt.start();
  await settle();
  const ws = FakeWS.all[0];
  assert.equal(ws.url, 'wss://w.example/chat/ws?ticket=t');
  ws.open();
  assert.equal(states.at(-1), 'live');
  ws.frame({ type: 'hello', last_id: 12 });
  await settle();
  assert.deepEqual(log.filter((l) => l[0] === 'messages').map((l) => l[1]), [{}, { after: 10 }]);
  assert.deepEqual(shown.map((m) => m.body), ['hi', 'missed']);
  ws.frame({ type: 'message', message: { id: 13, body: 'live', mine: false, state: 'sent' } });
  assert.equal(shown.at(-1).body, 'live');
  const r = await lt.send('hello there', 'c_abcdefgh01');
  assert.equal(r.via, 'ws');
  assert.equal(shown.at(-1).state, 'pending');
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'send', body: 'hello there', client_id: 'c_abcdefgh01' });
  ws.frame({ type: 'ack', client_id: 'c_abcdefgh01', message: { id: 14, body: 'hello there', client_id: 'c_abcdefgh01', mine: true, state: 'sent' } });
  assert.deepEqual(shown.map((m) => m.id), [10, 12, 13, 14]);
  assert.equal(await lt.markRead(), true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'read', up_to: 13 });
  ws.frame({ type: 'error', client_id: 'c_nope_0001', error: 'rate_limited' });
  lt.stop();
  assert.equal(ws.closedWith, 1000);
});

test('LiveThread: reconnects with backoff after a drop, stops on final close codes, HTTP when offline', async () => {
  FakeWS.all = [];
  const { api, log } = fakeApi();
  const timers = fakeTimers();
  const states = [];
  let shown = [];
  const lt = new C.LiveThread('th_x', { api, WebSocket: FakeWS, timers, rand: () => 0, onMessages: (m) => { shown = m; }, onState: (s, c) => states.push(c ? `${s}:${c}` : s) });
  await lt.start();
  FakeWS.all[0].open();
  FakeWS.all[0].drop(1006);
  assert.equal(states.at(-1), 'offline');
  // offline send goes over HTTP with a client id
  const r = await lt.send('while offline', 'c_offline_001');
  assert.equal(r.via, 'http');
  assert.deepEqual(log.find((l) => l[0] === 'send'), ['send', 'while offline', 'c_offline_001']);
  assert.equal(shown.at(-1).id, 20);
  assert.equal(await timers.runNext(), 1000);
  assert.equal(FakeWS.all.length, 2, 'fresh ticket + socket');
  FakeWS.all[1].drop(1006);
  assert.equal(await timers.runNext(), 2000, 'doubles');
  FakeWS.all[2].open();
  FakeWS.all[2].drop(1006);
  assert.equal(await timers.runNext(), 1000, 'reset after a good connection');
  FakeWS.all[3].drop(4003);
  assert.equal(states.at(-1), 'closed:pass_required');
  assert.equal(timers.q.length, 0, 'no retry after a final close');
});

test('LiveThread: 4002 reauth reconnects at once with a fresh ticket; a final close shows the server reason', async () => {
  FakeWS.all = [];
  const { api } = fakeApi();
  const timers = fakeTimers();
  const states = [];
  const lt = new C.LiveThread('th_x', { api, WebSocket: FakeWS, timers, rand: () => 0, onMessages: () => {}, onState: (s, c) => states.push(c ? `${s}:${c}` : s) });
  await lt.start();
  FakeWS.all[0].open();
  FakeWS.all[0].drop(4002, 'reauth');
  assert.equal(states.at(-1), 'offline');
  assert.equal(await timers.runNext(), 1000);
  assert.equal(FakeWS.all.length, 2, 'fresh ticket + socket');
  FakeWS.all[1].open();
  FakeWS.all[1].drop(4001, 'device_removed');
  assert.equal(states.at(-1), 'closed:device_removed');
  assert.match(C.errorText({ body: { error: 'device_removed' } }), /another device/);
  assert.equal(timers.q.length, 0);
});

test('LiveThread: a refused HTTP send marks the bubble failed with plain words', async () => {
  const { api } = fakeApi({ send: async () => no(422, 'message_rejected') });
  let shown = [];
  const lt = new C.LiveThread('th_x', { api, WebSocket: null, timers: fakeTimers(), onMessages: (m) => { shown = m; } });
  await lt.start();
  await lt.send('bad words', 'c_bad_000001');
  assert.equal(shown.at(-1).state, 'failed');
  assert.match(shown.at(-1).failed, /community rules/);
});

// ---------- UI ----------
const ME = { handle: 'Tim#4821', screen_name: 'Tim', settings: { who_can_message: 'anyone', age_confirmed: true }, can_chat: true, blocked_reason: null, unread: 3, limits: { max_length: 1000 } };
const THREAD = {
  id: 'th_aaaaaaaaaaaaaaaaaaaa', other: { handle: 'Ann#1234', display_name: 'Ann', gone: false }, listing_id: null,
  last_message: { id: 10, body: '<img src=x onerror=alert(1)>', mine: false, state: 'sent', created_at: Date.UTC(2026, 11, 13, 16) },
  unread: 3, blocked_by_me: false, can_send: true, send_block: null, created_at: 1, updated_at: Date.UTC(2026, 11, 13, 16),
};
// Reconnect timers are recorded, never run (the ticket call fails in these tests, so a real timer would loop).
const QUIET_TIMERS = { setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {} };
function uiApi(over = {}) {
  const log = [];
  const rec = (name, fn) => async (...a) => { log.push([name, ...a]); return fn(...a); };
  const api = {
    me: rec('me', async () => ok(ME)),
    unread: rec('unread', async () => ok({ unread: 0, threads: 0 })),
    threads: rec('threads', async () => ok({ threads: [THREAD], has_more: false, next_before: null })),
    open: rec('open', async () => ok({ thread: THREAD, created: false })),
    thread: rec('thread', async () => ok({ thread: { ...THREAD, blocked_by_me: true, can_send: false, send_block: 'you_blocked' } })),
    messages: rec('messages', async () => ok({ messages: [{ id: 10, thread_id: THREAD.id, mine: false, sender: 'Ann#1234', body: '<img src=x onerror=alert(1)>', created_at: Date.UTC(2026, 11, 13, 16), state: 'sent' }], has_more: false })),
    ticket: rec('ticket', async () => no(503, 'chat_unavailable')),
    send: rec('send', async (id, body, cid) => ok({ message: { id: 11, thread_id: id, mine: true, sender: 'Tim#4821', body, client_id: cid, created_at: Date.UTC(2026, 11, 13, 17), state: 'sent' } })),
    read: rec('read', async () => ok({ ok: true, unread: 0 })),
    block: rec('block', async () => ok({ ok: true })),
    unblock: rec('unblock', async () => ok({ ok: true })),
    report: rec('report', async () => ok({ ok: true, report_id: 'rp_x' })),
    blocks: rec('blocks', async () => ok({ blocked: [] })),
    settings: rec('settings', async (s) => ok({ settings: { ...ME.settings, ...s } })),
    claimHandle: rec('claimHandle', async () => ok({ handle: 'Tim#4821' })),
    lookup: rec('lookup', async () => ok({ member: { handle: 'Ann#1234' } })),
  };
  for (const [k, fn] of Object.entries(over)) api[k] = rec(k, fn);
  return { api, log };
}
async function mounted(page = 'paid/bite.html', over = {}, html) {
  const dom = new JSDOM(html || read(page), { url: 'https://b4u.fish/paid/x.html' });
  dom.window.confirm = () => true;
  const { api, log } = uiApi(over);
  const timers = QUIET_TIMERS;
  const ui = await mountChat(dom.window.document, { config: ON, api, signedIn: true, timers, WebSocket: null, now: () => Date.UTC(2026, 11, 13, 19) });
  return { dom, d: dom.window.document, ui, api, log };
}

test('UI: Messages button with unread badge sits next to the signed-in name', { skip: !JSDOM }, async () => {
  const { d, ui } = await mounted();
  const note = d.getElementById('passnote');
  const btn = d.getElementById('b4u-chat-open');
  assert.equal(note.nextElementSibling, btn);
  assert.equal(btn.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(btn.getAttribute('aria-label'), 'Messages, 3 unread');
  assert.equal(d.querySelector('.b4u-chat-badge').textContent, '3');
  assert.equal(d.getElementById('b4u-chat').hidden, true);
  ui.setUnread(0);
  assert.equal(d.querySelector('.b4u-chat-btn .b4u-chat-badge').hidden, true);
});

test('UI: inbox -> thread; member text is never HTML; send; Escape closes and focus returns', { skip: !JSDOM }, async () => {
  const { d, log } = await mounted();
  const btn = d.getElementById('b4u-chat-open');
  btn.focus();
  btn.click();
  await settle();
  const panel = d.getElementById('b4u-chat');
  assert.equal(panel.hidden, false);
  assert.equal(panel.getAttribute('role'), 'dialog');
  assert.equal(panel.getAttribute('aria-modal'), 'true');
  const row = d.querySelector('.b4u-chat-trow');
  assert.match(row.getAttribute('aria-label'), /^Ann, 3 unread\. <img src=x onerror=alert\(1\)>\. \S/); // name, unread, preview, time
  assert.equal(d.querySelector('.b4u-chat-tprev').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(d.querySelectorAll('#b4u-chat img').length, 0);
  row.click();
  await settle();
  assert.equal(d.querySelector('.b4u-chat-title').textContent, 'Ann');
  assert.equal(d.querySelector('.b4u-chat-sub').textContent, 'Ann#1234');
  const logEl = d.querySelector('.b4u-chat-log');
  assert.equal(logEl.getAttribute('role'), 'log');
  assert.equal(d.querySelector('.b4u-chat-text').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(d.querySelectorAll('#b4u-chat img').length, 0);
  assert.deepEqual(log.find((l) => l[0] === 'read'), ['read', THREAD.id, 10], 'marks the thread read');
  assert.match(d.querySelector('.b4u-chat-conn').textContent, /Reconnecting|Connecting|not available/, 'no socket: says so, HTTP still works');
  const ta = d.getElementById('b4u-chat-text');
  ta.value = '  Fish were up shallow  ';
  ta.dispatchEvent(new d.defaultView.Event('input'));
  ta.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  const sent = log.find((l) => l[0] === 'send');
  assert.equal(sent[2], 'Fish were up shallow');
  assert.match(sent[3], /^c_/);
  assert.equal(ta.value, '');
  assert.deepEqual([...d.querySelectorAll('.b4u-chat-msg-row')].map((li) => li.classList.contains('mine')), [false, true]);
  // safety notice + contact link always visible
  assert.match(d.querySelector('.b4u-chat-safety').textContent, /Never share your address/);
  assert.match(d.querySelector('.b4u-chat-safety a').getAttribute('href'), /^mailto:/);
  panel.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.hidden, true);
  assert.equal(d.activeElement, btn);
});

test('UI: thread menu blocks (with confirm) and reports with a reason', { skip: !JSDOM }, async () => {
  const { d, ui, log } = await mounted();
  await ui.open();
  await ui.showThread(THREAD);
  await settle();
  const more = d.querySelector('[aria-label="Conversation options"]');
  more.click();
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  const items = [...d.querySelectorAll('.b4u-chat-menu [role=menuitem]')].map((b) => b.textContent);
  assert.deepEqual(items, ['Block', 'Report']);
  d.querySelector('.b4u-chat-menu [role=menuitem]').click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'block'), ['block', { thread_id: THREAD.id }]);
  assert.equal(d.getElementById('b4u-chat-text').disabled, true);
  assert.match(d.querySelector('.b4u-chat-note').textContent, /You blocked this member/);
  // per-message report
  ui.thread = THREAD; ui.applyThread(THREAD);
  ui.showReport(10);
  const form = d.querySelector('.b4u-chat-report');
  form.querySelector('input[value=harassment]').checked = true;
  d.getElementById('b4u-chat-rnote').value = 'kept messaging';
  form.dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'report')[1], { thread_id: THREAD.id, reason: 'harassment', block: true, message_id: 10, note: 'kept messaging' });
  assert.equal(d.querySelector('.b4u-chat-report'), null);
  assert.match(d.querySelector('#b4u-chat [role=status]:last-child').textContent, /report was sent/);
});

test('UI: setup walks through age then handle', { skip: !JSDOM }, async () => {
  let me = { ...ME, handle: null, can_chat: false, blocked_reason: 'age_required', settings: { who_can_message: 'anyone', age_confirmed: false } };
  const { d, ui, log } = await mounted('paid/bite.html', { me: async () => ok(me) });
  await ui.open();
  assert.match(d.querySelector('.b4u-chat-setup').textContent, /13 or older/);
  d.querySelector('.b4u-chat-setup button.primary').click();
  await settle();
  assert.match(d.querySelector('.b4u-chat-setup .b4u-chat-err').textContent, /tick the box/);
  d.getElementById('b4u-chat-age').checked = true;
  me = { ...me, blocked_reason: 'handle_required', settings: { who_can_message: 'anyone', age_confirmed: true } };
  d.querySelector('.b4u-chat-setup button.primary').click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'settings'), ['settings', { age_confirmed: true }]);
  assert.match(d.querySelector('.b4u-chat-setup').textContent, /Tim#4821/);
  me = { ...ME };
  d.querySelector('.b4u-chat-setup button.primary').click();
  await settle();
  assert.ok(log.find((l) => l[0] === 'claimHandle'));
  assert.ok(d.querySelector('.b4u-chat-trow'), 'inbox after setup');
});

test('UI: "Message" next to member handles; deep link #chat=; start by handle with friendly errors', { skip: !JSDOM }, async () => {
  const html = read('paid/bite.html').replace('<main>', '<main><p><span data-b4u-handle="Ann#1234">Ann#1234</span> <span data-b4u-handle="Tim#4821">me</span></p>');
  const { d, ui, log } = await mounted(null, { open: async (h) => (h === 'Nope#0000' ? no(404, 'no_such_member') : ok({ thread: THREAD, created: true })) }, html);
  const btns = d.querySelectorAll('.b4u-chat-msg');
  assert.equal(btns.length, 1, 'never on your own handle');
  assert.equal(btns[0].getAttribute('aria-label'), 'Message Ann#1234');
  btns[0].click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'open'), ['open', 'Ann#1234']);
  assert.equal(d.querySelector('.b4u-chat-title').textContent, 'Ann');
  await ui.showInbox();
  const input = d.getElementById('b4u-chat-to');
  input.value = 'not a handle';
  d.querySelector('.b4u-chat-new').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.match(d.getElementById('b4u-chat-to-err').textContent, /Name#1234/);
  input.value = 'Nope#0000';
  d.querySelector('.b4u-chat-new').dispatchEvent(new d.defaultView.Event('submit', { cancelable: true }));
  await settle();
  assert.match(d.getElementById('b4u-chat-to-err').textContent, /No member with that handle/);
  // deep link
  const dom2 = new JSDOM(read('paid/bite.html'), { url: 'https://b4u.fish/paid/bite.html#chat=Ann%231234' });
  const u2 = uiApi();
  await mountChat(dom2.window.document, { config: ON, api: u2.api, signedIn: true, WebSocket: null, timers: QUIET_TIMERS });
  await settle();
  assert.ok(u2.log.find((l) => l[0] === 'open' && l[1] === 'Ann#1234'));
});

test('UI: pass page gets a Messages section: handle, who can message me, blocked list', { skip: !JSDOM }, async () => {
  const { d, log } = await mounted('paid/pass.html', { blocks: async () => ok({ blocked: [{ handle: 'Spam#9999', display_name: 'Spam', since: 1 }] }) });
  const sec = d.querySelector('#profile-card .b4u-chat-settings');
  assert.ok(sec);
  assert.match(d.getElementById('b4u-chat-handle-line').textContent, /Your handle: Tim#4821/);
  const sel = d.getElementById('b4u-chat-who');
  assert.equal(sel.value, 'anyone');
  sel.value = 'replied';
  sel.dispatchEvent(new d.defaultView.Event('change'));
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'settings'), ['settings', { who_can_message: 'replied' }]);
  const det = sec.querySelector('details');
  det.open = true;
  det.dispatchEvent(new d.defaultView.Event('toggle'));
  await settle();
  const unb = sec.querySelector('[aria-label="Unblock Spam#9999"]');
  assert.ok(unb);
  unb.click();
  await settle();
  assert.deepEqual(log.find((l) => l[0] === 'unblock'), ['unblock', 'Spam#9999']);
  assert.equal(sec.querySelector('[aria-label="Unblock Spam#9999"]'), null);
});

test('chat CSS only targets chat-made elements', () => {
  const css = read('paid/css/paid.css');
  const chat = css.slice(css.indexOf('1:1 member chat'));
  for (const sel of chat.match(/^[^{}@/\n][^{}]*(?=\{)/gm) || []) {
    for (const part of sel.split(',')) assert.match(part.trim(), /b4u-chat|^(from|to)$|^\.(mine|theirs)/, part);
  }
});

// ---------- polish (phase A3) ----------
test('dayLabel: Today, Yesterday, weekday + date, year only when not this year', () => {
  const now = Date.UTC(2026, 11, 13, 19);
  assert.equal(C.dayLabel(now - 3600e3, now, 'UTC'), 'Today');
  assert.equal(C.dayLabel(now - 864e5, now, 'UTC'), 'Yesterday');
  assert.equal(C.dayLabel(Date.UTC(2026, 11, 5, 12), now, 'UTC'), 'Sat, Dec 5');
  assert.equal(C.dayLabel(Date.UTC(2025, 6, 4, 12), now, 'UTC'), 'Fri, Jul 4, 2025');
  assert.equal(C.dayKey(Date.UTC(2026, 11, 13, 1), 'UTC'), C.dayKey(Date.UTC(2026, 11, 13, 23), 'UTC'));
});

test('UI polish: day separators; the log is not re-read; a new incoming message is announced once', { skip: !JSDOM }, async () => {
  const old = { id: 5, thread_id: THREAD.id, mine: false, sender: 'Ann#1234', body: 'last week', created_at: Date.UTC(2026, 11, 5, 18), state: 'sent' };
  const today = { id: 10, thread_id: THREAD.id, mine: false, sender: 'Ann#1234', body: 'today', created_at: Date.UTC(2026, 11, 13, 18), state: 'sent' };
  const { d, ui } = await mounted('paid/bite.html', { messages: async () => ok({ messages: [old, today], has_more: false }) });
  await ui.open();
  await ui.showThread(THREAD);
  await settle();
  const log = d.querySelector('.b4u-chat-log');
  assert.equal(log.getAttribute('aria-live'), 'off');
  const days = [...d.querySelectorAll('.b4u-chat-day')].map((x) => x.textContent);
  assert.equal(days.length, 2);
  assert.equal(days[1], 'Today');
  const status = d.querySelector('.b4u-chat-sheet > .b4u-chat-sr[role="status"]');
  assert.equal(status.textContent, '', 'the first page is not announced');
  ui.renderMessages([old, today, { ...today, id: 11, body: 'bass on the point' }]);
  assert.equal(status.textContent, 'Ann: bass on the point');
  ui.renderMessages([old, today, { ...today, id: 11, body: 'bass on the point' }, { ...today, id: 12, mine: true, body: 'nice' }]);
  assert.equal(status.textContent, 'Ann: bass on the point', 'my own messages are not announced');
});

test('UI polish: empty inbox shows my handle with Copy; a failed load offers Try again', { skip: !JSDOM }, async () => {
  let fail = true;
  const { d, ui, log } = await mounted('paid/bite.html', { threads: async () => (fail ? no(503, 'chat_unavailable') : ok({ threads: [], has_more: false, next_before: null })) });
  await ui.open();
  await settle();
  const again = d.querySelector('.b4u-chat-again');
  assert.ok(again, 'Try again button');
  fail = false;
  again.click();
  await settle();
  assert.equal(log.filter((l) => l[0] === 'threads').length, 2);
  const empty = d.querySelector('.b4u-chat-welcome');
  assert.match(empty.textContent, /No conversations yet/);
  assert.match(empty.textContent, /Tim#4821/);
  assert.equal(empty.querySelector('.b4u-chat-copy').getAttribute('aria-label'), 'Copy your handle Tim#4821');
  assert.equal(d.activeElement, d.getElementById('b4u-chat-to'), 'focus goes to the handle box');
});

test('UI polish: thread menu arrow keys; cancelling a report returns focus to the composer', { skip: !JSDOM }, async () => {
  const { d, ui } = await mounted();
  await ui.open();
  await ui.showThread(THREAD);
  await settle();
  ui.toggleMenu(true);
  const items = [...d.querySelectorAll('.b4u-chat-menu [role="menuitem"]')];
  assert.equal(d.activeElement, items[0]);
  const key = (k) => d.activeElement.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: k, bubbles: true }));
  key('ArrowDown');
  assert.equal(d.activeElement, items[1]);
  key('ArrowDown');
  assert.equal(d.activeElement, items[0], 'wraps');
  key('End');
  assert.equal(d.activeElement, items[1]);
  items[1].click(); // Report
  const cancel = [...d.querySelectorAll('.b4u-chat-report button')].find((b) => b.textContent === 'Cancel');
  cancel.click();
  assert.equal(d.querySelector('.b4u-chat-report'), null);
  assert.equal(d.activeElement, d.getElementById('b4u-chat-text'));
});

test('CSS polish: no iOS focus zoom, safe areas, 44 px touch targets', () => {
  const css = read('paid/css/paid.css');
  assert.match(css, /\.b4u-chat-compose textarea, \.b4u-chat-new input \{ font-size: max\(16px, 1em\); \}/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.b4u-chat-icon \{ min-width: 44px; min-height: 44px;/);
});

// Marketplace "Message seller" hand-off (docs/SOCIAL-MARKET.md section 5): the market page opens the listing
// thread itself and fires b4u-chat:open-thread; chat shows it with a "Listing:" line. Plain threads unchanged.
test('UI: b4u-chat:open-thread opens a listing thread with its label; an empty detail just opens Messages', { skip: !JSDOM }, async () => {
  const { d, dom } = await mounted();
  const lt = { ...THREAD, id: 'th_listing_aaaaaaaaaaa', listing_id: 'ml_abcdefghijklmnop' };
  d.dispatchEvent(new dom.window.CustomEvent('b4u-chat:open-thread', { detail: { thread: lt, label: '<b>Shimano</b> reel' } }));
  await settle(10);
  assert.equal(d.getElementById('b4u-chat').hidden, false);
  assert.equal(d.querySelector('.b4u-chat-sub').textContent, 'Ann#1234 · Listing: <b>Shimano</b> reel');
  assert.equal(d.querySelector('.b4u-chat-sub b'), null, 'label is text, never HTML');
  // a plain thread keeps the old header
  d.dispatchEvent(new dom.window.CustomEvent('b4u-chat:open-thread', { detail: { thread: THREAD } }));
  await settle(10);
  assert.equal(d.querySelector('.b4u-chat-sub').textContent, 'Ann#1234');
  const m2 = await mounted();
  m2.d.dispatchEvent(new m2.dom.window.CustomEvent('b4u-chat:open-thread', { detail: {} }));
  await settle(10);
  assert.equal(m2.d.getElementById('b4u-chat').hidden, false);
});
