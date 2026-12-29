// b4u.fish footer sponsor pill: one small "Sponsored" link, footer only. No tracking, no analytics.
// Data: /sponsors.json (the app reads the same file), with the bundled FALLBACK below for offline,
// 404 or invalid data. The only thing stored is which sponsor was last seen, so they take turns.
// Keep FALLBACK identical to sponsors.json (tests/test_sponsors.py checks it).
// Sponsor fields: id, name, tagline, appStoreId, appStoreUrl, icon, and accent / gradientStart /
// gradientEnd (#RRGGBB; the older nested "colors" object is read when a direct field is absent).
// Optional: displayName, shortTagline, the compact wording for phone widths.
(function () {
  'use strict';

  var FALLBACK = {"version":1,"updated":"2026-12-28","sponsors":[
    {"id":"limitlock","name":"LimitLock: Fish Culling","displayName":"LimitLock","tagline":"Cull smarter on tournament day. Track your limit and upgrades.","shortTagline":"Cull smarter on tournament day","appStoreId":"6761737681","appStoreUrl":"https://apps.apple.com/us/app/limitlock-fish-culling/id6761737681","icon":"https://b4u.fish/sponsor-icons/limitlock.jpg","accent":"#FF4D00","gradientStart":"#FF4D00","gradientEnd":"#B83700","colors":{"accent":"#FF4D00","gradientStart":"#FF4D00","gradientEnd":"#B83700"}},
    {"id":"livebms","name":"Live BMS: Battery Monitor","displayName":"Live BMS","tagline":"Watch your boat and trolling-motor batteries live on your iPhone.","shortTagline":"Watch your boat batteries live","appStoreId":"6790271833","appStoreUrl":"https://apps.apple.com/us/app/live-bms-battery-monitor/id6790271833","icon":"https://b4u.fish/sponsor-icons/livebms.jpg","accent":"#42D978","gradientStart":"#2E7AF7","gradientEnd":"#42D978","colors":{"accent":"#42D978","gradientStart":"#2E7AF7","gradientEnd":"#42D978"}}
  ]};

  var DATA_URL = '/sponsors.json';
  var KEY = 'b4u.sponsor.last';
  var ICON_ORIGIN = 'https://b4u.fish';   // icons are always hosted by us: no third-party requests
  var SURFACE = '#13202e';                // the lake cards' surface
  var TINT = 0.14;                        // strongest gradient opacity over the card

  function text(v) { return typeof v === 'string' && v.trim().length > 0; }
  function hex(v) { return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v); }

  // Direct fields first, then the nested "colors" object; null unless all three are usable.
  function colorsOf(s) {
    var out = {}, ok = ['accent', 'gradientStart', 'gradientEnd'].every(function (k) {
      out[k] = hex(s[k]) ? s[k] : s.colors && s.colors[k];
      return hex(out[k]);
    });
    return ok ? out : null;
  }

  function validSponsor(s) {
    return !!s && text(s.id) && text(s.name) && text(s.tagline) &&
      typeof s.appStoreId === 'string' && /^\d+$/.test(s.appStoreId) &&
      typeof s.appStoreUrl === 'string' && s.appStoreUrl.indexOf('https://apps.apple.com/') === 0 &&
      new RegExp('/id' + s.appStoreId + '($|[?#])').test(s.appStoreUrl) &&
      typeof s.icon === 'string' && s.icon.indexOf(ICON_ORIGIN + '/') === 0 &&
      !!colorsOf(s);
  }

  // Usable sponsors in file order (the rotation order), or null when the document is unusable.
  function validate(doc) {
    if (!doc || doc.version !== 1 || !Array.isArray(doc.sponsors)) return null;
    var list = doc.sponsors.filter(validSponsor);
    return list.length ? list : null;
  }

  // The one after the last sponsor seen; the first (LimitLock) for a new visitor.
  function pick(list, lastId) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === lastId) return list[(i + 1) % list.length];
    }
    return list[0];
  }

  function rgb(h) { return [1, 3, 5].map(function (i) { return parseInt(h.slice(i, i + 2), 16); }); }
  function mix(a, b, t) { return a.map(function (v, i) { return Math.round(v + (b[i] - v) * t); }); }
  function toHex(c) { return '#' + c.map(function (v) { return (v < 16 ? '0' : '') + v.toString(16); }).join(''); }
  function lum(c) {
    var a = c.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  }
  function contrast(a, b) {
    var x = lum(rgb(a)), y = lum(rgb(b));
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }

  // Same hue, lightened only as far as needed to read on the tinted card (the JSON is not changed).
  function readableAccent(colors) {
    var bg = toHex(mix(rgb(SURFACE), rgb(colors.gradientStart), TINT));
    var out = colors.accent;
    for (var t = 0.05; contrast(out, bg) < 4.5 && t <= 1; t += 0.05) out = toHex(mix(rgb(colors.accent), [255, 255, 255], t));
    return out;
  }

  function rgba(h, a) { return 'rgba(' + rgb(h).join(',') + ',' + a + ')'; }

  var CSS = [
    '.b4u-sponsor-slot{display:flex;justify-content:center;margin:14px 0 4px;min-width:0}',
    // the #lake-links and footer link rules are more specific than a class, hence the long selector
    'footer a.b4u-sponsor,footer#lake-links a.b4u-sponsor{display:flex;align-items:center;gap:10px;box-sizing:border-box;',
    'max-width:100%;min-width:0;min-height:52px;padding:6px 12px 6px 11px;margin:0;border:1px solid;border-radius:12px;',
    'text-align:left;text-decoration:none;line-height:1.3;color:var(--muted,#8ea6be);opacity:0;transition:opacity .6s ease}',
    'footer a.b4u-sponsor.is-in,footer#lake-links a.b4u-sponsor.is-in{opacity:1}',
    'footer a.b4u-sponsor:hover,footer#lake-links a.b4u-sponsor:hover{text-decoration:none;color:var(--muted,#8ea6be)}',
    '.b4u-sponsor img{flex:0 0 30px;width:30px;height:30px;border-radius:22.5%;display:block}',
    '.b4u-sponsor-body{display:block;min-width:0}',
    '.b4u-sponsor-top{display:flex;flex-wrap:wrap;align-items:baseline;column-gap:8px}',
    '.b4u-sponsor-name{font-size:14px;font-weight:600}',
    '.b4u-sponsor-label{font-size:10px;letter-spacing:.9px;text-transform:uppercase;color:var(--muted,#8ea6be)}',
    '.b4u-sponsor-tag{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-size:12px}',
    '.b4u-sponsor-go{flex:0 0 auto;font-size:20px;line-height:1}',
    '.b4u-short{display:none}',
    '@media (max-width:599px){.b4u-full{display:none}.b4u-short{display:inline}}',
    '@media (prefers-reduced-motion:reduce){footer a.b4u-sponsor,footer#lake-links a.b4u-sponsor{transition:none}}'
  ].join('');

  function el(tag, cls, content) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (content) n.textContent = content;
    return n;
  }

  // Full wording, plus the optional compact wording that replaces it at phone widths (CSS).
  function worded(cls, full, short) {
    if (!text(short)) return el('span', cls, full);
    var n = el('span', cls);
    n.appendChild(el('span', 'b4u-full', full));
    n.appendChild(el('span', 'b4u-short', short));
    return n;
  }

  function pill(s) {
    var colors = colorsOf(s);
    var accent = readableAccent(colors);
    var a = el('a', 'b4u-sponsor');
    a.href = s.appStoreUrl;
    a.target = '_blank';
    a.rel = 'sponsored noopener noreferrer';
    a.setAttribute('data-sponsor', s.id);
    a.style.borderColor = rgba(colors.accent, 0.4);
    a.style.background = 'linear-gradient(100deg,' + rgba(colors.gradientStart, TINT) + ',' +
      rgba(colors.gradientEnd, 0.07) + '),var(--surface,' + SURFACE + ')';

    var img = el('img');
    img.alt = '';
    img.width = 30; img.height = 30;
    img.decoding = 'async';
    img.onerror = function () { img.style.visibility = 'hidden'; };
    img.src = s.icon.slice(ICON_ORIGIN.length);

    var body = el('span', 'b4u-sponsor-body');
    var top = el('span', 'b4u-sponsor-top');
    var name = worded('b4u-sponsor-name', s.name, s.displayName);
    name.style.color = accent;
    top.appendChild(name);
    top.appendChild(el('span', 'b4u-sponsor-label', 'Sponsored'));
    body.appendChild(top);
    body.appendChild(worded('b4u-sponsor-tag', s.tagline, s.shortTagline));

    var go = el('span', 'b4u-sponsor-go', '›');
    go.setAttribute('aria-hidden', 'true');
    go.style.color = accent;

    a.appendChild(img); a.appendChild(body); a.appendChild(go);
    return a;
  }

  function lastSeen() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function remember(id) { try { localStorage.setItem(KEY, id); } catch (e) {} }

  // A turn is used up only when the pill is actually on screen.
  function whenSeen(node, fn) {
    if (!('IntersectionObserver' in window)) { fn(); return; }
    var io = new IntersectionObserver(function (entries) {
      if (entries.some(function (e) { return e.isIntersecting && e.intersectionRatio >= 0.5; })) { io.disconnect(); fn(); }
    }, { threshold: 0.5 });
    io.observe(node);
  }

  function load() {
    var ctl = 'AbortController' in window ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, 4000);
    return fetch(DATA_URL, { credentials: 'omit', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (doc) { return validate(doc) || FALLBACK.sponsors; })
      .catch(function () { return FALLBACK.sponsors; })
      .then(function (list) { if (timer) clearTimeout(timer); return list; });
  }

  function init() {
    var slot = document.querySelector('footer [data-b4u-sponsor]');
    if (!slot || slot.firstChild) return;
    var style = el('style', '', CSS);
    document.head.appendChild(style);
    load().then(function (list) {
      var s = pick(list, lastSeen());
      var a = pill(s);
      slot.appendChild(a);
      void a.offsetWidth;                 // start the fade from opacity 0
      a.classList.add('is-in');
      whenSeen(a, function () { remember(s.id); });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
