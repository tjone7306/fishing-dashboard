// Test fakes for catch photos: the chat FakeD1 plus migration 0300, and an in-memory R2 bucket with
// put/get/delete (incl. delete of an array of keys, as R2 allows). Nothing here touches the network.
import { readFileSync } from 'node:fs';
import { FakeD1 } from './chat-fakes.js';

export class FakeMediaD1 extends FakeD1 {
  constructor() {
    super();
    this.raw.exec(readFileSync(new URL('../migrations/0300_media_photos.sql', import.meta.url), 'utf8'));
  }
}

export class FakeMediaR2 {
  constructor() { this.objects = new Map(); this.puts = 0; this.deletes = []; this.failPut = false; this.failDelete = false; }
  async put(key, value, opts = {}) {
    if (this.failPut) throw new Error('r2 down');
    this.puts++;
    this.objects.set(key, { bytes: new Uint8Array(value), contentType: opts.httpMetadata && opts.httpMetadata.contentType });
    return { key };
  }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { body: o.bytes, httpMetadata: { contentType: o.contentType } };
  }
  async head(key) { return this.objects.has(key) ? { key } : null; }
  async delete(keys) {
    if (this.failDelete) throw new Error('r2 down');
    for (const k of Array.isArray(keys) ? keys : [keys]) { this.deletes.push(k); this.objects.delete(k); }
  }
  bytes(key) { const o = this.objects.get(key); return o ? o.bytes : null; }
}

/**
 * Fake OpenAI + xAI. `openai` / `grok` are functions (bytes info) -> response spec:
 *   openai: {scores:{...}, flagged?, categories?} | 'error' | 'http500' | a Response
 *   grok:   'ok' | 'violation' | 'unsure' | 'garbage' | 'error' | a Response
 * Records every call in `calls` (the url and the parsed JSON body).
 */
export function fakeModerationApis(t, { openai = () => ({ scores: { sexual: 0.01, violence: 0.02 } }), grok = () => 'ok' } = {}) {
  const calls = { openai: [], grok: [] };
  t.respond((url, init) => {
    if (url === 'https://api.openai.com/v1/moderations') {
      const body = JSON.parse(init.body);
      calls.openai.push({ url, body, auth: init.headers.Authorization });
      const r = openai(body);
      if (r === 'error') throw new Error('network');
      if (r instanceof Response) return r;
      if (r === 'http500') return new Response('{}', { status: 500 });
      return Response.json({ results: [{ flagged: !!r.flagged, categories: r.categories || {}, category_scores: r.scores }] });
    }
    if (url === 'https://api.x.ai/v1/chat/completions') {
      const body = JSON.parse(init.body);
      calls.grok.push({ url, body, auth: init.headers.Authorization });
      const r = grok(body);
      if (r === 'error') throw new Error('network');
      if (r instanceof Response) return r;
      if (r === 'http500') return new Response('{}', { status: 500 });
      const content = r === 'garbage' ? 'I think it is fine' : JSON.stringify({ verdict: r, categories: r === 'violation' ? ['nudity'] : [] });
      return Response.json({ choices: [{ message: { role: 'assistant', content } }] });
    }
    return null;
  });
  return calls;
}
