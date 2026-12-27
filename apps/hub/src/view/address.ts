import type { ExampleId, Look } from '@splat-tools/ui';

/** The only other place the view reads files from. Its rules in `public/_headers` say the same. */
export const ASSETS = 'https://assets.monroes.space/splat-assets/';

/** What an address asks for: an example, or a splat and its water by their paths under `ASSETS`. */
export interface Asked {
  readonly example?: ExampleId;
  readonly files?: { readonly splat: string; readonly water: string };
  /** Where to look from, in the splat as Splat Tools shows it. */
  readonly look: Look | null;
}

/** Examples with water of their own. */
const EXAMPLES: readonly string[] = ['dam', 'spring', 'sr22', 'atelier'] satisfies ExampleId[];

/** Lowercase letters, digits and hyphens, in at least one folder. Nothing in it can lead anywhere else. */
const NAME = '(?:[a-z0-9-]+/)+[a-z0-9-]+';
const SPLAT = new RegExp(`^${NAME}\\.(?:ply|splat)$`);
const WATER = new RegExp(`^${NAME}\\.water\\.json$`);

function point(text: string | null): [number, number, number] | null {
  const numbers = (text ?? '').split(',').map((part) => (part.trim() ? Number(part) : NaN));
  return numbers.length === 3 && numbers.every((n) => Math.abs(n) < 1e4) ? [numbers[0], numbers[1], numbers[2]] : null;
}

/** Reads the part of the address after the question mark, or says what is wrong with it. */
export function readAddress(search: string): Asked {
  const query = new URLSearchParams(search);
  const [eye, target] = [point(query.get('eye')), point(query.get('target'))];
  const look = eye && target ? { eye, target } : null;
  const splat = query.get('splat') ?? '';
  if (EXAMPLES.includes(splat)) return { example: splat as ExampleId, look };
  const water = query.get('water') ?? '';
  if (!SPLAT.test(splat) || !WATER.test(water)) throw new Error('There is no such splat.');
  return { files: { splat, water }, look };
}
