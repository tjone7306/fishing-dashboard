// b4u.fish paid tier: bite.html renderer (statewide comparison + hour-by-hour best times).
import { PAID_CONFIG } from './paid-config.js';
import { refreshPass, getProfile, prependName, DEVICE_REMOVED_MESSAGE } from './pass.js';
import { friendlyFor, renderFriendly } from './friendly.js';
import { placeholderBox, ctaTarget, PREMIUM_PREVIEWS } from './placeholders.js';
import { accessMode, statewideRows, availableDates, hourBars, lakeDay, dayLabel, TIER_COLORS, sharedBestWindow, sharedBestNote, astroLine } from './bite-model.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let DOC = null, DATE = null, LAKE = null;

function renderTable() {
  const rows = statewideRows(DOC, DATE);
  $('table').innerHTML = rows.map((r, i) => `
    <button class="row${r.key === LAKE ? ' sel' : ''}${r.score == null ? ' na' : ''}" data-key="${esc(r.key)}" type="button">
      <span class="rank">${r.score == null ? '' : i + 1}</span>
      <span class="name">${esc(r.name)}${r.stale ? ' <span class="muted">(weather delayed)</span>' : ''}</span>
      <span class="score" style="background:${TIER_COLORS[r.tier] || '#8a96a3'}">${r.score ?? '–'}</span>
      <span class="verdict">${r.score == null ? `<span class="muted">${esc(r.unavailable)}</span>`
        : `${esc(r.verdict)}${r.best_hours[0] ? `<br><span class="muted">Best ${esc(r.best_hours[0].text)}</span>` : ''}`}</span>
    </button>`).join('');
  for (const b of $('table').querySelectorAll('button.row')) b.onclick = () => { LAKE = b.dataset.key; render(); };
  const same = sharedBestWindow(rows);
  $('samebest').hidden = !same;
  $('samebest').textContent = same ? sharedBestNote(rows) : '';
}

function renderHours() {
  const day = lakeDay(DOC, LAKE, DATE);
  const lake = DOC.lakes.find((l) => l.key === LAKE);
  $('lakename').textContent = lake ? lake.name : '';
  $('astro').textContent = day ? astroLine(day.astro) : '';
  // Friendly line (friendly.js): signed in with a screen name and "Friendly messages" on. A named line
  // on every kind of day and for whichever date is shown (no line says "today"); one per lake per day.
  renderFriendly($('friendly'), day ? friendlyFor(getProfile(), day, DATE, LAKE) : null);
  if (!day) {
    const row = statewideRows(DOC, DATE).find((r) => r.key === LAKE);
    $('hours').innerHTML = `<p class="muted">${esc(row ? row.unavailable : 'Score unavailable: no forecast for this lake and day')}</p>`;
    $('best').textContent = '';
    return;
  }
  $('best').innerHTML = (day.best_hours || []).map((w, i) =>
    `<div class="best"><b>${i === 0 ? 'Best' : 'Next best'}: ${esc(w.text)}</b> <span class="muted">${esc(w.why.join(', '))}</span></div>`).join('')
    + `<div class="muted">Bite score ${day.score}/100, ${esc(day.verdict)}. ${esc(day.reason)}</div>`;
  const bars = hourBars(day);
  $('hours').innerHTML = bars.length ? bars.map((b) => `
    <div class="bar${b.best ? ' hot' : ''}" title="${esc(b.title)}" role="img" aria-label="${esc(b.title)}">
      <div class="fill" style="height:${b.pct}%"></div><div class="lbl">${b.label}</div>
    </div>`).join('') : '<p class="muted">The rest of today has no forecast hours left.</p>';
}

function renderDays() {
  const dates = availableDates(DOC);
  $('days').innerHTML = dates.map((d) => `<button type="button" class="${d === DATE ? 'sel' : ''}" data-d="${d}">${esc(dayLabel(d, DOC.today))}</button>`).join('');
  for (const b of $('days').querySelectorAll('button')) b.onclick = () => { DATE = b.dataset.d; render(); };
}

function render() { renderDays(); renderTable(); renderHours(); }

async function main() {
  const pass = await refreshPass();
  const mode = accessMode(PAID_CONFIG, pass);
  $('passnote').textContent = mode === 'demo' ? 'Local demo mode (no pass check)'
    : mode === 'entitled' ? (pass.state === 'trial' ? `Trial: ${pass.daysLeft} day(s) left` : 'Web pass active') : '';
  // Signed-in name in the status note that is already in the top bar (no new bar element).
  if (mode === 'entitled') prependName($('passnote'));
  if (mode === 'locked') {
    // No data is fetched for locked users: placeholder boxes only, never blurred real values.
    $('content').hidden = true;
    const host = $('locked');
    host.hidden = false;
    const cta = ctaTarget(navigator);
    if (pass.signedOut === 'device_removed') {
      const p = document.createElement('p');
      p.className = 'signedout';
      const b = document.createElement('b'); b.textContent = DEVICE_REMOVED_MESSAGE;
      const a = document.createElement('a'); a.href = './pass.html'; a.textContent = 'Sign in again';
      p.append(b, ' ', a);
      host.appendChild(p);
    }
    for (const f of PREMIUM_PREVIEWS.filter((p) => p.id !== '3d')) host.appendChild(placeholderBox(document, f, cta));
    return;
  }
  try {
    const r = await fetch(PAID_CONFIG.BITE_JSON, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    DOC = await r.json();
  } catch (e) {
    $('status').textContent = 'Bite data is unavailable right now. Try again later.';
    return;
  }
  const dates = availableDates(DOC);
  DATE = dates.includes(DOC.today) ? DOC.today : dates[0];
  LAKE = (DOC.ranking_today[0] || DOC.lakes[0] || {}).key;
  $('status').textContent = `Updated ${new Date(DOC.generated_at).toLocaleString('en-US', { timeZone: 'America/Phoenix', dateStyle: 'medium', timeStyle: 'short' })} (Phoenix time)`;
  render();
}

export const ready = main(); // awaited by the jsdom tests
