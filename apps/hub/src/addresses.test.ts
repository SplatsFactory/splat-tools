import { describe, expect, it } from 'vitest';
import redirects from '../public/_redirects?raw';
import { OLD_NAMES, PAGE_IDS, pageAt } from './addresses';

const names = [...PAGE_IDS, ...Object.keys(OLD_NAMES)];
const rules = redirects.split('\n').filter((line) => line && !line.startsWith('#'));

describe('addresses', () => {
  it.each(names)('the host knows /%s', (name) => {
    expect(rules).toContain(`/${name} / 200`);
    expect(rules).toContain(`/${name}/* / 200`);
  });

  it('the host knows no others, so a missing script is a 404', () => {
    expect(rules).toHaveLength(names.length * 2);
  });

  it('lead to their pages, old ones too', () => {
    for (const id of PAGE_IDS) expect(pageAt(id, null)).toBe(id);
    expect(pageAt('physics', null)).toBe('collision');
    expect(pageAt('colliders', null)).toBe('collision');
    expect(pageAt('flight', null)).toBe('camera');
    expect(pageAt('play', null)).toBe('cloth');
    expect(pageAt('play', 'water')).toBe('water');
    expect(pageAt('play', 'tet')).toBe('squish');
    expect(pageAt('play', 'squish')).toBe('squish');
    for (const name of ['', 'inspect', 'nope', 'toString']) expect(pageAt(name, null)).toBe('home');
  });
});
