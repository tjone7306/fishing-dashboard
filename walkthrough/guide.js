// b4u.fish "How to use b4u.fish" guide page (guide/index.html). Renders the guide sections from
// walkthrough-data.js, filtered by the live flags, so a section appears by itself when its flag is
// turned on. No tracking, no storage writes. docs/WALKTHROUGH.md.
import { WALKTHROUGH_CONFIG } from './walkthrough-config.js';
import { guideGroups, isEnabled, loadFlags, HOME_URL, REPLAY_HASH } from './walkthrough-data.js';

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };

export function renderGuide(doc, groups) {
  const toc = doc.getElementById('guide-toc');
  const body = doc.getElementById('guide-body');
  if (!toc || !body) return 0;
  toc.textContent = ''; body.textContent = '';
  const list = el('ul');
  let count = 0;
  for (const g of groups) {
    const li = el('li');
    const a = el('a', null, g.title);
    a.href = '#g-' + g.id;
    li.appendChild(a);
    list.appendChild(li);
    const sec = el('section', 'group');
    sec.id = 'g-' + g.id;
    sec.setAttribute('aria-labelledby', 'gt-' + g.id);
    const h = el('h2', null, g.title);
    h.id = 'gt-' + g.id;
    sec.appendChild(h);
    if (g.lead) sec.appendChild(el('p', 'group-lead', g.lead));
    for (const s of g.sections) {
      const art = el('article', 'card topic');
      art.id = 's-' + s.id;
      art.setAttribute('data-section', s.id);
      art.appendChild(el('h3', null, s.title));
      const dl = el('dl');
      for (const [label, text] of [['Where', s.where], ['What it shows', s.what], ['How to use it', s.use]]) {
        if (!text) continue;
        dl.append(el('dt', null, label), el('dd', null, text));
      }
      art.appendChild(dl);
      if (s.link) {
        const p = el('p', 'topic-link');
        const l = el('a', null, s.link.label + ' →');
        l.href = s.link.href;
        p.appendChild(l);
        art.appendChild(p);
      }
      sec.appendChild(art);
      count++;
    }
    body.appendChild(sec);
  }
  toc.append(el('span', 'toc-label', 'On this page'), list);
  return count;
}

async function boot() {
  let ls = null;
  try { ls = window.localStorage; } catch (e) { ls = null; }
  const on = document.getElementById('guide-on'), off = document.getElementById('guide-off');
  if (!isEnabled(WALKTHROUGH_CONFIG, ls)) {       // opened directly while the walkthrough is off
    if (on) on.hidden = true;
    if (off) off.hidden = false;
    return;
  }
  renderGuide(document, guideGroups(await loadFlags()));
  const replay = document.getElementById('replay-tour');
  if (replay) replay.addEventListener('click', () => { location.href = HOME_URL + REPLAY_HASH; });
  if (location.hash && location.hash.length > 1) {      // sections are drawn late: honor a #section link now
    const t = document.getElementById(location.hash.slice(1));
    if (t) t.scrollIntoView();
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') boot().catch(() => {});
