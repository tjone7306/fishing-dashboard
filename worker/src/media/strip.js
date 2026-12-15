// Photo metadata stripper (docs/SOCIAL-MEDIA.md section 4a). Plain JS, no dependencies.
// Removes EXIF (incl. GPS), XMP, IPTC, comments, maker notes, MPF extra images, thumbnails and trailing data, keeping
// only what is needed to draw the picture correctly (ICC colour profile, JFIF/Adobe markers, PNG colour
// chunks, the JPEG orientation). Anything that can't be parsed throws StripError: the caller refuses the
// upload rather than storing a file that might still carry a location.

export class StripError extends Error {
  constructor(msg, code = 'unreadable') { super(msg); this.name = 'StripError'; this.code = code; }
}
const bad = (m) => { throw new StripError(m); };
// Animated PNG / WebP are refused: moderation judges one still frame, browsers play the others.
const animated = () => { throw new StripError('animated image', 'animated'); };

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
  return seg.length >= 14 && ascii(seg, 0, 6) === 'Exif\0\0' ? tiffOrientation(seg.subarray(6)) : 1;
}
/** Orientation (1-8) from a bare TIFF block (PNG eXIf, WebP EXIF), or 1. */
export function tiffOrientation(t) {
  try {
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

// ---- Exif rebuild: orientation + (opt-in) GPS tags only. Values are copied in the source byte order.
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
/** {le, entries:[{tag, type, count, value}]} of the GPS IFD, or null. Bounded: <= 32 tags, <= 64 bytes each. */
export function gpsTiff(t) {
  try {
    if (t.length < 8) return null;
    const le = ascii(t, 0, 2) === 'II';
    if (!le && ascii(t, 0, 2) !== 'MM') return null;
    const r16 = (o) => (le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
    const r32 = (o) => (le ? le32(t, o) : be32(t, o));
    const ifdEntries = (ifd) => {
      if (ifd + 2 > t.length) return [];
      const n = Math.min(r16(ifd), 64);
      const out = [];
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > t.length) break;
        out.push({ tag: r16(e), type: r16(e + 2), count: r32(e + 4), at: e + 8 });
      }
      return out;
    };
    const ptr = ifdEntries(r32(4)).find((x) => x.tag === 0x8825);
    if (!ptr) return null;
    const entries = [];
    for (const x of ifdEntries(r32(ptr.at))) {
      const size = TYPE_SIZE[x.type];
      if (!size || x.tag > 0x1f) continue; // GPS tags are 0x00-0x1F
      const n = size * x.count;
      if (n === 0 || n > 64) continue;
      const off = n <= 4 ? x.at : r32(x.at);
      if (off + n > t.length) continue;
      entries.push({ tag: x.tag, type: x.type, count: x.count, value: t.slice(off, off + n) });
      if (entries.length >= 32) break;
    }
    return entries.length ? { le, entries } : null;
  } catch (e) { return null; }
}
/** A TIFF block with IFD0 = [Orientation?, GPS pointer?] and the GPS IFD. */
export function exifTiff(orientation, gps) {
  const le = gps ? gps.le : false;
  const w16 = (a, o, v) => { if (le) { a[o] = v & 255; a[o + 1] = v >> 8 & 255; } else { a[o] = v >> 8 & 255; a[o + 1] = v & 255; } };
  const w32 = (a, o, v) => { if (le) { a[o] = v & 255; a[o + 1] = v >> 8 & 255; a[o + 2] = v >> 16 & 255; a[o + 3] = v >>> 24; } else { a[o] = v >>> 24; a[o + 1] = v >> 16 & 255; a[o + 2] = v >> 8 & 255; a[o + 3] = v & 255; } };
  const ifd0 = [];
  if (orientation !== 1) ifd0.push({ tag: 0x0112, type: 3, count: 1, short: orientation });
  if (gps) ifd0.push({ tag: 0x8825, type: 4, count: 1, gps: true });
  const ifd0Size = 2 + ifd0.length * 12 + 4;
  const gpsAt = 8 + ifd0Size;
  const gEntries = gps ? gps.entries : [];
  const gSize = gps ? 2 + gEntries.length * 12 + 4 : 0;
  let extra = gpsAt + gSize;
  const big = gEntries.filter((e) => e.value.length > 4);
  const total = extra + big.reduce((s, e) => s + e.value.length + (e.value.length & 1), 0);
  const a = new Uint8Array(total);
  a[0] = le ? 0x49 : 0x4d; a[1] = a[0]; w16(a, 2, 42); w32(a, 4, 8);
  w16(a, 8, ifd0.length);
  ifd0.forEach((e, i) => {
    const o = 10 + i * 12;
    w16(a, o, e.tag); w16(a, o + 2, e.type); w32(a, o + 4, e.count);
    if (e.gps) w32(a, o + 8, gpsAt); else w16(a, o + 8, e.short);
  });
  if (gps) {
    w16(a, gpsAt, gEntries.length);
    gEntries.forEach((e, i) => {
      const o = gpsAt + 2 + i * 12;
      w16(a, o, e.tag); w16(a, o + 2, e.type); w32(a, o + 4, e.count);
      if (e.value.length <= 4) a.set(e.value, o + 8);
      else { w32(a, o + 8, extra); a.set(e.value, extra); extra += e.value.length + (e.value.length & 1); }
    });
  }
  return a;
}
const app1 = (tiff) => {
  const len = tiff.length + 8;
  if (len > 0xffff) bad('exif too large');
  return concat([new Uint8Array([0xff, 0xe1, len >> 8, len & 255, 0x45, 0x78, 0x69, 0x66, 0, 0]), tiff]);
};

// Kept APP segments: APP0 JFIF (rebuilt without its thumbnail), APP2 ICC_PROFILE, APP14 Adobe.
// JFXX (an APP0 extension that only carries a thumbnail, itself a JPEG that can hold Exif) is dropped.
function keptApp(marker, payload) {
  if (marker === 0xe0 && payload.length >= 9 && ascii(payload, 0, 5) === 'JFIF\0') {
    const p = payload.slice(0, 14);
    const full = new Uint8Array(14); full.set(p);
    full[12] = 0; full[13] = 0; // Xthumbnail = Ythumbnail = 0: no thumbnail pixels
    return new Uint8Array([0xff, 0xe0, 0, 16, ...full]);
  }
  if (marker === 0xe2 && ascii(payload, 0, 12) === 'ICC_PROFILE\0') return true;
  if (marker === 0xee && ascii(payload, 0, 5) === 'Adobe') return true;
  return false;
}
// Non-APP segments kept: SOF0-3, 5-7, 9-11, 13-15, DHT, DAC, DQT, DRI, SOS. Everything else (JPG C8,
// DNL, DHP, EXP, JPGn F0-FD...) is dropped: none is needed to draw a baseline/progressive photo.
const JPEG_KEEP = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xc4, 0xcc, 0xdb, 0xdd, 0xda]);

export function stripJpeg(b, { keepGps = false } = {}) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) bad('not a jpeg');
  const out = [b.subarray(0, 2)];
  let orientation = 1;
  let gpsExif = null;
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
      if (m === 0xe1 && ascii(payload, 0, 6) === 'Exif\0\0') {
        if (orientation === 1) orientation = exifOrientation(payload);
        if (keepGps && !gpsExif) gpsExif = gpsTiff(payload.subarray(6));
      }
      const k = isApp ? keptApp(m, payload) : false;
      if (k === true) out.push(seg);
      else if (k) out.push(k);
      continue; // dropped: Exif, XMP, MPF, IPTC/Photoshop, comments, JFXX, maker APPn
    }
    // Write the rebuilt Exif (orientation, plus the GPS tags when the owner kept the location) just
    // before the first non-APP segment.
    if (!wroteOrientation) {
      wroteOrientation = true;
      if (orientation !== 1 || gpsExif) out.push(app1(exifTiff(orientation, gpsExif)));
    }
    if (!JPEG_KEEP.has(m)) continue;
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
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'bKGD', 'pHYs']);
const PNG_ANIM = new Set(['acTL', 'fcTL', 'fdAT']);

let CRC = null;
function crc32(b) {
  if (!CRC) CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const u32be = (n) => new Uint8Array([n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255]);
function pngChunk(type, data) {
  const td = concat([Uint8Array.from(type, (c) => c.charCodeAt(0)), data]);
  return concat([u32be(data.length), td, u32be(crc32(td))]);
}

export function stripPng(b) {
  for (let k = 0; k < 8; k++) if (b[k] !== PNG_SIG[k]) bad('not a png');
  const out = [b.subarray(0, 8)];
  let i = 8, first = true, sawData = false;
  let orientation = 1, dataAt = -1; // out index of the first IDAT
  for (;;) {
    if (i + 12 > b.length) bad('png truncated');
    const len = be32(b, i);
    const type = ascii(b, i + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(type)) bad('png chunk type');
    const end = i + 12 + len;
    if (end > b.length) bad('png chunk length');
    if (first && type !== 'IHDR') bad('png without IHDR');
    first = false;
    if (type === 'IDAT' && !sawData) { sawData = true; dataAt = out.length; }
    if (type === 'eXIf' && orientation === 1) orientation = tiffOrientation(b.subarray(i + 8, i + 8 + len));
    if (PNG_ANIM.has(type)) animated();
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') break; // drop anything after IEND
  }
  if (!sawData) bad('png without image data');
  // Browsers turn a PNG by its eXIf orientation: keep that one tag (rebuilt), or the photo comes out sideways.
  if (orientation !== 1) out.splice(dataAt, 0, pngChunk('eXIf', exifTiff(orientation, null)));
  return concat(out);
}

// ---------------------------------------------------------------- WebP
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ICCP']);

export function stripWebp(b) {
  if (b.length < 20 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') bad('not a webp');
  const riffEnd = Math.min(8 + le32(b, 4), b.length);
  const chunks = [];
  let i = 12, sawImage = false, orientation = 1;
  while (i + 8 <= riffEnd) {
    const type = ascii(b, i, 4);
    const len = le32(b, i + 4);
    const end = i + 8 + len + (len & 1);
    if (i + 8 + len > b.length) bad('webp chunk length');
    if (type === 'ANIM' || type === 'ANMF' || (type === 'VP8X' && len >= 1 && (b[i + 8] & 0x02))) animated();
    if (type === 'EXIF' && orientation === 1) {
      const x = b.subarray(i + 8, i + 8 + len); // some writers keep the JPEG style "Exif\0\0" prefix
      orientation = len >= 6 && ascii(x, 0, 6) === 'Exif\0\0' ? exifOrientation(x) : tiffOrientation(x);
    }
    if (WEBP_KEEP.has(type)) {
      if (type === 'VP8 ' || type === 'VP8L') sawImage = true;
      const c = b.slice(i, Math.min(end, b.length));
      if (c.length < 8 + len + (len & 1)) { // odd chunk at the very end without its pad byte
        const p = new Uint8Array(8 + len + (len & 1)); p.set(c); chunks.push(p);
      } else chunks.push(c);
    }
    i = end;
  }
  if (!sawImage) bad('webp without image data');
  let turned = false; // only an extended (VP8X) file can carry the orientation
  for (const c of chunks) {
    if (ascii(c, 0, 4) !== 'VP8X' || c.length < 9) continue;
    c[8] &= ~(0x08 | 0x04); // clear EXIF + XMP flags
    if (orientation !== 1) { c[8] |= 0x08; turned = true; }
  }
  if (turned) { // the orientation tag alone, rebuilt (26 bytes: even, no pad)
    const t = exifTiff(orientation, null);
    chunks.push(concat([new Uint8Array([0x45, 0x58, 0x49, 0x46, t.length, 0, 0, 0]), t]));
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
// Everything the picture doesn't use is blanked the same way: unknown boxes (a "motion photo" keeps its
// whole video clip in a top-level `mpvd` box, with the clip's own location), and any `mdat` / `idat` bytes
// that no kept item points at.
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

const HEIF_SIZES = new Set([0, 4, 8]);
const MAX_EXTENTS = 1000;
function readN(b, o, n, end) {
  if (o + n > end) bad('heif iloc truncated');
  if (n === 0) return 0;
  if (n === 4) return be32(b, o);
  if (n === 8) { if (be32(b, o) !== 0) bad('heif offset too large'); return be32(b, o + 4); }
  bad('heif field size');
}

/** Item ids that are not picture data: Exif, every `mime` item (XMP and anything else) and `uri ` items. */
function metaItemIds(b, iinf) {
  const v = b[iinf.body];
  let o = iinf.body + 4;
  o += v === 0 ? 2 : 4; // entry_count
  const ids = new Set();
  for (const e of boxes(b, o, iinf.end)) {
    if (e.type !== 'infe') continue;
    const ver = b[e.body];
    if (ver < 2) bad('heif item entry version'); // v0/v1 entries have no item_type: can't tell what they hold
    let p = e.body + 4;
    const id = ver === 2 ? be16(b, p) : be32(b, p);
    p += ver === 2 ? 2 : 4;
    p += 2; // protection index
    const type = ascii(b, p, 4);
    if (type === 'Exif' || type === 'mime' || type === 'uri ') ids.add(id);
  }
  return ids;
}

/** Item ids that are thumbnails ('thmb' references: from_item = the thumbnail). */
function thumbnailIds(b, iref) {
  const out = new Set();
  if (!iref) return out;
  const ver = b[iref.body];
  const w = ver === 0 ? 2 : 4;
  const rd = (o) => (w === 2 ? be16(b, o) : be32(b, o));
  for (const ref of boxes(b, iref.body + 4, iref.end)) {
    if (ref.type !== 'thmb') continue;
    if (ref.body + w > ref.end) bad('heif iref truncated');
    out.add(rd(ref.body));
  }
  return out;
}

/** [{id, method, ranges:[{off, len}]}] from iloc (method 0 = file offsets, 1 = offsets inside `idat`). */
function ilocItems(b, iloc) {
  const ver = b[iloc.body];
  if (ver > 2) bad('heif iloc version');
  const E = iloc.end;
  let o = iloc.body + 4;
  if (o + 2 > E) bad('heif iloc truncated');
  const s1 = b[o], s2 = b[o + 1];
  const offSize = s1 >> 4, lenSize = s1 & 15, baseSize = s2 >> 4, idxSize = ver === 1 || ver === 2 ? s2 & 15 : 0;
  for (const z of [offSize, lenSize, baseSize, idxSize]) if (!HEIF_SIZES.has(z)) bad('heif field size');
  o += 2;
  const r = (n) => { const v = n === 2 ? (o + 2 <= E ? be16(b, o) : bad('heif iloc truncated')) : readN(b, o, n, E); o += n; return v; };
  const count = r(ver < 2 ? 2 : 4);
  const items = [];
  let extents = 0;
  for (let k = 0; k < count; k++) {
    const id = r(ver < 2 ? 2 : 4);
    let method = 0;
    if (ver === 1 || ver === 2) method = r(2) & 15;
    r(2); // data_reference_index
    const base = readN(b, o, baseSize, E); o += baseSize;
    const n = r(2);
    extents += n;
    if (extents > MAX_EXTENTS) bad('heif too many extents');
    const ranges = [];
    for (let x = 0; x < n; x++) {
      readN(b, o, idxSize, E); o += idxSize;
      const off = readN(b, o, offSize, E); o += offSize;
      const len = readN(b, o, lenSize, E); o += lenSize;
      ranges.push({ off: base + off, len });
    }
    items.push({ id, method, ranges });
  }
  return items;
}

const HEIF_TOP = new Set(['ftyp', 'meta', 'mdat']);
const HEIF_META = new Set(['hdlr', 'dinf', 'pitm', 'iinf', 'iref', 'iprp', 'idat', 'iloc', 'grpl', 'ipro']);
// Item properties that are text or dates about the photo, not needed to draw it.
const HEIF_TEXT_PROPS = new Set(['udes', 'altt', 'crtt', 'mdft', 'uuid', 'xml ', 'free', 'skip']);
/** Turns a box into an empty `free` box of the same size (nothing moves; property indexes stay right). */
function blank(b, x) {
  b.set([0x66, 0x72, 0x65, 0x65], x.start + 4);
  b.fill(0, x.body, x.end);
}
/** Zeroes every byte of box `x` outside the [from, to) ranges in `keep`. */
function zeroOutside(b, x, keep) {
  let at = x.body;
  for (const [from, to] of keep.filter(([f, t]) => t > x.body && f < x.end).sort((p, q) => p[0] - q[0])) {
    if (from > at) b.fill(0, at, from);
    if (to > at) at = to;
  }
  if (at < x.end) b.fill(0, at, x.end);
}

export function stripHeic(input) {
  const b = new Uint8Array(input); // copy: we write zeros into it
  const top = boxes(b, 0, b.length);
  if (!top.length || top[0].type !== 'ftyp') bad('not a heif');
  const metas = top.filter((x) => x.type === 'meta');
  if (metas.length !== 1) bad('heif needs exactly one meta');
  if (top.some((x) => x.type === 'moov')) bad('heif with a movie track');
  const meta = metas[0];
  const inner = boxes(b, meta.body + 4, meta.end); // meta is a full box (version + flags)
  const one = (t) => { const f = inner.filter((x) => x.type === t); if (f.length > 1) bad('heif duplicate ' + t); return f[0]; };
  const iinf = one('iinf');
  const iloc = one('iloc');
  if (!iinf || !iloc) bad('heif without item info');
  const ids = metaItemIds(b, iinf);
  for (const id of thumbnailIds(b, one('iref'))) ids.add(id); // embedded thumbnails go too
  const idat = one('idat');
  const keep = [], drop = [];
  for (const it of ilocItems(b, iloc)) {
    const gone = ids.has(it.id);
    if (it.method > 1 || (it.method === 1 && !idat)) bad('heif item stored in an unsupported way');
    const origin = it.method === 1 ? idat.body : 0;
    const limit = it.method === 1 ? idat.end : b.length;
    for (const r of it.ranges) {
      if (r.len === 0) bad('heif open-ended item'); // "to the end of the file": refuse rather than guess
      const from = origin + r.off, to = from + r.len;
      if (to > limit) bad('heif item range');
      (gone ? drop : keep).push([from, to]);
    }
  }
  for (const x of top) if (x.type === 'mdat') zeroOutside(b, x, keep);
  if (idat) zeroOutside(b, idat, keep);
  for (const x of top) if (!HEIF_TOP.has(x.type)) blank(b, x);
  for (const x of inner) if (!HEIF_META.has(x.type)) blank(b, x);
  const iprp = one('iprp');
  if (iprp) {
    for (const c of boxes(b, iprp.body, iprp.end)) {
      if (c.type === 'ipco') for (const x of boxes(b, c.body, c.end)) if (HEIF_TEXT_PROPS.has(x.type)) blank(b, x);
    }
  }
  // Last, so metadata is gone even when a crafted file also claims those bytes as picture data. An item
  // can't point into the structure of the file itself: that would blank boxes we rely on.
  for (const [from, to] of drop) {
    if (!top.some((x) => x.type === 'mdat' && from >= x.body && to <= x.end) && !(idat && from >= idat.body && to <= idat.end)
      && !top.some((x) => !HEIF_TOP.has(x.type) && from >= x.body && to <= x.end)) bad('heif item range');
    b.fill(0, from, to);
  }
  return b;
}

// ---------------------------------------------------------------- entry point
/**
 * Returns a new Uint8Array without metadata, for one of the accepted mime types. Throws StripError.
 * opts.keepGps (the owner chose to keep the location): JPEG only, the rebuilt Exif also carries the GPS
 * tags (nothing else of the original metadata). PNG / WebP / HEIC always lose the location.
 */
export function stripMetadata(bytes, mime, opts = {}) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    if (mime === 'image/jpeg') return stripJpeg(b, opts);
    if (mime === 'image/png') return stripPng(b);
    if (mime === 'image/webp') return stripWebp(b);
    if (mime === 'image/heic') return stripHeic(b);
  } catch (e) {
    if (e instanceof StripError) throw e;
    throw new StripError('unreadable: ' + (e && e.message));
  }
  throw new StripError('unsupported type');
}
