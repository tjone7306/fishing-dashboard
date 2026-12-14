// Photo metadata stripper (docs/SOCIAL-MEDIA.md section 4a). Plain JS, no dependencies.
// Removes EXIF (incl. GPS), XMP, IPTC, comments, maker notes, MPF extra images and trailing data, keeping
// only what is needed to draw the picture correctly (ICC colour profile, JFIF/Adobe markers, PNG colour
// chunks, the JPEG orientation). Anything that can't be parsed throws StripError: the caller refuses the
// upload rather than storing a file that might still carry a location.

export class StripError extends Error {
  constructor(msg) { super(msg); this.name = 'StripError'; }
}
const bad = (m) => { throw new StripError(m); };

const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function concat(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------- JPEG
/** Orientation (1-8) from an APP1 Exif payload (the bytes after the 2-byte length), or 1. */
export function exifOrientation(seg) {
  try {
    if (seg.length < 14 || ascii(seg, 0, 6) !== 'Exif\0\0') return 1;
    const t = seg.subarray(6);
    const le = ascii(t, 0, 2) === 'II';
    if (!le && ascii(t, 0, 2) !== 'MM') return 1;
    const r16 = (o) => (le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
    const r32 = (o) => (le ? le32(t, o) : be32(t, o));
    if (r16(2) !== 42) return 1;
    const ifd = r32(4);
    if (ifd + 2 > t.length) return 1;
    const n = r16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > t.length) break;
      if (r16(e) === 0x0112) {
        const v = r16(e + 8);
        return v >= 1 && v <= 8 ? v : 1;
      }
    }
  } catch (e) { /* fall through */ }
  return 1;
}

/** A minimal APP1 Exif segment (marker included) holding only the Orientation tag. */
export function orientationSegment(v) {
  const tiff = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, // big-endian header, IFD0 at 8
    0, 1, // one entry
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, v, 0, 0, // Orientation SHORT count 1 value v
    0, 0, 0, 0]; // no next IFD
  const payload = [...'Exif\0\0'].map((c) => c.charCodeAt(0)).concat(tiff);
  const len = payload.length + 2;
  return new Uint8Array([0xff, 0xe1, len >> 8, len & 0xff, ...payload]);
}

// Kept segments (besides SOFn/DHT/DQT/DRI/SOS/EOI): APP0 JFIF/JFXX, APP2 ICC_PROFILE, APP14 Adobe.
function keepApp(marker, payload) {
  if (marker === 0xe0) return ascii(payload, 0, 5) === 'JFIF\0' || ascii(payload, 0, 5) === 'JFXX\0';
  if (marker === 0xe2) return ascii(payload, 0, 12) === 'ICC_PROFILE\0';
  if (marker === 0xee) return ascii(payload, 0, 5) === 'Adobe';
  return false;
}

export function stripJpeg(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) bad('not a jpeg');
  const out = [b.subarray(0, 2)];
  let orientation = 1;
  let sawFrame = false, sawScan = false, wroteOrientation = false;
  let i = 2;
  for (;;) {
    if (i >= b.length) bad('jpeg ended before EOI');
    if (b[i] !== 0xff) bad('jpeg marker expected');
    while (b[i] === 0xff) i++; // fill bytes
    if (i >= b.length) bad('jpeg truncated');
    const m = b[i];
    const at = i - 1;
    i++;
    if (m === 0xd9) { // EOI: done, drop everything after it
      if (!sawScan) bad('jpeg without image data');
      out.push(new Uint8Array([0xff, 0xd9]));
      break;
    }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(new Uint8Array([0xff, m])); continue; }
    if (i + 2 > b.length) bad('jpeg truncated');
    const len = be16(b, i);
    if (len < 2 || i + len > b.length) bad('jpeg segment length');
    const payload = b.subarray(i + 2, i + len);
    const seg = b.subarray(at, i + len);
    i += len;
    const isApp = m >= 0xe0 && m <= 0xef;
    if (isApp || m === 0xfe) {
      if (m === 0xe1 && orientation === 1) orientation = exifOrientation(payload);
      if (isApp && keepApp(m, payload)) out.push(seg);
      continue; // dropped: Exif, XMP, MPF, IPTC/Photoshop, comments, maker APPn
    }
    // Write the rebuilt orientation just before the first non-APP segment.
    if (!wroteOrientation) {
      wroteOrientation = true;
      if (orientation !== 1) out.push(orientationSegment(orientation));
    }
    if ((m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)) sawFrame = true;
    out.push(seg);
    if (m === 0xda) { // SOS: copy entropy-coded data up to the next real marker
      if (!sawFrame) bad('scan before frame');
      sawScan = true;
      const start = i;
      while (i < b.length) {
        if (b[i] === 0xff) {
          const n = b[i + 1];
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { i += 2; continue; }
          if (n === 0xff) { i++; continue; }
          break;
        }
        i++;
      }
      if (i >= b.length) bad('jpeg scan truncated');
      out.push(b.subarray(start, i));
    }
  }
  return concat(out);
}

// ---------------------------------------------------------------- PNG
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT']);

export function stripPng(b) {
  for (let k = 0; k < 8; k++) if (b[k] !== PNG_SIG[k]) bad('not a png');
  const out = [b.subarray(0, 8)];
  let i = 8, first = true, sawData = false;
  for (;;) {
    if (i + 12 > b.length) bad('png truncated');
    const len = be32(b, i);
    const type = ascii(b, i + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(type)) bad('png chunk type');
    const end = i + 12 + len;
    if (end > b.length) bad('png chunk length');
    if (first && type !== 'IHDR') bad('png without IHDR');
    first = false;
    if (type === 'IDAT') sawData = true;
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') break; // drop anything after IEND
  }
  if (!sawData) bad('png without image data');
  return concat(out);
}

// ---------------------------------------------------------------- WebP
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

export function stripWebp(b) {
  if (b.length < 20 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') bad('not a webp');
  const riffEnd = Math.min(8 + le32(b, 4), b.length);
  const chunks = [];
  let i = 12, sawImage = false;
  while (i + 8 <= riffEnd) {
    const type = ascii(b, i, 4);
    const len = le32(b, i + 4);
    const end = i + 8 + len + (len & 1);
    if (i + 8 + len > b.length) bad('webp chunk length');
    if (WEBP_KEEP.has(type)) {
      if (type === 'VP8 ' || type === 'VP8L' || type === 'ANMF') sawImage = true;
      const c = b.slice(i, Math.min(end, b.length));
      if (c.length < 8 + len + (len & 1)) { // odd chunk at the very end without its pad byte
        const p = new Uint8Array(8 + len + (len & 1)); p.set(c); chunks.push(p);
      } else chunks.push(c);
    }
    i = end;
  }
  if (!sawImage) bad('webp without image data');
  for (const c of chunks) {
    if (ascii(c, 0, 4) === 'VP8X' && c.length >= 9) c[8] &= ~(0x08 | 0x04); // clear EXIF + XMP flags
  }
  const body = concat(chunks);
  const head = new Uint8Array(12);
  head.set([0x52, 0x49, 0x46, 0x46]);
  const size = body.length + 4;
  head[4] = size & 0xff; head[5] = (size >> 8) & 0xff; head[6] = (size >> 16) & 0xff; head[7] = (size >>> 24) & 0xff;
  head.set([0x57, 0x45, 0x42, 0x50], 8);
  return concat([head, body]);
}

// ---------------------------------------------------------------- HEIC / HEIF
// ISO-BMFF boxes. The Exif and XMP live as *items* inside `meta` (declared in iinf/infe, located by iloc).
// We overwrite those items' bytes with zeros in place: no offsets move, the picture stays bit-identical.
function boxes(b, start, end) {
  const out = [];
  let i = start;
  while (i + 8 <= end) {
    let size = be32(b, i);
    const type = ascii(b, i + 4, 4);
    let hdr = 8;
    if (size === 1) {
      if (i + 16 > end) bad('heif box');
      const hi = be32(b, i + 8);
      if (hi !== 0) bad('heif box too large');
      size = be32(b, i + 12); hdr = 16;
    } else if (size === 0) size = end - i;
    if (size < hdr || i + size > end) bad('heif box length');
    out.push({ type, start: i, body: i + hdr, end: i + size });
    i += size;
  }
  return out;
}

function readN(b, o, n) {
  if (n === 0) return 0;
  if (n === 4) return be32(b, o);
  if (n === 8) { if (be32(b, o) !== 0) bad('heif offset too large'); return be32(b, o + 4); }
  if (n === 2) return be16(b, o);
  bad('heif field size');
}

/** Item ids whose type is Exif or XMP (mime application/rdf+xml). */
function metaItemIds(b, iinf) {
  const v = b[iinf.body];
  let o = iinf.body + 4;
  o += v === 0 ? 2 : 4; // entry_count
  const ids = new Set();
  for (const e of boxes(b, o, iinf.end)) {
    if (e.type !== 'infe') continue;
    const ver = b[e.body];
    if (ver < 2) continue; // v0/v1 entries have no item_type (not used for Exif by any writer we know)
    let p = e.body + 4;
    const id = ver === 2 ? be16(b, p) : be32(b, p);
    p += ver === 2 ? 2 : 4;
    p += 2; // protection index
    const type = ascii(b, p, 4);
    p += 4;
    if (type === 'Exif') ids.add(id);
    if (type === 'mime') {
      // item_name\0 content_type\0
      let q = p; while (q < e.end && b[q] !== 0) q++;
      let r = q + 1; const ctStart = r; while (r < e.end && b[r] !== 0) r++;
      if (/rdf\+xml|xmp/i.test(ascii(b, ctStart, r - ctStart))) ids.add(id);
    }
  }
  return ids;
}

/** [{id, ranges:[{off, len}]}] from iloc (construction method 0 = file offsets only). */
function ilocItems(b, iloc) {
  const ver = b[iloc.body];
  let o = iloc.body + 4;
  const s1 = b[o], s2 = b[o + 1];
  const offSize = s1 >> 4, lenSize = s1 & 15, baseSize = s2 >> 4, idxSize = ver === 1 || ver === 2 ? s2 & 15 : 0;
  o += 2;
  const count = ver < 2 ? be16(b, o) : be32(b, o);
  o += ver < 2 ? 2 : 4;
  const items = [];
  for (let k = 0; k < count; k++) {
    const id = ver < 2 ? be16(b, o) : be32(b, o);
    o += ver < 2 ? 2 : 4;
    let method = 0;
    if (ver === 1 || ver === 2) { method = be16(b, o) & 15; o += 2; }
    o += 2; // data_reference_index
    const base = readN(b, o, baseSize); o += baseSize;
    const n = be16(b, o); o += 2;
    const ranges = [];
    for (let x = 0; x < n; x++) {
      o += idxSize;
      const off = readN(b, o, offSize); o += offSize;
      const len = readN(b, o, lenSize); o += lenSize;
      ranges.push({ off: base + off, len });
    }
    if (o > iloc.end) bad('heif iloc truncated');
    items.push({ id, method, ranges });
  }
  return items;
}

export function stripHeic(input) {
  const b = new Uint8Array(input); // copy: we write zeros into it
  const top = boxes(b, 0, b.length);
  if (!top.length || top[0].type !== 'ftyp') bad('not a heif');
  const meta = top.find((x) => x.type === 'meta');
  if (!meta) bad('heif without meta');
  const inner = boxes(b, meta.body + 4, meta.end); // meta is a full box (version + flags)
  const iinf = inner.find((x) => x.type === 'iinf');
  const iloc = inner.find((x) => x.type === 'iloc');
  if (!iinf || !iloc) bad('heif without item info');
  const ids = metaItemIds(b, iinf);
  if (!ids.size) return b;
  for (const it of ilocItems(b, iloc)) {
    if (!ids.has(it.id)) continue;
    if (it.method !== 0) bad('heif metadata stored in an unsupported way');
    for (const r of it.ranges) {
      const len = r.len === 0 ? b.length - r.off : r.len;
      if (r.off + len > b.length) bad('heif item range');
      b.fill(0, r.off, r.off + len);
    }
  }
  return b;
}

// ---------------------------------------------------------------- entry point
/** Returns a new Uint8Array without metadata, for one of the accepted mime types. Throws StripError. */
export function stripMetadata(bytes, mime) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    if (mime === 'image/jpeg') return stripJpeg(b);
    if (mime === 'image/png') return stripPng(b);
    if (mime === 'image/webp') return stripWebp(b);
    if (mime === 'image/heic') return stripHeic(b);
  } catch (e) {
    if (e instanceof StripError) throw e;
    throw new StripError('unreadable: ' + (e && e.message));
  }
  throw new StripError('unsupported type');
}
