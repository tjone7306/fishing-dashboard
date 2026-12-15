// Three months of hourly runs with made-up, jumpy scores, random members and random failures. After every run
// the promises made to members are checked against everything that was actually sent.
import { it, expect } from 'vitest';
import { runAlerts } from '../src/alerts/evaluate.js';
import * as C from '../src/alerts/config.js';
import { az, world, person, sub, quiet, device, outbox, noNetwork, PUSH_ENV } from './alerts-helpers.js';

noNetwork();
function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

it.each([11, 22, 33])('season simulation, seed %i', async (seed) => {
  const R = rng(seed), pick = (a) => a[Math.floor(R() * a.length)];
  const start = az(2027, 2, 1, 0, 17); // runs across the March clock change
  const t = world({ ...PUSH_ENV, ALERTS_EMAIL_DAILY_CAP: '500' }, start);
  const lakes = C.ALERT_LAKES.slice(0, 6), days = 90;
  const people = [];
  for (let i = 0; i < 8; i++) {
    const m = await person(t);
    const q = pick([[1260, 360], [0, 0], [1320, 480], [720, 900]]);
    quiet(t, m, q[0], q[1]); device(t, m, 'd' + i);
    const subs = {};
    for (const l of lakes.slice(0, 2 + Math.floor(R() * 5))) { const line = pick([55, 60, 70, 85]); subs[l] = line; sub(t, m, l, line, { channels: pick(['email', 'push', 'email,push']) }); }
    people.push({ ...m, q, subs, dev: 'd' + i });
  }
  // The forecast for each lake and day drifts through the day, a few points an hour.
  const cur = new Map();
  const scoreOf = (l, d) => { const k = l + d; const v = Math.max(0, Math.min(100, Math.round((cur.get(k) ?? 25 + R() * 70) + (R() - 0.5) * 8))); cur.set(k, v); return v; };
  const sent = [];
  let now = start, table = {};
  const note = (who, channel, msg) => {
    const l = msg.lake, p = people.find((x) => x.email === who || x.dev === who);
    sent.push({ p, channel, lake: l, day: msg.day, score: msg.score, on: C.phxDate(now) });
    if (C.inQuiet(now, p.q[0], p.q[1])) throw new Error('sent in quiet hours');
    if (msg.score < p.subs[l]) throw new Error(`sent ${msg.score} to a ${p.subs[l]}+ member`);
    if (msg.day === table.day && msg.score !== table.lakes[l].score) throw new Error('not the current score');
    if (msg.day < C.phxDate(now)) throw new Error('about a day that is over');
  };
  const o = outbox();
  const email = async (env, mail) => { if (R() < 0.1) throw new Error('flaky'); const m = /lake=([a-z]+)&day=([\d-]+)/.exec(mail.text); note(mail.to, 'email', { lake: m[1], day: m[2], score: Number(/: (\d+)$/.exec(mail.subject)[1]) }); };
  const push = async (env, s, msg) => { if (R() < 0.1) return { ok: false, status: 500 }; note(s.endpoint.split('/').at(-1), 'push', msg); return o.push(env, s, msg); };
  for (let h = 0; h < days * 24; h++) {
    now = t.now;
    const scores = async (day) => {
      if (R() < 0.03) return { error: 'http_503' };
      table = { day, lakes: Object.fromEntries(lakes.map((l) => [l, { score: scoreOf(l, day), verdict: 'x', best: '' }])) };
      return table;
    };
    table = {};
    await runAlerts(t.env, now, { scores, email, push });
    t.advance(36e5);
  }
  expect(sent.length).toBeGreaterThan(100);
  const keys = sent.map((s) => [s.p.id, s.channel, s.lake, s.day].join());
  expect(new Set(keys).size).toBe(keys.length); // never twice for one lake, day and channel
  const perDay = new Map();
  for (const s of sent) { const k = s.p.id + s.on; if (!perDay.has(k)) perDay.set(k, new Set()); perDay.get(k).add(s.lake + s.day); }
  const fired = new Map();
  for (const r of t.rows("SELECT account_id, fired_day, COUNT(DISTINCT sub_id || day) AS n FROM alert_deliveries GROUP BY account_id, fired_day")) fired.set(r.account_id + r.fired_day, r.n);
  expect(Math.max(...fired.values())).toBeLessThanOrEqual(3);
  expect(Math.max(...[...perDay.values()].map((s) => s.size))).toBeLessThanOrEqual(6); // last evening's queue plus today's
}, 60000);
