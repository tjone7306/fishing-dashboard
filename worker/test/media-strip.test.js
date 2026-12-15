// Catch photos: magic-byte sniffing and the metadata stripper (worker/src/media/sniff.js, strip.js).
// Fixtures are built in code (media-fixtures.js), each carrying planted GPS/XMP/comment metadata.
import { describe, it, expect } from 'vitest';
import { sniff, declaredVideo } from '../src/media/sniff.js';
import { stripMetadata, stripJpeg, stripPng, stripWebp, stripHeic, exifOrientation, orientationSegment, StripError } from '../src/media/strip.js';
import { jpegWithMetadata, jpegPixels, plainJpeg, pngWithMetadata, webpWithMetadata, heicWithMetadata, VIDEOS, OTHERS, has, bytes, crc32 } from './media-fixtures.js';

const SECRETS = ['GPS', 'SECRET', 'secret', 'xmpmeta', 'COMMENT', 'IPTC', 'MPF', 'Photoshop', 'xap'];
const noSecrets = (b) => { for (const s of SECRETS) expect(has(b, s), s).toBe(false); };

describe('sniff', () => {
  it('recognises the four accepted photo types by magic bytes', () => {
    expect(sniff(jpegWithMetadata())).toEqual({ kind: 'image', mime: 'image/jpeg' });
    expect(sniff(pngWithMetadata())).toEqual({ kind: 'image', mime: 'image/png' });
    expect(sniff(webpWithMetadata())).toEqual({ kind: 'image', mime: 'image/webp' });
    expect(sniff(heicWithMetadata().file)).toEqual({ kind: 'image', mime: 'image/heic' });
    expect(sniff(heicWithMetadata({ major: 'mif1', compat: ['mif1', 'heic'] }).file)).toEqual({ kind: 'image', mime: 'image/heic' });
  });
  it('refuses every video container by name', () => {
    for (const [name, make] of Object.entries(VIDEOS)) expect(sniff(make()).kind, name).toBe('video');
  });
  it('refuses everything else (GIF, PDF, AVIF, HTML, too short)', () => {
    for (const [name, make] of Object.entries(OTHERS)) expect(sniff(make()).kind, name).toBe('other');
    expect(sniff(new Uint8Array(0)).kind).toBe('other');
    expect(sniff(null).kind).toBe('other');
  });
  it('ignores the declared type: a JPEG named video is still a JPEG, a video named image is still a video', () => {
    expect(sniff(plainJpeg()).mime).toBe('image/jpeg');
    expect(sniff(VIDEOS.mp4()).kind).toBe('video');
  });
  it('declaredVideo catches video/* content types', () => {
    expect(declaredVideo('video/mp4')).toBe(true);
    expect(declaredVideo(' Video/QuickTime')).toBe(true);
    expect(declaredVideo('image/jpeg')).toBe(false);
    expect(declaredVideo(undefined)).toBe(false);
  });
});

describe('JPEG stripper', () => {
  it('drops Exif/GPS, XMP, MPF, IPTC, comments and trailing images; keeps JFIF, ICC and the pixels', () => {
    const src = jpegWithMetadata();
    const out = stripJpeg(src);
    noSecrets(out);
    expect(has(out, 'JFIF')).toBe(true);
    expect(has(out, 'ICC_PROFILE')).toBe(true);
    for (const px of jpegPixels()) expect(has(out, px)).toBe(true);
    expect([out[0], out[1]]).toEqual([0xff, 0xd8]);
    expect([out.at(-2), out.at(-1)]).toEqual([0xff, 0xd9]);
    expect(out.length).toBeLessThan(src.length);
    // exactly one SOI and one EOI: the trailing JPEG is gone
    let soi = 0; for (let i = 0; i + 1 < out.length; i++) if (out[i] === 0xff && out[i + 1] === 0xd8) soi++;
    expect(soi).toBe(1);
  });
  it('keeps the orientation as a rebuilt one-tag Exif segment (big and little endian sources)', () => {
    for (const little of [false, true]) {
      const out = stripJpeg(jpegWithMetadata({ orientation: 6, little }));
      expect(has(out, 'Exif\0\0')).toBe(true);
      const i = out.findIndex((x, k) => x === 0xff && out[k + 1] === 0xe1);
      const len = (out[i + 2] << 8) | out[i + 3];
      expect(exifOrientation(out.subarray(i + 4, i + 2 + len))).toBe(6);
      expect(len).toBeLessThan(60); // only the one tag
    }
  });
  it('writes no Exif at all when the orientation is normal', () => {
    const out = stripJpeg(jpegWithMetadata({ orientation: 1 }));
    expect(has(out, 'Exif')).toBe(false);
  });
  it('handles progressive JPEGs (several scans, metadata between scans)', () => {
    const out = stripJpeg(jpegWithMetadata({ progressive: true }));
    noSecrets(out);
    for (const px of jpegPixels(true)) expect(has(out, px)).toBe(true);
  });
  it('is idempotent and leaves a clean JPEG byte-for-byte unchanged', () => {
    const once = stripJpeg(jpegWithMetadata());
    expect(stripJpeg(once)).toEqual(once);
    expect(stripJpeg(plainJpeg())).toEqual(plainJpeg());
  });
  it('refuses broken JPEGs instead of passing them through', () => {
    const good = jpegWithMetadata();
    expect(() => stripJpeg(good.subarray(0, 60))).toThrow(StripError);           // truncated in a segment
    expect(() => stripJpeg(bytes([0xff, 0xd8, 0x00, 0x01]))).toThrow(StripError); // no marker
    expect(() => stripJpeg(bytes([0xff, 0xd8, 0xff, 0xd9]))).toThrow(StripError); // no image data
    const noEoi = plainJpeg().subarray(0, plainJpeg().length - 2);
    expect(() => stripJpeg(noEoi)).toThrow(StripError);
  });
  it('orientationSegment builds a valid APP1', () => {
    for (let v = 1; v <= 8; v++) {
      const s = orientationSegment(v);
      expect(exifOrientation(s.subarray(4))).toBe(v);
    }
    expect(exifOrientation(bytes('nope'))).toBe(1);
  });
});

describe('PNG stripper', () => {
  it('keeps only the rendering chunks and stops at IEND', () => {
    const out = stripPng(pngWithMetadata());
    noSecrets(out);
    for (const t of ['tEXt', 'iTXt', 'tIME', 'prVt', 'trailing']) expect(has(out, t), t).toBe(false);
    for (const t of ['IHDR', 'sRGB', 'IDAT', 'IEND']) expect(has(out, t), t).toBe(true);
    expect(out.subarray(out.length - 8, out.length - 4)).toEqual(bytes('IEND'));
  });
  it('kept chunks still carry valid CRCs', () => {
    const out = stripPng(pngWithMetadata());
    let i = 8;
    while (i < out.length) {
      const len = (out[i] << 24 | out[i + 1] << 16 | out[i + 2] << 8 | out[i + 3]) >>> 0;
      const td = out.subarray(i + 4, i + 8 + len);
      const crc = (out[i + 8 + len] << 24 | out[i + 9 + len] << 16 | out[i + 10 + len] << 8 | out[i + 11 + len]) >>> 0;
      expect(crc).toBe(crc32(td));
      i += 12 + len;
    }
    expect(i).toBe(out.length);
  });
  it('refuses broken PNGs', () => {
    const p = pngWithMetadata();
    expect(() => stripPng(p.subarray(0, 30))).toThrow(StripError);
    expect(() => stripPng(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 0], 'IEND', [0, 0, 0, 0]))).toThrow(StripError);
  });
});

describe('WebP stripper', () => {
  it('drops EXIF, XMP and unknown chunks, clears the VP8X flags, fixes the RIFF size', () => {
    const out = stripWebp(webpWithMetadata());
    noSecrets(out);
    expect(has(out, bytes('EXIF', [26, 0, 0, 0]))).toBe(true); // rebuilt: the orientation tag alone (26 bytes)
    expect(has(out, 'XMP ')).toBe(false);
    expect(has(out, 'JUNK')).toBe(false);
    expect(has(out, 'ICCP')).toBe(true);
    expect(has(out, bytes([0x10, 0x20, 0x30, 0x40, 0x50]))).toBe(true);
    const size = out[4] | (out[5] << 8) | (out[6] << 16) | (out[7] << 24);
    expect(size).toBe(out.length - 8);
    const x = out.findIndex((v, k) => v === 0x56 && out[k + 1] === 0x50 && out[k + 2] === 0x38 && out[k + 3] === 0x58);
    expect(out[x + 8] & 0x04).toBe(0); // XMP bit cleared; the EXIF bit is for the rebuilt orientation tag
    expect(out[x + 8] & 0x08).toBe(0x08);
    expect(out[x + 8] & 0x20).toBe(0x20); // ICC kept
  });
  it('refuses a WebP without image data', () => {
    expect(() => stripWebp(bytes('RIFF', [4, 0, 0, 0], 'WEBP'))).toThrow(StripError);
  });
});

describe('HEIC stripper', () => {
  it('zeroes the Exif and XMP items in place; the picture bytes and file size are untouched', () => {
    const { file, ranges } = heicWithMetadata();
    const out = stripHeic(file);
    expect(out.length).toBe(file.length);
    noSecrets(out);
    const [io, il] = ranges.image;
    expect(out.subarray(io, io + il)).toEqual(file.subarray(io, io + il));
    for (const k of ['exif', 'xmp']) {
      const [o, l] = ranges[k];
      expect([...out.subarray(o, o + l)].every((x) => x === 0), k).toBe(true);
    }
    expect(file.subarray(ranges.exif[0], ranges.exif[0] + 4).length).toBe(4); // original not modified
    expect(has(file, 'SECRET')).toBe(true);
  });
  it('refuses HEIF files it cannot walk', () => {
    expect(() => stripHeic(bytes([0, 0, 0, 16], 'ftyp', 'heic', [0, 0, 0, 0]))).toThrow(StripError); // no meta
    const { file } = heicWithMetadata();
    expect(() => stripHeic(file.subarray(0, 60))).toThrow(StripError);
  });
});

describe('stripMetadata entry point', () => {
  it('dispatches by type and wraps unexpected errors as StripError', () => {
    expect(stripMetadata(plainJpeg(), 'image/jpeg')).toEqual(plainJpeg());
    expect(() => stripMetadata(plainJpeg(), 'image/gif')).toThrow(StripError);
    expect(() => stripMetadata(bytes('garbage garbage'), 'image/png')).toThrow(StripError);
  });
});
