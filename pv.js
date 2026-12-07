/* b4u.fish cookieless pageview beacon. No cookies, no IP, no personal data. */
(function () {
  try {
    var KEY = "AIzaSyBh6hEVv5An_DeVsu8I8l2I6vSO1vFKgPc";
    var PROJ = "b4ufish";
    var day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Phoenix" });
    var path = location.pathname || "/";
    if (path.charAt(0) !== "/") path = "/" + path;
    if (path.length >= 200) path = path.slice(0, 199);
    if (!/^\/[A-Za-z0-9/_.-]*$/.test(path)) return;
    var fields = {
      path: { stringValue: path },
      day: { stringValue: day }
    };
    try {
      var host = document.referrer ? new URL(document.referrer).hostname.replace(/^www\./, "") : "";
      if (host && !/(^|\.)b4u\.fish$/.test(host) && host.length <= 253 && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) {
        fields.referrer = { stringValue: host };
      }
    } catch (e) {}
    try {
      var uk = "b4u_pv_" + day;
      if (!localStorage.getItem(uk)) {
        localStorage.setItem(uk, "1");
        fields.uniq = { booleanValue: true };
      }
    } catch (e) {}
    var CODE = /^[A-Z]{2}$/;
    var sent = false;
    function send(geo) {
      if (sent) return;
      sent = true;
      try {
        if (geo && typeof geo.country === "string" && CODE.test(geo.country)) {
          fields.country = { stringValue: geo.country };
        }
        if (geo && typeof geo.region === "string" && CODE.test(geo.region)) {
          fields.region = { stringValue: geo.region };
        }
      } catch (e) {}
      var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      var buf = new Uint8Array(20);
      crypto.getRandomValues(buf);
      var id = Array.from(buf, function (b) { return chars[b % chars.length]; }).join("");
      var url = "https://firestore.googleapis.com/v1/projects/" + PROJ + "/databases/(default)/documents:commit?key=" + encodeURIComponent(KEY);
      var payload = JSON.stringify({
        writes: [{
          update: {
            name: "projects/" + PROJ + "/databases/(default)/documents/pageviews/" + id,
            fields: fields
          },
          currentDocument: { exists: false },
          updateTransforms: [{ fieldPath: "ts", setToServerValue: "REQUEST_TIME" }]
        }]
      });
      fetch(url, {
        method: "POST",
        body: payload,
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        mode: "cors"
      }).catch(function () {});
    }
    // Coarse country / US-state from our own /geo edge function (2-letter codes only;
    // no IP, city, or coordinates). On failure, timeout, or page exit, record without them.
    var ctl = null;
    try { ctl = new AbortController(); } catch (e) {}
    var timer = setTimeout(function () {
      try { if (ctl) ctl.abort(); } catch (e) {}
      send(null);
    }, 1500);
    try { addEventListener("pagehide", function () { send(null); }, { once: true }); } catch (e) {}
    try {
      fetch("/geo", {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        signal: ctl ? ctl.signal : undefined
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (g) { clearTimeout(timer); send(g); })
        .catch(function () { clearTimeout(timer); send(null); });
    } catch (e) {
      clearTimeout(timer);
      send(null);
    }
  } catch (e) {}
})();
