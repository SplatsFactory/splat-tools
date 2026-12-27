import { afterEach, describe, expect, it, vi } from 'vitest';
import { load } from './again';

type Kind = 'script' | 'style' | 'home' | 'missing';
const TYPE: Record<Kind, string> = { script: 'text/javascript', style: 'text/css', home: 'text/html; charset=utf-8', missing: 'text/plain' };

/** A browser that kept `kept`, and a site that has `site`. */
function browser(kept: Record<string, Kind>, site: Record<string, Kind>) {
  const replaced: string[] = [];
  const reloaded: string[] = [];
  const link = (href: string) => ({
    href,
    rel: href.endsWith('.css') ? 'stylesheet' : 'modulepreload',
    onload: () => {},
    onerror: () => {},
    cloneNode: () => link(href),
    after(next: { onload(): void; onerror(e: Error): void }) {
      if (kept[href] === 'style') next.onload();
      else next.onerror(new Error('No stylesheet'));
    },
    remove: () => replaced.push(href)
  });
  vi.stubGlobal('document', { querySelectorAll: () => Object.keys(kept).map(link) });
  vi.stubGlobal('fetch', async (href: string, init?: RequestInit) => {
    if (init?.cache === 'reload') {
      reloaded.push(href);
      kept[href] = site[href];
    }
    return new Response('', { status: kept[href] === 'missing' ? 404 : 200, headers: { 'Content-Type': TYPE[kept[href]] } });
  });
  return { kept, replaced, reloaded };
}

/** Works once every file is what it should be, like an import. */
const part = (kept: Record<string, Kind>) =>
  vi.fn(async () => {
    if (Object.entries(kept).some(([href, kind]) => href.endsWith('.js') && kind !== 'script')) throw new Error('Failed to fetch');
    return 'page';
  });

afterEach(() => vi.unstubAllGlobals());

describe('loading a part of the site', () => {
  it('fetches only the broken files again, also one that another script imports', async () => {
    const { kept, reloaded, replaced } = browser({ 'page.js': 'script', 'shared.js': 'home' }, { 'page.js': 'script', 'shared.js': 'script' });
    const start = part(kept);
    expect(await load(start)).toBe('page');
    expect(start).toHaveBeenCalledTimes(2);
    expect(reloaded).toEqual(['shared.js']);
    expect(replaced).toEqual([]);
  });

  it('puts a broken stylesheet back on the page', async () => {
    const { reloaded, replaced } = browser({ 'page.js': 'script', 'page.css': 'home' }, { 'page.js': 'script', 'page.css': 'style' });
    const start = vi.fn().mockRejectedValueOnce(new Error('Unable to preload CSS')).mockResolvedValue('page');
    expect(await load(start)).toBe('page');
    expect(reloaded).toEqual(['page.css']);
    expect(replaced).toEqual(['page.css']);
  });

  it('does not open a page without its stylesheet', async () => {
    const { replaced } = browser({ 'page.css': 'missing' }, { 'page.css': 'missing' });
    const start = vi.fn().mockRejectedValueOnce(new Error('Unable to preload CSS')).mockResolvedValue('page');
    await expect(load(start)).rejects.toThrow('No stylesheet');
    expect(start).toHaveBeenCalledTimes(1);
    expect(replaced).toEqual([]);
  });

  it('gives up after one more try', async () => {
    const { kept } = browser({ 'page.js': 'home' }, { 'page.js': 'missing' });
    const start = part(kept);
    await expect(load(start)).rejects.toThrow('Failed to fetch');
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('touches nothing when all is well', async () => {
    const { kept, reloaded } = browser({ 'page.js': 'script' }, {});
    const start = part(kept);
    await load(start);
    expect(start).toHaveBeenCalledTimes(1);
    expect(reloaded).toEqual([]);
  });
});
