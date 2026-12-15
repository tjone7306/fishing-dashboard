// index.js routes: unknown paths, malformed input, sign-in edges, rate limits, CORS on every kind of answer,
// error paths, the reminder cron, and the local-test routes. Offline fakes only.
import { describe, it, expect, vi } from 'vitest';
import worker, { verifyTurnstile, rateLimited, runReminders, isPlaceholder, setupPlaceholders, unsubscribeSig } from '../src/index.js';
import { signoutLink, DEVICE_HEADER } from '../src/devices.js';
import { req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { strictEnv, signIn, magicNonce, emails, call, J, patch, record, DAY, HOUR, MIN } from './edge-helpers.js';

const start = (t, body, opts = {}) => call(t.env, req('POST', '/auth/start', { body, ...opts }));
const confirm = (t, body, headers) => call(t.env, req('POST', '/auth/confirm', { body, headers }));
const dev = (n) => ({ [DEVICE_HEADER]: 'devEDGE' + String(n).padStart(15, '0') });

describe('routing', () => {
  it('unknown paths and wrong methods are JSON 404s with CORS and no-store', async () => {
    const t = strictEnv();
    for (const [m, p] of [['GET', '/'], ['GET', '/auth/start'], ['GET', '/checkout'], ['GET', '/stripe/webhook'], ['GET', '/account/delete'], ['POST', '/health'],
      ['POST', '/reminders/off'], ['PUT', '/auth/start'], ['DELETE', '/account/delete'], ['POST', '/auth/start/'], ['POST', '/AUTH/START'], ['GET', '/__e2e/clock'], ['GET', '/favicon.ico']]) {
      const r = await call(t.env, req(m, p));
      expect(r.headers.get('Access-Control-Allow-Origin'), p).toBe('https://b4u.fish');
      expect(r.headers.get('Cache-Control'), p).toBe('no-store');
      expect(await J(r), `${m} ${p}`).toEqual({ status: 404, error: 'not_found' });
    }
  });
  it('the pulled refund route stays 410, signed in or not', async () => {
    const t = strictEnv();
    const { token } = await signIn(t);
    for (const o of [{}, { token }]) expect(await J(await call(t.env, req('POST', '/refund', o)))).toEqual({ status: 410, error: 'gone' });
  });
  it('/refresh and /pass/refresh are the same route', async () => {
    const t = strictEnv();
    const { token } = await signIn(t);
    for (const p of ['/refresh', '/pass/refresh']) expect((await J(await call(t.env, req('POST', p, { token })))).state).toBe('trial');
  });
  it('every signed-in route refuses a missing token the same way and does no work', async () => {
    const t = strictEnv({ SOCIAL_PLANS: 'on' });
    for (const p of ['/pass/refresh', '/checkout', '/claim', '/portal', '/account/delete', '/account/profile', '/plans/set', '/plans/cancel']) {
      expect(await J(await call(t.env, req('POST', p, { body: {} }))), p).toEqual({ status: 401, error: 'signin' });
    }
    for (const p of ['/plans/mine', '/plans/counts']) expect((await call(t.env, req('GET', p))).status, p).toBe(401);
    expect(t.env.ACCOUNTS.writes).toEqual([]);
    expect(t.calls).toEqual([]);
  });
});

describe('malformed bodies', () => {
  it('broken JSON, empty, and non-object JSON count as an empty body, never a 500', async () => {
    const t = strictEnv();
    const { token } = await signIn(t);
    for (const raw of ['', '{', 'null', '5', '"x"', '[1,2]', 'true', '\u0000']) {
      const post = (p) => call(t.env, req('POST', p, { raw, token }));
      expect((await post('/auth/start')).status, raw).toBe(400);
      expect((await post('/restore')).status, raw).toBe(400);
      expect((await post('/auth/confirm')).status, raw).toBe(400);
      expect((await post('/devices/signout')).status, raw).toBe(400);
      expect((await post('/claim')).status, raw).toBe(200); // nothing to claim: the current state
      expect((await post('/account/profile')).status, raw).toBe(200); // nothing to change
    }
  });
  it('emails that are not emails are refused before Turnstile, rate limits or mail', async () => {
    const t = strictEnv();
    for (const email of [undefined, null, '', ' ', 5, {}, [], true, 'x', 'x@', '@x.com', 'a b@x.com', 'a@b@c.com', 'a@x', 'a@x.c', '+tag@x.com', '...@gmail.com', 'a@x.com\nBcc: z@z.com', 'a'.repeat(65) + '@x.com', 'a@' + 'b'.repeat(250) + '.com']) {
      expect(await J(await start(t, { email, turnstile: 'tok' })), String(email).slice(0, 30)).toEqual({ status: 400, error: 'bad_email' });
    }
    expect(t.calls).toEqual([]);
    expect(t.env.ACCOUNTS.writes).toEqual([]);
  });
  it('nonces: missing, wrong type, too long = 400; unknown = 410', async () => {
    const t = strictEnv();
    for (const nonce of [undefined, null, '', 0, 5, {}, ['x'], true, 'x'.repeat(65)]) expect(await J(await confirm(t, { nonce })), String(nonce)).toEqual({ status: 400, error: 'bad_nonce' });
    expect(t.env.ACCOUNTS.reads).toEqual([]);
    for (const nonce of ['x', 'x'.repeat(64), '../acct']) expect(await J(await confirm(t, { nonce }))).toEqual({ status: 410, error: 'link_expired' });
  });
});

describe('magic link', () => {
  it('works at 14:59, is gone at 15:00', async () => {
    const t = strictEnv();
    const a = await magicNonce(t, 'a@example.com');
    t.advance(15 * MIN - 1000);
    expect((await confirm(t, { nonce: a })).status).toBe(200);
    t.advance(1000);
    expect((await confirm(t, { nonce: a })).status).toBe(410);
  });
  it('only intent "trial" starts a trial; /restore never does, whatever the body says', async () => {
    const t = strictEnv();
    for (const [i, intent] of [undefined, 'signin', 'TRIAL', null, ['trial']].entries()) {
      await start(t, { email: `n${i}@example.com`, turnstile: 'tok', intent });
      const nonce = /#confirm=([\w-]+)/.exec(emails(t).at(-1).text)[1];
      expect(await J(await confirm(t, { nonce })), String(intent)).toMatchObject({ state: 'free', trial_started: false, had_trial: false });
    }
    expect((await call(t.env, req('POST', '/restore', { body: { email: 'r@example.com', turnstile: 'tok', intent: 'trial' } }))).status).toBe(200);
    expect(emails(t).at(-1).subject).toBe('Your b4u.fish sign-in link');
  });
  it('a paid member asking for a trial keeps the pass and gets no trial', async () => {
    const t = strictEnv();
    const { id } = await signIn(t, 'p@example.com', { intent: 'signin' });
    await patch(t, id, { paid_until: t.now + DAY });
    expect(await signIn(t, 'p@example.com')).toMatchObject({ state: 'paid', trial_started: false });
    expect((await record(t, id)).trial_start).toBeNull();
  });
  it('no answer ever contains the nonce, the email or a provider error; a mail failure is a plain 500', async () => {
    const t = strictEnv();
    t.respond((u) => (u.includes('resend') ? Response.json({ message: 'bad key re_test_PLACEHOLDER' }, { status: 401 }) : null));
    const r = await start(t, { email: 'secret.person@example.com', turnstile: 'tok' });
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe('https://b4u.fish');
    const text = await r.text();
    expect([r.status, text]).toEqual([500, '{"error":"server"}']);
  });
  it('links point at the site from the settings, else the config default', async () => {
    const t = strictEnv({ SITE_ORIGIN: 'https://www.b4u.fish' });
    await magicNonce(t, 'a@example.com');
    expect(emails(t).at(-1).text).toContain('https://www.b4u.fish/paid/pass.html#confirm=');
    const d = strictEnv({ SITE_ORIGIN: undefined });
    await magicNonce(d, 'a@example.com');
    expect(emails(d).at(-1).text).toContain('https://b4u.fish/paid/pass.html#confirm=');
  });
});

describe('Turnstile', () => {
  it('no secret: refused, unless local dev says so explicitly', async () => {
    expect(await verifyTurnstile({}, 'tok')).toBe(false);
    expect(await verifyTurnstile({ ALLOW_NO_TURNSTILE: true }, 'tok')).toBe(false);
    expect(await verifyTurnstile({ ALLOW_NO_TURNSTILE: 'true' })).toBe(true);
  });
  it('a missing answer is refused without asking Cloudflare; the dev switch can not bypass a set secret', async () => {
    const t = strictEnv({ ALLOW_NO_TURNSTILE: 'true' });
    for (const turnstile of [undefined, '', null, 0]) expect(await J(await start(t, { email: 'a@example.com', turnstile }))).toEqual({ status: 403, error: 'turnstile' });
    expect(t.calls).toEqual([]);
  });
  it('junk from Cloudflare counts as a failure; no mail goes out', async () => {
    for (const out of [() => new Response('<html>', { status: 503 }), () => Response.json({}), () => Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] })]) {
      const t = strictEnv();
      t.respond((u) => (u.includes('turnstile') ? out() : null));
      expect((await start(t, { email: 'a@example.com', turnstile: 'tok' })).status).toBe(403);
      expect(emails(t)).toEqual([]);
    }
  });
  it('sends only the secret and the answer (no IP)', async () => {
    const t = strictEnv();
    await start(t, { email: 'a@example.com', turnstile: 'tok' }, { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
    const f = t.calls.find((c) => c.url.includes('siteverify')).init.body;
    expect([...f.keys()].sort()).toEqual(['response', 'secret']);
  });
});

describe('rate limits', () => {
  it('KV counter: per window, per bucket, per key, with a TTL the real KV accepts', async () => {
    const t = strictEnv();
    const hit = (b, k, win = 60) => rateLimited(t.env, b, k, 2, win);
    expect([await hit('x', 'a'), await hit('x', 'a'), await hit('x', 'a')]).toEqual([false, false, true]);
    expect(await hit('x', 'b')).toBe(false);
    expect(await hit('y', 'a')).toBe(false);
    expect(await hit('x', 'a', 10)).toBe(false); // a 10 s window still writes with a 60 s TTL
    t.advance(MIN);
    expect(await hit('x', 'a')).toBe(false);
  });
  it('uses the Cloudflare binding when there is one, keyed on route + account, and writes no counter', async () => {
    const keys = [];
    let success = true;
    const t = strictEnv({ RL_AUTH: { limit: async ({ key }) => { keys.push(key); return { success }; } } });
    expect((await start(t, { email: 'a@example.com', turnstile: 'tok' })).status).toBe(200);
    success = false;
    expect(await J(await start(t, { email: 'a@example.com', turnstile: 'tok' }))).toEqual({ status: 429, error: 'rate_limited' });
    expect(keys[0]).toMatch(/^auth:[0-9a-f]{32}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(t.env.ACCOUNTS.writes.filter((k) => k.startsWith('rl:'))).toEqual([]);
    expect(emails(t).length).toBe(1);
  });
  it('a binding without limit() falls back to KV', async () => {
    const t = strictEnv({ RL_AUTH: {} });
    await start(t, { email: 'a@example.com', turnstile: 'tok' });
    expect(t.env.ACCOUNTS.writes.some((k) => k.startsWith('rl:auth:'))).toBe(true);
  });
  it('sign-in: dots and +tags share one limit; another address is not affected; an hour later it works again', async () => {
    const t = strictEnv();
    const codes = [];
    for (const e of ['bass.fan@gmail.com', 'bassfan@gmail.com', 'bassfan+1@gmail.com', 'BassFan+2@googlemail.com', 'b.a.s.s.f.a.n@gmail.com', 'bassfan+3@gmail.com']) codes.push((await start(t, { email: e, turnstile: 'tok' })).status);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await start(t, { email: 'other@gmail.com', turnstile: 'tok' })).status).toBe(200);
    t.advance(HOUR);
    expect((await start(t, { email: 'bassfan@gmail.com', turnstile: 'tok' })).status).toBe(200);
  });
});

describe('CORS', () => {
  it('preflight: any path, 204, the headers the site sends, cached a day', async () => {
    const t = strictEnv();
    for (const p of ['/auth/start', '/topo/manifest.json', '/nope']) {
      const r = await call(t.env, req('OPTIONS', p));
      expect(r.status).toBe(204);
      expect(r.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
      expect(r.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type, X-B4U-Device');
      expect(r.headers.get('Access-Control-Max-Age')).toBe('86400');
      expect(r.headers.get('Vary')).toBe('Origin');
    }
  });
  it('near-miss origins get nothing; credentials are never allowed; no "*" on private routes', async () => {
    const t = strictEnv({ ALLOWED_ORIGINS: 'https://b4u.fish , https://www.b4u.fish' });
    const acao = async (Origin) => { const r = await call(t.env, req('OPTIONS', '/claim', { headers: { Origin } })); expect(r.headers.get('Access-Control-Allow-Credentials')).toBeNull(); return r.headers.get('Access-Control-Allow-Origin'); };
    for (const o of ['https://b4u.fish', 'https://www.b4u.fish']) expect(await acao(o)).toBe(o);
    for (const o of ['http://b4u.fish', 'https://b4u.fish.evil.example', 'https://evilb4u.fish', 'https://b4u.fish:8443', 'https://B4U.FISH', 'null', 'https://x.b4u.fish']) expect(await acao(o), o).toBeNull();
  });
  it('falls back to the site origin, then the config, when no list is set', async () => {
    for (const [over, ok] of [[{ ALLOWED_ORIGINS: undefined, SITE_ORIGIN: 'https://staging.example' }, 'https://staging.example'], [{ ALLOWED_ORIGINS: '', SITE_ORIGIN: '' }, 'https://b4u.fish']]) {
      const t = strictEnv(over);
      expect((await call(t.env, req('OPTIONS', '/x', { headers: { Origin: ok } }))).headers.get('Access-Control-Allow-Origin')).toBe(ok);
      expect((await call(t.env, req('OPTIONS', '/x', { headers: { Origin: 'https://evil.example' } }))).headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });
  it('a request with no Origin (curl, the app) still works and gets no allow header', async () => {
    const t = strictEnv();
    const r = await call(t.env, new Request('https://w.example/health'));
    expect(r.status).toBe(200);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('errors', () => {
  it('a storage failure is a plain 500: no message, no stack, no secret', async () => {
    const t = strictEnv();
    const { token } = await signIn(t);
    t.env.ACCOUNTS.get = async () => { throw new Error('KV GET failed: 500 key=acct:… secret=' + t.env.HMAC_SECRET); };
    for (const p of ['/pass/refresh', '/account/delete', '/checkout', '/portal']) {
      const r = await call(t.env, req('POST', p, { token }));
      expect([r.status, await r.text()], p).toEqual([500, '{"error":"server"}']);
    }
  });
  it('a missing HMAC_SECRET fails closed', async () => {
    const t = strictEnv();
    const { token } = await signIn(t);
    delete t.env.HMAC_SECRET;
    expect((await call(t.env, req('POST', '/pass/refresh', { token }))).status).toBe(401);
    expect((await start(t, { email: 'a@example.com', turnstile: 'tok' })).status).toBe(500);
  });
});

describe('/account/delete', () => {
  it('409 while the subscription renews; allowed once cancelled, refunded or lapsed', async () => {
    for (const [over, want] of [[{}, 409], [{ cancel_at_period_end: true }, 200], [{ revoked: true }, 200], [{ paid_until: 1 }, 200], [{ subscription_id: null }, 200]]) {
      const t = strictEnv();
      const { id, token } = await signIn(t);
      await patch(t, id, { subscription_id: 'sub_1', customer_id: 'cus_1', paid_until: t.now + DAY, ...over });
      expect((await call(t.env, req('POST', '/account/delete', { token }))).status, JSON.stringify(over)).toBe(want);
      const left = [...t.env.ACCOUNTS.m].filter(([k, v]) => /^(acct|cus):/.test(k) || (k.startsWith('sub:') && v === id));
      expect(left.length > 0).toBe(want === 409);
    }
  });
  it('the token stops working, and an unused "sign out other devices" link does nothing afterwards', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    const link = (await signoutLink(t.env, 'https://b4u.fish', id, t.now)).split('#signout=')[1];
    expect((await J(await call(t.env, req('POST', '/account/delete', { token })))).deleted).toBe(true);
    expect((await call(t.env, req('POST', '/pass/refresh', { token }))).status).toBe(401);
    expect(await J(await call(t.env, req('POST', '/devices/signout', { body: { link } })))).toEqual({ status: 200, ok: true, kept_this_device: false });
    expect(await record(t, id)).toBeNull();
  });
});

describe('/devices/signout input', () => {
  it('anything but a well-formed link is bad_link, with no storage read', async () => {
    const t = strictEnv();
    for (const link of [undefined, null, 5, {}, '', 'a.b.c', 'a.b.c.d', `${'a'.repeat(32)}.x.${'n'.repeat(24)}.s`, `${'A'.repeat(32)}.1.${'n'.repeat(24)}.s`, `${'a'.repeat(32)}.1.short.s`, 'x'.repeat(301)]) {
      expect(await J(await call(t.env, req('POST', '/devices/signout', { body: { link } }))), String(link).slice(0, 40)).toEqual({ status: 400, error: 'bad_link' });
    }
    expect(t.env.ACCOUNTS.reads).toEqual([]);
  });
  it('a valid token of ANOTHER account does not keep this browser signed in', async () => {
    const t = strictEnv();
    const a = await signIn(t, 'a@example.com', { headers: dev(1) });
    const b = await signIn(t, 'b@example.com', { headers: dev(1) });
    const link = (await signoutLink(t.env, 'https://b4u.fish', a.id, t.now)).split('#signout=')[1];
    expect(await J(await call(t.env, req('POST', '/devices/signout', { body: { link }, token: b.token, headers: dev(1) })))).toMatchObject({ kept_this_device: false });
    expect((await record(t, a.id)).devices).toEqual([]);
    expect((await record(t, b.id)).devices.length).toBe(1);
  });
});

describe('/account/profile input', () => {
  it('wrong types are refused and change nothing; an unchanged profile writes nothing', async () => {
    const t = strictEnv();
    const { id, token } = await signIn(t);
    const save = async (body) => J(await call(t.env, req('POST', '/account/profile', { token, body })));
    for (const friendly of [null, 'true', 1, {}]) expect(await save({ friendly })).toMatchObject({ status: 400, error: 'bad_friendly' });
    for (const screen_name of [5, {}, [], true]) expect(await save({ screen_name })).toMatchObject({ status: 400, error: 'bad_screen_name', reason: 'not_text' });
    expect(await save({ screen_name: 'Tim', friendly: 'x' })).toMatchObject({ status: 400 });
    expect((await record(t, id)).screen_name).toBeUndefined(); // half-valid requests are all or nothing
    await save({ screen_name: 'Tim' });
    const acctWrites = () => t.env.ACCOUNTS.writes.filter((k) => k === 'acct:' + id).length;
    const n = acctWrites();
    expect(await save({ screen_name: ' Tim ', friendly: true })).toMatchObject({ status: 200, profile: { screen_name: 'Tim', friendly: true } });
    expect(acctWrites()).toBe(n);
  });
});

describe('/reminders/off', () => {
  it('needs both parts and the right signature for that account; an unknown account is still a polite 200', async () => {
    const t = strictEnv();
    const { id } = await signIn(t);
    const sig = await unsubscribeSig(t.env, id);
    const off = (q) => call(t.env, req('GET', '/reminders/off' + q));
    for (const q of ['', `?a=${id}`, `?s=${sig}`, `?a=${id}&s=`, `?a=${'0'.repeat(32)}&s=${sig}`, `?a=${id}&s=${sig.toUpperCase()}x`]) expect((await off(q)).status, q).toBe(400);
    expect((await record(t, id)).reminders_opt_out).toBe(false);
    expect((await off(`?a=${id}&s=${sig}`)).status).toBe(200);
    expect((await record(t, id)).reminders_opt_out).toBe(true);
    const ghost = '1'.repeat(32);
    expect((await off(`?a=${ghost}&s=${await unsubscribeSig(t.env, ghost)}`)).status).toBe(200);
    expect(await record(t, ghost)).toBeNull();
  });
});

describe('reminder cron', () => {
  it('a failed email is retried next hour and sent once', async () => {
    const t = strictEnv();
    const { id } = await signIn(t);
    t.advance(5 * DAY + MIN);
    let down = true;
    t.respond((u) => (down && u.includes('resend') ? new Response('', { status: 500 }) : null));
    expect(await runReminders(t.env)).toEqual({ sent: [], skipped: [id] });
    expect((await record(t, id)).trial_reminded).toBe(false);
    down = false;
    t.advance(HOUR);
    expect((await runReminders(t.env)).sent).toEqual([id]);
    expect((await runReminders(t.env)).sent).toEqual([]);
  });
  it('walks every page of due trials', async () => {
    const t = strictEnv({}, 2);
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push((await signIn(t, `p${i}@example.com`)).id);
    t.advance(5 * DAY + MIN);
    expect((await runReminders(t.env)).sent.sort()).toEqual(ids.sort());
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('due:'))).toEqual([]);
  });
  it('skips deleted, revoked and finished trials and clears their keys', async () => {
    const t = strictEnv();
    const a = await signIn(t, 'a@example.com'), b = await signIn(t, 'b@example.com');
    await t.env.ACCOUNTS.delete('acct:' + a.id);
    await patch(t, b.id, { revoked: true });
    t.advance(5 * DAY + MIN);
    const n = emails(t).length;
    expect((await runReminders(t.env)).skipped.sort()).toEqual([a.id, b.id].sort());
    expect(emails(t).length).toBe(n);
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('due:'))).toEqual([]);
  });
  it('the unsubscribe link has one slash and the default site is used when none is set', async () => {
    const t = strictEnv({ WORKER_ORIGIN: 'https://w.example/', SITE_ORIGIN: undefined });
    await signIn(t);
    t.advance(5 * DAY + MIN);
    await runReminders(t.env);
    expect(emails(t).at(-1).text).toContain('https://w.example/reminders/off?a=');
    expect(emails(t).at(-1).text).toContain('https://b4u.fish/paid/pass.html#buy');
  });
  it('scheduled() runs exactly the jobs whose flag is on', async () => {
    const run = async (over) => { const t = strictEnv(over); withChat(t.env, { SOCIAL_CHAT: 'off', ...over }); const p = []; await worker.scheduled({}, t.env, { waitUntil: (x) => p.push(x) }); await Promise.all(p); return p.length; };
    expect(await run({})).toBe(1);
    expect(await run({ SOCIAL_PLANS: 'on' })).toBe(2);
    expect(await run({ SOCIAL_PLANS: 'on', SOCIAL_CHAT: 'on', SOCIAL_APP_ACCOUNTS: 'on' })).toBe(4);
  });
});

describe('setup checks', () => {
  it('placeholders', () => {
    for (const v of [undefined, '', 'https://b4ufish-pass.ACCOUNT_SUBDOMAIN_PLACEHOLDER.workers.dev', '<id>']) expect(isPlaceholder(v)).toBe(true);
    expect(isPlaceholder('https://w.example')).toBe(false);
    expect(setupPlaceholders({ WORKER_ORIGIN: 'https://w.example' })).toEqual(['STRIPE_PRICE_ID']);
  });
});

describe('local end-to-end routes', () => {
  const e2e = () => { const t = strictEnv({ E2E_TEST_CLOCK: 'true' }); return t; };
  it('clock: refuses junk and more than 3 years, reads back', async () => {
    const t = e2e();
    for (const offset_ms of [undefined, 'x', 4 * 365 * DAY, -4 * 365 * DAY, {}]) expect(await J(await call(t.env, req('POST', '/__e2e/clock', { body: { offset_ms } }))), String(offset_ms)).toEqual({ status: 400, error: 'bad_offset' });
    expect((await J(await call(t.env, req('POST', '/__e2e/clock', { body: { offset_ms: 1000.4 } })))).offset_ms).toBe(1000);
    expect((await J(await call(t.env, req('GET', '/__e2e/clock')))).now).toBe(t.now);
    expect((await call(t.env, req('GET', '/__e2e/other'))).status).toBe(404);
  });
  it('without an injected clock the Worker uses real time plus the stored offset', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 15, 20), toFake: ['Date'] });
    try {
      const t = strictEnv({ E2E_TEST_CLOCK: 'true', __now: undefined });
      await t.env.ACCOUNTS.put('__e2e:clock_offset_ms', String(DAY));
      expect((await J(await call(t.env, req('GET', '/__e2e/clock')))).now).toBe(Date.now() + DAY);
      t.env.E2E_TEST_CLOCK = undefined;
      expect((await call(t.env, req('GET', '/__e2e/clock'))).status).toBe(404);
      const { state, until } = await signIn(t); // plain Date.now() path
      expect([state, until]).toEqual(['trial', Date.now() + 7 * DAY]);
    } finally { vi.useRealTimers(); }
  });
});
