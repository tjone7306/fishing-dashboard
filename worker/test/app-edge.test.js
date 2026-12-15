// App sign-in edges (src/app/*): certificate and JWS parsing on damaged input, Apple key cache and claims,
// StoreKit payload checks, session tokens, App Store link moves. Apple is faked; nothing calls out.
import { describe, it, expect, beforeEach } from 'vitest';
import { b64url, hmac } from '../src/crypto.js';
import { DEVICE_HEADER } from '../src/devices.js';
import { accountId } from '../src/store.js';
import {
  bytesEqual, sha256Hex, decodeJws, verifyJwsRs256, verifyJwsEs256, oidString, parseCert, certKey, ecdsaDerToRaw, verifyCertSignature, b64ToBytes, OID,
} from '../src/app/jose.js';
import { APPLE_ROOT_CA_G3_B64 } from '../src/app/apple-root.js';
import { resetAppleKeyCache, appleKey, verifyIdentityToken, verifiedEmail, isRelayEmail, audiences, revokeAppleTokens } from '../src/app/siwa.js';
import { verifySignedJws, verifyTransaction, productIds } from '../src/app/storekit.js';
import { parseAppToken, appSession, appSessionLive, pruneAppSessions, endAppSessions } from '../src/app/session.js';
import { accountView, ipKey, APP_LIMITS } from '../src/app/routes.js';
import { dropCode, appHousekeeping } from '../src/app/store.js';
import { req } from './helpers.js';
import { withChat } from './chat-fakes.js';
import { FakeApple, appleClaims, rawNonce, fakeChain, txPayload, signTransaction } from './app-fakes.js';
import { strictEnv, call, J, record, patch, emails, signIn, DAY, HOUR } from './edge-helpers.js';

const NOW = Date.UTC(2026, 11, 13, 16, 0, 0);
const enc = new TextEncoder();
const part = (v) => b64url(enc.encode(typeof v === 'string' ? v : JSON.stringify(v)));
let devN = 0;
const newDev = () => 'devAPE' + String(++devN).padStart(18, 'A');
const appleKeys = await FakeApple.create();
const chain = await fakeChain(NOW);

function appEnv(over = {}) {
  const t = strictEnv();
  t.apple = Object.assign(Object.create(FakeApple.prototype), { keys: appleKeys.keys, fetches: 0, down: false });
  t.respond(t.apple.responder());
  withChat(t.env);
  Object.assign(t.env, { SOCIAL_APP_ACCOUNTS: 'on', __appleRootsDer: [chain.root], ...over });
  return t;
}
const app = async (t, method, path, { token, dev, body, ip = '203.0.113.7' } = {}) => J(await call(t.env, req(method, path, {
  token, body: method === 'POST' ? body || {} : undefined, headers: { 'CF-Connecting-IP': ip, ...(dev ? { [DEVICE_HEADER]: dev } : {}) },
})));
async function apple(t, claims = {}, dev = newDev(), opts) {
  const raw = rawNonce();
  const identity_token = await t.apple.token(await appleClaims(t.now, raw, claims), opts);
  return { ...(await app(t, 'POST', '/app/auth/apple', { dev, body: { identity_token, nonce: raw } })), dev };
}
async function codeIn(t, email, dev = newDev()) {
  expect((await app(t, 'POST', '/app/auth/email/start', { dev, body: { email } })).status).toBe(200);
  const code = /code: (\d{6})/.exec(emails(t).at(-1).text)[1];
  return { ...(await app(t, 'POST', '/app/auth/email/verify', { dev, body: { email, code } })), dev, code, id: await accountId(t.env, email) };
}
const link = async (t, s, over = {}) => app(t, 'POST', '/app/link-transaction', { token: s.token, dev: s.dev, body: { signed_transaction: await signTransaction(chain, txPayload(t.now, over)) } });

beforeEach(() => resetAppleKeyCache());

describe('compact JWS parsing', () => {
  it('anything not three base64url parts of JSON objects is null', () => {
    const h = part({ alg: 'x' }), p = part({ a: 1 });
    expect(decodeJws(`${h}.${p}.AA`)).toMatchObject({ header: { alg: 'x' }, payload: { a: 1 } });
    for (const bad of [null, 5, {}, '', 'a', 'a.b', `${h}.${p}`, `${h}.${p}.`, `.${p}.AA`, `${h}..AA`, `${h}.${p}.AA.AA`, `${h}.${p}.A+A`, `${part('{')}.${p}.AA`, `${part('null')}.${p}.AA`, `${h}.${part('5')}.AA`, `${h}.${p}.A`]) {
      expect(decodeJws(bad), String(bad)).toBeNull();
    }
    expect(decodeJws(`${h}.${p}.AA`, 10)).toBeNull();
  });
  it('a broken key or a signature of the wrong size is false, never a throw', async () => {
    const d = decodeJws(`${part({})}.${part({})}.AAAA`);
    expect(await verifyJwsRs256(d, { n: '!!', e: 'AQAB' })).toBe(false);
    expect(await verifyJwsRs256(d, null)).toBe(false);
    expect(await verifyJwsEs256(null, null)).toBe(false);
    expect(await verifyJwsEs256(d, null)).toBe(false);
    expect(await verifyJwsEs256({ ...d, signature: new Uint8Array(64) }, 'not a key')).toBe(false);
  });
  it('byte helpers', async () => {
    expect([bytesEqual(null, null), bytesEqual(new Uint8Array(1), new Uint8Array(2)), bytesEqual(new Uint8Array([1]), new Uint8Array([2])), bytesEqual(new Uint8Array([1]), new Uint8Array([1]))]).toEqual([false, false, false, true]);
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(enc.encode('abc'))).toBe(await sha256Hex('abc'));
  });
});

describe('certificate parsing on damaged input', () => {
  const root = b64ToBytes(APPLE_ROOT_CA_G3_B64);
  it('every truncation of a real certificate throws instead of half-parsing', () => {
    for (let n = 0; n < root.length; n += 7) expect(() => parseCert(root.subarray(0, n)), String(n)).toThrow();
    expect(() => parseCert(new Uint8Array([...root, 0]))).toThrow('x509: not a certificate');
  });
  it('a corrupted byte never verifies unless the signed content is untouched', async () => {
    const good = parseCert(root);
    expect(await verifyCertSignature(good, good)).toBe(true);
    for (let i = 0; i < root.length; i += 5) {
      const c = root.slice();
      c[i] ^= 0x41;
      let p = null;
      try { p = parseCert(c); } catch (e) { continue; }
      if (await verifyCertSignature(p, good)) expect(bytesEqual(p.tbs, good.tbs), String(i)).toBe(true); // e.g. the BIT STRING padding byte
    }
  });
  it('wrong shapes', () => {
    for (const b of [[], [0x30], [0x30, 0x80], [0x30, 0x85, 1, 1, 1, 1, 1], [0x30, 0x05, 0], [0x31, 0x00], [0x30, 0x00], [0x30, 0x06, 0x30, 0x00, 0x30, 0x00, 0x04, 0x00], [0x30, 0x0a, 0x30, 0x00, 0x30, 0x03, 0x06, 0x01, 0x2a, 0x03, 0x01, 0x00]]) {
      expect(() => parseCert(new Uint8Array(b)), b.join()).toThrow();
    }
    expect(parseCert(root.buffer).isCA).toBe(true); // an ArrayBuffer works too
  });
  it('dates: both DER forms, the 1950 pivot, and junk', () => {
    // Swap the notBefore UTCTime ("140430181906Z") of the real root for other 13-character UTCTimes.
    const at = Buffer.from(root).indexOf('140430181906Z');
    expect(at).toBeGreaterThan(0);
    const with_ = (text, tag) => { const c = root.slice(); c.set(enc.encode(text), at); if (tag) c[at - 2] = tag; return c; };
    expect(parseCert(root).notBefore).toBe(Date.UTC(2014, 3, 30, 18, 19, 6));
    expect(parseCert(with_('500101000000Z')).notBefore).toBe(Date.UTC(1950, 0, 1));
    expect(parseCert(with_('491231235959Z')).notBefore).toBe(Date.UTC(2049, 11, 31, 23, 59, 59));
    expect(() => parseCert(with_('14043018190xZ'))).toThrow('der: bad time');
    expect(() => parseCert(with_('140430181906Z', 0x18))).toThrow('der: bad time'); // GeneralizedTime needs a 4-digit year
  });
  it('object ids in all three arcs', () => {
    expect(oidString(new Uint8Array([0x09, 0x92, 0x26]))).toBe('0.9.2342');
    expect(oidString(new Uint8Array([0x2a, 0x86, 0x48]))).toBe('1.2.840');
    expect(oidString(new Uint8Array([0x55, 0x1d, 0x13]))).toBe(OID.basicConstraints);
  });
  it('unsupported keys and algorithms verify nothing', async () => {
    const good = parseCert(root);
    expect(await certKey({ ...good, curve: '1.2.3' })).toBeNull();
    expect(await certKey({ ...good, keyType: '1.2.840.113549.1.1.1' })).toBeNull();
    expect(await verifyCertSignature({ ...good, sigAlg: '1.2.840.113549.1.1.11' }, good)).toBe(false);
    expect(await verifyCertSignature(good, { ...good, curve: null })).toBe(false);
    expect(await verifyCertSignature({ ...good, sig: new Uint8Array([1, 2]) }, good)).toBe(false);
    expect(await verifyCertSignature(good, { ...good, spki: new Uint8Array([1]) })).toBe(false);
    expect(await verifyCertSignature({ ...good, sigAlg: OID.ecdsaSha256 }, good)).toBe(false); // right key, wrong hash
  });
  it('ECDSA signatures: short values are padded, long or extra ones refused', () => {
    expect([...ecdsaDerToRaw(new Uint8Array([0x30, 6, 2, 1, 5, 2, 1, 7]), 4)]).toEqual([0, 0, 0, 5, 0, 0, 0, 7]);
    for (const b of [[0x31, 6, 2, 1, 5, 2, 1, 7], [0x30, 6, 2, 1, 5, 4, 1, 7], [0x30, 3, 2, 1, 5], [0x30, 9, 2, 5, 1, 1, 1, 1, 1, 2, 0], [0x30, 6, 2, 1, 5, 2, 1, 7, 0]]) expect(ecdsaDerToRaw(new Uint8Array(b), 4), b.join()).toBeNull();
  });
});

describe('Apple keys and identity token claims', () => {
  const fx = (t) => t.env.__fetch;
  it('uses the copy in KV for a day, then fetches again', async () => {
    const t = appEnv();
    expect((await appleKey(t.env, 'kidA', fx(t), t.now)).kid).toBe('kidA');
    expect(t.apple.fetches).toBe(1);
    resetAppleKeyCache(); // a new isolate
    expect((await appleKey(t.env, 'kidB', fx(t), t.now)).kid).toBe('kidB');
    expect(t.apple.fetches).toBe(1);
    t.advance(DAY + 1000);
    await appleKey(t.env, 'kidA', fx(t), t.now);
    expect(t.apple.fetches).toBe(2);
  });
  it('a key list with no usable RSA key counts as Apple being down (503), and is not cached', async () => {
    for (const body of [{}, { keys: 'x' }, { keys: [] }, { keys: [null, { kty: 'EC', kid: 'a' }, { kty: 'RSA', kid: 'a' }] }]) {
      const t = appEnv();
      const f = async () => Response.json(body);
      const tok = await t.apple.token(await appleClaims(t.now, rawNonce()));
      expect(await verifyIdentityToken(t.env, tok, 'x', t.now, f)).toEqual({ error: 'apple_unavailable', status: 503 });
      expect(await t.env.ACCOUNTS.get('apple:jwks')).toBeNull();
      resetAppleKeyCache();
    }
  });
  it('KV trouble does not stop sign-in', async () => {
    const t = appEnv();
    t.env.ACCOUNTS = { get: async () => { throw new Error('KV'); }, put: async () => { throw new Error('KV'); } };
    expect((await appleKey(t.env, 'kidA', fx(t), t.now)).kid).toBe('kidA');
  });
  it('claims: bad sub, iat or exp types, array audience, unsigned header kid', async () => {
    const t = appEnv();
    const run = async (over, opts) => { const raw = rawNonce(); const r = await verifyIdentityToken(t.env, await t.apple.token(await appleClaims(t.now, raw, over), opts), raw, t.now, fx(t)); return r.error || 'ok'; };
    const s = t.now / 1000;
    expect(await run({})).toBe('ok');
    expect(await run({ aud: ['other', 'com.tim.lakeglance'] })).toBe('ok');
    expect(await run({ aud: [] })).toBe('wrong_audience');
    for (const sub of [undefined, 5, '', 'a b', 'x'.repeat(129), '../acct']) expect(await run({ sub }), String(sub)).toBe('bad_token');
    expect(await run({ iat: undefined })).toBe('bad_token');
    expect(await run({ iat: s + 121 })).toBe('bad_token');
    expect(await run({ iat: s + 120 })).toBe('ok');
    for (const exp of [undefined, String(s + 600), s]) expect(await run({ exp }), String(exp)).toBe('token_expired');
    expect(await run({}, { kid: 5 })).toBe('bad_token');
    expect(await run({}, { alg: 'none' })).toBe('bad_token');
    expect(await run({ nonce: undefined })).toBe('bad_nonce');
  });
  it('verified email and relay detection', () => {
    expect(verifiedEmail({ email: 'a@x.com', email_verified: true })).toEqual({ email: 'a@x.com', relay: false });
    expect(verifiedEmail({ email: 'a@PrivateRelay.AppleID.com', email_verified: 'true' })).toEqual({ email: 'a@PrivateRelay.AppleID.com', relay: true });
    expect(verifiedEmail({ email: 'a@x.com', email_verified: 'true', is_private_email: true }).relay).toBe(true);
    for (const c of [{}, { email: 'a@x.com' }, { email: 'a@x.com', email_verified: 'false' }, { email: 5, email_verified: true }]) expect(verifiedEmail(c)).toBeNull();
    expect([isRelayEmail(null), isRelayEmail('x'), isRelayEmail('a@evil-privaterelay.appleid.com')]).toEqual([false, false, false]);
    expect(audiences({ APPLE_SIWA_AUDIENCES: ' a , ,b' })).toEqual(['a', 'b']);
    expect(audiences({})).toEqual(['com.tim.lakeglance']);
  });
  it('token revocation is still a stub: it says so, and reports whether it would run', () => {
    const acct = { apple_sub: 's' };
    const all = { APPLE_TEAM_ID: 't', APPLE_SIWA_KEY_ID: 'k', APPLE_SIWA_PRIVATE_KEY: 'FAKE', APPLE_SIWA_CLIENT_ID: 'c', APPLE_SIWA_REVOKE: 'on' };
    expect(revokeAppleTokens(all, null)).toEqual({ status: 'none' });
    expect(revokeAppleTokens(all, acct)).toEqual({ status: 'stub', would_revoke: true });
    for (const k of Object.keys(all)) expect(revokeAppleTokens({ ...all, [k]: '' }, acct).would_revoke, k).toBe(false);
  });
});

describe('Sign in with Apple accounts', () => {
  it('needs a device id', async () => {
    const t = appEnv();
    for (const p of ['/app/auth/apple', '/app/auth/email/start', '/app/auth/email/verify']) expect(await app(t, 'POST', p), p).toEqual({ status: 400, error: 'device_required' });
    expect(t.calls).toEqual([]);
  });
  it('a web member who moves to a new Apple id: the old Apple id no longer opens the account', async () => {
    const t = appEnv();
    const one = await apple(t, { sub: 'old.sub' });
    const two = await apple(t, { sub: 'new.sub' });
    expect([one.status, two.status, two.linked]).toEqual([200, 200, 'email']);
    expect(await t.env.ACCOUNTS.get('apple:old.sub')).toBeNull();
    expect(await t.env.ACCOUNTS.get('apple:new.sub')).toBe(await accountId(t.env, 'angler@example.com'));
  });
  it('an Apple-only account picks up its email the first time Apple shares one', async () => {
    const t = appEnv();
    const a = await apple(t, { sub: 'quiet.sub', email: undefined });
    expect(a.account.sign_in).toEqual({ apple: true, email: false });
    expect(a.account.profile.display_name).toBe('Signed in');
    const b = await apple(t, { sub: 'quiet.sub', email: 'x@privaterelay.appleid.com' });
    expect(b.linked).toBe('apple');
    expect(b.account.sign_in).toEqual({ apple: true, email: true });
    expect(JSON.stringify(b)).not.toContain('x@privaterelay'); // the full email is never sent back
  });
  it('a verified address we can not normalize falls back to an Apple-only account', async () => {
    const t = appEnv();
    const r = await apple(t, { sub: 'odd.sub', email: 'not-an-email' });
    expect([r.status, r.linked, r.created]).toEqual([200, 'new', true]);
  });
});

describe('email codes', () => {
  it('guesses are limited per network too', async () => {
    const t = appEnv();
    const [limit] = APP_LIMITS.verify_per_ip;
    let last;
    for (let i = 0; i <= limit; i++) last = await app(t, 'POST', '/app/auth/email/verify', { dev: newDev(), body: { email: `g${i}@example.com`, code: '123456' } });
    expect(last).toMatchObject({ status: 429, error: 'rate_limited', retry_after: 3600 });
    expect((await app(t, 'POST', '/app/auth/email/verify', { dev: newDev(), ip: '203.0.113.8', body: { email: 'z@example.com', code: '123456' } })).error).toBe('code_expired');
  });
  it('the network key hides the address and changes every day', async () => {
    const t = appEnv();
    const k = (ip, at = t.now) => ipKey(t.env, new Request('https://x.example', { headers: ip ? { 'CF-Connecting-IP': ip } : {} }), at);
    const a = await k('203.0.113.7');
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(await k('203.0.113.7')).toBe(a);
    expect(new Set([a, await k('203.0.113.8'), await k('203.0.113.7', t.now + DAY), await k(null)]).size).toBe(4);
  });
  it('a race on the last step: only one request gets the session', async () => {
    const t = appEnv();
    const dev = newDev(), email = 'race@example.com';
    await app(t, 'POST', '/app/auth/email/start', { dev, body: { email } });
    const code = /code: (\d{6})/.exec(emails(t).at(-1).text)[1];
    t.env.CHAT_DB.jitter = true;
    const rs = await Promise.all([1, 2, 3, 4].map(() => app(t, 'POST', '/app/auth/email/verify', { dev, body: { email, code } })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of rs.filter((x) => x.status !== 200)) expect(r.error).toBe('code_expired');
  });
});

describe('session tokens', () => {
  const sign = async (t, text) => { const b = part(text); return `as1.${b}.${b64url(await hmac(t.env.HMAC_SECRET, 'appsess1.' + b))}`; };
  it('well-signed junk, wrong types and the exact expiry second are refused', async () => {
    const t = appEnv();
    const sec = t.now / 1000;
    for (const p of ['{', 'null', '5', {}, { s: 1, a: 'x', exp: sec + 9 }, { s: 'x', exp: sec + 9 }, { s: 'x', a: 'y' }, { s: 'x', a: 'y', exp: sec }]) expect(await parseAppToken(t.env, await sign(t, p), t.now), JSON.stringify(p)).toBeNull();
    expect(await parseAppToken(t.env, await sign(t, { s: 'x', a: 'y', exp: sec + 1 }), t.now)).toMatchObject({ sid: 'x', a: 'y' });
    for (const bad of [null, 5, 'as1.a', 'v1.a.b', 'as1.' + 'a'.repeat(500) + '.b', 'as1.a.b']) expect(await parseAppToken(t.env, bad, t.now)).toBeNull();
  });
  it('a web pass token is not an app session, and the other way round', async () => {
    const t = appEnv();
    const web = await signIn(t, 'w@example.com');
    const a = await codeIn(t, 'a@example.com');
    expect((await app(t, 'GET', '/app/me', { token: web.token, dev: a.dev })).status).toBe(401);
    for (const p of ['/pass/refresh', '/checkout', '/portal', '/claim']) expect((await app(t, 'POST', p, { token: a.token, dev: a.dev })).status, p).toBe(401);
    expect((await app(t, 'GET', '/topo/manifest.json', { token: a.token, dev: a.dev })).status).toBe(401);
  });
  it('a session record that belongs to another account is refused', async () => {
    const t = appEnv();
    const a = await codeIn(t, 'a@example.com');
    const sid = (await record(t, a.id)).app_sessions[0].sid;
    await t.env.ACCOUNTS.put('aps:' + sid, JSON.stringify({ a: 'someone else', d: a.dev }));
    expect(await app(t, 'GET', '/app/me', { token: a.token, dev: a.dev })).toEqual({ status: 401, error: 'signin' });
  });
  it('live check for open sockets: live, bumped, gone, flag off', async () => {
    const t = appEnv();
    const a = await codeIn(t, 'a@example.com');
    const sid = (await record(t, a.id)).app_sessions[0].sid;
    expect(await appSessionLive(t.env, sid, a.id)).toBeNull();
    expect(await appSessionLive(t.env, sid, 'other')).toBe('signin');
    await t.env.ACCOUNTS.put('aps:' + sid, JSON.stringify({ a: a.id, d: a.dev, bumped: true }));
    expect(await appSessionLive(t.env, sid, a.id)).toBe('device_removed');
    await t.env.ACCOUNTS.delete('aps:' + sid);
    expect(await appSessionLive(t.env, sid, a.id)).toBe('signin');
    t.env.SOCIAL_APP_ACCOUNTS = 'off';
    expect(await appSessionLive(t.env, sid, a.id)).toBe('signin');
    expect(await appSession(t.env, new Request('https://x.example'), a.token, t.now)).toEqual({ error: 'signin' });
  });
  it('damaged session lists on old records are tolerated', async () => {
    const t = appEnv();
    const acct = { id: 'x', app_sessions: [null, { sid: 's1', d: 'd1', exp: 1 }] };
    await pruneAppSessions(t.env, acct); // no device list at all: every session ends
    expect(acct.app_sessions).toEqual([]);
    await pruneAppSessions(t.env, { id: 'y' });
    const none = { id: 'z' };
    await endAppSessions(t.env, none);
    expect(none.app_sessions).toEqual([]);
  });
  it('signed in but an unknown /app path is a 404', async () => {
    const t = appEnv();
    const a = await codeIn(t, 'a@example.com');
    for (const [m, p] of [['GET', '/app/nope'], ['POST', '/app/me'], ['GET', '/app/session/refresh']]) expect(await app(t, m, p, { token: a.token, dev: a.dev })).toEqual({ status: 404, error: 'not_found' });
  });
});

describe('StoreKit transactions', () => {
  it('damaged chains: not certificates, wrong count, names that do not chain, an over-long certificate', async () => {
    const env = { __appleRootsDer: [chain.root] };
    const other = await fakeChain(NOW);
    const run = async (x5c) => (await verifySignedJws(env, await signTransaction(chain, txPayload(NOW), { x5c }), NOW)).error;
    expect(await run(chain.x5c)).toBeUndefined();
    for (const [why, x5c] of Object.entries({ text: ['a', 'b', 'c'], notBase64: ['*', '*', '*'], two: chain.x5c.slice(0, 2), four: [...chain.x5c, chain.x5c[2]], numbers: [1, 2, 3], none: null, string: 'abc',
      swapped: [chain.x5c[1], chain.x5c[0], chain.x5c[2]], rootAsMid: [chain.x5c[0], chain.x5c[2], chain.x5c[2]], strangerLeaf: [other.x5c[0], chain.x5c[1], chain.x5c[2]], long: ['A'.repeat(8000), chain.x5c[1], chain.x5c[2]] })) {
      expect(await run(x5c), why).toBe('bad_signature');
    }
    expect((await verifySignedJws(env, 'junk', NOW)).error).toBe('bad_transaction');
  });
  it('payload: missing environment means Production, ids must be digits, a bad token is dropped', async () => {
    const env = { __appleRootsDer: [chain.root] };
    const run = async (over, e = env) => verifyTransaction(e, await signTransaction(chain, txPayload(NOW, over)), NOW);
    const ok = await run({ environment: undefined, type: undefined, transactionId: undefined, appAccountToken: 'nope' });
    expect(ok.tx).toMatchObject({ environment: 'Production', transaction_id: '', app_account_token: null });
    expect((await run({ appAccountToken: 'ABCDEF01-2345-6789-ABCD-EF0123456789' })).tx.app_account_token).toBe('abcdef01-2345-6789-abcd-ef0123456789');
    for (const originalTransactionId of [undefined, '', 'abc', '1'.repeat(33), '12:34']) expect((await run({ originalTransactionId })).error, String(originalTransactionId)).toBe('bad_transaction');
    for (const expiresDate of [undefined, 'x', NOW]) expect((await run({ expiresDate })).error, String(expiresDate)).toBe('subscription_expired');
    expect((await run({ environment: 'Sandbox' })).error).toBe('sandbox_not_allowed');
    expect((await run({ environment: 'Sandbox' }, { ...env, APP_STORE_ALLOW_SANDBOX: 'true' })).tx.environment).toBe('Sandbox');
    expect(productIds({ APP_STORE_PRODUCT_IDS: 'a, b,' })).toEqual(['a', 'b']);
  });
  it('a leaf signed by the right key but naming another issuer is refused', async () => {
    const odd = await fakeChain(NOW, { leafIssuer: 'Someone Else' });
    expect((await verifySignedJws({ __appleRootsDer: [odd.root] }, await signTransaction(odd, txPayload(NOW)), NOW)).error).toBe('bad_signature');
  });
  it('a signed date in the future does not move the certificate check', async () => {
    const late = await fakeChain(NOW, { leafNotAfter: NOW - DAY });
    const r = await verifySignedJws({ __appleRootsDer: [late.root] }, await signTransaction(late, txPayload(NOW, { signedDate: NOW + HOUR })), NOW);
    expect(r.error).toBe('bad_signature');
  });
  it('a new subscription replaces the old link; a replay of an older receipt never shortens the membership', async () => {
    const t = appEnv();
    const a = await codeIn(t, 'a@example.com');
    const full = await link(t, a);
    expect(full.status).toBe(200);
    expect((await link(t, a, { expiresDate: t.now + DAY })).expires_at).toBe(full.expires_at);
    expect((await link(t, a, { originalTransactionId: '3000000222222222', expiresDate: t.now + 30 * DAY })).expires_at).toBe(t.now + 30 * DAY);
    expect(await t.env.ACCOUNTS.get('ast:2000000111111111')).toBeNull();
    expect(await t.env.ACCOUNTS.get('ast:3000000222222222')).toBe(a.id);
    expect((await app(t, 'POST', '/app/link-transaction', { token: a.token, dev: a.dev, body: { signed_transaction: 5 } })).error).toBe('bad_transaction');
  });
  it('a subscription linked to a deleted account can move to a new one', async () => {
    const t = appEnv();
    const a = await codeIn(t, 'a@example.com'), b = await codeIn(t, 'b@example.com');
    await link(t, a);
    expect((await link(t, b)).error).toBe('linked_to_other_account');
    expect(await app(t, 'POST', '/account/delete', { token: a.token, dev: a.dev })).toMatchObject({ deleted: true, app_store_subscription_active: true });
    expect((await link(t, b)).status).toBe(200);
  });
});

describe('account summary', () => {
  it('membership source: none, web trial, web, App Store, both; the later end wins', async () => {
    const t = strictEnv();
    const base = { id: 'x', email: 'a@x.com' };
    const m = async (over) => (await accountView(t.env, { ...base, ...over }, t.now)).membership;
    const web = t.now + DAY, appUntil = t.now + 2 * DAY;
    expect(await m({})).toEqual({ state: 'free', source: null, until: null });
    expect(await m({ trial_end: web })).toEqual({ state: 'trial', source: 'web_trial', until: web });
    expect(await m({ paid_until: web })).toEqual({ state: 'paid', source: 'web', until: web });
    expect(await m({ app_paid_until: appUntil })).toEqual({ state: 'paid', source: 'app_store', until: appUntil });
    expect(await m({ paid_until: web, app_paid_until: appUntil })).toEqual({ state: 'paid', source: 'app_store+web', until: appUntil });
    expect(await m({ app_paid_until: t.now })).toEqual({ state: 'free', source: null, until: null });
  });
});

describe('app database trouble', () => {
  it('cleanup without a database is a no-op; a real storage error stops a deletion so it can be retried', async () => {
    await appHousekeeping({}, NOW);
    await dropCode({}, 'x');
    const boom = { CHAT_DB: { prepare: () => ({ bind: () => ({ run: async () => { throw new Error('D1_ERROR: overloaded'); } }) }) } };
    await expect(dropCode(boom, 'x')).rejects.toThrow('overloaded');
  });
});
