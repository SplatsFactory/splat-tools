import { describe, expect, it } from 'vitest';
import headers from '../../public/_headers?raw';
import { ASSETS, readAddress } from './address';

const FILES = 'splat=places/a-pond/2026-12-27/a-pond.ply&water=places/a-pond/2026-12-27/a-pond.water.json';

describe('address of the view for the gallery', () => {
  it('opens an example with water of its own', () => {
    expect(readAddress('?splat=dam')).toEqual({ example: 'dam', look: null });
    expect(readAddress('?splat=spring&eye=1,2,3&target=0,-1.5,2e0').look).toEqual({ eye: [1, 2, 3], target: [0, -1.5, 2] });
  });

  it('opens a splat and its water by their paths', () => {
    expect(readAddress(`?${FILES}`).files).toEqual({ splat: 'places/a-pond/2026-12-27/a-pond.ply', water: 'places/a-pond/2026-12-27/a-pond.water.json' });
  });

  it.each([
    '',
    '?splat=',
    '?splat=bear',
    '?splat=places/a-pond.ply',
    '?splat=places/a-pond.ply&water=https://example.com/a.water.json',
    ...[
      'https://example.com/a/b.ply',
      '//example.com/a.ply',
      '/places/a.ply',
      '../a/b.ply',
      'places/../b.ply',
      'places/%2e%2e/b.ply',
      'places/%252e%252e/b.ply',
      'places\\b/c.ply',
      'places/a.ply?x=1/b.ply',
      'places/a.ply%23',
      'places/a.ply%0a',
      'places/a@example.com/b.ply',
      'Places/a.ply',
      'places//a.ply',
      'a.ply',
      'places/a.html'
    ].map((splat) => `?splat=${splat}&water=places/a.water.json`)
  ])('refuses %s', (search) => {
    expect(() => readAddress(search)).toThrow('There is no such splat.');
  });

  it.each(['1,2', '1,2,3,4', '1,2,x', '1,,3', '1,2,1e9', 'Infinity,0,0'])('leaves out a look from %s', (eye) => {
    expect(readAddress(`?splat=dam&eye=${eye}&target=0,0,0`).look).toBeNull();
  });

  it('is the only page that can be framed or reads from the gallery', () => {
    const [all, view] = headers.split('\n/view\n');
    expect(all).toContain("frame-ancestors 'none'");
    expect(all).not.toContain('monroes.space');
    expect(view).toContain('! Content-Security-Policy\n');
    expect(view).toMatch(/frame-ancestors https:\/\/monroes\.space https:\/\/www\.monroes\.space\n/);
    expect(view).toContain(`connect-src 'self' blob: ${ASSETS};`);
    expect(view).toContain('no-transform');
  });
});
