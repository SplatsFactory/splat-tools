/** The pages, by the names in their addresses. Each name needs its lines in `public/_redirects`; a test checks that. */
export const PAGE_IDS = ['merge', 'sky', 'collision', 'water', 'cloth', 'squish', 'camera'] as const;
export type PageId = (typeof PAGE_IDS)[number];
export type RouteId = 'home' | PageId;

/** Old names that still work, and where they lead. */
export const OLD_NAMES: Readonly<Record<string, RouteId>> = { inspect: 'home', physics: 'collision', colliders: 'collision', flight: 'camera', play: 'cloth' };

/** The page behind a name. `mode` is what an old `/play` address had after the question mark. */
export function pageAt(name: string, mode: string | null): RouteId {
  if (name === 'play' && mode === 'water') return 'water';
  if (name === 'play' && (mode === 'tet' || mode === 'squish')) return 'squish';
  return PAGE_IDS.find((id) => id === name) ?? (Object.hasOwn(OLD_NAMES, name) ? OLD_NAMES[name] : 'home');
}
