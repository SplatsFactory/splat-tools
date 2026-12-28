import { describe, expect, it } from 'vitest';
import type { ExampleId, OpenSplat } from '@splat-tools/ui';
import { CLOTH_SCENE_PRESETS } from '../modes/cloth/presets';
import { CLOTH_PLACES, placeOf } from './clothPlaces';
import { EXAMPLES } from './openSplat';

const onSite = Object.keys(import.meta.glob('../../../../apps/hub/public/demos/*'));

const places = Object.entries(CLOTH_PLACES);
const still = [0, 0, 0, 1] as const;

describe('the places the cloths hang in', () => {
  it.each(places)('%s is an example with a file on the site', (id) => {
    const file = EXAMPLES[id as ExampleId].packed!;
    expect(onSite.some((path) => path.endsWith(file))).toBe(true);
  });

  it.each(places)('%s starts with its cloth clear of everything solid', (_, { cloth, solid }) => {
    const { positions, vertexCount, pinnedVertices } = CLOTH_SCENE_PRESETS[cloth].buildMesh();
    const held = new Set(pinnedVertices);
    for (const [at, half, shape] of solid) {
      for (let v = 0; v < vertexCount; v++) {
        if (held.has(v)) continue;
        const [x, y, z] = [0, 1, 2].map((k) => (positions[v * 3 + k] - at[k]) / half[k]);
        expect(shape === 'ball' ? x * x + y * y + z * z < 1 : x * x + z * z < 1 && Math.abs(y) < 1).toBe(false);
      }
    }
  });

  it('is only there while the example lies as it was made', () => {
    const hill: OpenSplat = { id: 'hill', name: 'Flag Hill', usual: [...still], turn: [...still], work: {} };
    expect(placeOf(hill)?.cloth).toBe('flag');
    expect(placeOf({ ...hill, turn: [1, 0, 0, 0] })).toBeUndefined();
    expect(placeOf({ ...hill, file: new File([], 'merged.ply') })).toBeUndefined();
    expect(placeOf({ ...hill, id: 'bear' })).toBeUndefined();
  });
});
