// App account wiring (src/app/*, docs/chat-api.md section 14): Sign in with Apple, app email code,
// app sessions (device limit, refresh, sign-out, deletion), StoreKit 2 transaction linking, and an App
// Store member chatting with a web member in the one chat system. Apple is faked (app-fakes.js).
import { describe, it, expect } from 'vitest';
import worker from '../src/index.js';
import { accountId, getAccount, putAccount } from '../src/store.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { makeEnv, req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { FakeApple, appleClaims, rawNonce, fakeChain, txPayload, signTransaction } from './app-fakes.js';
import { resetAppleKeyCache, isRelayEmail } from '../src/app/siwa.js';
import { verifySignedJws } from '../src/app/storekit.js';
import { parseCert, b64ToBytes, ecdsaDerToRaw } from '../src/app/jose.js';
import { APPLE_ROOT_CA_G3_B64, APPLE_ROOT_CA_G3_SHA256 } from '../src/app/apple-root.js';
import { sha256Hex } from '../src/app/jose.js';
import { APP_LIMITS, CODE_MAX_TRIES } from '../src/app/routes.js';

const call = (env, r) => worker.fetch(r, env);
const J = async (r) => ({ status: r.status, ...(await r.json()) });
let devN = 0;
const newDev = () => 'devAPP' + String(++devN).padStart(18, 'A');

async function appEnv(over = {}) {
  const t = makeEnv();
  t.apple = await FakeApple.create();
  t.respond(t.apple.responder());
  resetAppleKeyCache();
  t.d1 = withChat(t.env).db; // app state (counters, codes, nonces) lives in the same D1 as chat
  t.env.SOCIAL_APP_ACCOUNTS = 'on';
  Object.assign(t.env, over);
  return t;
}
const appReq = (method, path, { token, dev, body, ip = '203.0.113.7' } = {}) => {
  const headers = { 'CF-Connecting-IP': ip };
  if (dev) headers[DEVICE_HEADER] = dev;
  const r = req(method, path, { body: method === 'POST' ? (body === undefined ? {} : body) : undefined, token, headers });
  return r;
};
const appCall = async (t, method, path, o) => J(await call(t.env, appReq(method, path, o)));

async function apple(t, { dev = newDev(), claims = {}, nonce, raw = rawNonce(), tokenOpts, ip } = {}) {
  const c = await appleClaims(t.now, raw, claims);
  const identity_token = await t.apple.token(c, tokenOpts);
  const r = await appCall(t, 'POST', '/app/auth/apple', { dev, ip, body: { identity_token, nonce: nonce === undefined ? raw : nonce } });
  return { ...r, dev, identity_token, raw };
}
function lastEmail(t) {
  const c = t.calls.filter((x) => x.url.includes('resend')).at(-1);
  return c ? JSON.parse(c.init.body) : null;
}
async function emailIn(t, email, { dev = newDev(), ip } = {}) {
  const s = await appCall(t, 'POST', '/app/auth/email/start', { dev, ip, body: { email } });
  expect(s.status).toBe(200);
  const code = /code: (\d{6})/.exec(lastEmail(t).text)[1];
  const v = await appCall(t, 'POST', '/app/auth/email/verify', { dev, ip, body: { email, code } });
  return { ...v, dev, code };
}
/** A web member (magic link), optionally paid and named. */
async function webMember(t, email, { paid = true, name = null } = {}) {
  const dev = 'devWEB' + String(++devN).padStart(18, 'A');
  await call(t.env, req('POST', '/auth/start', { body: { email, turnstile: 'tok', intent: 'trial' } }));
  const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(lastEmail(t).text)[1];
  await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } }));
  const id = await accountId(t.env, email.toLowerCase());
  const a = await getAccount(t.env, id);
  if (paid) a.paid_until = t.now + 365 * 864e5;
  if (name) a.screen_name = name;
  await putAccount(t.env, a, t.now);
  const tok = (await J(await call(t.env, req('POST', '/pass/refresh', { token: (await J(await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: dev } })))).token, headers: { [DEVICE_HEADER]: dev } })))).token;
  return { id, token: tok, dev };
}
async function linkTx(t, s, over = {}, { chain, opts } = {}) {
  chain = chain || t.chain;
  const jws = await signTransaction(chain, txPayload(t.now, over), opts);
  return appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } });
}
async function withStore(t) {
  t.chain = await fakeChain(t.now);
  t.env.__appleRootsDer = [t.chain.root];
}

// ---------------------------------------------------------------------------------------------
describe('flag off (default)', () => {
  it('every /app/* route is a plain 404, nothing is read or sent', async () => {
    const t = makeEnv();
    t.respond((await FakeApple.create()).responder());
    for (const [m, p] of [['POST', '/app/auth/apple'], ['POST', '/app/auth/email/start'], ['POST', '/app/auth/email/verify'],
      ['POST', '/app/link-transaction'], ['GET', '/app/me'], ['POST', '/app/session/refresh'], ['POST', '/app/auth/signout'], ['GET', '/app/anything']]) {
      const r = await appCall(t, m, p, { dev: newDev(), body: { email: 'a@example.com', identity_token: 'x.y.z', nonce: 'n'.repeat(20) } });
      expect(r, p).toEqual({ status: 404, error: 'not_found' });
    }
    expect(t.calls).toEqual([]);
  });

  it('an app token issued while on stops working everywhere once the flag is off', async () => {
    const t = await appEnv();
    const s = await apple(t);
    expect(s.status).toBe(200);
    t.env.SOCIAL_APP_ACCOUNTS = 'off';
    expect((await appCall(t, 'GET', '/chat/me', { token: s.token, dev: s.dev })).error).toBe('signin');
    expect((await appCall(t, 'POST', '/account/profile', { token: s.token, dev: s.dev, body: { screen_name: 'Bass' } })).status).toBe(401);
    expect((await appCall(t, 'POST', '/account/delete', { token: s.token, dev: s.dev })).status).toBe(401);
  });

  it('wrangler.toml ships SOCIAL_APP_ACCOUNTS = "off"', async () => {
    const { readFileSync } = await import('node:fs');
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/^SOCIAL_APP_ACCOUNTS = "off"/m);
    expect(toml).toMatch(/^APP_STORE_ALLOW_SANDBOX = "false"/m);
  });
});

// ---------------------------------------------------------------------------------------------
describe('Sign in with Apple', () => {
  it('creates an account keyed like the web (email HMAC), issues an app session, caches Apple keys', async () => {
    const t = await appEnv();
    const s = await apple(t);
    expect(s.status).toBe(200);
    expect(s).toMatchObject({ created: true, linked: 'new' });
    expect(s.token).toMatch(/^as1\./);
    expect(s.expires_at).toBe(t.now + 30 * 864e5);
    expect(s.account).toMatchObject({ handle: null, membership: { state: 'free', source: null }, sign_in: { apple: true, email: true } });
    expect(s.account.app_account_token).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(s)).not.toContain('angler@example.com'); // never the full email
    const id = await accountId(t.env, 'angler@example.com');
    const a = await getAccount(t.env, id);
    expect(a.apple_sub).toBe('001234.abcdef0123456789.0420');
    expect(a.devices.map((d) => d.id)).toEqual([s.dev]);
    // second sign-in (Apple sends no email the second time): found by the Apple sub, keys come from cache
    const again = await apple(t, { claims: { email: undefined, email_verified: undefined } });
    expect(again).toMatchObject({ status: 200, created: false, linked: 'apple' });
    expect(t.apple.fetches).toBe(1);
  });

  it('links to an existing web member by Apple-verified email (same account, web pass carries over)', async () => {
    const t = await appEnv();
    const web = await webMember(t, 'Angler@Example.com', { name: 'Bass Boss' });
    const s = await apple(t, { claims: { email: 'angler@example.com' } });
    expect(s).toMatchObject({ status: 200, linked: 'email', created: false });
    expect(s.account.membership).toMatchObject({ state: 'paid', source: 'web' });
    expect(s.account.profile.screen_name).toBe('Bass Boss');
    expect((await getAccount(t.env, web.id)).apple_sub).toBeTruthy();
  });

  it('does not link by an UNverified email', async () => {
    const t = await appEnv();
    const web = await webMember(t, 'angler@example.com');
    const s = await apple(t, { claims: { email_verified: 'false' } });
    expect(s).toMatchObject({ status: 200, linked: 'new', created: true });
    expect((await getAccount(t.env, web.id)).apple_sub).toBeUndefined();
  });

  it('private relay email: its own account, marked relay; matches only a web account made with that relay address', async () => {
    expect(isRelayEmail('x1y2@privaterelay.appleid.com')).toBe(true);
    expect(isRelayEmail('x1y2@private.icloud.com')).toBe(true);
    expect(isRelayEmail('x@icloud.com')).toBe(false);
    const t = await appEnv();
    await webMember(t, 'angler@example.com');
    const relay = 'k7q2zz9x4c@privaterelay.appleid.com';
    const s = await apple(t, { claims: { sub: '001999.relay.0001', email: relay, is_private_email: true } });
    expect(s).toMatchObject({ status: 200, linked: 'new' });
    const a = await getAccount(t.env, await accountId(t.env, relay));
    expect(a).toMatchObject({ email_private_relay: true, apple_sub: '001999.relay.0001' });
    // a web member who used that same relay address on b4u.fish is the same account
    const t2 = await appEnv();
    const web = await webMember(t2, relay);
    const s2 = await apple(t2, { claims: { sub: '001999.relay.0001', email: relay, is_private_email: 'true' } });
    expect(s2.linked).toBe('email');
    expect((await getAccount(t2.env, web.id)).apple_sub).toBe('001999.relay.0001');
  });

  it('no email at all: an Apple-only account', async () => {
    const t = await appEnv();
    const s = await apple(t, { claims: { email: undefined, email_verified: undefined, sub: '000777.noemail.0001' } });
    expect(s).toMatchObject({ status: 200, created: true });
    expect(s.account.sign_in).toEqual({ apple: true, email: false });
    expect(s.account.profile.display_name).toBe('Signed in');
  });

  it('refuses a bad signature, unknown key, wrong alg, wrong issuer, wrong audience, expired and future tokens', async () => {
    const t = await appEnv();
    const stranger = await FakeApple.key('kidA');
    expect((await apple(t, { tokenOpts: { key: stranger } })).error).toBe('bad_token');
    expect((await apple(t, { tokenOpts: { kid: 'kidZ', key: t.apple.keys[0] } })).error).toBe('bad_token');
    expect((await apple(t, { tokenOpts: { alg: 'HS256' } })).error).toBe('bad_token');
    expect((await apple(t, { tokenOpts: { alg: 'none' } })).error).toBe('bad_token');
    expect((await apple(t, { claims: { iss: 'https://evil.example.com' } })).error).toBe('bad_token');
    const wa = await apple(t, { claims: { aud: 'com.someone.else' } });
    expect(wa).toMatchObject({ status: 401, error: 'wrong_audience' });
    const ex = await apple(t, { claims: { exp: Math.floor(t.now / 1000) - 1 } });
    expect(ex).toMatchObject({ status: 401, error: 'token_expired' });
    expect((await apple(t, { claims: { iat: Math.floor(t.now / 1000) + 3600 } })).error).toBe('bad_token');
    // tampered payload (claims swapped after signing)
    const raw = rawNonce();
    const tok = await t.apple.token(await appleClaims(t.now, raw));
    const [h, , sg] = tok.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify(await appleClaims(t.now, raw, { sub: 'victim' }))).toString('base64url')}.${sg}`;
    expect((await appCall(t, 'POST', '/app/auth/apple', { dev: newDev(), body: { identity_token: forged, nonce: raw } })).error).toBe('bad_token');
    expect((await appCall(t, 'POST', '/app/auth/apple', { dev: newDev(), body: { identity_token: 'garbage', nonce: raw } })).error).toBe('bad_token');
    expect(await t.env.ACCOUNTS.get('apple:victim')).toBeNull();
  });

  it('audience list is configurable (e.g. a web Services ID later)', async () => {
    const t = await appEnv({ APPLE_SIWA_AUDIENCES: 'com.tim.lakeglance, fish.b4u.web' });
    expect((await apple(t, { claims: { aud: 'fish.b4u.web' } })).status).toBe(200);
  });

  it('nonce: missing, wrong, unhashed and replayed tokens are refused', async () => {
    const t = await appEnv();
    expect((await apple(t, { nonce: null })).error).toBe('bad_nonce');
    expect((await apple(t, { nonce: 'a-different-raw-nonce-123' })).error).toBe('bad_nonce');
    const raw = rawNonce();
    expect((await apple(t, { raw, claims: { nonce: raw } })).error).toBe('bad_nonce'); // the claim must be the SHA-256, not the raw value
    expect((await apple(t, { raw, claims: { nonce: undefined } })).error).toBe('bad_nonce');
    const ok = await apple(t);
    expect(ok.status).toBe(200);
    const replay = await appCall(t, 'POST', '/app/auth/apple', { dev: newDev(), body: { identity_token: ok.identity_token, nonce: ok.raw } });
    expect(replay).toMatchObject({ status: 401, error: 'token_replayed' });
  });

  it('Apple key rotation: unknown kid triggers one refetch, at most once a minute; Apple down = 503', async () => {
    const t = await appEnv();
    expect((await apple(t)).status).toBe(200);
    expect(t.apple.fetches).toBe(1);
    t.advance(2 * 60e3);
    const rotated = await FakeApple.key('kidNEW');
    t.apple.keys.push(rotated);
    expect((await apple(t, { tokenOpts: { kid: 'kidNEW' } })).status).toBe(200);
    expect(t.apple.fetches).toBe(2);
    // unknown kid right after a fetch: no new fetch (no amplification)
    expect((await apple(t, { tokenOpts: { kid: 'kidQ', key: rotated } })).error).toBe('bad_token');
    expect(t.apple.fetches).toBe(2);
    // cold cache + Apple down
    const t2 = await appEnv();
    t2.apple.down = true;
    expect(await apple(t2)).toMatchObject({ status: 503, error: 'apple_unavailable' });
  });

  it('needs the device header; per-IP rate limit', async () => {
    const t = await appEnv();
    const raw = rawNonce();
    const tok = await t.apple.token(await appleClaims(t.now, raw));
    expect((await appCall(t, 'POST', '/app/auth/apple', { body: { identity_token: tok, nonce: raw } })).error).toBe('device_required');
    const [limit] = APP_LIMITS.apple_per_ip;
    for (let i = 0; i < limit; i++) await appCall(t, 'POST', '/app/auth/apple', { dev: newDev(), ip: '198.51.100.9', body: {} });
    const r = await call(t.env, appReq('POST', '/app/auth/apple', { dev: newDev(), ip: '198.51.100.9', body: {} }));
    expect(r.status).toBe(429);
    expect(r.headers.get('Retry-After')).toBe('3600');
    expect((await apple(t, { ip: '198.51.100.10' })).status).toBe(200); // another network is fine
    // the IP is never stored: only HMAC'd, day-scoped counter keys (D1 app_counters), nothing in KV
    const keys = t.d1.raw.prepare('SELECT k FROM app_counters').all().map((r) => r.k);
    expect(keys.some((k) => k.startsWith('app_ip:'))).toBe(true);
    expect(keys.join(' ') + [...t.env.ACCOUNTS.m.keys()].join(' ')).not.toContain('198.51.100');
  });
});

// ---------------------------------------------------------------------------------------------
describe('app email code sign-in', () => {
  it('emails a 6-digit code (not in the subject), verify signs in to the same account as the web', async () => {
    const t = await appEnv();
    const web = await webMember(t, 'cast@example.com', { name: 'Caster' });
    const s = await emailIn(t, 'Cast@Example.com');
    const mail = lastEmail(t);
    expect(mail.subject).toBe('Your B4UFish sign-in code');
    expect(mail.subject).not.toMatch(/\d{6}/);
    expect(mail.html).toContain(s.code);
    expect(s).toMatchObject({ status: 200, created: false, linked: 'email' });
    expect(s.account.profile.screen_name).toBe('Caster');
    expect((await getAccount(t.env, web.id)).devices.map((d) => d.id)).toContain(s.dev);
    // a new address creates an account (no trial is started by the app)
    const n = await emailIn(t, 'newbie@example.com');
    expect(n).toMatchObject({ status: 200, created: true, linked: 'new' });
    expect(n.account.membership.state).toBe('free');
  });

  it('bad input: email, disposable, code format, device', async () => {
    const t = await appEnv();
    const dev = newDev();
    expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email: 'nope' } })).error).toBe('bad_email');
    expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email: 'x@mailinator.com' } })).error).toBe('disposable_email');
    expect((await appCall(t, 'POST', '/app/auth/email/start', { body: { email: 'a@example.com' } })).error).toBe('device_required');
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'a@example.com', code: '12345' } })).error).toBe('bad_code');
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'a@example.com', code: 123456 } })).error).toBe('bad_code');
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'a@example.com', code: '123456' } })).error).toBe('code_expired');
  });

  it('wrong guesses count down, then the code is burned; codes are single use and expire after 10 minutes', async () => {
    const t = await appEnv();
    const dev = newDev();
    await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email: 'g@example.com' } });
    const code = /code: (\d{6})/.exec(lastEmail(t).text)[1];
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 1; i < CODE_MAX_TRIES; i++) {
      expect(await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'g@example.com', code: wrong } }))
        .toEqual({ status: 400, error: 'wrong_code', attempts_left: CODE_MAX_TRIES - i });
    }
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'g@example.com', code: wrong } })).error).toBe('code_expired');
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'g@example.com', code } })).error).toBe('code_expired');
    // replay: a used code doesn't work twice
    const s = await emailIn(t, 'r@example.com', { dev });
    expect(s.status).toBe(200);
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'r@example.com', code: s.code } })).error).toBe('code_expired');
    // expiry
    await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email: 'e@example.com' } });
    const c3 = /code: (\d{6})/.exec(lastEmail(t).text)[1];
    t.advance(10 * 60e3 + 1);
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'e@example.com', code: c3 } })).error).toBe('code_expired');
  });

  it('strict limits: per email and per IP for codes, per email for guesses (no Turnstile in the app)', async () => {
    const t = await appEnv();
    const dev = newDev();
    const [perEmail] = APP_LIMITS.code_per_email;
    for (let i = 0; i < perEmail; i++) expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, ip: `192.0.2.${i}`, body: { email: 'lim@example.com' } })).status).toBe(200);
    expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, ip: '192.0.2.200', body: { email: 'lim@example.com' } })).status).toBe(429);
    const [perIp] = APP_LIMITS.code_per_ip;
    for (let i = 0; i < perIp; i++) expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, ip: '192.0.2.99', body: { email: `ip${i}@example.com` } })).status).toBe(200);
    expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, ip: '192.0.2.99', body: { email: 'another@example.com' } })).status).toBe(429);
    // guesses for one address, across many fresh codes and networks
    const [perGuess] = APP_LIMITS.verify_per_email;
    let last;
    for (let i = 0; i <= perGuess; i++) last = await appCall(t, 'POST', '/app/auth/email/verify', { dev, ip: `198.18.0.${i}`, body: { email: 'guess@example.com', code: '000000' } });
    expect(last.status).toBe(429);
    // limits reset with time
    t.advance(2 * 3600e3);
    expect((await appCall(t, 'POST', '/app/auth/email/start', { dev, ip: '192.0.2.99', body: { email: 'lim@example.com' } })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
describe('app sessions', () => {
  it('/app/me, refresh rotates, sign-out ends, tampered and expired tokens fail', async () => {
    const t = await appEnv();
    const s = await apple(t);
    expect((await appCall(t, 'GET', '/app/me', { token: s.token, dev: s.dev })).account.sign_in.apple).toBe(true);
    const r = await appCall(t, 'POST', '/app/session/refresh', { token: s.token, dev: s.dev });
    expect(r.status).toBe(200);
    expect(r.token).not.toBe(s.token);
    expect((await appCall(t, 'GET', '/app/me', { token: s.token, dev: s.dev })).error).toBe('signin');
    expect((await appCall(t, 'GET', '/app/me', { token: r.token, dev: s.dev })).status).toBe(200);
    const [a, b, c] = r.token.split('.');
    const forged = `${a}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url')), a: 'f'.repeat(32) })).toString('base64url')}.${c}`;
    expect((await appCall(t, 'GET', '/app/me', { token: forged, dev: s.dev })).error).toBe('signin');
    expect((await appCall(t, 'POST', '/app/auth/signout', { token: r.token, dev: s.dev })).ok).toBe(true);
    expect((await appCall(t, 'GET', '/app/me', { token: r.token, dev: s.dev })).error).toBe('signin');
    const s2 = await apple(t);
    t.advance(30 * 864e5 + 1000);
    expect((await appCall(t, 'GET', '/app/me', { token: s2.token, dev: s2.dev })).error).toBe('signin');
  });

  it('a session is pinned to its device; the app and the web share the two-device limit', async () => {
    const t = await appEnv();
    const web = await webMember(t, 'two@example.com');
    const s1 = await emailIn(t, 'two@example.com');
    expect((await appCall(t, 'GET', '/app/me', { token: s1.token, dev: newDev() })).error).toBe('device_removed');
    expect((await appCall(t, 'GET', '/app/me', { token: s1.token })).error).toBe('device_removed');
    // web + app = 2 devices; still fine
    expect((await J(await call(t.env, req('POST', '/pass/refresh', { token: web.token, headers: { [DEVICE_HEADER]: web.dev } })))).status).toBe(200);
    // a second app device bumps the oldest (the web browser)
    const s2 = await emailIn(t, 'two@example.com');
    expect((await J(await call(t.env, req('POST', '/pass/refresh', { token: web.token, headers: { [DEVICE_HEADER]: web.dev } })))).error).toBe('device_removed');
    expect((await appCall(t, 'GET', '/app/me', { token: s1.token, dev: s1.dev })).status).toBe(200);
    expect((await appCall(t, 'GET', '/app/me', { token: s2.token, dev: s2.dev })).status).toBe(200);
    // the web signing in again bumps the first app device; its session is refused
    await webMember(t, 'two@example.com');
    expect((await appCall(t, 'GET', '/app/me', { token: s1.token, dev: s1.dev })).error).toBe('device_removed');
    // and a third app sign-in ends the bumped device's session record too
    const s3 = await emailIn(t, 'two@example.com');
    const acct = await getAccount(t.env, await accountId(t.env, 'two@example.com'));
    expect(acct.devices.map((d) => d.id)).toEqual([s3.dev, acct.devices[1].id]);
    expect(acct.app_sessions.every((x) => acct.devices.some((d) => d.id === x.d))).toBe(true);
  });

  it('app tokens work only on app, chat and account routes, never on web pass routes', async () => {
    const t = await appEnv();
    const s = await apple(t);
    // /refund was pulled (Dec 13 2026): 410 for everyone, app token or not
    expect((await appCall(t, 'POST', '/refund', { token: s.token, dev: s.dev })).status).toBe(410);
    for (const p of ['/pass/refresh', '/checkout', '/portal', '/claim']) {
      expect((await appCall(t, 'POST', p, { token: s.token, dev: s.dev })).status, p).toBe(401);
    }
    expect((await call(t.env, appReq('GET', '/topo/manifest.json', { token: s.token, dev: s.dev }))).status).toBe(401);
    const prof = await appCall(t, 'POST', '/account/profile', { token: s.token, dev: s.dev, body: { screen_name: 'Lake Hopper' } });
    expect(prof).toMatchObject({ status: 200, profile: { screen_name: 'Lake Hopper' } });
    // a web token is not an app session
    const web = await webMember(t, 'w@example.com');
    expect((await appCall(t, 'GET', '/app/me', { token: web.token, dev: web.dev })).error).toBe('signin');
  });
});

// ---------------------------------------------------------------------------------------------
describe('StoreKit 2 transaction linking', () => {
  it('the embedded root is Apple Root CA - G3 and parses', async () => {
    const der = b64ToBytes(APPLE_ROOT_CA_G3_B64);
    expect(await sha256Hex(der)).toBe(APPLE_ROOT_CA_G3_SHA256);
    const c = parseCert(der);
    expect(c.curve).toBe('1.3.132.0.34');
    expect(c.isCA).toBe(true);
    expect(c.notAfter).toBe(Date.UTC(2039, 3, 30, 18, 19, 6));
  });

  it('links a verified subscription: paid social member (App Store source), appAccountToken returned', async () => {
    const t = await appEnv();
    await withStore(t);
    const s = await apple(t);
    const r = await linkTx(t, s);
    expect(r).toMatchObject({ status: 200, ok: true, original_transaction_id: '2000000111111111', app_account_token: s.account.app_account_token });
    expect(r.account.membership).toMatchObject({ state: 'paid', source: 'app_store' });
    const a = await getAccount(t.env, await accountId(t.env, 'angler@example.com'));
    expect(a.app_store).toMatchObject({ source: 'app_store', original_transaction_id: '2000000111111111', product_id: 'com.tim.lakeglance.yearly', environment: 'Production' });
    expect(a.app_paid_until).toBe(t.now + 364 * 864e5 + 7 * 864e5);
    expect(await t.env.ACCOUNTS.get('ast:2000000111111111')).toBe(a.id);
    // same JWS again (app relaunch / restore): idempotent
    expect((await linkTx(t, s)).status).toBe(200);
    // an older transaction of the same subscription never shortens the membership
    expect((await linkTx(t, s, { expiresDate: t.now + 10 * 864e5, transactionId: '1999' })).status).toBe(200);
    expect((await getAccount(t.env, a.id)).app_paid_until).toBe(t.now + 371 * 864e5);
    // web pass state is untouched: the App Store doesn't unlock the web pass features
    expect((await getAccount(t.env, a.id)).paid_until).toBeNull();
  });

  it('refuses a chain that does not end at the trusted root (real G3 by default)', async () => {
    const t = await appEnv();
    await withStore(t);
    const s = await apple(t);
    delete t.env.__appleRootsDer; // production: only Apple Root CA - G3
    expect(await linkTx(t, s)).toMatchObject({ status: 400, error: 'bad_signature' });
  });

  it('refuses bad signatures and broken chains', async () => {
    const t = await appEnv();
    await withStore(t);
    const s = await apple(t);
    const other = await fakeChain(t.now);
    // payload signed by a key that isn't the leaf
    expect((await linkTx(t, s, {}, { opts: { priv: other.leafPriv } })).error).toBe('bad_signature');
    // leaf + intermediate from another (untrusted) chain with our root appended
    expect((await linkTx(t, s, {}, { chain: other, opts: { x5c: [other.x5c[0], other.x5c[1], t.chain.x5c[2]] } })).error).toBe('bad_signature');
    // a leaf signed by a stranger key under the right names
    const stranger = await fakeChain(t.now, { leafSignedBy: 'stranger' });
    t.env.__appleRootsDer = [t.chain.root, stranger.root];
    expect((await linkTx(t, s, {}, { chain: stranger })).error).toBe('bad_signature');
    // missing Apple marker extensions / intermediate not a CA
    for (const o of [{ leafExt: false }, { midExt: false }, { midCA: false }]) {
      const c = await fakeChain(t.now, o);
      t.env.__appleRootsDer = [c.root];
      expect((await linkTx(t, s, {}, { chain: c })).error, JSON.stringify(o)).toBe('bad_signature');
    }
    t.env.__appleRootsDer = [t.chain.root];
    // tampered payload
    const jws = await signTransaction(t.chain, txPayload(t.now));
    const [h, , sg] = jws.split('.');
    const forged = `${h}.${Buffer.from(JSON.stringify(txPayload(t.now, { expiresDate: t.now + 9e12 }))).toString('base64url')}.${sg}`;
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: forged } })).error).toBe('bad_signature');
    // wrong alg, short chain, garbage
    expect((await linkTx(t, s, {}, { opts: { alg: 'ES384' } })).error).toBe('bad_signature');
    expect((await linkTx(t, s, {}, { opts: { x5c: t.chain.x5c.slice(0, 2) } })).error).toBe('bad_signature');
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: 'a.b.c' } })).error).toBe('bad_transaction');
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: {} })).error).toBe('bad_transaction');
    expect((await getAccount(t.env, await accountId(t.env, 'angler@example.com'))).app_paid_until).toBeUndefined();
  });

  it('certificates are checked at the signed date', async () => {
    const t = await appEnv();
    const c = await fakeChain(t.now, { leafNotAfter: t.now - 864e5 });
    t.env.__appleRootsDer = [c.root];
    const s = await apple(t);
    t.chain = c;
    expect((await linkTx(t, s)).error).toBe('bad_signature'); // signed after the leaf expired
    expect((await linkTx(t, s, { signedDate: t.now - 2 * 864e5 })).status).toBe(200); // signed while it was valid
    expect((await verifySignedJws(t.env, await signTransaction(c, txPayload(t.now, { signedDate: t.now + 864e5 })), t.now)).error).toBe('bad_signature'); // future date ignored -> now
  });

  it('checks bundle, product, type, environment, expiry and revocation', async () => {
    const t = await appEnv();
    await withStore(t);
    const s = await apple(t);
    expect(await linkTx(t, s, { bundleId: 'com.other.app' })).toMatchObject({ status: 400, error: 'wrong_app' });
    expect(await linkTx(t, s, { productId: 'com.tim.lakeglance.lifetime' })).toMatchObject({ status: 400, error: 'wrong_product' });
    expect(await linkTx(t, s, { type: 'Non-Consumable' })).toMatchObject({ status: 400, error: 'wrong_product' });
    expect(await linkTx(t, s, { environment: 'Sandbox' })).toMatchObject({ status: 400, error: 'sandbox_not_allowed' });
    expect(await linkTx(t, s, { environment: 'Xcode' })).toMatchObject({ status: 400, error: 'sandbox_not_allowed' });
    expect(await linkTx(t, s, { expiresDate: t.now - 1 })).toMatchObject({ status: 402, error: 'subscription_expired' });
    expect(await linkTx(t, s, { revocationDate: t.now - 1, revocationReason: 0 })).toMatchObject({ status: 402, error: 'subscription_revoked' });
    expect(await linkTx(t, s, { originalTransactionId: 'abc' })).toMatchObject({ status: 400, error: 'bad_transaction' });
    t.env.APP_STORE_ALLOW_SANDBOX = 'true';
    expect((await linkTx(t, s, { environment: 'Sandbox' })).status).toBe(200);
  });

  it('replay to another account is refused (one subscription, one account), also by appAccountToken', async () => {
    const t = await appEnv();
    await withStore(t);
    const a = await apple(t);
    const jws = await signTransaction(t.chain, txPayload(t.now, { appAccountToken: a.account.app_account_token }));
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: a.token, dev: a.dev, body: { signed_transaction: jws } })).status).toBe(200);
    const b = await emailIn(t, 'thief@example.com');
    expect(await appCall(t, 'POST', '/app/link-transaction', { token: b.token, dev: b.dev, body: { signed_transaction: jws } }))
      .toMatchObject({ status: 409, error: 'linked_to_other_account' });
    // a different subscription bought with A's appAccountToken can't go to B either
    expect(await linkTx(t, b, { originalTransactionId: '2000000555555555', appAccountToken: a.account.app_account_token }))
      .toMatchObject({ status: 409, error: 'linked_to_other_account' });
    // after A deletes their account the subscription may be linked again
    expect((await appCall(t, 'POST', '/account/delete', { token: a.token, dev: a.dev })).deleted).toBe(true);
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: b.token, dev: b.dev, body: { signed_transaction: jws } })).status).toBe(200);
  });

  it('needs an app session; rate limited per account', async () => {
    const t = await appEnv();
    await withStore(t);
    const jws = await signTransaction(t.chain, txPayload(t.now));
    expect((await appCall(t, 'POST', '/app/link-transaction', { dev: newDev(), body: { signed_transaction: jws } })).error).toBe('signin');
    const web = await webMember(t, 'webonly@example.com');
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: web.token, dev: web.dev, body: { signed_transaction: jws } })).error).toBe('signin');
    const s = await apple(t);
    const [limit] = APP_LIMITS.link_per_account;
    for (let i = 0; i < limit; i++) expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } })).status).toBe(200);
    expect((await appCall(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: jws } })).status).toBe(429);
  });

  it('ecdsaDerToRaw rejects junk', () => {
    expect(ecdsaDerToRaw(new Uint8Array([1, 2, 3]), 32)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
describe('account deletion covers app accounts', () => {
  it('deletes the record, ends every app session, drops the Apple / App Store / token links, revocation stub', async () => {
    const t = await appEnv({ APPLE_SIWA_REVOKE: 'on' });
    await withStore(t);
    const s = await apple(t);
    await linkTx(t, s);
    const s2 = await emailIn(t, 'angler@example.com'); // same account, second device
    const id = await accountId(t.env, 'angler@example.com');
    const aat = (await getAccount(t.env, id)).app_account_token;
    const d = await appCall(t, 'POST', '/account/delete', { token: s2.token, dev: s2.dev });
    expect(d).toEqual({ status: 200, deleted: true, app_store_subscription_active: true, apple_revoke: 'stub' });
    expect(await getAccount(t.env, id)).toBeNull();
    for (const k of ['apple:001234.abcdef0123456789.0420', 'ast:2000000111111111', 'aat:' + aat]) expect(await t.env.ACCOUNTS.get(k), k).toBeNull();
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('aps:'))).toEqual([]);
    expect((await appCall(t, 'GET', '/app/me', { token: s.token, dev: s.dev })).error).toBe('signin');
    // nothing went to Apple
    expect(t.calls.filter((c) => c.url.includes('apple.com') && !c.url.endsWith('/auth/keys'))).toEqual([]);
    // signing in with Apple again starts a fresh account
    expect((await apple(t)).created).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
describe('one system: an App Store member chats with a web member', () => {
  it('app account picks a screen name, gets a unique handle, and the two talk both ways', async () => {
    const t = await appEnv();
    await withStore(t);
    // web member
    const web = await webMember(t, 'webby@example.com', { name: 'Tim' });
    const wpost = (p, b) => call(t.env, req('POST', p, { body: b || {}, token: web.token, headers: { [DEVICE_HEADER]: web.dev } }));
    await wpost('/chat/settings', { age_confirmed: true });
    const wh = (await J(await wpost('/chat/handle'))).handle;
    // app member: Sign in with Apple, link the App Store subscription, screen name, age, handle
    const s = await apple(t, { claims: { sub: '000555.appfan.0001', email: 'appfan@example.com' } });
    const apost = (p, b) => appCall(t, 'POST', p, { token: s.token, dev: s.dev, body: b });
    expect((await appCall(t, 'GET', '/chat/me', { token: s.token, dev: s.dev })).error).toBe('pass_required');
    expect((await linkTx(t, s)).status).toBe(200);
    expect((await apost('/chat/handle')).error).toBe('screen_name_required');
    expect((await apost('/account/profile', { screen_name: 'Tim' })).status).toBe(200);
    await apost('/chat/settings', { age_confirmed: true });
    const ah = (await apost('/chat/handle')).handle;
    expect(ah).toMatch(/^Tim#\d{4}$/);
    expect(ah).not.toBe(wh); // same screen name, unique handle
    expect((await appCall(t, 'GET', '/app/me', { token: s.token, dev: s.dev })).account.handle).toBe(ah);
    // app -> web
    const th = await apost('/chat/threads', { handle: wh });
    expect(th.thread.other).toEqual({ handle: wh, display_name: 'Tim', gone: false });
    const m1 = await apost(`/chat/threads/${th.thread.id}/messages`, { body: 'Stripers off the dam at dawn', client_id: 'c_app_000001' });
    expect(m1.message).toMatchObject({ mine: true, sender: ah, state: 'sent' });
    // web sees it exactly like a web member's message, and answers
    const wl = await J(await call(t.env, req('GET', `/chat/threads/${th.thread.id}/messages`, { token: web.token, headers: { [DEVICE_HEADER]: web.dev } })));
    expect(wl.messages.map((m) => [m.sender, m.body, m.mine])).toEqual([[ah, 'Stripers off the dam at dawn', false]]);
    expect((await J(await wpost(`/chat/threads/${th.thread.id}/messages`, { body: 'See you there', client_id: 'c_web_000001' }))).message.sender).toBe(wh);
    const al = await appCall(t, 'GET', `/chat/threads/${th.thread.id}/messages`, { token: s.token, dev: s.dev });
    expect(al.messages.map((m) => m.body)).toEqual(['Stripers off the dam at dawn', 'See you there']);
    // the app member's handle follows a screen-name change, like on the web
    await apost('/account/profile', { screen_name: 'Striper Sam' });
    expect((await appCall(t, 'GET', '/chat/me', { token: s.token, dev: s.dev })).handle).toMatch(/^Striper Sam#\d{4}$/);
    // deleting the app account clears its chat like a web deletion: the web side sees "Former member"
    expect((await apost('/account/delete')).deleted).toBe(true);
    const after = await J(await call(t.env, req('GET', `/chat/threads/${th.thread.id}`, { token: web.token, headers: { [DEVICE_HEADER]: web.dev } })));
    expect(after.thread.other).toMatchObject({ gone: true });
  });

  it('an App Store membership that lapsed stops chat (no web pass, no trial)', async () => {
    const t = await appEnv();
    await withStore(t);
    const s = await apple(t);
    await linkTx(t, s, { expiresDate: t.now + 864e5 });
    expect((await appCall(t, 'GET', '/chat/me', { token: s.token, dev: s.dev })).status).toBe(200);
    t.advance(9 * 864e5); // past expiry + 7-day grace
    expect((await appCall(t, 'GET', '/chat/me', { token: s.token, dev: s.dev })).error).toBe('pass_required');
  });
});

describe('hardening (A3): an app chat socket follows its session', () => {
  it('refresh keeps the app reconnecting (4002), sign-out stops delivery, a device bump is final (4001)', async () => {
    const t = await appEnv();
    await withStore(t);
    const web = await webMember(t, 'w3@example.com', { name: 'Wes' });
    const wpost = (p, b) => call(t.env, req('POST', p, { body: b || {}, token: web.token, headers: { [DEVICE_HEADER]: web.dev } }));
    await wpost('/chat/settings', { age_confirmed: true });
    const wh = (await J(await wpost('/chat/handle'))).handle;
    const s = await apple(t, { claims: { sub: '000555.sock.0001', email: 'sock@example.com' } });
    await linkTx(t, s);
    const apost = (p, b, tok = s.token) => appCall(t, 'POST', p, { token: tok, dev: s.dev, body: b });
    await apost('/account/profile', { screen_name: 'Sal' });
    await apost('/chat/settings', { age_confirmed: true });
    await apost('/chat/handle');
    const th = (await apost('/chat/threads', { handle: wh })).thread;
    const open = async (tok) => {
      const tk = await apost(`/chat/threads/${th.id}/ws-ticket`, {}, tok);
      expect(tk.status).toBe(200);
      const u = new URL(tk.url);
      const r = await call(t.env, new Request(`https://b4ufish-pass.test-acct.workers.dev${u.pathname}${u.search}`, { headers: { Upgrade: 'websocket' } }));
      expect(r.status).toBe(200);
      return t.env.CHAT_THREAD.object(th.id).ctx.sockets.at(-1);
    };
    const say = (body) => wpost(`/chat/threads/${th.id}/messages`, { body });
    // token refresh: the old session ends, the socket asks the app to reconnect (not a sign-out)
    const ws1 = await open(s.token);
    expect(ws1.att.s).toEqual(expect.any(String));
    const fresh = await apost('/app/session/refresh');
    expect(fresh.status).toBe(200);
    await say('one');
    expect(ws1.closed).toEqual({ code: 4002, reason: 'reauth' });
    expect(ws1.sent.some((f) => f.includes('"one"'))).toBe(false);
    // the reconnect with the new token works; after sign-out nothing more is delivered
    const ws2 = await open(fresh.token);
    await say('two');
    expect(ws2.sent.some((f) => f.includes('"two"'))).toBe(true);
    expect((await apost('/app/auth/signout', {}, fresh.token)).status).toBe(200);
    await say('three');
    expect(ws2.sent.some((f) => f.includes('"three"'))).toBe(false);
    expect(ws2.closed).toEqual({ code: 4002, reason: 'reauth' });
    expect((await apost(`/chat/threads/${th.id}/ws-ticket`, {}, fresh.token)).status).toBe(401); // the reconnect fails: signed out
    // signed in again, then bumped off the two-device list by two web sign-ins: final close
    const s2 = await apple(t, { dev: s.dev, claims: { sub: '000555.sock.0001', email: 'sock@example.com' } });
    const ws3 = await open(s2.token);
    for (const d of ['devBUMPa000000000000000001', 'devBUMPb000000000000000001']) {
      await call(t.env, req('POST', '/auth/start', { body: { email: 'sock@example.com', turnstile: 'tok', intent: 'signin' } }));
      const nonce = /#confirm=([A-Za-z0-9_-]+)/.exec(lastEmail(t).text)[1];
      expect((await call(t.env, req('POST', '/auth/confirm', { body: { nonce }, headers: { [DEVICE_HEADER]: d } }))).status).toBe(200);
    }
    await say('four');
    expect(ws3.closed).toEqual({ code: 4001, reason: 'device_removed' });
    expect(ws3.sent.some((f) => f.includes('"four"'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
describe('review fixes: atomic limits, sessions, normalized address, bad bodies', () => {
  it('parallel wrong guesses can spend at most 5 attempts per code (atomic in D1)', async () => {
    const t = await appEnv();
    const dev = newDev();
    await appCall(t, 'POST', '/app/auth/email/start', { dev, body: { email: 'par@example.com' } });
    const code = /code: (\d{6})/.exec(lastEmail(t).text)[1];
    const wrong = code === '000000' ? '111111' : '000000';
    const rs = await Promise.all(Array.from({ length: 9 }, (_, i) =>
      appCall(t, 'POST', '/app/auth/email/verify', { dev, ip: `198.19.0.${i}`, body: { email: 'par@example.com', code: wrong } })));
    expect(rs.filter((r) => r.error === 'wrong_code').length).toBe(CODE_MAX_TRIES - 1);
    expect(rs.filter((r) => r.error === 'code_expired').length).toBe(9 - (CODE_MAX_TRIES - 1));
    expect((await appCall(t, 'POST', '/app/auth/email/verify', { dev, body: { email: 'par@example.com', code } })).error).toBe('code_expired');
  });

  it('parallel per-email guesses stop at the hourly limit (atomic counter)', async () => {
    const t = await appEnv();
    const [perGuess] = APP_LIMITS.verify_per_email;
    const rs = await Promise.all(Array.from({ length: perGuess + 6 }, (_, i) =>
      appCall(t, 'POST', '/app/auth/email/verify', { dev: newDev(), ip: `198.20.0.${i}`, body: { email: 'burst@example.com', code: '123456' } })));
    expect(rs.filter((r) => r.status !== 429).length).toBe(perGuess);
  });

  it('two parallel uses of one Apple identity token: exactly one wins (atomic nonce)', async () => {
    const t = await appEnv();
    const raw = rawNonce();
    const tok = await t.apple.token(await appleClaims(t.now, raw));
    await apple(t); // warm the key cache
    const rs = await Promise.all([0, 1, 2].map(() => appCall(t, 'POST', '/app/auth/apple', { dev: newDev(), body: { identity_token: tok, nonce: raw } })));
    expect(rs.filter((r) => r.status === 200).length).toBe(1);
    expect(rs.filter((r) => r.error === 'token_replayed').length).toBe(2);
  });

  it('the code goes to the normalized address; the account is the same as the typed variant', async () => {
    const t = await appEnv();
    await appCall(t, 'POST', '/app/auth/email/start', { dev: newDev(), body: { email: 'Victim+Spoof@Example.com' } });
    expect(lastEmail(t).to).toEqual(['victim@example.com']);
  });

  it('one session per device: re-signing in on a device ends its old session; none survive deletion', async () => {
    const t = await appEnv();
    const dev = newDev();
    const tokens = [];
    for (let i = 0; i < 8; i++) tokens.push((await apple(t, { dev })).token);
    for (const tk of tokens.slice(0, -1)) expect((await appCall(t, 'GET', '/app/me', { token: tk, dev })).error).toBe('signin');
    expect((await appCall(t, 'GET', '/app/me', { token: tokens.at(-1), dev })).status).toBe(200);
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('aps:')).length).toBe(1);
    await appCall(t, 'POST', '/account/delete', { token: tokens.at(-1), dev });
    expect([...t.env.ACCOUNTS.m.keys()].filter((k) => k.startsWith('aps:'))).toEqual([]);
  });

  it('a token from before a deletion never works on the re-created account (same id)', async () => {
    const t = await appEnv();
    const s = await emailIn(t, 'again@example.com');
    const id = await accountId(t.env, 'again@example.com');
    const old = await getAccount(t.env, id);
    // simulate a session record that escaped cleanup, then delete + re-create the account with the same id
    const sid = JSON.parse(Buffer.from(s.token.split('.')[1], 'base64url')).s;
    const rec = await t.env.ACCOUNTS.get('aps:' + sid);
    await appCall(t, 'POST', '/account/delete', { token: s.token, dev: s.dev });
    await t.env.ACCOUNTS.put('aps:' + sid, rec);
    t.advance(1000);
    await emailIn(t, 'again@example.com', { dev: s.dev });
    expect((await getAccount(t.env, id)).created).not.toBe(old.created);
    expect((await appCall(t, 'GET', '/app/me', { token: s.token, dev: s.dev })).error).toBe('signin');
  });

  it('JSON bodies that are not objects are bad input, never a 500', async () => {
    const t = await appEnv();
    const s = await apple(t);
    for (const raw of ['null', '42', '[1,2]', '"x"']) {
      for (const p of ['/app/auth/apple', '/app/auth/email/start', '/app/auth/email/verify', '/app/link-transaction', '/account/profile']) {
        const r = await call(t.env, new Request('https://b4ufish-pass.test-acct.workers.dev' + p, { method: 'POST', body: raw,
          headers: { 'Content-Type': 'application/json', [DEVICE_HEADER]: s.dev, Authorization: 'Bearer ' + s.token } }));
        expect(r.status, `${p} ${raw}`).toBeLessThan(500);
      }
    }
  });

  it('flag on but no D1 binding: 503 app_unavailable', async () => {
    const t = await appEnv();
    delete t.env.CHAT_DB;
    expect(await appCall(t, 'POST', '/app/auth/email/start', { dev: newDev(), body: { email: 'a@example.com' } })).toEqual({ status: 503, error: 'app_unavailable' });
  });

  it('hourly cleanup drops old counters, codes and nonces', async () => {
    const { appHousekeeping } = await import('../src/app/store.js');
    const t = await appEnv();
    await apple(t);
    await appCall(t, 'POST', '/app/auth/email/start', { dev: newDev(), body: { email: 'c@example.com' } });
    t.advance(3 * 864e5);
    await appHousekeeping(t.env, t.now);
    for (const tb of ['app_counters', 'app_codes', 'app_nonces']) expect(t.d1.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb}`).get().n, tb).toBe(0);
  });
});
