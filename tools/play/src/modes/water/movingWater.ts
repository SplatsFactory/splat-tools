import type { PlacedSplat } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';

/** Running water made of splats that sit at the end of a scan's own. */
export interface MovingWater {
  /** The scan with the moving splats added at the end. */
  readonly scene: GaussianSplatScene;
  /** Moves the clock on. Called once per frame, after the simulation. */
  encode(encoder: GPUCommandEncoder, seconds: number): void;
  /** Moves the splats it added and leaves the others where they are. */
  place(splat: PlacedSplat): PlacedSplat;
  dispose(): void;
}

export interface AddedSplat {
  readonly position: ArrayLike<number>;
  readonly scale: ArrayLike<number>;
  readonly rotation: ArrayLike<number>;
  readonly color: ArrayLike<number>;
  readonly opacity: number;
}

/** A copy of a scan with `extra` more splats after its own. */
export function appendSplats(scan: GaussianSplatScene, extra: number, make: (n: number) => AddedSplat): GaussianSplatScene {
  const count = scan.count + extra;
  const grow = (from: Float32Array, size: number) => {
    const to = new Float32Array(count * size);
    to.set(from.subarray(0, scan.count * size));
    return to;
  };
  const positions = grow(scan.positions, 3);
  const scales = grow(scan.scales, 3);
  const rotations = grow(scan.rotations, 4);
  const colors = grow(scan.colors, 3);
  const opacities = grow(scan.opacities, 1);
  for (let n = 0; n < extra; n++) {
    const at = scan.count + n;
    const splat = make(n);
    positions.set(splat.position, at * 3);
    scales.set(splat.scale, at * 3);
    rotations.set(splat.rotation, at * 4);
    colors.set(splat.color, at * 3);
    opacities[at] = splat.opacity;
  }
  return { ...scan, count, positions, scales, rotations, colors, opacities };
}
