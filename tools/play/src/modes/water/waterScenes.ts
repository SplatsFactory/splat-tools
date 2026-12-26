import { getAtelierScene, getDemoFile, getDemoScan, getSr22Scene } from '../../splat/demoScenes';
import type { GaussianSplatScene } from '../../splat/types';
import { DAM_CREST, DAM_LAKE, DAM_METERS_PER_UNIT } from './damScene';
import type { LakeShape } from './shoreBed';
import { parseSpringBeds, type SpringBeds, type SpringShape } from './springRun';
import { CEDAR_SPRING } from './springScene';
import { GRAVITY } from './WaterSim';
import type { WaterLook } from './WaterView';

export type WaterSceneKey = 'sr22' | 'atelier' | 'dam' | 'spring';

type Triple = readonly [number, number, number];

/** What a scene says about its water. Everything has a default that suits a flooded room. */
export interface WaterSetup {
  readonly key: WaterSceneKey | 'custom';
  readonly name: string;
  readonly scene: GaussianSplatScene;
  /** Water over the floor to begin with. At a spring, how far the tap is open. */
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
  /** Height of the edge a lake runs over. */
  readonly lipY?: number;
  /** A spring that runs over the scan's own stones. */
  readonly spring?: { readonly shape: SpringShape; readonly beds: SpringBeds };
  /** Where more water pours into a lake from above. */
  readonly source?: Triple;
  /** How heavily a lake runs over its edge. 1 is usual. */
  readonly heavy?: number;
  /** Changes to how water in such a place usually looks. */
  readonly look?: Partial<WaterLook>;
  /** Width of the border where waves run out, for a lake wider than what is simulated. */
  readonly openBorder?: number;
  /** Size of the balls relative to life. */
  readonly ballScale?: number;
  /** Where balls drop on a lake or at a spring. */
  readonly dropAt?: readonly [number, number];
}

export const WATER_SCENES: readonly { readonly key: WaterSceneKey; readonly label: string }[] = [
  { key: 'sr22', label: 'SR-22' },
  { key: 'dam', label: 'Lake Dam' },
  // Still being worked on, and its files are not hosted: local builds only.
  ...(import.meta.env.DEV ? [{ key: 'spring', label: 'Spring' } as const] : []),
  { key: 'atelier', label: 'Atelier' }
];

export function isWaterSceneKey(value: unknown): value is WaterSceneKey {
  return WATER_SCENES.some((s) => s.key === value);
}

const DAYLIGHT: Triple = [0.6, 0.76, 0.98];

/** Too big for this repo. That host lets this site and localhost:8080 read it, not other ports. */
const DAM_SCAN = 'https://assets.monroes.space/splat-assets/places/lake-summit-dam/water-v1.splat';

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
    const scene = await getDemoScan(DAM_SCAN, 'Lake Summit Dam');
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
        lipY: DAM_CREST.y,
        dropAt: [-0.3, -3.4]
      }
    );
  }
  if (key === 'spring') {
    const [scene, heights] = await Promise.all([
      getDemoScan('cedar-spring.splat', 'Cedar Mountain Spring'),
      getDemoFile('cedar-spring.beds')
    ]);
    if (!scene || !heights) return null;
    return {
      key,
      name: 'Cedar Mountain Spring',
      scene,
      depth: 0.3,
      depths: [0, 1],
      eye: [0.45, -1.2, 5.9],
      target: [0.02, -1.72, 0.7],
      far: 40,
      maxDistance: 7,
      sky: [0.34, 0.42, 0.34],
      sunAzimuthDeg: 75,
      metersPerUnit: 1,
      spring: { shape: CEDAR_SPRING, beds: parseSpringBeds(heights, CEDAR_SPRING.grid) },
      dropAt: [0.05, 1.75]
    };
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
