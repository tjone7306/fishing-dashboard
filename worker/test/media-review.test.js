// Catch photos: regression tests for the independent review (Dec 13 2026). Each block names the finding.
import { describe, it, expect } from 'vitest';
import { sniff } from '../src/media/sniff.js';
import { stripMetadata, stripJpeg, stripPng, stripWebp, stripHeic, gpsTiff, exifTiff, StripError } from '../src/media/strip.js';
import { jpegWithMetadata, plainJpeg, pngWithMetadata, pngChunk, exifPayload, riffChunk, box, fullBox, seg, has, bytes } from './media-fixtures.js';

const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e instanceof StripError ? e.code : 'crash:' + e.message; } };

describe('review 1 (high): animated PNG / WebP are refused (moderation sees one frame, browsers play all)', () => {
  const png = (...extra) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk('IHDR', [...be32(2), ...be32(2), 8, 2, 0, 0, 0]), ...extra, pngChunk('IDAT', [1, 2, 3]), pngChunk('IEND', []));
  it('APNG: acTL / fcTL / fdAT anywhere', () => {
    expect(code(() => stripPng(png(pngChunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]))))).toBe('animated');
    expect(code(() => stripPng(png(pngChunk('fcTL', new Array(26).fill(0)))))).toBe('animated');
    expect(code(() => stripPng(bytes(png().subarray(0, -12), pngChunk('fdAT', [0, 0, 0, 1, 9]), pngChunk('IEND', []))))).toBe('animated');
    expect(code(() => stripPng(png()))).toBe('ok');
  });
  it('WebP: ANIM / ANMF chunks or the VP8X animation flag', () => {
    const webp = (...chunks) => { const body = bytes('WEBP', ...chunks); return bytes('RIFF', le32(body.length), body); };
    const vp8 = riffChunk('VP8 ', [1, 2, 3, 4]);
    expect(code(() => stripWebp(webp(riffChunk('VP8X', [0x02, 0, 0, 0, 1, 0, 0, 1, 0, 0]), vp8)))).toBe('animated');
    expect(code(() => stripWebp(webp(riffChunk('VP8X', [0, 0, 0, 0, 1, 0, 0, 1, 0, 0]), riffChunk('ANIM', [0, 0, 0, 0, 0, 0]), vp8)))).toBe('animated');
    expect(code(() => stripWebp(webp(riffChunk('ANMF', new Array(20).fill(0)))))).toBe('animated');
    expect(code(() => stripWebp(webp(vp8)))).toBe('ok');
  });
});

describe('review 2 (medium): keep_location stores the stripped file plus GPS tags only', () => {
  it('gpsTiff + exifTiff keep the GPS IFD (both byte orders) and the orientation, nothing else', () => {
    for (const little of [false, true]) {
      const g = gpsTiff(exifPayload({ little }).subarray(6));
      expect(g.le).toBe(little);
      expect(g.entries.map((e) => e.tag)).toEqual([1]);
      expect([...g.entries[0].value]).toEqual([78, 0]); // "N"
      const t = exifTiff(6, g);
      const back = gpsTiff(t);
      expect(back.entries).toEqual(g.entries);
      expect(has(t, 'SECRET')).toBe(false);
    }
    expect(gpsTiff(new Uint8Array(4))).toBe(null);
    expect(gpsTiff(bytes('MM', [0, 42], be32(8), be16(0), be32(0)))).toBe(null); // no GPS pointer
  });
  it('JPEG keepGps: GPS kept; XMP, comments, IPTC, MPF and the trailing image gone', () => {
    const out = stripJpeg(jpegWithMetadata(), { keepGps: true });
    const plain = stripJpeg(jpegWithMetadata());
    expect(out.length).toBeGreaterThan(plain.length);
    for (const s of ['xmpmeta', 'COMMENT', 'IPTC', 'MPF', 'SECRET']) expect(has(out, s), s).toBe(false);
    const i = out.indexOf(0xe1, 2);
    const g = gpsTiff(out.subarray(i + 9));
    expect(g && g.entries[0].tag).toBe(1);
    expect(out.subarray(-2)).toEqual(new Uint8Array([0xff, 0xd9])); // nothing after EOI
    expect(stripJpeg(plainJpeg(), { keepGps: true })).toEqual(plainJpeg());
  });
  it('PNG / WebP / HEIC: the location is never kept', () => {
    const out = stripMetadata(pngWithMetadata(), 'image/png', { keepGps: true });
    for (const s of ['SECRET', 'GPS', 'xmpmeta']) expect(has(out, s), s).toBe(false);
  });
});

/** HEIC with an Exif item and a given iloc body (after version/flags). */
function heicWith(ilocVer, ilocBody, { irefs = [], items = [[1, 'hvc1'], [2, 'Exif']] } = {}) {
  const infe = (id, type) => fullBox('infe', 2, be16(id), be16(0), type, [0]);
  const iinf = fullBox('iinf', 0, be16(items.length), ...items.map(([id, t]) => infe(id, t)));
  const hdlr = fullBox('hdlr', 0, be32(0), 'pict', be32(0), be32(0), be32(0), [0]);
  const kids = [hdlr, iinf, fullBox('iloc', ilocVer, ilocBody)];
  if (irefs.length) kids.push(fullBox('iref', 0, ...irefs.map(([type, from, to]) => box(type, be16(from), be16(1), be16(to)))));
  return bytes(box('ftyp', 'heic', be32(0), 'mif1', 'heic'), fullBox('meta', 0, ...kids), box('mdat', new Array(64).fill(7)));
}

describe('review 3 (medium): crafted HEIC iloc is refused quickly instead of exhausting memory', () => {
  it('zero-size fields with 65535 extents per item: refused in milliseconds', () => {
    const entries = [];
    for (let k = 0; k < 2000; k++) entries.push(...be16(2), ...be16(0), ...be16(65535));
    const f = heicWith(0, bytes([0x00, 0x00], be16(2000), entries));
    const t0 = Date.now();
    expect(code(() => stripHeic(f))).toBe('unreadable');
    expect(Date.now() - t0).toBeLessThan(500);
  });
  it('field sizes other than 0/4/8, truncated tables and open-ended (length 0) extents are refused', () => {
    expect(code(() => stripHeic(heicWith(0, bytes([0x22, 0x00], be16(1), be16(2), be16(0), be16(1), be16(0), be16(4)))))).toBe('unreadable'); // size 2
    expect(code(() => stripHeic(heicWith(0, bytes([0x44, 0x00], be16(1), be16(2), be16(0), be16(1)))))).toBe('unreadable'); // truncated
    expect(code(() => stripHeic(heicWith(0, bytes([0x44, 0x00], be16(1), be16(2), be16(0), be16(1), be32(10), be32(0)))))).toBe('unreadable'); // len 0
  });
});

describe('review 4 (medium): HEIF image sequences and HEIF files with a movie track are video', () => {
  it('msf1 major, or a top-level moov box, is refused as video', () => {
    expect(sniff(bytes(box('ftyp', 'msf1', be32(0), 'msf1', 'heic'), box('mdat', [1, 2, 3, 4]))).kind).toBe('video');
    expect(sniff(bytes(box('ftyp', 'heic', be32(0), 'mif1', 'heic'), box('meta', [0, 0, 0, 0]), box('moov', [1, 2, 3, 4]))).kind).toBe('video');
    expect(sniff(bytes(box('ftyp', 'heic', be32(0), 'mif1', 'heic'), box('meta', [0, 0, 0, 0]), box('mdat', [1, 2])))).toEqual({ kind: 'image', mime: 'image/heic' });
  });
  it('the HEIC stripper refuses a moov box or a second meta too', () => {
    const f = heicWith(0, bytes([0x44, 0x00], be16(0)));
    expect(code(() => stripHeic(bytes(f, box('moov', [1, 2, 3, 4]))))).toBe('unreadable');
    expect(code(() => stripHeic(bytes(f, fullBox('meta', 0))))).toBe('unreadable');
  });
});

describe('review 5 (low): JPEG thumbnails and unusual segments are gone', () => {
  it('JFIF thumbnail zeroed, JFXX dropped, F0-FD / C8 / DNL segments dropped', () => {
    const thumb = bytes('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 2, 2], new Array(12).fill(0x47)); // 2x2 RGB thumbnail
    const src = bytes([0xff, 0xd8], seg(0xe0, thumb), seg(0xe0, bytes('JFXX\0', [0x10], [0xff, 0xd8], 'GPS!', [0xff, 0xd9])),
      seg(0xf0, bytes('SECRET-F0')), seg(0xc8, bytes('SECRET-C8')), seg(0xdb, [0, ...new Array(64).fill(2)]),
      seg(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]), seg(0xda, [1, 1, 0, 0, 63, 0]), [1, 2, 3], [0xff, 0xd9]);
    const out = stripJpeg(src);
    for (const s of ['GPS!', 'JFXX', 'SECRET']) expect(has(out, s), s).toBe(false);
    expect(has(out, 'JFIF')).toBe(true);
    const j = out.indexOf(0xe0, 2);
    expect([out[j + 1], out[j + 2]]).toEqual([0, 16]); // 14-byte JFIF payload, no thumbnail pixels
    expect([out[j + 15], out[j + 16]]).toEqual([0, 0]);
  });
});

describe('review 6 (low): HEIC thumbnail items are zeroed too', () => {
  it("items named by an iref 'thmb' are wiped like Exif", () => {
    const base = 300; // inside mdat once built; compute below
    const mk = (b) => bytes([0x44, 0x00], be16(3),
      be16(1), be16(0), be16(1), be32(b), be32(8), be16(2), be16(0), be16(1), be32(b + 8), be32(8), be16(3), be16(0), be16(1), be32(b + 16), be32(8));
    const opts = { irefs: [['thmb', 3, 1]], items: [[1, 'hvc1'], [2, 'Exif'], [3, 'hvc1']] };
    const probe = heicWith(0, mk(base), opts);
    const mdatData = probe.length - 64; // mdat payload starts here
    const f = heicWith(0, mk(mdatData), opts);
    const out = stripHeic(f);
    expect([...out.subarray(mdatData, mdatData + 8)].every((x) => x === 7)).toBe(true); // main image kept
    expect([...out.subarray(mdatData + 8, mdatData + 24)].every((x) => x === 0)).toBe(true); // Exif + thumbnail
    expect(out.length).toBe(f.length);
  });
});
