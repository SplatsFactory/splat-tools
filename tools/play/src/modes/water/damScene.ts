import { crestSpill, type Crest, type LakeShape } from './shoreBed';

/**
 * Lake Summit Dam, from a drone scan. The scan is leveled from its camera solve and drawn at 0.06 of
 * life size: 1 unit is 16.7 m. The middle of the arch is the origin, upstream is -z, and the lake
 * stands at 0.
 *
 * Water does not scan well, so the scene file has the lake and the falls taken out. The wall behind
 * the falls is filled in with the one stretch that was dry that day.
 */
export const DAM_METERS_PER_UNIT = 1 / 0.06;

export const DAM_CREST: Crest = {
  center: [0, 0],
  radius: 3.055,
  from: -48,
  to: 46.5,
  y: -0.045,
  // The dry stretch, and the dark seam left of it.
  raised: [
    { at: 20.6, width: 8.2, by: 0.055 },
    { at: -3.4, width: 1.6, by: 0.022 }
  ],
  foot: [
    [-49, -0.38], [-39.6, -0.52], [-32, -0.87], [-23.6, -1.18], [-17, -1.5], [-10.7, -2.18], [18, -2.2],
    [24.6, -1.99], [32, -1.99], [37, -1.57], [38.5, -1.44], [40.7, -1.31], [47.7, -1.2]
  ],
  batter: 0.225
};

/** The banks, traced through the middle of the tree line so the trees always cover the water's edge. */
const BANKS: LakeShape['shore'] = [
  [-11.2, -7], [-10, -7.4], [-9.1, -8.2], [-8.3, -10.2], [-7.9, -11.8], [-7.6, -13], [-7, -13.76], [-6, -13.5],
  [-5.2, -13.3], [-4, -13.64], [-3.2, -13.5], [-2, -12.8], [-0.6, -12.3], [0.6, -12.1], [1.7, -11.3], [2.4, -10.2],
  [3.1, -9.2], [3.7, -8.2], [4.1, -7], [4, -6], [3.8, -5.1], [4.5, -4.2], [4.8, -3.2], [4.8, -2.4],
  [4.75, -1.7], [4.35, -0.95], [3.6, -0.95], [2.9, -1.6], [2.2, -2.08], [-2.35, -2.3], [-3.3, -2.35], [-3.6, -2.3]
];

export const DAM_LAKE: LakeShape = {
  region: { minX: -4.9, maxX: 5, minZ: -9.4, maxZ: 0.5 },
  shore: BANKS,
  floorY: -0.6,
  spill: crestSpill(DAM_CREST, BANKS)
};
