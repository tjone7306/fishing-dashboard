// Image fixtures built in code for the catch photo tests (no binary files in the repo). They are
// structurally valid containers (markers, chunk lengths, CRCs, box sizes) carrying fake pixel data and
// planted metadata: a GPS block, XMP, comments, IPTC, an MPF trailer image, etc.
const enc = new TextEncoder();
export const bytes = (...parts) => {
  const arr = parts.flatMap((p) => (typeof p === 'string' ? [...enc.encode(p)] : p instanceof Uint8Array ? [...p] : Array.isArray(p) ? p : [p]));
  return new Uint8Array(arr);
};
export const has = (hay, needle) => {
  const n = typeof needle === 'string' ? enc.encode(needle) : needle;
  outer: for (let i = 0; i + n.length <= hay.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
};
const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];

// ---------------- JPEG
export const seg = (marker, payload) => { const p = bytes(payload); return bytes([0xff, marker], be16(p.length + 2), p); };

/** TIFF/Exif payload with Orientation + a GPS IFD pointer and a GPS latitude ref + maker-ish text. */
export function exifPayload({ orientation = 6, little = false } = {}) {
  const w16 = (n) => (little ? [n & 255, (n >> 8) & 255] : be16(n));
  const w32 = (n) => (little ? le32(n) : be32(n));
  // IFD0 at 8: 2 entries (Orientation, GPSInfo pointer) -> GPS IFD at 8+2+24+4 = 38
  const ifd0 = [...w16(2),
    ...w16(0x0112), ...w16(3), ...w32(1), ...w16(orientation), 0, 0,
    ...w16(0x8825), ...w16(4), ...w32(1), ...w32(38),
    ...w32(0)];
  const gps = [...w16(1), ...w16(0x0001), ...w16(2), ...w32(2), ...[78, 0, 0, 0], ...w32(0)]; // GPSLatitudeRef "N"
  const tiff = [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...w16(42), ...w32(8), ...ifd0, ...gps];
  return bytes('Exif\0\0', tiff, 'GPS 33.5521 -111.5480 SECRET-SPOT');
}

/** A baseline or progressive JPEG with lots of metadata and a trailing second JPEG. */
export function jpegWithMetadata({ orientation = 6, progressive = false, little = false } = {}) {
  const sof = seg(progressive ? 0xc2 : 0xc0, [8, ...be16(16), ...be16(16), 1, 1, 0x11, 0]);
  const dqt = seg(0xdb, [0, ...new Array(64).fill(1)]);
  const dht = seg(0xc4, [0, ...new Array(16).fill(0), ]);
  const sos = seg(0xda, [1, 1, 0, 0, 63, 0]);
  const scan1 = bytes([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]); // stuffed FF00 + RST0
  const scan2 = bytes([0xab, 0xcd, 0xff, 0x00, 0xef]);
  const parts = [
    [0xff, 0xd8],
    seg(0xe0, bytes('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0])),
    seg(0xe1, exifPayload({ orientation, little })),
    seg(0xe1, bytes('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>exif:GPSLatitude=33.55</x:xmpmeta>')),
    seg(0xe2, bytes('ICC_PROFILE\0', [1, 1], 'fake-icc-colour-profile')),
    seg(0xe2, bytes('MPF\0', 'multi-picture index')),
    seg(0xed, bytes('Photoshop 3.0\0', '8BIM IPTC City=Mesa')),
    seg(0xfe, bytes('COMMENT my secret spot')),
    dqt, sof, dht, sos, scan1,
  ];
  if (progressive) parts.push(seg(0xfe, bytes('between-scans comment')), dht, sos, scan2);
  parts.push([0xff, 0xd9]);
  // Trailing data: a second JPEG (an MPF image) with its own Exif.
  parts.push([0xff, 0xd8], seg(0xe1, exifPayload({ orientation: 1 })), [0xff, 0xd9]);
  return bytes(...parts);
}
export const jpegPixels = (progressive = false) => (progressive
  ? [bytes([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]), bytes([0xab, 0xcd, 0xff, 0x00, 0xef])]
  : [bytes([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a])]);

/** A minimal clean JPEG (nothing to strip, orientation 1). */
export function plainJpeg() {
  return bytes([0xff, 0xd8], seg(0xdb, [0, ...new Array(64).fill(2)]), seg(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]),
    seg(0xda, [1, 1, 0, 0, 63, 0]), [1, 2, 3, 4, 5, 6, 7, 8], [0xff, 0xd9]);
}

// ---------------- PNG
let CRC_TABLE = null;
export function crc32(b) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export const pngChunk = (type, data) => { const td = bytes(type, data); return bytes(be32(td.length - 4), td, be32(crc32(td))); };
export function pngWithMetadata() {
  return bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk('IHDR', [...be32(2), ...be32(2), 8, 2, 0, 0, 0]),
    pngChunk('sRGB', [0]),
    pngChunk('eXIf', exifPayload().subarray(6)),
    pngChunk('tEXt', bytes('Comment\0my secret spot')),
    pngChunk('iTXt', bytes('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta>GPS</x:xmpmeta>')),
    pngChunk('tIME', [7, 234, 12, 13, 12, 0, 0]),
    pngChunk('IDAT', [0x78, 0x9c, 1, 2, 3, 4]),
    pngChunk('prVt', bytes('private chunk')),
    pngChunk('IEND', []),
    bytes('trailing GPS data'));
}

// ---------------- WebP
export const riffChunk = (type, data) => { const d = bytes(data); return bytes(type, le32(d.length), d, d.length & 1 ? [0] : []); };
export function webpWithMetadata() {
  const body = bytes('WEBP',
    riffChunk('VP8X', [0x2c, 0, 0, 0, 1, 0, 0, 1, 0, 0]), // ICC + EXIF + XMP flags
    riffChunk('ICCP', bytes('fake-icc')),
    riffChunk('VP8 ', bytes([0x10, 0x20, 0x30, 0x40, 0x50])), // odd length -> pad byte
    riffChunk('EXIF', exifPayload().subarray(6)),
    riffChunk('XMP ', bytes('<x:xmpmeta>GPS</x:xmpmeta>')),
    riffChunk('JUNK', bytes('secret spot')));
  return bytes('RIFF', le32(body.length), body);
}

// ---------------- HEIC (ISO-BMFF)
export const box = (type, ...payload) => { const p = bytes(...payload); return bytes(be32(p.length + 8), type, p); };
export const fullBox = (type, version, ...payload) => box(type, [version, 0, 0, 0], ...payload);
/**
 * ftyp heic + meta(hdlr, pinf, iinf[hvc1, Exif, mime XMP], iloc v0 4/4/0) + mdat holding the three items.
 * Returns {file, ranges: {image, exif, xmp}} with absolute offsets.
 */
export function heicWithMetadata({ major = 'heic', compat = ['mif1', 'heic'] } = {}) {
  const ftyp = box('ftyp', major, be32(0), ...compat);
  const image = bytes([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22]);
  const exif = bytes(be32(0), exifPayload().subarray(6)); // Exif item: 4-byte tiff offset + TIFF
  const xmp = bytes('<x:xmpmeta>exif:GPSLatitude=33.55</x:xmpmeta>');
  const infe = (id, type, extra = []) => fullBox('infe', 2, be16(id), be16(0), type, extra);
  const iinf = fullBox('iinf', 0, be16(3), infe(1, 'hvc1', [0]), infe(2, 'Exif', [0]), infe(3, 'mime', bytes('XMP\0application/rdf+xml\0')));
  const hdlr = fullBox('hdlr', 0, be32(0), 'pict', be32(0), be32(0), be32(0), [0]);
  const iloc = (base) => fullBox('iloc', 0, [0x44, 0x00], be16(3),
    be16(1), be16(0), be16(1), be32(base), be32(image.length),
    be16(2), be16(0), be16(1), be32(base + image.length), be32(exif.length),
    be16(3), be16(0), be16(1), be32(base + image.length + exif.length), be32(xmp.length));
  const metaLen = fullBox('meta', 0, hdlr, iinf, iloc(0)).length;
  const base = ftyp.length + metaLen + 8; // mdat header
  const meta = fullBox('meta', 0, hdlr, iinf, iloc(base));
  const mdat = box('mdat', image, exif, xmp);
  return { file: bytes(ftyp, meta, mdat), ranges: { image: [base, image.length], exif: [base + image.length, exif.length], xmp: [base + image.length + exif.length, xmp.length] } };
}

// ---------------- video containers (must be refused by name)
export const VIDEOS = {
  mp4: () => bytes(be32(24), 'ftyp', 'isom', be32(512), 'isom', 'mp41', box('mdat', [1, 2, 3, 4])),
  mov: () => bytes(be32(20), 'ftyp', 'qt  ', be32(0), 'qt  ', box('mdat', [1, 2, 3, 4])),
  m4v: () => bytes(be32(20), 'ftyp', 'M4V ', be32(0), 'M4V ', box('mdat', [1, 2, 3])),
  '3gp': () => bytes(be32(20), 'ftyp', '3gp5', be32(0), '3gp5', box('mdat', [1, 2, 3])),
  hevcMovie: () => bytes(be32(24), 'ftyp', 'qt  ', be32(0), 'qt  ', 'hevc', box('mdat', [1, 2, 3])),
  oldQuicktime: () => bytes(box('moov', [0, 0, 0, 0, 1, 2, 3, 4])),
  webm: () => bytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42]),
  avi: () => bytes('RIFF', le32(100), 'AVI ', 'LIST', le32(4), 'hdrl'),
  mpeg: () => bytes([0x00, 0x00, 0x01, 0xba, 0x44, 0, 4, 0, 4, 1, 1, 0x89, 0xc3, 0xf8]),
  ts: () => { const b = new Uint8Array(400); b[0] = 0x47; b[188] = 0x47; return b; },
  flv: () => bytes('FLV', [1, 5, 0, 0, 0, 9, 0, 0, 0, 0]),
  wmv: () => bytes([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62]),
};
export const OTHERS = {
  gif: () => bytes('GIF89a', [1, 0, 1, 0, 0, 0, 0, 0]),
  pdf: () => bytes('%PDF-1.7\n%secret'),
  avif: () => bytes(be32(24), 'ftyp', 'avif', be32(0), 'mif1', 'avif', box('mdat', [1, 2])),
  html: () => bytes('<html><script>alert(1)</script>'),
  tiny: () => bytes([0xff, 0xd8]),
};
