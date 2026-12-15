/* B4UAirNow: honest current air temperature (Tim, Dec 15 2026: "I don't want to be lying").
   Same rules as the iOS app (Shared/Weather/AirTempNow.swift):
   - the nearest NWS station's observation counts as "now" only when it is at most 90 minutes old,
     judged by this browser's clock (so a cached or saved page counts its age), and it is labelled
     with its time and station: "6:11 AM · Tonto Basin stn, 19 mi";
   - otherwise the NWS hourly forecast hour (the lake's own grid point) that contains now,
     labelled "forecast, 7 AM"; otherwise a dash, never a stale or other number;
   - a sky word comes only from that forecast hour and says so ("forecast: sunny"); the
     station's own sky field is never shown as current.
   Used by the homepage box (#hero-airnow, follows the selected lake) and by the box on every
   /lake/az/<lake>/ page (#lake-airnow, rendered by scripts/refresh.py guide_airnow_html).
   A box is <x class="hx-now" data-airnow-lake="<weather.json key>">. With data-airnow-follow it
   follows the page's selected lake: the URL hash (#lake-roosevelt), or a lake card tapped / opened.
   Data: weather.json, one request per page (the homepage's 7-Day Outlook script shares its request
   through window.__b4uWxDoc). If that fails: the copy of the same lake saved in this browser, under
   the same age rules. Never another lake's reading.
   Pure functions are exported for tests/test_airnow.py and tests/test_airnow_lakes.py (node). */
(function(){
  var MAX_AGE_MS = 90 * 60 * 1000;
  var DASH = '—', DOT = ' · ';
  var AIRPORT_WORDS = [' Municipal Airport', ' International Airport', ' Regional Airport',
                       ' Industrial Airpark', ' Airport', ' Airpark'];
  function phx(ms){ return new Date(ms - 7*3600e3); } // Arizona = UTC-7, no DST; read with getUTC*
  function hourLabel(ms){ var h = phx(ms).getUTCHours(); return (h%12||12) + ' ' + (h<12?'AM':'PM'); }
  function timeLabel(ms){
    var p = phx(ms), h = p.getUTCHours(), m = p.getUTCMinutes();
    return (h%12||12) + ':' + (m<10?'0':'') + m + ' ' + (h<12?'AM':'PM');
  }
  function titleCase(s){
    var out = '', start = true;
    for(var i=0;i<s.length;i++){
      var ch = s.charAt(i);
      if(ch.toLowerCase() !== ch.toUpperCase()){ out += start ? ch.toUpperCase() : ch.toLowerCase(); start = false; }
      else { out += ch; start = !(ch === "'" || ch === '’'); }
    }
    return out;
  }
  function stationName(raw){
    var s = (raw == null ? '' : String(raw)).trim();
    if(!s) return null;
    var c = s.indexOf(', ');
    if(c >= 0){ var tail = s.slice(c+2).trim(); if(tail) s = tail; }
    for(var i=0;i<AIRPORT_WORDS.length;i++){
      var w = AIRPORT_WORDS[i];
      if(s.length > w.length && s.toLowerCase().slice(-w.length) === w.toLowerCase()){ s = s.slice(0, -w.length); break; }
    }
    if(s === s.toUpperCase() && s !== s.toLowerCase()) s = titleCase(s);
    return s;
  }
  function miles(d){ return (typeof d === 'number' && isFinite(d) && d >= 0) ? Math.round(d) : null; }
  function observedLabel(ms, station, dist){
    var t = timeLabel(ms), n = stationName(station);
    if(!n) return t + DOT + 'nearest stn';
    var mi = miles(dist);
    return t + DOT + n + ' stn' + (mi != null ? ', ' + mi + ' mi' : '');
  }
  function forecastLabel(ms){ return 'forecast, ' + hourLabel(ms); }
  function num(v){ return (typeof v === 'number' && isFinite(v)) ? v : null; }
  // Observation may be shown as current: it has a time and is not more than 90 minutes old.
  function isCurrent(obsMs, nowMs){ return obsMs != null && isFinite(obsMs) && (nowMs - obsMs) <= MAX_AGE_MS; }
  // The hourly[] entry (with a temperature) whose hour contains now: start <= now < start + 1 h.
  function forecastHour(hourly, nowMs){
    var pick = null;
    (hourly || []).forEach(function(h){
      if(!h || num(h.temp_f) == null) return;
      var t = Date.parse(h.time); if(isNaN(t)) return;
      var age = nowMs - t;
      if(age >= 0 && age < 3600e3) pick = {ms: t, temp_f: h.temp_f, short: h.short};
    });
    return pick;
  }
  // NWS short forecast -> WMO code -> sky word: the same table as the 7-Day Outlook (nwsToWmo) and
  // the same words as the app (AirTempCopy.skyWord).
  var NWS_WMO = [
    [/thunder|t-storm/, 95], [/freezing rain|freezing drizzle|sleet|ice pellets/, 66],
    [/snow shower|flurr/, 85], [/heavy snow|blizzard/, 75], [/snow/, 73],
    [/heavy rain/, 65], [/rain shower|showers/, 80], [/drizzle/, 51], [/light rain/, 61], [/rain/, 63],
    [/fog/, 45], [/partly sunny|partly cloudy/, 2], [/mostly sunny|mostly clear/, 1],
    [/cloudy|overcast/, 3], [/haze|smoke|dust/, 3], [/sunny|clear|fair/, 0]
  ];
  function wmoWord(c){
    if(c == null) return null;
    if(c === 0) return 'sunny'; if(c === 1) return 'mostly sunny'; if(c === 2) return 'partly cloudy';
    if(c === 3) return 'cloudy'; if(c === 45 || c === 48) return 'fog'; if(c >= 51 && c <= 57) return 'drizzle';
    if((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return 'rain';
    if((c >= 71 && c <= 77) || c === 85 || c === 86) return 'snow'; if(c >= 95 && c <= 99) return 'storms';
    return null;
  }
  function skyWord(short){
    var codes = [];
    String(short || '').toLowerCase().split(/\bthen\b/).forEach(function(part){
      part = part.trim(); if(!part) return;
      if(part.indexOf('slight chance') >= 0){ codes.push(2); return; }
      for(var i=0;i<NWS_WMO.length;i++){ if(NWS_WMO[i][0].test(part)){ codes.push(NWS_WMO[i][1]); return; } }
    });
    return codes.length ? wmoWord(Math.max.apply(null, codes)) : null;
  }
  // weather.json lake block + now -> {text, label, sky, source}. text is "34°" or the dash.
  function airNow(lake, nowMs){
    lake = lake || {};
    var obs = lake.observed || null, st = lake.station || {};
    var fh = forecastHour(lake.hourly, nowMs);
    var w = fh ? skyWord(fh.short) : null;
    var sky = w ? 'forecast: ' + w : '';
    var oms = obs && obs.time ? Date.parse(obs.time) : null;
    if(obs && num(obs.temp_f) != null && isCurrent(oms, nowMs)){
      return {text: Math.round(obs.temp_f) + '°', label: observedLabel(oms, st.name, st.distance_mi), sky: sky, source: 'observed'};
    }
    if(fh) return {text: Math.round(fh.temp_f) + '°', label: forecastLabel(fh.ms), sky: sky, source: 'forecast'};
    return {text: DASH, label: '', sky: '', source: 'none'};
  }

  // --- lakes and lake selection ---
  var WX_URL = 'https://tjone7306.github.io/b4ufish-data/weather.json';
  var SAVED_KEY = 'b4u-airnow-v1';
  var LAKE_NAMES = {pleasant: 'Lake Pleasant', roosevelt: 'Roosevelt Lake', apache: 'Apache Lake',
                    canyon: 'Canyon Lake', saguaro: 'Saguaro Lake', bartlett: 'Bartlett Lake', alamo: 'Alamo Lake'};
  function isLake(key){ return Object.prototype.hasOwnProperty.call(LAKE_NAMES, key); }
  function boxLabel(key){ return 'Air now near ' + LAKE_NAMES[key]; }
  // "#lake-roosevelt" (the lake card ids) -> "roosevelt"; any other hash -> null.
  function lakeFromHash(hash){
    var m = /^#lake-([a-z]+)$/.exec(String(hash || '').toLowerCase());
    return m && isLake(m[1]) ? m[1] : null;
  }
  function findLake(doc, key){
    var list = (doc && Array.isArray(doc.lakes)) ? doc.lakes : [];
    for(var i=0;i<list.length;i++){ if(list[i] && list[i].key === key) return list[i]; }
    return null;
  }
  // Small copy of the seven lakes for this browser: station, observation, next 48 forecast hours.
  function compact(doc, nowMs){
    return {lakes: Object.keys(LAKE_NAMES).map(function(key){ return findLake(doc, key); }).filter(Boolean).map(function(lk){
      return {key: lk.key, station: lk.station, observed: lk.observed, hourly: (lk.hourly || []).filter(function(h){
        return h && Date.parse(h.time) > nowMs - 3600e3;
      }).slice(0, 48).map(function(h){ return {time: h.time, temp_f: h.temp_f, short: h.short}; })};
    })};
  }
  function setText(box, cls, txt){
    var n = box.querySelector('.' + cls);
    if(n && n.textContent !== txt) n.textContent = txt; // unchanged text is not re-announced (aria-live)
  }
  function render(box, key, lake){
    var r = airNow(lake, Date.now());
    setText(box, 'hx-now-k', boxLabel(key));
    setText(box, 'hx-now-t', r.text);
    setText(box, 'hx-now-lbl', r.label.replace(/, (\d+) mi$/, ', $1 mi')); // keep "13 mi" on one line
    setText(box, 'hx-now-sky', r.sky);
  }

  function start(){
    var box = document.querySelector('.hx-now[data-airnow-lake]');
    if(!box) return;
    var home = box.getAttribute('data-airnow-lake'), key = home, wx = null;
    if(!isLake(home)) return;
    function draw(){ render(box, key, findLake(wx, key)); }
    function select(k){ if(isLake(k)){ key = k; box.setAttribute('data-airnow-lake', k); draw(); } }
    if(box.hasAttribute('data-airnow-follow')){
      key = lakeFromHash(location.hash) || home;
      window.addEventListener('hashchange', function(){
        // No hash = the page's default lake; a hash that is not a lake (#apps) keeps the current one.
        select(location.hash.length > 1 ? lakeFromHash(location.hash) : home);
      });
      // A lake card tap opens that lake's page; it also selects the lake here (and in the address),
      // so coming back shows the lake just looked at.
      document.addEventListener('click', function(e){
        var s = e.target && e.target.closest ? e.target.closest('details[data-lake] > summary') : null;
        var k = s ? s.parentElement.getAttribute('data-lake') : null;
        if(!isLake(k)) return;
        try { history.replaceState(history.state, '', '#lake-' + k); } catch(err){}
        select(k);
      }, true);
      document.addEventListener('toggle', function(e){
        var d = e.target;
        if(d && d.open && d.getAttribute) select(d.getAttribute('data-lake'));
      }, true);
    }
    select(key);
    // The 90-minute rule keeps applying while the page stays open or is brought back.
    setInterval(draw, 60000);
    window.addEventListener('pageshow', draw);
    document.addEventListener('visibilitychange', draw);
    var doc = window.__b4uWxDoc || fetch(WX_URL, {cache: 'no-cache'}).then(function(r){
      if(!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
    doc.then(function(j){
      if(!j || !Array.isArray(j.lakes)) throw new Error('no lakes');
      wx = j; draw();
      try { localStorage.setItem(SAVED_KEY, JSON.stringify(compact(j, Date.now()))); } catch(e){}
    }).catch(function(){
      try { wx = JSON.parse(localStorage.getItem(SAVED_KEY) || 'null'); } catch(e){ wx = null; }
      draw();
    });
  }

  var api = {MAX_AGE_MS: MAX_AGE_MS, stationName: stationName, timeLabel: timeLabel, hourLabel: hourLabel,
             observedLabel: observedLabel, forecastLabel: forecastLabel, isCurrent: isCurrent,
             forecastHour: forecastHour, skyWord: skyWord, airNow: airNow, LAKE_NAMES: LAKE_NAMES,
             boxLabel: boxLabel, lakeFromHash: lakeFromHash, findLake: findLake, compact: compact};
  if(typeof module !== 'undefined' && module.exports) module.exports = api;
  else { window.B4UAirNow = api; start(); } // loaded with defer: the page is already parsed
})();
