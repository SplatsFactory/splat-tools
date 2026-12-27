import type { Node } from 'three/webgpu';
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
  /** Per pixel: the color of the splats it added. Others keep theirs. */
  paint?(world: Node<'vec3'>, color: Node<'vec3'>): Node<'vec3'>;
  /** Per pixel, after `paint`: how much a splat covers, given what a plain one would. */
  cover?(plain: Node<'float'>): Node<'float'>;
  dispose(): void;
}

export interface AddedSplat {
  readonly position: ArrayLike<number>;
  readonly scale: ArrayLike<number>;
  readonly rotation: ArrayLike<number>;
  readonly color: ArrayLike<number>;
  readonly opacity: number;
}

/** The splats of a scan that reach into a box open at the bottom: smallest x and z, largest x and z, and its top. */
export function splatsNear(scan: GaussianSplatScene, [x0, z0, x1, z1]: readonly [number, number, number, number], top: number): GaussianSplatScene {
  const { positions: p, scales: s } = scan;
  const kept: number[] = [];
  for (let i = 0; i < scan.count; i++) {
    const reach = 2.8 * Math.hypot(s[i * 3], s[i * 3 + 1], s[i * 3 + 2]);
    const [x, y, z] = [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
    if (y - reach < top && x + reach > x0 && x - reach < x1 && z + reach > z0 && z - reach < z1) kept.push(i);
  }
  const pick = (from: Float32Array, size: number) => {
    const to = new Float32Array(kept.length * size);
    kept.forEach((i, n) => to.set(from.subarray(i * size, (i + 1) * size), n * size));
    return to;
  };
  return { ...scan, count: kept.length, positions: pick(p, 3), scales: pick(s, 3), rotations: pick(scan.rotations, 4), colors: pick(scan.colors, 3), opacities: pick(scan.opacities, 1) };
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
