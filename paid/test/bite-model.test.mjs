import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { accessMode, statewideRows, availableDates, hourBars, lakeDay, hourLabel } from '../js/bite-model.js';

const SAMPLE = JSON.parse(readFileSync(new URL('../../lake/az/bite-statewide.json', import.meta.url), 'utf8'));
// The live file above is rewritten by every daily refresh, so date-specific assertions use a pinned copy:
// lake/az/bite-statewide.json as committed in c98084c (paid tier r5, today = 2026-12-13, 15 lakes x 7 days).
const DEC13 = JSON.parse(readFileSync(new URL('./fixtures/bite-statewide-2026-12-13.json', import.meta.url), 'utf8'));

const doc = {
  today: '2026-12-13',
  lakes: [
    { key: 'pleasant', name: 'Lake Pleasant', days: [
      { date: '2026-12-13', score: 40, verdict: 'Tough day', tier: 'tough', best_window: '3:10 PM – 5:10 PM', reason: 'r',
        best_hours: [{ start: '2026-12-13T15:00:00-07:00', end: '2026-12-13T17:00:00-07:00', text: '3:00 PM – 5:00 PM', index: 80, why: ['x'] }],
        hours: [{ h: 14, index: 30, temp_f: 60, wind_mph: 8, wind_dir: 'SW', why: [] }, { h: 15, index: 80, solunar: 'major', why: ['solunar major (overhead)'] },
          { h: 16, index: 90, why: [] }, { h: 17, index: 0, why: [] }] },
      { date: '2026-12-14', score: 70, verdict: 'Solid bite', tier: 'good', best_hours: [], hours: [] }] },
    { key: 'alamo', name: 'Alamo Lake', days: [{ date: '2026-12-13', score: 55, verdict: 'Workable', tier: 'fair', best_hours: [], hours: [] }] },
    { key: 'canyon', name: 'Canyon Lake', weather_stale: true, days: [] },
  ],
};

test('access: demo without a Worker, entitled with a trial or pass, otherwise locked', () => {
  assert.equal(accessMode({ WORKER_BASE: '' }, { state: 'none' }), 'demo');
  assert.equal(accessMode({ WORKER_BASE: 'https://w' }, { state: 'trial' }), 'entitled');
  assert.equal(accessMode({ WORKER_BASE: 'https://w' }, { state: 'paid' }), 'entitled');
  assert.equal(accessMode({ WORKER_BASE: 'https://w' }, { state: 'expired' }), 'locked');
  assert.equal(accessMode({ WORKER_BASE: 'https://w' }, { state: 'none' }), 'locked');
});

test('statewide rows rank best first; lakes without data last, never invented', () => {
  const r = statewideRows(doc, '2026-12-13');
  assert.deepEqual(r.map((x) => x.key), ['alamo', 'pleasant', 'canyon']);
  assert.equal(r[2].score, null);
  assert.equal(r[2].stale, true);
  assert.equal(r[1].best_hours[0].text, '3:00 PM – 5:00 PM');
  assert.deepEqual(statewideRows(doc, '2026-12-14').map((x) => x.score), [70, null, null]);
});

test('hour bars mark the best window hours and keep a visible minimum height', () => {
  const b = hourBars(lakeDay(doc, 'pleasant', '2026-12-13'));
  assert.deepEqual(b.map((x) => x.best), [false, true, true, false]);
  assert.equal(b[3].pct, 4);
  assert.equal(b[2].pct, 90);
  assert.match(b[0].title, /2p: 30\/100, 60°F, wind 8 mph SW/);
  assert.equal(b[1].solunar, 'major');
  assert.deepEqual(hourBars(null), []);
  assert.equal(hourLabel(0), '12a'); assert.equal(hourLabel(12), '12p'); assert.equal(hourLabel(5), '5a');
});

test('dates and lookups', () => {
  assert.deepEqual(availableDates(doc), ['2026-12-13', '2026-12-14']);
  assert.equal(lakeDay(doc, 'nope', '2026-12-13'), null);
  assert.equal(lakeDay(doc, 'alamo', '2026-12-14'), null);
});

test('branch sample file: 15 lakes (round 5), today ranked, hours render', () => {
  assert.equal(SAMPLE.lake_count, 15);
  assert.equal(SAMPLE.lakes.length, 15);
  assert.ok(!SAMPLE.lakes.some((l) => l.key === 'jojoba'));
  const rows = statewideRows(SAMPLE, SAMPLE.today);
  assert.equal(rows.length, 15);
  assert.ok(rows.every((r) => r.score != null && r.unavailable == null));
  for (let i = 1; i < rows.length; i++) assert.ok((rows[i - 1].score ?? -1) >= (rows[i].score ?? -1));
  for (const l of SAMPLE.lakes) {
    for (const d of l.days) {
      const bars = hourBars(d);
      assert.equal(bars.length, d.hours.length);
      assert.ok(bars.filter((x) => x.best).length <= 4);
    }
  }
});

test('round 3/5: shared best window is detected only when every lake shares it; note states the real spread', async () => {
  const { sharedBestWindow, sharedBestNote, astroSpreadMinutes } = await import('../js/bite-model.js');
  // Dec 13 fixture (pinned, not the live file): 14 lakes 3-5 PM, Lake Mohave 4-6 PM (its own, later sun and moon) -> no note
  const today = statewideRows(DEC13, DEC13.today);
  assert.equal(sharedBestWindow(today), null);
  assert.equal(today.find((r) => r.key === 'mohave').best_hours[0].text, '4:00 PM – 6:00 PM');
  // Dec 14: all 15 share 4-6 PM -> note, with the real (not "only minutes") spread
  const d14 = statewideRows(DEC13, '2026-12-14');
  assert.equal(sharedBestWindow(d14), '4:00 PM – 6:00 PM');
  const spread = astroSpreadMinutes(d14);
  assert.ok(spread >= 20 && spread <= 30, String(spread));
  const note = sharedBestNote(d14);
  assert.match(note, /^Same best time at all 15 lakes this day: .* differ by at most \d+ minutes across them/);
  assert.ok(!note.includes('7 lakes') && note.length < 200 && !note.includes('\n'));
  const mixed = d14.map((r, i) => (i ? r : { ...r, best_hours: [{ text: '6:00 AM – 8:00 AM' }] }));
  assert.equal(sharedBestWindow(mixed), null);
  assert.equal(sharedBestWindow([]), null);
});

test('round 5: unavailable lakes say why (never a word or a made-up number); own sun/moon line', async () => {
  const { unavailableText, astroLine, hm12 } = await import('../js/bite-model.js');
  const d2 = { today: '2026-12-13', lakes: [
    { key: 'cragin', name: 'C.C. Cragin', unavailable: 'Score unavailable: no coordinates for this lake (sun and moon times need them)', days: [] },
    { key: 'powell', name: 'Lake Powell', unavailable: null, days: [{ date: '2026-12-14', score: 50, verdict: 'Workable', tier: 'fair', best_hours: [], hours: [] }] },
  ] };
  const r = statewideRows(d2, '2026-12-13');
  assert.deepEqual(r.map((x) => [x.key, x.score, x.verdict]), [['cragin', null, ''], ['powell', null, '']]);
  assert.match(r[0].unavailable, /^Score unavailable: no coordinates/);
  assert.equal(r[1].unavailable, 'Score unavailable: no forecast left for today');
  assert.equal(unavailableText(d2.lakes[1], '2026-12-15', d2), 'Score unavailable: no forecast for this day');
  assert.equal(hm12('07:05'), '7:05 AM'); assert.equal(hm12('17:21'), '5:21 PM'); assert.equal(hm12('00:26'), '12:26 AM');
  const powell = SAMPLE.lakes.find((l) => l.key === 'powell').days[0].astro;
  const pleasant = SAMPLE.lakes.find((l) => l.key === 'pleasant').days[0].astro;
  assert.notEqual(powell.sunset, pleasant.sunset);
  assert.match(astroLine(powell), /^Sunrise \d+:\d\d AM · Sunset \d+:\d\d PM · Moon overhead /);
  assert.equal(astroLine(null), '');
});

test('round 5: wording says 15 lakes for the statewide comparison, 3D stays 7 lakes + Jojoba', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const html = read('../bite.html');
  assert.match(html, /All 15 lakes compared/);
  assert.ok(!/All 7 lakes/.test(html) && !/Sun and moon times are Phoenix/.test(html));
  assert.match(html, /each lake's own location, in Arizona\s+time/);
  assert.match(read('../js/placeholders.js'), /Bite scores for all 15 lakes/);
  for (const f of ['../../premium.config.json', '../../premium.json']) {
    const j = JSON.parse(read(f));
    const feats = j.paid_features;
    assert.ok(feats.includes('Bite scores for all 15 lakes, side by side'), f);
    assert.ok(feats.includes('3D lake cross-sections (7 lakes + Jojoba 6 m detail)'), f);
    assert.ok(!feats.some((x) => /all 7 lakes/.test(x)), f);
  }
});
