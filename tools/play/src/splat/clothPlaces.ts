import type { OpenSplat } from '@splat-tools/ui';
import type { ClothScenePresetId, ClothVec3 } from '../modes/cloth/types';
import { isItself } from './work';

/**
 * The examples that a cloth hangs in. Each was made for it in Blender and trained like a splat of a real place,
 * in meters, with the cloth over the middle.
 */
export interface ClothPlace {
  readonly cloth: ClothScenePresetId;
  /** How far around the camera may go, in radians to each side. A room has no back. */
  readonly around?: number;
  /** What the cloth can go behind: [middle, size of half of it, whether it is round like a ball or a post]. */
  readonly solid: readonly (readonly [at: ClothVec3, half: ClothVec3, shape: 'ball' | 'post'])[];
}

export const CLOTH_PLACES: Readonly<Partial<Record<OpenSplat['id'], ClothPlace>>> = {
  hill: { cloth: 'flag', solid: [[[-0.785, 1, 0], [0.018, 1, 0.018], 'post']] },
  window: {
    cloth: 'curtain',
    around: 0.96,
    solid: [
      [[1.02, 0.22, 0.62], [0.15, 0.22, 0.15], 'post'],
      [[1.0, 0.5, 0.62], [0.085, 0.09, 0.065], 'post']
    ]
  },
  pumpkin: {
    cloth: 'drape',
    solid: [
      [[0, 0.682, 0], [0.225, 0.215, 0.225], 'ball'],
      [[0, 0.235, 0], [0.178, 0.235, 0.178], 'post'],
      [[-0.62, 0.09, 0.42], [0.135, 0.09, 0.135], 'ball'],
      [[0.7, 0.05, 0.5], [0.1, 0.06, 0.1], 'ball'],
      [[0.98, 0.07, 0.18], [0.145, 0.115, 0.145], 'ball']
    ]
  }
};

/** The place for a cloth in the open splat, if it has one and still lies as it was made. */
export const placeOf = (splat: OpenSplat): ClothPlace | undefined => (isItself(splat) ? CLOTH_PLACES[splat.id] : undefined);
