/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import headersContent from '../public/_headers?raw';
import indexHtml from '../index.html?raw';
import mainSource from './main.ts?raw';
import { countToolOpened } from './analytics';

function parseCspDirectives(headers: string): Map<string, string[]> {
  const match = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  if (!match) throw new Error('Content-Security-Policy header not found in _headers');
  const directives = new Map<string, string[]>();
  for (const part of match[1].split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0) {
      directives.set(tokens[0], tokens.slice(1));
    }
  }
  return directives;
}

describe('@splat-tools/hub — Analytics CSP & tracker guardrails', () => {
  it('minimally scopes CSP to Cloudflare Web Analytics and PostHog without relaxing unrelated directives', () => {
    const csp = parseCspDirectives(headersContent);

    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual([
      "'self'",
      "'wasm-unsafe-eval'",
      'https://static.cloudflareinsights.com'
    ]);
    expect(csp.get('connect-src')).toEqual([
      "'self'",
      'blob:',
      'https://cloudflareinsights.com',
      'https://us.i.posthog.com'
    ]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('worker-src')).toEqual(["'self'", 'blob:']);

    // Preserve isolation and privacy headers
    expect(headersContent).toMatch(/^\s*Cross-Origin-Opener-Policy:\s*same-origin$/m);
    expect(headersContent).toMatch(/^\s*Cross-Origin-Embedder-Policy:\s*require-corp$/m);
    expect(headersContent).toMatch(/^\s*Referrer-Policy:\s*no-referrer$/m);
  });

  it('does not embed duplicate client-side analytics scripts in index.html', () => {
    expect(indexHtml).not.toMatch(/cloudflareinsights|beacon\.min\.js|googletagmanager|gtag|firebase-analytics|plausible/i);
  });

  it('does not advertise a false zero-analytics claim in the hub shell', () => {
    expect(mainSource).not.toMatch(/zero analytics|no analytics/i);
    expect(mainSource).toContain('Files stay in this browser.');
  });
});

describe('counting opened tools', () => {
  afterEach(() => vi.unstubAllGlobals());

  function open(hostname: string, webdriver = false) {
    const fetch = vi.fn((_url: string, _init: RequestInit) => Promise.resolve());
    vi.stubGlobal('window', { location: { hostname } });
    vi.stubGlobal('navigator', { webdriver });
    vi.stubGlobal('fetch', fetch);
    countToolOpened('water');
    countToolOpened('merge');
    return fetch.mock.calls.map(([url, init]) => ({ url, init, body: JSON.parse(init.body as string) }));
  }

  it('sends the tool and nothing about the visitor', () => {
    const [water, merge] = open('tools.monroes.space');
    expect(water.url).toBe('https://us.i.posthog.com/i/v0/e/');
    expect(water.init.credentials).toBe('omit');
    expect(Object.keys(water.body).sort()).toEqual(['api_key', 'distinct_id', 'event', 'properties']);
    expect(water.body.event).toBe('tool_opened');
    expect(water.body.properties).toEqual({
      app: 'splat-tools',
      env: 'prod',
      tool: 'water',
      $ip: '0.0.0.0',
      $geoip_disable: true,
      $process_person_profile: false
    });
    expect(merge.body.properties.tool).toBe('merge');
    expect(merge.body.distinct_id).toBe(water.body.distinct_id);
  });

  it.each(['localhost', '127.0.0.1', 'splat-tools.example.workers.dev', ''])('counts nothing on "%s"', (hostname) => {
    expect(open(hostname)).toEqual([]);
  });

  it('counts nothing in an automated browser', () => {
    expect(open('tools.monroes.space', true)).toEqual([]);
  });
});
