import type { OpenSplat } from '@splat-tools/ui';
import { getDemoFile, getPackedSplat } from '../../splat/demoScenes';
import { DAM, SPRING, loadFlat } from '../../splat/openSplat';
import type { PackedSplatCap } from '../../splat/packed';
import type { GaussianSplatScene } from '../../splat/types';
import { DAM_CREST, DAM_LAKE, DAM_METERS_PER_UNIT } from './damScene';
import type { LakeShape } from './shoreBed';
import { parseSpringBeds, type SpringBeds, type SpringShape } from './springRun';
import { CEDAR_SPRING } from './springScene';
import { GRAVITY } from './WaterSim';
import type { WaterLook } from './WaterView';

type Triple = readonly [number, number, number];

/** What a scene says about its water. Everything has a default that suits a flooded room. */
export interface WaterSetup {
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
  /** Draw a sky behind the splat. */
  readonly outdoors?: boolean;
  /** Brightness relative to the other scenes. */
  readonly exposure?: number;
  readonly sunAzimuthDeg: number;
  readonly metersPerUnit: number;
  /** A lake with a known outline. Without one the water floods whatever floor the splat has. */
  readonly lake?: LakeShape;
  /** Height of the edge a lake runs over. */
  readonly lipY?: number;
  /** A spring that runs over the splat's own stones. */
  readonly spring?: { readonly shape: SpringShape; readonly beds: SpringBeds };
  /** Where more water pours into a lake from above. */
  readonly source?: Triple;
  /** How heavily a lake runs over its edge. 1 is usual. */
  readonly heavy?: number;
  /** Changes to how water in such a place usually looks. */
  readonly look?: Partial<WaterLook>;
  /** Width of the border where waves run out, for a lake wider than what is simulated. */
  readonly openBorder?: number;
  /** Strength of the breeze on a lake. Without one its waves are only drawn, and bend no light. */
  readonly breeze?: number;
  /** Size of the balls relative to life. */
  readonly ballScale?: number;
  /** Where balls drop on a lake or at a spring. */
  readonly dropAt?: readonly [number, number];
}

const DAYLIGHT: Triple = [0.6, 0.76, 0.98];

/** The water each example is known for, or null for a splat that has none of its own. `onPart` gets it with what there is of the splat so far. */
export async function exampleWater(
  splat: OpenSplat,
  onPart?: (setup: WaterSetup) => void,
  maxSplats: PackedSplatCap = Infinity
): Promise<WaterSetup | null> {
  const { id, name } = splat;
  if (id === 'atelier') {
    return {
      name,
      scene: await loadFlat(splat),
      depth: 0.34,
      depths: [0.02, 0.9],
      eye: [-0.5, 1.95, 3.6],
      target: [0.1, 0.35, -0.2],
      sky: [0.5, 0.47, 0.42],
      sunAzimuthDeg: 48,
      metersPerUnit: 1
    };
  }
  if (id === 'dam') {
    const setup = (scene: GaussianSplatScene): WaterSetup => ({
      name,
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
    });
    return setup(await getPackedSplat(DAM, name, 'dry', onPart && ((part) => onPart(setup(part))), maxSplats));
  }
  if (id === 'spring') {
    const loadScene = splat.file ? loadFlat(splat) : getPackedSplat(SPRING, name, 'wet', undefined, maxSplats);
    const [scene, heights] = await Promise.all([loadScene, getDemoFile('cedar-spring.beds')]);
    if (!heights) throw new Error(`${name} could not be loaded. Check the connection.`);
    return {
      name,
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
  if (id !== 'sr22') return null;
  return {
    name,
    scene: await loadFlat(splat),
    depth: 0.24,
    depths: [0.02, 0.9],
    eye: [3.3, 1.75, 2.9],
    target: [-0.1, 0.2, 0.2],
    sky: DAYLIGHT,
    sunAzimuthDeg: 40,
    metersPerUnit: 1
  };
}

/** Water over the floor of any splat. */
export function customWaterSetup(name: string, scene: GaussianSplatScene): WaterSetup {
  return { name, scene, depth: 0.25, depths: [0.02, 0.9], sky: DAYLIGHT, sunAzimuthDeg: 40, metersPerUnit: 1 };
}

export const gravityFor = (setup: WaterSetup): number => GRAVITY / setup.metersPerUnit;
