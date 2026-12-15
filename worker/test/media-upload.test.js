// Catch photos, upload validation: type (photos only), size in bytes and in pixels, and metadata removal
// on REAL files (docs/SOCIAL-MEDIA.md section 4). Fakes only, no network.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { sniff, ACCEPTED } from '../src/media/sniff.js';
import { stripMetadata, stripHeic, tiffOrientation, gpsTiff, StripError } from '../src/media/strip.js';
import { pictureSize, sizeProblem, MAX_PIXELS, MAX_SIDE } from '../src/media/dimensions.js';
import { MAX_BYTES } from '../src/media/limits.js';
import { bytes, has, seg, box, fullBox, pngChunk, riffChunk, VIDEOS, plainJpeg } from './media-fixtures.js';
import { mediaEnv, member, create, upload, addPhoto, realFile, row, sentBytes, J, get } from './media-harness.js';

const be16 = (n) => [(n >> 8) & 255, n & 255];
const be32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const text = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e instanceof StripError ? e.code : 'crash:' + e.message; } };
const FILES = [['real.jpg', 'image/jpeg'], ['real.png', 'image/png'], ['real.webp', 'image/webp'], ['real.heic', 'image/heic']];
const SECRETS = ['SECRETCAM', 'SECRETSPOT', '2026:12:12', 'xmpmeta'];
const clean = (b) => { for (const s of SECRETS) expect(has(b, s), s).toBe(false); };

function pngChunks(b) {
  const out = [];
  for (let i = 8; i < b.length;) { const n = u32(b, i); out.push([text(b, i + 4, 4), b.slice(i + 8, i + 8 + n)]); i += 12 + n; }
  return out;
}
function riffChunks(b) {
  const out = [];
  for (let i = 12; i + 8 <= b.length;) { const n = b[i + 4] | b[i + 5] << 8 | b[i + 6] << 16; out.push([text(b, i, 4), b.slice(i + 8, i + 8 + n)]); i += 8 + n + (n & 1); }
  return out;
}
function boxList(b, from = 0, end = b.length) {
  const out = [];
  for (let i = from; i + 8 <= end;) { const n = u32(b, i) === 1 ? u32(b, i + 12) : u32(b, i) || end - i; out.push({ type: text(b, i + 4, 4), start: i, end: i + n }); i += n; }
  return out;
}

// ------------------------------------------------------------------------------------------------
describe('location and camera details are removed from real files', () => {
  for (const [name, mime] of FILES) {
    it(`${name}: stored without GPS, camera, dates or XMP; the picture itself is untouched`, async () => {
      const src = realFile(name);
      expect(has(src, 'SECRETCAM')).toBe(true); // the file really carries it
      const t = mediaEnv();
      const p = await addPhoto(t, await member(t), {}, src);
      expect(p.status).toBe(200);
      const out = t.r2.bytes('p/' + p.id);
      clean(out);
      expect(t.r2.objects.get('p/' + p.id).contentType).toBe(mime);
      expect(pictureSize(out, mime)).toEqual(pictureSize(src, mime));
      for (const c of t.api.openai) clean(sentBytes(c.body.input[0].image_url.url));
    });
  }
  it('PNG and WebP keep their rotation (one rebuilt tag): phone photos do not end up sideways', () => {
    const png = pngChunks(stripMetadata(realFile('real.png'), 'image/png'));
    const at = png.findIndex((c) => c[0] === 'eXIf');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(png.findIndex((c) => c[0] === 'IDAT'));
    expect([png[at][1].length, tiffOrientation(png[at][1]), gpsTiff(png[at][1])]).toEqual([26, 6, null]);
    const out = stripMetadata(realFile('real.webp'), 'image/webp');
    const webp = riffChunks(out);
    const ex = webp.find((c) => c[0] === 'EXIF')[1];
    expect([ex.length, tiffOrientation(ex), gpsTiff(ex)]).toEqual([26, 6, null]);
    expect(webp.find((c) => c[0] === 'VP8X')[1][0] & 0x0c).toBe(0x08);
    expect(out.length - 8).toBe(out[4] | out[5] << 8 | out[6] << 16);
  });
  it('pixels are byte for byte the same (PNG IDAT, WebP VP8, HEIC picture item)', () => {
    const pick = (list, t) => list.filter((c) => c[0] === t).map((c) => c[1]);
    expect(pick(pngChunks(stripMetadata(realFile('real.png'), 'image/png')), 'IDAT')).toEqual(pick(pngChunks(realFile('real.png')), 'IDAT'));
    expect(pick(riffChunks(stripMetadata(realFile('real.webp'), 'image/webp')), 'VP8 ')).toEqual(pick(riffChunks(realFile('real.webp')), 'VP8 '));
    const src = realFile('real.heic'), out = stripHeic(src);
    expect(out.length).toBe(src.length);
    const meta = boxList(src).find((x) => x.type === 'meta');
    expect(out.subarray(0, meta.end)).toEqual(src.subarray(0, meta.end)); // structure unchanged
    const same = [...out].filter((v, i) => i >= meta.end && v !== 0 && v === src[i]).length;
    expect(same).toBeGreaterThan(50); // the coded picture is still there
  });
  it('a file without rotation gets no Exif at all, and stripping twice changes nothing', () => {
    for (const [name, mime] of FILES) {
      const once = stripMetadata(realFile(name), mime);
      expect(stripMetadata(once, mime), name).toEqual(once);
    }
    const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pngChunk('IHDR', [...be32(2), ...be32(2), 8, 2, 0, 0, 0]), pngChunk('IDAT', [1]), pngChunk('IEND', []));
    expect(stripMetadata(png, 'image/png')).toEqual(png);
  });
  it('WebP EXIF with the JPEG style "Exif00" prefix keeps its rotation too', () => {
    const tiff = bytes('MM', [0, 42], be32(8), be16(1), be16(0x0112), be16(3), be32(1), be16(8), [0, 0], be32(0));
    const body = bytes('WEBP', riffChunk('VP8X', [8, 0, 0, 0, 1, 0, 0, 1, 0, 0]), riffChunk('VP8L', [0x2f, 1, 0x40, 0, 0]), riffChunk('EXIF', bytes('Exif\0\0', tiff)));
    const out = riffChunks(stripMetadata(bytes('RIFF', le32(body.length), body), 'image/webp'));
    expect(tiffOrientation(out.find((c) => c[0] === 'EXIF')[1])).toBe(8);
  });
  it('keep_location: only a JPEG keeps its GPS tags; the moderation copy never has them', async () => {
    for (const [name, mime] of FILES) {
      const t = mediaEnv();
      const p = await addPhoto(t, await member(t), { keep_location: true }, realFile(name));
      const out = t.r2.bytes('p/' + p.id);
      clean(out);
      const exif = out.findIndex((v, i) => v === 0x45 && text(out, i, 6) === 'Exif\0\0');
      expect(exif >= 0 && gpsTiff(out.subarray(exif + 6)) !== null, name).toBe(mime === 'image/jpeg');
      for (const c of t.api.openai) expect(sentBytes(c.body.input[0].image_url.url)).toEqual(stripMetadata(realFile(name), mime));
    }
  });
  it('a file cut off anywhere is refused or still clean, and never crashes the Worker', () => {
    for (const [name, mime] of FILES) {
      const src = realFile(name);
      for (let n = 12; n < src.length; n += 37) {
        let out = null;
        const c = code(() => { out = stripMetadata(src.subarray(0, n), mime); });
        expect(['ok', 'unreadable'], `${name} cut at ${n}: ${c}`).toContain(c);
        if (out) clean(out);
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------
describe('HEIC: only the picture survives', () => {
  const infe = (id, type, ver = 2) => fullBox('infe', ver, be16(id), be16(0), type, [0]);
  /** items: [[id, type, method, offset, length]] with offsets into mdat (method 0) or idat (method 1). */
  function heic({ items, mdat = new Array(64).fill(7), idat = null, props = [], extraTop = [], extraMeta = [], infeVer = 2 }) {
    const ftyp = box('ftyp', 'heic', be32(0), 'mif1', 'heic');
    const build = (base) => fullBox('meta', 0, fullBox('hdlr', 0, be32(0), 'pict', be32(0), be32(0), be32(0), [0]),
      fullBox('iinf', 0, be16(items.length), ...items.map(([id, type]) => infe(id, type, infeVer))),
      fullBox('iloc', 1, [0x44, 0x00], be16(items.length), ...items.map(([id, , m, off, len]) => bytes(be16(id), be16(m), be16(0), be16(1), be32(m === 0 ? base + off : off), be32(len)))),
      box('iprp', box('ipco', box('ispe', be32(0), be32(64), be32(48)), ...props)),
      ...(idat ? [box('idat', idat)] : []), ...extraMeta);
    const base = ftyp.length + build(0).length + 8;
    return { file: bytes(ftyp, build(base), box('mdat', mdat), ...extraTop), base };
  }
  it('a motion photo (video clip in an mpvd box) keeps the still and loses the clip and its location', async () => {
    const clip = realFile('clip.mov');
    expect(has(clip, '+33.5521')).toBe(true);
    const src = bytes(realFile('real.heic'), box('mpvd', clip));
    const fixed = fixMdat(src, clip.length + 8);
    expect(sniff(fixed)).toEqual({ kind: 'image', mime: 'image/heic' });
    const t = mediaEnv();
    const p = await addPhoto(t, await member(t), {}, fixed);
    expect(p.status, JSON.stringify(p)).toBe(200);
    const out = t.r2.bytes('p/' + p.id);
    for (const s of ['+33.5521', 'moov', 'mpvd', 'avc1', 'ftypqt']) expect(has(out, s), s).toBe(false);
    expect(boxList(out).at(-1).type).toBe('free');
    const still = fixMdat(realFile('real.heic'), 0); // the same file without the clip
    expect(out.subarray(0, still.length)).toEqual(stripHeic(still));
  });
  it('data hidden in mdat or idat that no picture item uses is zeroed', () => {
    const { file, base } = heic({ items: [[1, 'hvc1', 0, 0, 8], [2, 'grid', 1, 0, 4]], mdat: bytes(new Array(8).fill(7), 'HIDDEN CLIP', new Array(8).fill(9)), idat: bytes([1, 2, 3, 4], 'HIDDEN TEXT') });
    const out = stripHeic(file);
    expect([...out.subarray(base, base + 8)]).toEqual(new Array(8).fill(7));
    expect(has(out, 'HIDDEN')).toBe(false);
    expect(has(out, bytes('idat', [1, 2, 3, 4]))).toBe(true);
  });
  it('unknown boxes and text properties are blanked in place, whatever they are called', () => {
    const { file } = heic({ items: [[1, 'hvc1', 0, 0, 64]], props: [fullBox('udes', 0, 'en\0My secret spot\0'), fullBox('crtt', 0, 'SECRETDATE')],
      extraTop: [box('uuid', 'SECRET-UUID'), box('sefd', 'SECRET-SEFD'), box('free', 'SECRET-FREE')], extraMeta: [box('uuid', 'SECRET-INNER'), fullBox('xml ', 0, '<gps>SECRET</gps>')] });
    const out = stripHeic(file);
    expect(out.length).toBe(file.length);
    for (const s of ['SECRET', 'secret spot', 'uuid', 'sefd', 'udes']) expect(has(out, s), s).toBe(false);
    expect(pictureSize(out, 'image/heic')).toEqual({ w: 64, h: 48 });
  });
  it('any mime or uri item goes, not only XMP; Exif kept in idat is found there', () => {
    const { file, base } = heic({ items: [[1, 'hvc1', 0, 0, 8], [2, 'mime', 0, 8, 8], [3, 'uri ', 0, 16, 8], [4, 'Exif', 1, 0, 10]], idat: 'SECRETEXIF' });
    const out = stripHeic(file);
    expect([...out.subarray(base, base + 64)]).toEqual([...new Array(8).fill(7), ...new Array(56).fill(0)]);
    expect(has(out, 'SECRETEXIF')).toBe(false);
  });
  it('a file that claims its Exif is also picture data still loses it', () => {
    const { file, base } = heic({ items: [[1, 'hvc1', 0, 0, 64], [2, 'Exif', 0, 16, 16]] });
    expect([...stripHeic(file).subarray(base + 16, base + 32)]).toEqual(new Array(16).fill(0));
  });
  it('refused: untyped items, ranges outside the file, metadata pointing at the file structure, idat missing', () => {
    expect(code(() => stripHeic(heic({ items: [[1, 'hvc1', 0, 0, 8]], infeVer: 0 }).file))).toBe('unreadable');
    expect(code(() => stripHeic(heic({ items: [[1, 'hvc1', 0, 0, 9999]] }).file))).toBe('unreadable');
    const f = heic({ items: [[1, 'hvc1', 0, 0, 8], [2, 'Exif', 0, -40, 8]] });
    expect(code(() => stripHeic(f.file))).toBe('unreadable');
    expect(code(() => stripHeic(heic({ items: [[1, 'hvc1', 1, 0, 8]] }).file))).toBe('unreadable');
    expect(code(() => stripHeic(heic({ items: [[1, 'hvc1', 2, 0, 8]] }).file))).toBe('unreadable');
  });
});
/** Apple writes the last mdat with a 64-bit or open-ended size; give it its real size so a box can follow. */
function fixMdat(b, tail) {
  const out = new Uint8Array(b);
  let i = 0;
  while (text(out, i + 4, 4) !== 'mdat') i += u32(out, i);
  const size = out.length - tail - i;
  if (u32(out, i) === 1) out.set(be32(size), i + 12); else out.set(be32(size), i);
  return out;
}

// ------------------------------------------------------------------------------------------------
describe('photos only: every video is refused', () => {
  const more = {
    'real .mov': () => realFile('clip.mov'), 'real .mp4': () => realFile('clip.mp4'),
    m2ts: () => { const b = new Uint8Array(400); b[4] = 0x47; b[196] = 0x47; return b; },
    ogg: () => bytes('OggS', new Array(20).fill(0)), realmedia: () => bytes('.RMF', new Array(20).fill(0)),
    'fragmented mp4': () => bytes(box('styp', 'msdh', be32(0), 'msdh'), box('moof', [1, 2, 3, 4])),
    'movie with HEIC brands': () => bytes(box('ftyp', 'heic', be32(0), 'mif1'), box('mdat', [1, 2]), box('moov', [1, 2, 3, 4])),
  };
  for (const [name, make] of Object.entries({ ...VIDEOS, ...more })) {
    it(`${name}: 415 with a plain reason even when declared as a JPEG; nothing stored or sent anywhere`, async () => {
      const t = mediaEnv();
      const m = await member(t);
      const c = await create(t, m, { content_type: 'image/jpeg', visibility: 'public' });
      const u = await upload(t, m, c.photo.id, make(), { 'Content-Type': 'image/jpeg' });
      expect(u).toMatchObject({ status: 415, error: 'video_not_supported' });
      expect(u.message).toMatch(/^Videos aren't supported\. Share a photo instead/);
      expect([t.r2.puts, t.api.openai.length, t.api.grok.length]).toEqual([0, 0, 0]);
      expect(row(t, c.photo.id)).toMatchObject({ state: 'awaiting_upload', r2_key: null });
      // The same record still takes a photo: a wrong pick doesn't cost one of the day's uploads.
      expect((await upload(t, m, c.photo.id, realFile('real.jpg'))).photo.state).toBe('approved');
    });
  }
  it('any declared video type is refused before a record is made', async () => {
    const t = mediaEnv();
    const m = await member(t);
    for (const ct of ['video/mp4', 'video/quicktime', ' VIDEO/WebM', 'video/x-matroska']) expect(await create(t, m, { content_type: ct })).toMatchObject({ status: 415, error: 'video_not_supported' });
    expect((await J(await get(t, m, '/media/me'))).uploads_left_today).toBe(10);
  });
  it('a JPEG motion photo (clip after the picture) keeps only the still', async () => {
    const t = mediaEnv();
    const src = realFile('real.jpg');
    const p = await addPhoto(t, await member(t), {}, bytes(src, realFile('clip.mp4')));
    expect(t.r2.bytes('p/' + p.id)).toEqual(stripMetadata(src, 'image/jpeg'));
  });
  it('the Worker has no video path: photo types only, and "video" is only ever the word for a refusal', () => {
    expect(ACCEPTED.every((x) => x.startsWith('image/'))).toBe(true);
    const dir = new URL('../src/media/', import.meta.url);
    for (const f of readdirSync(dir)) {
      const codeOnly = readFileSync(new URL(f, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
      expect(codeOnly, f).not.toMatch(/video\/(mp4|webm|quicktime)|cloudflarestream|stream\/direct|ffmpeg|transcod|poster|keyframe|duration/i);
      if (/video/i.test(codeOnly)) expect(['sniff.js', 'service.js']).toContain(f);
    }
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    expect(toml).not.toMatch(/^\s*\[+stream|VIDEO\w*\s*=/im);
    expect(toml).toMatch(/^SOCIAL_MEDIA = "off"/m);
  });
});

// ------------------------------------------------------------------------------------------------
describe('size limits', () => {
  const jpeg = (w, h) => bytes([0xff, 0xd8], seg(0xc0, [8, ...be16(h), ...be16(w), 1, 1, 0x11, 0]), seg(0xda, [1, 1, 0, 0, 63, 0]), [1, 2, 3], [0xff, 0xd9]);
  const png = (w, h) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pngChunk('IHDR', [...be32(w), ...be32(h), 1, 0, 0, 0, 0]), pngChunk('IDAT', [1]), pngChunk('IEND', []));
  const le24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  const webp = (w, h, ...img) => { const b = bytes('WEBP', riffChunk('VP8X', [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]), ...img); return bytes('RIFF', le32(b.length), b); };
  const vp8 = (w, h) => riffChunk('VP8 ', [0, 0, 0, 0x9d, 1, 0x2a, w & 255, w >> 8, h & 255, h >> 8]);

  it('a tiny file that claims a huge picture is refused before it is stored or checked', async () => {
    const t = mediaEnv();
    const m = await member(t);
    for (const f of [jpeg(65500, 65500), png(40000, 40000), png(1, 2_000_000_000), webp(16383, 16383, vp8(8, 8)), webp(8, 8, vp8(16383, 16383))]) {
      const c = await create(t, m);
      expect(await upload(t, m, c.photo.id, f)).toMatchObject({ status: 413, error: 'too_many_pixels', message: expect.stringMatching(/too many pixels/) });
    }
    expect([t.r2.puts, t.api.openai.length]).toEqual([0, 0]);
  });
  it('real phone sizes pass: 48 MP, 50 MP, a full iPhone panorama', () => {
    for (const [w, h] of [[8064, 6048], [8160, 6144], [16382, 3628], [4032, 3024]]) expect(sizeProblem(jpeg(w, h), 'image/jpeg'), `${w}x${h}`).toBe(null);
    expect(sizeProblem(png(8000, MAX_PIXELS / 8000), 'image/png')).toBe(null);
    expect(sizeProblem(png(8001, MAX_PIXELS / 8000), 'image/png')).toBe('too_many_pixels');
    expect(sizeProblem(png(MAX_SIDE + 1, 1), 'image/png')).toBe('too_many_pixels');
  });
  it('no size or a zero size = unreadable; HEIC reads its ispe', () => {
    expect(sizeProblem(jpeg(0, 100), 'image/jpeg')).toBe('unreadable_image');
    expect(sizeProblem(png(0, 0), 'image/png')).toBe('unreadable_image');
    expect(sizeProblem(bytes('RIFF', le32(16), 'WEBP', riffChunk('VP8 ', [1, 2, 3, 4])), 'image/webp')).toBe('unreadable_image');
    expect(pictureSize(realFile('real.heic'), 'image/heic')).toEqual({ w: 96, h: 64 });
    const big = box('ispe', be32(0), be32(60000), be32(60000));
    expect(sizeProblem(bytes(box('ftyp', 'heic', be32(0), 'mif1'), fullBox('meta', 0, box('iprp', box('ipco', big)))), 'image/heic')).toBe('too_many_pixels');
  });
  it('exactly 10 MB is accepted, one byte more is not, with or without a Content-Length', async () => {
    const t = mediaEnv();
    const m = await member(t);
    const pad = (n) => { const b = new Uint8Array(n); b.set(plainJpeg()); return b; }; // junk after the picture counts, then goes
    const a = await create(t, m);
    expect((await upload(t, m, a.photo.id, pad(MAX_BYTES))).photo.state).toBe('approved');
    expect(t.r2.bytes('p/' + a.photo.id)).toEqual(plainJpeg());
    const b = await create(t, m);
    expect((await upload(t, m, b.photo.id, pad(MAX_BYTES + 1))).error).toBe('too_large');
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 11; i++) c.enqueue(pad(1024 * 1024)); c.close(); } });
    expect((await upload(t, m, b.photo.id, stream)).status).toBe(413);
    expect((await upload(t, m, b.photo.id, pad(5000), { 'Content-Length': String(MAX_BYTES * 2) })).status).toBe(413);
    expect((await upload(t, m, b.photo.id, new Uint8Array(0))).error).toBe('unsupported_type');
    expect(t.r2.puts).toBe(1);
  });
});
