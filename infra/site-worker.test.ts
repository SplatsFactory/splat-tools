import { describe, expect, it } from 'vitest';
import worker from './site-worker';

const YEAR = 'public, max-age=31536000, immutable';

/** Cloudflare's file server: files by path, the home page for the rest, and `_headers` on every answer. */
const ASSETS = {
  async fetch(input: Request | string, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const script = new URL(request.url).pathname === '/assets/real.js';
    const headers = new Headers({
      'Cache-Control': YEAR,
      'Content-Security-Policy': "default-src 'self'",
      ETag: script ? '"script"' : '"home"'
    });
    if (request.headers.get('If-None-Match') === headers.get('ETag')) return new Response(null, { status: 304, headers });
    headers.set('Content-Type', script ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8');
    return new Response(request.method === 'HEAD' ? null : script ? 'export {}' : '<!doctype html>', { headers });
  }
};
const get = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://tools.example${path}`, init), { ASSETS });

describe('site worker', () => {
  it('answers a missing file with an uncached 404 that is not a page', async () => {
    for (const init of [{}, { method: 'HEAD' }, { headers: { 'If-None-Match': '"home"' } }]) {
      const answer = await get('/assets/gone.js', init);
      expect(answer.status).toBe(404);
      expect(answer.headers.get('Cache-Control')).toBe('no-store');
      expect(answer.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
      expect(answer.headers.get('Content-Security-Policy')).toBe("default-src 'self'");
      expect(answer.headers.has('ETag')).toBe(false);
      expect(await answer.text()).not.toContain('<');
    }
  });

  it('passes a real file on as it is', async () => {
    const answer = await get('/assets/real.js');
    expect(answer.status).toBe(200);
    expect(answer.headers.get('Cache-Control')).toBe(YEAR);
    expect(await answer.text()).toBe('export {}');
    expect((await get('/assets/real.js', { headers: { 'If-None-Match': '"script"' } })).status).toBe(304);
  });
});
