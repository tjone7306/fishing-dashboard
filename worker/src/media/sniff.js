// Image type sniffing by magic bytes (docs/SOCIAL-MEDIA.md section 4). The declared Content-Type is never
// trusted. Photos only: JPEG, PNG, WebP, HEIC/HEIF. Video containers are recognised BY NAME so the answer
// can say "videos aren't supported" (Tim, Dec 13 2026: photos only, no video of any kind).

export const ACCEPTED = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/heic']);

// ISO-BMFF brands. HEIF still images (Apple writes heic + mif1); AVIF (also mif1) is not accepted.
const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'mif1']);
const HEIF_EXCLUDE = new Set(['avif', 'avis']);
// Movie brands: MP4, QuickTime MOV, 3GP, M4V, DASH, HEVC/AVC sequences, F4V, etc.
const VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'cmfc', 'mp41', 'mp42', 'mp71', 'avc1', 'qt  ', 'M4V ', 'M4VH', 'M4VP',
  'msf1', 'hevs', 'avcs', 'dash', 'f4v ', 'mmp4', 'hevc', 'hevx', '3gp4', '3gp5', '3gp6', '3gp7', '3g2a', '3g2b', '3g2c', 'msnv', 'XAVC',
]);

const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** ftyp brands {major, compat[]} or null. */
function ftyp(b) {
  if (b.length < 16 || ascii(b, 4, 4) !== 'ftyp') return null;
  const size = u32(b, 0);
  if (size < 16 || size > 4096) return null;
  const end = Math.min(size, b.length);
  const compat = [];
  for (let o = 16; o + 4 <= end; o += 4) compat.push(ascii(b, o, 4));
  return { major: ascii(b, 8, 4), compat };
}

/** True when a top-level `moov` box (a movie track) is present: an image file never has one. */
function hasMovieBox(b) {
  let i = 0;
  for (let n = 0; n < 64 && i + 8 <= b.length; n++) {
    let size = u32(b, i);
    const type = ascii(b, i + 4, 4);
    if (type === 'moov') return true;
    if (size === 1) { if (i + 16 > b.length || u32(b, i + 8) !== 0) return false; size = u32(b, i + 12); }
    if (size === 0 || size < 8) return false;
    i += size;
  }
  return false;
}

/**
 * {kind: 'image', mime} | {kind: 'video', format} | {kind: 'other'}. `bytes` is a Uint8Array.
 */
export function sniff(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (b.length < 12) return { kind: 'other' };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { kind: 'image', mime: 'image/jpeg' };
  if (b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return { kind: 'image', mime: 'image/png' };
  if (ascii(b, 0, 4) === 'RIFF') {
    const t = ascii(b, 8, 4);
    if (t === 'WEBP') return { kind: 'image', mime: 'image/webp' };
    if (t === 'AVI ') return { kind: 'video', format: 'avi' };
    return { kind: 'other' };
  }
  const f = ftyp(b);
  if (f) {
    const all = [f.major, ...f.compat];
    if (all.some((x) => HEIF_EXCLUDE.has(x))) return { kind: 'other' };
    if (hasMovieBox(b)) return { kind: 'video', format: 'mp4/mov' };
    // A HEIF still image names a HEIF brand as major (heic/mif1...). A movie with a HEVC track names
    // a video major brand (qt, isom, mp42...), even if it lists heic-ish brands as compatible.
    if (HEIF_BRANDS.has(f.major)) return { kind: 'image', mime: 'image/heic' };
    if (VIDEO_BRANDS.has(f.major) || all.some((x) => VIDEO_BRANDS.has(x)) || /^3g/.test(f.major)) return { kind: 'video', format: 'mp4/mov' };
    if (all.some((x) => HEIF_BRANDS.has(x))) return { kind: 'image', mime: 'image/heic' };
    return { kind: 'other' };
  }
  // Old QuickTime files without ftyp start with a moov/mdat/wide/free atom; stream segments with styp/moof.
  if (['moov', 'mdat', 'wide', 'free', 'skip', 'pnot', 'styp', 'sidx', 'moof'].includes(ascii(b, 4, 4))) return { kind: 'video', format: 'quicktime' };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { kind: 'video', format: 'webm/mkv' };
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && (b[3] === 0xba || b[3] === 0xb3)) return { kind: 'video', format: 'mpeg' };
  if (b[0] === 0x47 && b.length > 188 && b[188] === 0x47) return { kind: 'video', format: 'mpeg-ts' };
  if (b[4] === 0x47 && b.length > 196 && b[196] === 0x47) return { kind: 'video', format: 'm2ts' }; // camcorder / Blu-ray
  if (ascii(b, 0, 4) === 'OggS') return { kind: 'video', format: 'ogg' };
  if (ascii(b, 0, 4) === '.RMF') return { kind: 'video', format: 'realmedia' };
  if (ascii(b, 0, 3) === 'FLV') return { kind: 'video', format: 'flv' };
  if (b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75) return { kind: 'video', format: 'asf/wmv' };
  return { kind: 'other' };
}

/** A declared type that is clearly video (checked at create time, before any bytes arrive). */
export const declaredVideo = (ct) => typeof ct === 'string' && /^\s*video\//i.test(ct);
