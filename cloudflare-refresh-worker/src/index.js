// Cloudflare Worker: cron-triggered workflow_dispatch of daily-refresh.yml.
// Secrets: GITHUB_PAT (required), MANUAL_TRIGGER_SECRET (optional; enables fetch trigger).
const URL_ =
  "https://api.github.com/repos/tjone7306/fishing-dashboard/actions/workflows/daily-refresh.yml/dispatches";
const MAX_ATTEMPTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function azTime(ms) {
  return new Date(ms).toLocaleString("en-US", { timeZone: "America/Phoenix", hour12: false });
}
function log(o) {
  console.log(JSON.stringify(o));
}

async function dispatch(env, slotMs) {
  const slot = azTime(slotMs);
  if (!env.GITHUB_PAT) {
    log({ level: "error", slot_az: slot, error: "GITHUB_PAT not set" });
    return { ok: false, status: 0, attempts: 0 };
  }
  let status = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let retry = false;
    let retryAfter = 0;
    try {
      const res = await fetch(URL_, {
        method: "POST",
        headers: {
          "User-Agent": "b4ufish-daily-refresh-worker",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main" }),
      });
      status = res.status;
      const remaining = res.headers.get("x-ratelimit-remaining");
      const ra = Number(res.headers.get("retry-after"));
      if (ra > 0) retryAfter = Math.min(ra, 30) * 1000;
      log({ level: status === 204 ? "info" : "warn", slot_az: slot, attempt, status, ratelimit_remaining: remaining });
      if (status === 204) return { ok: true, status, attempts: attempt };
      retry =
        status === 401 ||
        status === 429 ||
        status >= 500 ||
        (status === 403 && (remaining === "0" || retryAfter > 0));
      await res.text().catch(() => {});
    } catch (e) {
      status = 0;
      retry = true;
      log({ level: "warn", slot_az: slot, attempt, error: String((e && e.message) || e) });
    }
    if (!retry || attempt === MAX_ATTEMPTS) break;
    await sleep(retryAfter || 2000 * 2 ** (attempt - 1));
  }
  log({ level: "error", slot_az: slot, final_status: status, ok: false });
  return { ok: false, status, attempts: MAX_ATTEMPTS };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatch(env, event.scheduledTime || Date.now()));
  },
  // Protected manual test: POST /?run=1 with header "x-manual-secret". Disabled if secret unset.
  async fetch(request, env) {
    if (!env.MANUAL_TRIGGER_SECRET) return new Response("Not found", { status: 404 });
    if (request.method !== "POST" || request.headers.get("x-manual-secret") !== env.MANUAL_TRIGGER_SECRET)
      return new Response("Forbidden", { status: 403 });
    const r = await dispatch(env, Date.now());
    return Response.json(r, { status: r.ok ? 200 : 502 });
  },
};
