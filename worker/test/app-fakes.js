// Test fakes for the app account routes (src/app/*). Nothing here talks to Apple or the network.
//   - FakeApple: an RSA key set served as Apple's JWKS through env.__fetch, and identity tokens signed with it.
//   - fakeChain / signTransaction: a FAKE Apple-shaped x5c chain (P-384 root and intermediate, P-256 leaf,
//     Apple's marker extensions) built with a tiny DER encoder, and StoreKit 2 style ES256 JWS signed by it.
//     The Worker trusts it only because the tests inject the fake root as env.__appleRootsDer.
import { b64url } from '../src/crypto.js';
import { sha256Hex } from '../src/app/jose.js';

const enc = new TextEncoder();
const j64 = (o) => b64url(enc.encode(JSON.stringify(o)));

// ---------- Sign in with Apple ----------
export class FakeApple {
  static async create() {
    const a = new FakeApple();
    a.keys = [await FakeApple.key('kidA'), await FakeApple.key('kidB')];
    a.fetches = 0;
    a.down = false;
    return a;
  }
  static async key(kid) {
    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    return { kid, priv: kp.privateKey, jwk: { kty: 'RSA', kid, use: 'sig', alg: 'RS256', n: jwk.n, e: jwk.e } };
  }
  /** Responder for makeEnv().respond(). */
  responder() {
    return (url) => {
      if (!url.startsWith('https://appleid.apple.com/auth/keys')) return null;
      this.fetches++;
      if (this.down) return new Response('down', { status: 503 });
      return Response.json({ keys: this.keys.map((k) => k.jwk) });
    };
  }
  /** A signed identity token. `over` changes claims; opts: {kid, key (another FakeApple key), alg, header}. */
  async token(claims, { kid = 'kidA', key = null, alg = 'RS256', header = {} } = {}) {
    const k = key || this.keys.find((x) => x.kid === kid) || this.keys[0];
    const h = j64({ alg, kid, ...header });
    const p = j64(claims);
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', k.priv, enc.encode(h + '.' + p)));
    return `${h}.${p}.${b64url(sig)}`;
  }
}

let nonceN = 0;
export const rawNonce = () => 'rawNonce-' + String(++nonceN).padStart(6, '0') + '-abcdefghij';

/** Standard claims for `sub` at `nowMs`, with the hashed nonce. */
export async function appleClaims(nowMs, raw, over = {}) {
  const s = Math.floor(nowMs / 1000);
  return {
    iss: 'https://appleid.apple.com', aud: 'com.tim.lakeglance', exp: s + 600, iat: s, sub: '001234.abcdef0123456789.0420',
    nonce: await sha256Hex(raw), nonce_supported: true, email: 'angler@example.com', email_verified: 'true', is_private_email: 'false',
    auth_time: s, ...over,
  };
}

// ---------- DER encoder ----------
function len(n) {
  if (n < 128) return [n];
  const out = [];
  while (n > 0) { out.unshift(n & 0xff); n = Math.floor(n / 256); }
  return [0x80 | out.length, ...out];
}
const cat = (...parts) => { const n = parts.reduce((s, p) => s + p.length, 0); const o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
const tlv = (tag, ...content) => { const c = cat(...content); return cat(new Uint8Array([tag, ...len(c.length)]), c); };
const seq = (...x) => tlv(0x30, ...x);
const set = (...x) => tlv(0x31, ...x);
function intBytes(b) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  return b[0] & 0x80 ? cat(new Uint8Array([0]), b) : b;
}
const int = (v) => tlv(0x02, typeof v === 'number' ? intBytes(new Uint8Array([v >> 24 & 255, v >> 16 & 255, v >> 8 & 255, v & 255])) : intBytes(v));
function oid(s) {
  const n = s.split('.').map(Number);
  const out = [n[0] * 40 + n[1]];
  for (const v of n.slice(2)) {
    const b = [v & 0x7f];
    let x = Math.floor(v / 128);
    while (x > 0) { b.unshift((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
    out.push(...b);
  }
  return tlv(0x06, new Uint8Array(out));
}
const utf8 = (s) => tlv(0x0c, enc.encode(s));
const utc = (ms) => { const d = new Date(ms).toISOString(); return tlv(0x17, enc.encode(d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10) + d.slice(11, 13) + d.slice(14, 16) + d.slice(17, 19) + 'Z')); };
const bits = (b) => tlv(0x03, new Uint8Array([0]), b);
const octet = (b) => tlv(0x04, b);
const ctx = (n, ...x) => tlv(0xa0 + n, ...x);
const name = (cn) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));
function rawToDer(raw) { const h = raw.length / 2; return seq(int(raw.subarray(0, h)), int(raw.subarray(h))); }

const LEAF_OID = '1.2.840.113635.100.6.11.1';
const MID_OID = '1.2.840.113635.100.6.2.1';
const ECDSA_SHA384 = '1.2.840.10045.4.3.3';

async function ecKey(curve) { return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, true, ['sign', 'verify']); }

/** One certificate. signer: {priv, name}. opts: {ca, exts: [oid], notBefore, notAfter, serial}. */
async function makeCert({ subject, pub, signer, ca = false, exts = [], notBefore, notAfter, serial = 1 }) {
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pub));
  const extList = [];
  if (ca) extList.push(seq(oid('2.5.29.19'), tlv(0x01, new Uint8Array([0xff])), octet(seq(tlv(0x01, new Uint8Array([0xff]))))));
  for (const o of exts) extList.push(seq(oid(o), octet(new Uint8Array([0x05, 0x00]))));
  const tbs = seq(ctx(0, int(2)), int(serial), seq(oid(ECDSA_SHA384)), name(signer.name), seq(utc(notBefore), utc(notAfter)),
    name(subject), spki, ...(extList.length ? [ctx(3, seq(...extList))] : []));
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-384' }, signer.priv, tbs));
  return seq(tbs, seq(oid(ECDSA_SHA384)), bits(rawToDer(raw)));
}

/**
 * A fake Apple-shaped chain. opts tweak it for negative tests:
 *   leafExt (default true), midExt (default true), midCA (default true), leafSignedBy ('mid'|'stranger'),
 *   leafNotAfter, rootNotBefore, leafIssuer (issuer name written in the leaf; still signed by the intermediate).
 * Returns {root (DER), x5c: [leaf, mid, root] base64, leafPriv}.
 */
export async function fakeChain(nowMs, opts = {}) {
  const year = 365 * 864e5;
  const nb = nowMs - year, na = nowMs + 5 * year;
  const rootK = await ecKey('P-384'), midK = await ecKey('P-384'), leafK = await ecKey('P-256'), strangerK = await ecKey('P-384');
  const rootName = 'Fake Apple Root CA - G3 (TEST ONLY)';
  const root = await makeCert({ subject: rootName, pub: rootK.publicKey, signer: { priv: rootK.privateKey, name: rootName }, ca: true, notBefore: opts.rootNotBefore || nb, notAfter: na });
  const mid = await makeCert({ subject: 'Fake WWDR G6 (TEST ONLY)', pub: midK.publicKey, signer: { priv: rootK.privateKey, name: rootName }, ca: opts.midCA !== false,
    exts: opts.midExt === false ? [] : [MID_OID], notBefore: nb, notAfter: na, serial: 2 });
  const leafSigner = opts.leafSignedBy === 'stranger' ? strangerK.privateKey : midK.privateKey;
  const leaf = await makeCert({ subject: 'Fake Prod ECC Mac App Store and iTunes Store Receipt Signing (TEST ONLY)', pub: leafK.publicKey,
    signer: { priv: leafSigner, name: opts.leafIssuer || 'Fake WWDR G6 (TEST ONLY)' }, exts: opts.leafExt === false ? [] : [LEAF_OID], notBefore: nb, notAfter: opts.leafNotAfter || na, serial: 3 });
  const b64 = (u8) => Buffer.from(u8).toString('base64');
  return { root, x5c: [b64(leaf), b64(mid), b64(root)], leafPriv: leafK.privateKey };
}

/** StoreKit 2 style transaction payload. */
export function txPayload(nowMs, over = {}) {
  return {
    transactionId: '2000000123456789', originalTransactionId: '2000000111111111', webOrderLineItemId: '2000000099999999',
    bundleId: 'com.tim.lakeglance', productId: 'com.tim.lakeglance.yearly', subscriptionGroupIdentifier: '21000000',
    purchaseDate: nowMs - 864e5, originalPurchaseDate: nowMs - 864e5, expiresDate: nowMs + 364 * 864e5,
    quantity: 1, type: 'Auto-Renewable Subscription', inAppOwnershipType: 'PURCHASED', signedDate: nowMs - 60e3,
    environment: 'Production', transactionReason: 'PURCHASE', storefront: 'USA', storefrontId: '143441', price: 1990, currency: 'USD',
    ...over,
  };
}

/** Sign `payload` as an ES256 JWS with the chain's leaf. */
export async function signTransaction(chain, payload, { x5c = chain.x5c, alg = 'ES256', priv = chain.leafPriv } = {}) {
  const h = j64({ alg, x5c });
  const p = j64(payload);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(h + '.' + p)));
  return `${h}.${p}.${b64url(sig)}`;
}
