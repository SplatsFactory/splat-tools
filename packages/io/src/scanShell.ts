import type { SplatCloudForCollision, SplatCollisionHullOptions } from './collisionHull';
import { scanExtent, type ScanExtent } from './shore';

export interface ScanShape extends ScanExtent {
  /** Height of the flat floor the scan stands on, or null where the ground is uneven. */
  readonly floor: number | null;
}

/** Columns of the floor test along x and z. */
const COLUMNS = 48;
/** Columns this close to the usual height, as a share of the scan, lie on the floor. */
const FLAT = 0.012;
/** Flat floors cover all of their scan. Banks and hillsides cover a quarter of theirs at most. */
const FLOOR_SHARE = 0.6;
/** Share of columns that may lie lower. A lake is flat too, but has a valley or a dam beside it. */
const LOWER_SHARE = 0.1;
const MIN_OPACITY = 0.2;

/** Measures a scan: how big it is without its stray splats, and whether it stands on a flat floor. */
export function scanShape(cloud: SplatCloudForCollision): ScanShape {
  const extent = scanExtent(cloud);
  return { ...extent, floor: flatFloor(cloud, extent) };
}

function flatFloor(cloud: SplatCloudForCollision, { min, max, long }: ScanExtent): number | null {
  const { count, positions, opacities } = cloud;
  const lowest = new Float32Array(COLUMNS * COLUMNS).fill(Infinity);
  const place = (v: number, axis: 0 | 2) => Math.floor(((v - min[axis]) / Math.max(1e-6, max[axis] - min[axis])) * COLUMNS);
  for (let i = 0; i < count; i++) {
    const y = positions[i * 3 + 1];
    if (opacities[i] < MIN_OPACITY || y < min[1] - long * FLAT) continue;
    const u = place(positions[i * 3], 0);
    const v = place(positions[i * 3 + 2], 2);
    if (u < 0 || v < 0 || u >= COLUMNS || v >= COLUMNS) continue;
    lowest[v * COLUMNS + u] = Math.min(lowest[v * COLUMNS + u], y);
  }
  const heights = lowest.filter(Number.isFinite).sort();
  if (heights.length < COLUMNS) return null;
  // The commonest height: the window that holds the most columns.
  let best = 0;
  let at = 0;
  for (let from = 0, to = 0; from < heights.length; from++) {
    while (to < heights.length && heights[to] <= heights[from] + long * FLAT * 2) to++;
    if (to - from > best) [best, at] = [to - from, from];
  }
  return best >= heights.length * FLOOR_SHARE && at <= heights.length * LOWER_SHARE ? heights[at + (best >> 1)] : null;
}

/** Where most of a scan is, and how far that reaches. The rest is what the cameras saw behind it. */
export function scanHeart({ count, positions, opacities }: SplatCloudForCollision): { middle: [number, number, number]; reach: number } {
  const step = Math.max(1, Math.floor(count / 60_000));
  const kept: number[] = [];
  for (let i = 0; i < count; i += step) if (opacities[i] >= MIN_OPACITY) kept.push(i * 3);
  const at = (values: number[], share: number) => values.sort((a, b) => a - b)[Math.floor(share * (values.length - 1))] ?? 0;
  const middle = [0, 1, 2].map((c) => at(kept.map((i) => positions[i + c]), 0.5)) as [number, number, number];
  const away = kept.map((i) => Math.hypot(...middle.map((v, c) => positions[i + c] - v)));
  return { middle, reach: at(away, 0.75) };
}

/** Scans that stand on a flat floor were made in a room, a hangar or on tarmac. The rest are landscapes. */
export const isOutdoors = (shape: ScanShape): boolean => shape.floor === null;

/** Gap fill that suits a scan: enough to close glass indoors, close to nothing where leaves leave gaps. */
export const defaultFill = (shape: ScanShape): number => (isOutdoors(shape) ? 0.004 : 0.018);

/**
 * Shell settings that cover a whole scan. `detail` is the number of blocks along its longest side,
 * `fill` how far apart two surfaces may be and still be joined, as a share of that side.
 */
export function shellOptions(shape: ScanShape, detail: number, fill: number): SplatCollisionHullOptions {
  const { min, max, long, floor } = shape;
  const pad = long * 0.02;
  return {
    voxelSize: long / detail,
    // The floor itself becomes a plane. Uneven ground is part of the shell.
    minY: floor === null ? -Infinity : floor + long * 0.0135,
    closingRadiusMeters: long * fill,
    bounds: { min: [min[0] - pad, min[1] - pad, min[2] - pad], max: [max[0] + pad, max[1] + pad, max[2] + pad] },
    maxVoxels: 8_000_000,
    minOpacity: 0.2,
    densityGain: 2.5,
    isoLevel: 0.31,
    blurPasses: 1,
    smoothIterations: 3,
    minComponentVertices: Math.round(18 * Math.max(1, detail / 100))
  };
}
