// Fake env for Worker tests: in-memory KV and R2, fake clock, recorded outbound fetches.
// Nothing here talks to the network.
export class FakeKV {
  constructor() { this.m = new Map(); }
  async get(k, type) { const v = this.m.get(k); if (v == null) return null; return type === 'json' ? JSON.parse(v) : v; }
  async put(k, v, opts) { this.m.set(k, String(v)); this.lastOpts = opts; }
  async delete(k) { this.m.delete(k); }
  async list({ prefix = '', cursor } = {}) {
    const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
}
export class FakeR2 {
  constructor(files) { this.files = files; }
  async get(k) { return k in this.files ? { body: this.files[k] } : null; }
  async put(k, v) { this.files[k] = v; }
}
export function makeEnv(over = {}) {
  let now = Date.UTC(2026, 11, 13, 16, 0, 0);
  const calls = [];
  const responders = [];
  const env = {
    ACCOUNTS: new FakeKV(),
    TOPO: new FakeR2({ 'bartlett/meta.json': '{"lake":"bartlett"}', 'manifest.json': '{"lakes":[]}' }),
    HMAC_SECRET: 'test-hmac-secret-not-real',
    STRIPE_SECRET_KEY: 'sk_test_PLACEHOLDER',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_PLACEHOLDER',
    RESEND_API_KEY: 're_test_PLACEHOLDER',
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
    SITE_ORIGIN: 'https://b4u.fish',
    ALLOWED_ORIGINS: 'https://b4u.fish',
    WORKER_ORIGIN: 'https://b4ufish-pass.test-acct.workers.dev',
    STRIPE_PRICE_ID: 'price_test_123',
    __now: () => now,
    __fetch: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      for (const r of responders) { const out = r(String(url), init); if (out) return out; }
      if (String(url).includes('turnstile')) return Response.json({ success: true });
      if (String(url).includes('api.resend.com')) return Response.json({ id: 'email_1' });
      return Response.json({ error: { type: 'not_mocked' } }, { status: 500 });
    },
    ...over,
  };
  return {
    env, calls,
    respond(fn) { responders.push(fn); },
    advance(ms) { now += ms; },
    get now() { return now; },
  };
}
export function req(method, path, { body, token, headers = {}, raw } = {}) {
  const h = { Origin: 'https://b4u.fish', ...headers };
  if (token) h.Authorization = 'Bearer ' + token;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return new Request('https://b4ufish-pass.test-acct.workers.dev' + path, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
}
