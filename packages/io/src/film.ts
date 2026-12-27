import type { SplatCloudForCollision } from './collisionHull';
import type { ScanExtent } from './shore';

/** Height of one step of the search, as a share of the scan. */
export const STEP = 0.002;
/** Share of the splats around a height that must lie at it. Water has 0.78 and up; trees, falls and rocks 0.7 at most. */
const FLAT = 0.75;
const ENOUGH = 12;
/** Side of a patch, as a share of the scan. */
const PATCH = 0.025;
/** Bigger splats than this share of the scan are haze. */
const HAZE = 0.03;
const MIN_OPACITY = 0.1;

/** A spot of a scan where the splats lie flat, as on still water, a floor or a deck. */
export interface FlatPatch {
  readonly x: number;
  readonly z: number;
  /** Height in steps of `STEP`. */
  readonly bin: number;
}

/** Whether a splat can be part of a flat surface. */
export function isFilm({ scales, opacities }: SplatCloudForCollision, i: number, long: number): boolean {
  return opacities[i] >= MIN_OPACITY && Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]) <= long * HAZE;
}

/** The height that most splats lie flat at, going by how many there are per step of height. */
export function flattest(heights: ReadonlyMap<number, number>, allowed: (bin: number) => boolean = () => true): number | null {
  let [at, score]: [number | null, number] = [null, 0];
  for (const bin of heights.keys()) {
    const flat = around(heights, bin, 1);
    const part = flat / around(heights, bin, 7);
    if (flat >= ENOUGH && part >= FLAT && flat * part > score && allowed(bin)) [at, score] = [bin, flat * part];
  }
  return at;
}

/** How many there are within `by` steps of a height. */
export function around(heights: ReadonlyMap<number, number>, bin: number, by: number): number {
  let sum = 0;
  for (let k = bin - by; k <= bin + by; k++) sum += heights.get(k) ?? 0;
  return sum;
}

const known = new WeakMap<SplatCloudForCollision, { readonly long: number; readonly patches: readonly FlatPatch[] }>();

/** Every flat patch of a scan. Kept, because one click asks for them twice. */
export function flatPatches(cloud: SplatCloudForCollision, extent: ScanExtent): readonly FlatPatch[] {
  let it = known.get(cloud);
  if (it?.long !== extent.long) known.set(cloud, (it = { long: extent.long, patches: findPatches(cloud, extent) }));
  return it.patches;
}

function findPatches(cloud: SplatCloudForCollision, { min, max, long }: ScanExtent): FlatPatch[] {
  const { count, positions } = cloud;
  const side = long * PATCH;
  const nx = Math.ceil((max[0] - min[0]) / side) + 1;
  const nz = Math.ceil((max[2] - min[2]) / side) + 1;
  const cells = new Array<Map<number, number> | undefined>(nx * nz);
  for (let i = 0; i < count; i++) {
    const u = Math.floor((positions[i * 3] - min[0]) / side);
    const v = Math.floor((positions[i * 3 + 2] - min[2]) / side);
    if (!(u >= 0 && v >= 0 && u < nx && v < nz) || !isFilm(cloud, i, long)) continue;
    const bin = Math.round(positions[i * 3 + 1] / (long * STEP));
    const heights = (cells[v * nx + u] ??= new Map<number, number>());
    heights.set(bin, (heights.get(bin) ?? 0) + 1);
  }
  const found: FlatPatch[] = [];
  cells.forEach((heights, c) => {
    const bin = heights && flattest(heights);
    if (typeof bin === 'number') found.push({ x: min[0] + ((c % nx) + 0.5) * side, z: min[2] + (Math.floor(c / nx) + 0.5) * side, bin });
  });
  return found;
}

/** Heights that patches lie at, the commonest first. Patches within two steps of a height count for it. */
export function commonHeights(patches: readonly FlatPatch[]): { bin: number; count: number }[] {
  const heights = new Map<number, number>();
  for (const { bin } of patches) heights.set(bin, (heights.get(bin) ?? 0) + 1);
  const found: { bin: number; count: number }[] = [];
  while (heights.size > 0) {
    let best = { bin: 0, count: 0 };
    for (const bin of heights.keys()) {
      const count = around(heights, bin, 2);
      if (count > best.count) best = { bin, count };
    }
    found.push(best);
    for (let k = best.bin - 2; k <= best.bin + 2; k++) heights.delete(k);
  }
  return found;
}
