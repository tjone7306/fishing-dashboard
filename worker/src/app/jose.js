// Minimal JOSE + X.509 helpers for the app account routes (no dependencies, Web Crypto only, so they run
// unchanged in Workers and in Node tests).
//   - decodeJws / verifyJwsRs256 / verifyJwsEs256: compact JWS (Sign in with Apple identity tokens are
//     RS256; StoreKit 2 signed transactions are ES256 with an x5c header).
//   - parseCert / verifyCertSignature: just enough DER / X.509 to check an x5c chain
//     (tbsCertificate, issuer/subject, validity, SubjectPublicKeyInfo, extension OIDs, basicConstraints).
import { b64urlToBytes } from '../crypto.js';

const dec = new TextDecoder();
const enc = new TextEncoder();

export function b64ToBytes(s) {
  const bin = atob(String(s).replace(/\s+/g, ''));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
export async function sha256Hex(data) {
  const buf = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? enc.encode(data) : data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- compact JWS ----------
const JWS_PART = /^[A-Za-z0-9_-]*$/;

/** {header, payload, signingInput, signature} or null when not a well-formed compact JWS. */
export function decodeJws(jws, maxLen = 16384) {
  if (typeof jws !== 'string' || jws.length > maxLen) return null;
  const parts = jws.split('.');
  if (parts.length !== 3 || !parts.every((p) => JWS_PART.test(p)) || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const header = JSON.parse(dec.decode(b64urlToBytes(parts[0])));
    const payload = JSON.parse(dec.decode(b64urlToBytes(parts[1])));
    if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') return null;
    return { header, payload, signingInput: enc.encode(parts[0] + '.' + parts[1]), signature: b64urlToBytes(parts[2]) };
  } catch (e) {
    return null;
  }
}

/** RS256 with a public JWK ({kty:'RSA', n, e}). */
export async function verifyJwsRs256(d, jwk) {
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, d.signature, d.signingInput);
  } catch (e) {
    return false;
  }
}

/** ES256 (raw r||s, 64 bytes) with a CryptoKey for P-256. */
export async function verifyJwsEs256(d, key) {
  if (!d || d.signature.length !== 64) return false;
  try {
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, d.signature, d.signingInput);
  } catch (e) {
    return false;
  }
}

// ---------- DER ----------
function tlv(b, off) {
  if (off + 2 > b.length) throw new Error('der: short');
  const tag = b[off];
  let len = b[off + 1];
  let p = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || p + n > b.length) throw new Error('der: bad length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[p + i];
    p += n;
  }
  if (p + len > b.length) throw new Error('der: overrun');
  return { tag, start: off, cstart: p, end: p + len };
}
function children(b, node) {
  const out = [];
  for (let p = node.cstart; p < node.end;) { const c = tlv(b, p); out.push(c); p = c.end; }
  return out;
}
const content = (b, n) => b.subarray(n.cstart, n.end);
const whole = (b, n) => b.subarray(n.start, n.end);

export function oidString(bytes) {
  const out = [];
  let v = 0;
  for (let i = 0; i < bytes.length; i++) {
    v = v * 128 + (bytes[i] & 0x7f);
    if (!(bytes[i] & 0x80)) {
      if (!out.length) { const a = v < 40 ? 0 : v < 80 ? 1 : 2; out.push(a, v - a * 40); } else out.push(v);
      v = 0;
    }
  }
  return out.join('.');
}

function derTime(b, n) {
  const s = dec.decode(content(b, n));
  let m;
  if (n.tag === 0x17 && (m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) {
    const y = Number(m[1]);
    return Date.UTC(y < 50 ? 2000 + y : 1900 + y, m[2] - 1, m[3], m[4], m[5], m[6]);
  }
  if (n.tag === 0x18 && (m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s))) {
    return Date.UTC(Number(m[1]), m[2] - 1, m[3], m[4], m[5], m[6]);
  }
  throw new Error('der: bad time');
}

export const OID = {
  ecPublicKey: '1.2.840.10045.2.1',
  p256: '1.2.840.10045.3.1.7',
  p384: '1.3.132.0.34',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  ecdsaSha384: '1.2.840.10045.4.3.3',
  basicConstraints: '2.5.29.19',
};

/**
 * Parse one X.509 certificate (DER bytes). Returns
 * {der, tbs, sigAlg, sig, issuer, subject, notBefore, notAfter, spki, curve, extensions: Set<oid>, isCA}.
 * Throws on anything malformed.
 */
export function parseCert(der) {
  const b = der instanceof Uint8Array ? der : new Uint8Array(der);
  const cert = tlv(b, 0);
  if (cert.tag !== 0x30 || cert.end !== b.length) throw new Error('x509: not a certificate');
  const [tbsN, algN, sigN] = children(b, cert);
  if (!tbsN || tbsN.tag !== 0x30 || !algN || !sigN || sigN.tag !== 0x03) throw new Error('x509: shape');
  const sigAlg = oidString(content(b, children(b, algN)[0]));
  const sig = content(b, sigN).subarray(1); // BIT STRING: drop the unused-bits byte
  let f = children(b, tbsN);
  if (f[0] && f[0].tag === 0xa0) f = f.slice(1); // [0] version
  const [, , issuerN, validityN, subjectN, spkiN, ...rest] = f; // serial, signature alg, ...
  if (!spkiN || spkiN.tag !== 0x30) throw new Error('x509: no key');
  const [nb, na] = children(b, validityN);
  const spkiAlg = children(b, children(b, spkiN)[0]);
  const keyType = oidString(content(b, spkiAlg[0]));
  const curve = spkiAlg[1] && spkiAlg[1].tag === 0x06 ? oidString(content(b, spkiAlg[1])) : null;
  const extensions = new Set();
  let isCA = false;
  const extWrap = rest.find((n) => n.tag === 0xa3);
  if (extWrap) {
    for (const ext of children(b, children(b, extWrap)[0])) {
      const parts = children(b, ext);
      const oid = oidString(content(b, parts[0]));
      extensions.add(oid);
      if (oid === OID.basicConstraints) {
        const os = parts[parts.length - 1];
        const seq = tlv(content(b, os), 0);
        const inner = content(b, os);
        const kids = children(inner, seq);
        isCA = !!(kids[0] && kids[0].tag === 0x01 && inner[kids[0].cstart] !== 0);
      }
    }
  }
  return {
    der: b, tbs: whole(b, tbsN), sigAlg, sig, issuer: whole(b, issuerN), subject: whole(b, subjectN),
    notBefore: derTime(b, nb), notAfter: derTime(b, na), spki: whole(b, spkiN), keyType, curve, extensions, isCA,
  };
}

const CURVES = { [OID.p256]: { name: 'P-256', size: 32 }, [OID.p384]: { name: 'P-384', size: 48 } };

/** CryptoKey for an EC certificate's public key, or null for unsupported keys. */
export async function certKey(c) {
  const cv = CURVES[c.curve];
  if (c.keyType !== OID.ecPublicKey || !cv) return null;
  return crypto.subtle.importKey('spki', c.spki, { name: 'ECDSA', namedCurve: cv.name }, false, ['verify']);
}

/** DER ECDSA-Sig-Value (SEQUENCE {r, s}) -> raw r||s of `size` bytes each, or null. */
export function ecdsaDerToRaw(sig, size) {
  try {
    const seq = tlv(sig, 0);
    if (seq.tag !== 0x30 || seq.end !== sig.length) return null;
    const ints = children(sig, seq);
    if (ints.length !== 2 || ints.some((n) => n.tag !== 0x02)) return null;
    const out = new Uint8Array(size * 2);
    ints.forEach((n, i) => {
      let v = content(sig, n);
      while (v.length > size && v[0] === 0) v = v.subarray(1);
      if (v.length > size) throw new Error('ecdsa: too long');
      out.set(v, i * size + (size - v.length));
    });
    return out;
  } catch (e) {
    return null;
  }
}

/** True when `issuer`'s key made `child`'s signature (ECDSA with SHA-256 or SHA-384). */
export async function verifyCertSignature(child, issuer) {
  const hash = child.sigAlg === OID.ecdsaSha256 ? 'SHA-256' : child.sigAlg === OID.ecdsaSha384 ? 'SHA-384' : null;
  const cv = CURVES[issuer.curve];
  if (!hash || !cv) return false;
  const raw = ecdsaDerToRaw(child.sig, cv.size);
  if (!raw) return false;
  try {
    const key = await certKey(issuer);
    return !!key && (await crypto.subtle.verify({ name: 'ECDSA', hash }, key, raw, child.tbs));
  } catch (e) {
    return false;
  }
}
