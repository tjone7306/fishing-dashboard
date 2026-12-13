import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { accessMode, statewideRows, availableDates, hourBars, lakeDay, hourLabel } from '../js/bite-model.js';

const SAMPLE = JSON.parse(readFileSync(new URL('../../lake/az/bite-statewide.json', import.meta.url), 'utf8'));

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

test('branch sample file: 7 lakes, today ranked, hours render', () => {
  assert.equal(SAMPLE.lake_count, 7);
  assert.equal(SAMPLE.lakes.length, 7);
  assert.ok(!SAMPLE.lakes.some((l) => l.key === 'jojoba'));
  const rows = statewideRows(SAMPLE, SAMPLE.today);
  assert.equal(rows.length, 7);
  for (let i = 1; i < rows.length; i++) assert.ok((rows[i - 1].score ?? -1) >= (rows[i].score ?? -1));
  for (const l of SAMPLE.lakes) {
    for (const d of l.days) {
      const bars = hourBars(d);
      assert.equal(bars.length, d.hours.length);
      assert.ok(bars.filter((x) => x.best).length <= 4);
    }
  }
});

test('round 3: shared best window is detected (sample file: all 7 lakes 3-5 PM) and explained in one line', async () => {
  const { sharedBestWindow, SHARED_BEST_NOTE } = await import('../js/bite-model.js');
  const rows = statewideRows(SAMPLE, SAMPLE.today);
  assert.equal(sharedBestWindow(rows), '3:00 PM – 5:00 PM');
  const mixed = rows.map((r, i) => (i ? r : { ...r, best_hours: [{ text: '6:00 AM – 8:00 AM' }] }));
  assert.equal(sharedBestWindow(mixed), null);
  assert.equal(sharedBestWindow([]), null);
  assert.ok(SHARED_BEST_NOTE.length < 200 && !SHARED_BEST_NOTE.includes('\n'));
});
