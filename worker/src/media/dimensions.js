// Picture size in pixels, read from the (already stripped) file's own headers (docs/SOCIAL-MEDIA.md section 4).
// A few KB of JPEG or PNG can claim billions of pixels: the file passes the 10 MB cap, and then every phone
// that opens the gallery tries to allocate gigabytes. Nothing is decoded here. Plain JS, no dependencies.

// A 48/50 MP phone photo is about 50 MP and a full iPhone panorama about 60 MP: both fit.
export const MAX_PIXELS = 64_000_000;
export const MAX_SIDE = 20_000;

const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le16 = (b, o) => b[o] | (b[o + 1] << 8);
const le24 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const le32 = (b, o) => (le24(b, o) | (b[o + 3] << 24)) >>> 0;

// Each reader returns every size the file states ([w, h] pairs); the largest one counts.
function jpegSizes(b) {
  const out = [];
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
    if (m === 0xda || m === 0xd9) break; // the frame header always comes before the first scan
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && i + 9 <= b.length) out.push([be16(b, i + 7), be16(b, i + 5)]);
    i += 2 + be16(b, i + 2);
  }
  return out;
}
const pngSizes = (b) => (b.length >= 24 && ascii(b, 12, 4) === 'IHDR' ? [[be32(b, 16), be32(b, 20)]] : []);
function webpSizes(b) {
  const out = [];
  for (let i = 12; i + 8 <= b.length;) {
    const type = ascii(b, i, 4), len = le32(b, i + 4), d = i + 8;
    if (type === 'VP8X' && len >= 10) out.push([le24(b, d + 4) + 1, le24(b, d + 7) + 1]);
    if (type === 'VP8 ' && len >= 10 && b[d + 3] === 0x9d && b[d + 4] === 0x01 && b[d + 5] === 0x2a) out.push([le16(b, d + 6) & 0x3fff, le16(b, d + 8) & 0x3fff]);
    if (type === 'VP8L' && len >= 5 && b[d] === 0x2f) { const v = le32(b, d + 1); out.push([(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1]); }
    i = d + len + (len & 1);
  }
  return out;
}
/** HEIC: every `ispe` property (full image, tiles, thumbnail) inside meta > iprp > ipco. */
function heicSizes(b) {
  const out = [];
  const walk = (from, end, path) => {
    for (let i = from; i + 8 <= end;) {
      let size = be32(b, i), hdr = 8;
      const type = ascii(b, i + 4, 4);
      if (size === 1) { size = be32(b, i + 12); hdr = 16; } else if (size === 0) size = end - i;
      if (size < hdr || i + size > end) return;
      if (type === path[0]) {
        if (path.length === 1) { if (size >= hdr + 12) out.push([be32(b, i + hdr + 4), be32(b, i + hdr + 8)]); }
        else walk(i + hdr + (type === 'meta' ? 4 : 0), i + size, path.slice(1));
      }
      i += size;
    }
  };
  walk(0, b.length, ['meta', 'iprp', 'ipco', 'ispe']);
  return out;
}

/** {w, h} of the largest size the file states, or null when it states none. */
export function pictureSize(bytes, mime) {
  const f = { 'image/jpeg': jpegSizes, 'image/png': pngSizes, 'image/webp': webpSizes, 'image/heic': heicSizes }[mime];
  let best = null;
  for (const [w, h] of f ? f(bytes) : []) if (!best || w * h > best.w * best.h) best = { w, h };
  return best;
}

/**
 * null = fine, else an error code: 'too_many_pixels', or 'unreadable_image' when the size is zero or
 * missing. HEIC without a size is let through: a person looks at every HEIC before anyone else can.
 */
export function sizeProblem(bytes, mime) {
  const s = pictureSize(bytes, mime);
  if (!s) return mime === 'image/heic' ? null : 'unreadable_image';
  if (!s.w || !s.h) return 'unreadable_image';
  return s.w > MAX_SIDE || s.h > MAX_SIDE || s.w * s.h > MAX_PIXELS ? 'too_many_pixels' : null;
}
