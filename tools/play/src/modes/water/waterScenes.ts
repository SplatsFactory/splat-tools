import { getAtelierScene, getLakeSummitDamScene, getSr22Scene } from '../../splat/demoScenes';
import type { GaussianSplatScene } from '../../splat/types';
import { DAM_LAKE, DAM_METERS_PER_UNIT } from './damScene';
import type { LakeShape } from './shoreBed';
import { GRAVITY } from './WaterSim';

export type WaterSceneKey = 'sr22' | 'atelier' | 'dam';

type Triple = readonly [number, number, number];

/** What a scene says about its water. Everything has a default that suits a flooded room. */
export interface WaterSetup {
  readonly key: WaterSceneKey | 'custom';
  readonly name: string;
  readonly scene: GaussianSplatScene;
  /** Water over the floor to begin with. */
  readonly depth: number;
  /** Ends of the depth slider. */
  readonly depths: readonly [number, number];
  /** Where the camera starts. Without one it frames the water. */
  readonly eye?: Triple;
  readonly target?: Triple;
  readonly far?: number;
  readonly maxDistance?: number;
  readonly sky: Triple;
  /** Draw a sky behind the scan. */
  readonly outdoors?: boolean;
  /** Brightness relative to the other scenes. */
  readonly exposure?: number;
  readonly sunAzimuthDeg: number;
  readonly metersPerUnit: number;
  /** A lake with a known outline. Without one the water floods whatever floor the scan has. */
  readonly lake?: LakeShape;
  /** Where balls drop on a lake. */
  readonly dropAt?: readonly [number, number];
}

export const WATER_SCENES: readonly { readonly key: WaterSceneKey; readonly label: string }[] = [
  { key: 'sr22', label: 'SR-22' },
  { key: 'dam', label: 'Lake Dam' },
  { key: 'atelier', label: 'Atelier' }
];

export function isWaterSceneKey(value: unknown): value is WaterSceneKey {
  return WATER_SCENES.some((s) => s.key === value);
}

const DAYLIGHT: Triple = [0.6, 0.76, 0.98];

/** Loads a built-in scene, or returns null when its file is not served. */
export async function loadWaterSetup(key: WaterSceneKey): Promise<WaterSetup | null> {
  if (key === 'atelier') {
    return {
      key,
      name: 'Atelier Room',
      scene: getAtelierScene(),
      depth: 0.34,
      depths: [0.02, 0.9],
      eye: [-0.5, 1.95, 3.6],
      target: [0.1, 0.35, -0.2],
      sky: [0.5, 0.47, 0.42],
      sunAzimuthDeg: 48,
      metersPerUnit: 1
    };
  }
  if (key === 'dam') {
    const scene = await getLakeSummitDamScene();
    return (
      scene && {
        key,
        name: 'Lake Summit Dam',
        scene,
        depth: 0.6,
        depths: [0.5, 0.66],
        eye: [0.6, 1.5, 4.6],
        target: [0.35, -0.55, -2.6],
        far: 90,
        maxDistance: 16,
        sky: [0.62, 0.74, 0.86],
        outdoors: true,
        exposure: 0.72,
        sunAzimuthDeg: 60,
        metersPerUnit: DAM_METERS_PER_UNIT,
        lake: DAM_LAKE,
        dropAt: [-0.3, -3.4]
      }
    );
  }
  const scene = await getSr22Scene();
  return (
    scene && {
      key,
      name: 'Cirrus SR-22',
      scene,
      depth: 0.24,
      depths: [0.02, 0.9],
      eye: [3.3, 1.75, 2.9],
      target: [-0.1, 0.2, 0.2],
      sky: DAYLIGHT,
      sunAzimuthDeg: 40,
      metersPerUnit: 1
    }
  );
}

/** Water for a scan the user opened. */
export function customWaterSetup(name: string, scene: GaussianSplatScene): WaterSetup {
  return { key: 'custom', name, scene, depth: 0.25, depths: [0.02, 0.9], sky: DAYLIGHT, sunAzimuthDeg: 40, metersPerUnit: 1 };
}

export const gravityFor = (setup: WaterSetup): number => GRAVITY / setup.metersPerUnit;
