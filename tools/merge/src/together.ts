import type { Quat4, Sim3Transform, Vec3 } from '@splat-tools/contracts';
import { applySim3, composeSim3, invertSim3, mat3ToQuaternion, quaternionToMat3, turnBoth } from '@splat-tools/io';
import { dot, float, mix, select, uniform, vec3 } from 'three/tsl';
import { computeSplatBounds } from '../../play/src/splat/loaders';
import type { GaussianSplatScene } from '../../play/src/splat/types';
import type { SplatShading } from '../../play/src/splat/WebGPUSplatMesh';

const turned = ([x, y, z, w]: Quat4): Sim3Transform => ({ scale: 1, rotation: quaternionToMat3([w, x, y, z]), translation: [0, 0, 0] });

/** From how one splat is shown to how another is, when `transform` leads from file to file. */
export const between = (from: Quat4, transform: Sim3Transform, to: Quat4): Sim3Transform => composeSim3(turned(to), composeSim3(transform, invertSim3(turned(from))));

/** Both splats in one scene, so they are put in order together. The second goes last. */
export function joinScenes(first: GaussianSplatScene, second: GaussianSplatScene, move: Sim3Transform): GaussianSplatScene {
  const count = first.count + second.count;
  const join = (key: 'positions' | 'scales' | 'rotations' | 'colors' | 'opacities', size: number) => {
    const values = new Float32Array(count * size);
    values.set(first[key]);
    values.set(second[key], first.count * size);
    return values;
  };
  const positions = join('positions', 3);
  const scales = join('scales', 3);
  const rotations = join('rotations', 4);
  const [w, x, y, z] = mat3ToQuaternion(move.rotation);
  for (let i = first.count; i < count; i++) {
    const [p, r] = [i * 3, i * 4];
    positions.set(applySim3(move, [positions[p], positions[p + 1], positions[p + 2]]), p);
    rotations.set(turnBoth([x, y, z, w], [rotations[r], rotations[r + 1], rotations[r + 2], rotations[r + 3]]), r);
    for (let k = 0; k < 3; k++) scales[p + k] *= move.scale;
  }
  return { ...first, name: 'both', count, positions, scales, rotations, colors: join('colors', 3), opacities: join('opacities', 1), bounds: computeSplatBounds(positions) };
}

const TINT: Vec3 = [1, 0.08, 0.8];
const NONE = 1e9;

/** How the second splat shows among the first: how strongly, and in which color. */
export class SecondLook {
  private readonly from = uniform(NONE);
  private readonly strong = uniform(1);
  private readonly tinted = uniform(1);

  readonly shading: SplatShading = {
    place: ({ index, center, opacity, color }) => {
      const second = float(index).greaterThanEqual(this.from);
      const light = dot(color!, vec3(0.35, 0.5, 0.15));
      return {
        index,
        center,
        opacity: select(second, opacity.mul(this.strong), opacity),
        color: select(second, mix(color!, vec3(...TINT).mul(light), this.tinted.mul(0.72)), color!)
      };
    }
  };

  /** `from` is the first splat of the second one. */
  set({ from, strength, tint }: { from: number | null; strength: number; tint: boolean }): void {
    this.from.value = from ?? NONE;
    this.strong.value = strength;
    this.tinted.value = tint ? 1 : 0;
  }
}
