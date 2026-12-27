import type { SplatCloudForCollision } from './collisionHull';
import { scanExtent, type ScanExtent } from './shore';
import { columnAt, distanceToOutline, dropHeight, edgeAt, edgeSpot, faceAt, insideTest, type EdgeSpot, type Spill } from './spillWall';

/** Everything a splat scene holds, as flat arrays. */
export interface SplatCloud extends SplatCloudForCollision {
  /** Unit quaternions, x y z w. */
  readonly rotations: Float32Array;
  /** Red, green and blue from 0 to 1. */
  readonly colors: Float32Array;
}

export interface ScannedWater {
  readonly outline: readonly (readonly [number, number])[];
  /** Height the water stood at when it was scanned. */
  readonly level: number;
  readonly spill?: Spill;
  /** Stretch of the spill that was dry, as shares of its length. Its stone goes behind the falls. */
  readonly dry?: readonly [number, number];
  /** Height of the coping around a pool. A pool is emptied all the way up to it. */
  readonly rim?: number;
}

export interface ClearedScan {
  readonly cloud: SplatCloud;
  readonly removed: number;
  /** Splats of dry stone copied to where the falls were. */
  readonly copied: number;
}

// Shares of the scan's longest side.
const CELL = 1 / 222;
const HAZE = 0.02;
const BANK = 0.0068;
const BANK_TOP = 0.14;
const UNDER = 0.0034;
const LOW_HAZE = 0.067;
const FACE_BAND = 0.0073;
/** How far copied stone may stand out from the wall, as a share of its height. The falls stand off three times that. */
const FLUSH = 0.0045;
const LIP_HAZE = 0.04;
/** How far in from the edge of a pool the scan still holds the face of its coping, as a share of how high that stands over the water. */
const COPING = 1;

/** Takes scanned water out of a scan. The scan itself is left as it was. */
export function clearWater(cloud: SplatCloud, water: ScannedWater, extent: ScanExtent = scanExtent(cloud)): ClearedScan {
  const { long } = extent;
  const { level, outline, spill, dry, rim } = water;
  const { count, positions, scales, opacities } = cloud;
  const drop = new Uint8Array(count);
  const inside = new Uint8Array(count);
  const biggest = (i: number) => Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]);
  const xs = outline.map((p) => p[0]);
  const zs = outline.map((p) => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  const g = long * CELL;
  const nx = Math.max(1, Math.ceil((x1 - x0) / g));
  const nz = Math.max(1, Math.ceil((z1 - z0) / g));
  const cellOf = (i: number) =>
    Math.min(nz - 1, Math.floor((positions[i * 3 + 2] - z0) / g)) * nx + Math.min(nx - 1, Math.floor((positions[i * 3] - x0) / g));
  const bank = new Uint16Array(nx * nz);
  const isInside = insideTest(outline);
  for (let i = 0; i < count; i++) {
    const [x, y, z] = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
    if (x < x0 || x > x1 || z < z0 || z > z1 || y > level + long * BANK_TOP || !isInside(x, z)) continue;
    inside[i] = 1;
    if (y > level + long * BANK && opacities[i] > 0.2 && biggest(i) < long * HAZE) bank[cellOf(i)]++;
  }
  const spot: EdgeSpot = { along: 0, away: 0 };
  const inWall = (i: number) => {
    const under = level - positions[i * 3 + 1];
    if (!spill || under < 0 || !edgeSpot(spill.edge, positions[i * 3], positions[i * 3 + 2], spot)) return false;
    const column = columnAt(spill.wall, spot.along);
    return spot.away > spill.wall.offset[column] + faceAt(spill.wall, column, under) - long * FACE_BAND;
  };
  /** What a pool keeps: the face of its coping, and solid things that stand or hang over it, such as a ladder. */
  const standsOverPool = (i: number) => {
    const [x, y, z] = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
    const over = rim! - level;
    if (y > rim!) return opacities[i] > 0.4 && biggest(i) < over * 2;
    return y > level + over * 0.35 && biggest(i) < over && distanceToOutline(outline, x, z) < over * COPING;
  };
  for (let i = 0; i < count; i++) {
    if (!inside[i] || inWall(i)) continue;
    const y = positions[i * 3 + 1];
    if (rim !== undefined) {
      drop[i] = standsOverPool(i) ? 0 : 1;
      continue;
    }
    // Mirror images under the surface, and over open water everything: only glare and haze float there.
    if (y < level - long * UNDER || bank[cellOf(i)] < 2) drop[i] = 1;
    else if (y < level + long * LOW_HAZE && (opacities[i] < 0.2 || (opacities[i] < 0.6 && biggest(i) > long * 0.0056))) drop[i] = 1;
  }

  const stones = spill && dry ? shingle(cloud, drop, spill, dry, level, long) : [];
  let removed = 0;
  for (let i = 0; i < count; i++) removed += drop[i];
  const total = count - removed + stones.length;
  const out = {
    count: total,
    positions: new Float32Array(total * 3),
    scales: new Float32Array(total * 3),
    rotations: new Float32Array(total * 4),
    colors: new Float32Array(total * 3),
    opacities: new Float32Array(total)
  };
  const copy = (from: number, to: number) => {
    out.positions.set(positions.subarray(from * 3, from * 3 + 3), to * 3);
    out.scales.set(scales.subarray(from * 3, from * 3 + 3), to * 3);
    out.rotations.set(cloud.rotations.subarray(from * 4, from * 4 + 4), to * 4);
    out.colors.set(cloud.colors.subarray(from * 3, from * 3 + 3), to * 3);
    out.opacities[to] = opacities[from];
  };
  let n = 0;
  for (let i = 0; i < count; i++) if (!drop[i]) copy(i, n++);
  for (const stone of stones) {
    copy(stone.from, n);
    out.positions.set(stone.at, n * 3);
    turn(out.rotations, n, stone.turn);
    for (let c = 0; c < 3; c++) out.colors[n * 3 + c] = Math.min(1, out.colors[n * 3 + c] * stone.light);
    n++;
  }
  return { cloud: out, removed, copied: stones.length };
}

interface Stone {
  readonly from: number;
  readonly at: readonly [number, number, number];
  /** Radians about +y. */
  readonly turn: number;
  readonly light: number;
}

/** Marks the falls for removal and lays copies of the dry stretch over the wall, patch by patch. */
function shingle(cloud: SplatCloud, drop: Uint8Array, spill: Spill, dry: readonly [number, number], level: number, long: number): Stone[] {
  const { edge, wall } = spill;
  const { count, positions, scales, opacities, colors } = cloud;
  const [from, to] = [Math.min(...dry) * edge.length, Math.max(...dry) * edge.length];
  const width = to - from;
  const height = dropHeight(wall);
  if (width < edge.length * 0.005 || height <= 0) return [];
  const band = long * FACE_BAND;
  interface Kept { i: number; along: number; away: number; under: number; light: number }
  const kept: Kept[] = [];
  const spot: EdgeSpot = { along: 0, away: 0 };
  const xs = edge.points.map((p) => p[0]);
  const zs = edge.points.map((p) => p[1]);
  const reach = band + Math.max(0, ...wall.face) + long * 0.02;
  const [x0, x1, z0, z1] = [Math.min(...xs) - reach, Math.max(...xs) + reach, Math.min(...zs) - reach, Math.max(...zs) + reach];
  for (let i = 0; i < count; i++) {
    const [x, y, z] = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
    if (x < x0 || x > x1 || z < z0 || z > z1 || y > level + long * LIP_HAZE || !edgeSpot(edge, x, z, spot)) continue;
    const column = columnAt(wall, spot.along);
    const big = Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]);
    const away = spot.away - wall.offset[column];
    const under = level - y;
    if (under < long * UNDER) {
      if (Math.abs(away) < long * 0.0112 && opacities[i] < 0.35 && big > long * 0.005) drop[i] = 1;
      continue;
    }
    if (Math.abs(away - faceAt(wall, column, under)) > band || y < wall.foot[column] + long * 0.0017) continue;
    if (spot.along <= from || spot.along >= to) {
      drop[i] = 1;
    } else if (opacities[i] > 0.05 && big < long * 0.0225) {
      const light = (colors[i * 3] + colors[i * 3 + 1] + colors[i * 3 + 2]) / 3;
      kept.push({ i, along: spot.along, away: away - faceAt(wall, column, under), under, light });
    }
  }
  if (kept.length < 40) return [];
  // Water that still ran over the dry stretch is brighter than its stone.
  const usual = [...kept].sort((a, b) => a.light - b.light)[kept.length >> 1].light;
  const stone = kept.filter((k) => k.light < usual + 0.24);

  let seed = 3;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const stones: Stone[] = [];
  const step = height * 0.136;
  // The stretch ends in rubble low down, so stone comes from above that.
  const deepest = height * 0.82;
  for (let top = 0; top < height; top += step) {
    for (let along = -random() * width * 0.4; along < edge.length; ) {
      const wide = width * (0.44 + random() * 0.36);
      const start = from + random() * (width - wide);
      const dy = top < step ? 0 : top - random() * Math.max(0, deepest - step);
      const light = 0.88 + 0.2 * random();
      for (const k of stone) {
        const under = k.under + dy;
        if (k.along < start || k.along >= start + wide || under < top || under >= top + step) continue;
        const s = along + k.along - start;
        if (s < 0 || s > edge.length || (s > from && s < to && under < deepest)) continue;
        const column = columnAt(wall, s);
        if (level - under < wall.foot[column]) continue;
        const a = edgeAt(edge, k.along, edge.length * 0.04);
        const b = edgeAt(edge, s, edge.length * 0.04);
        // Behind the falls, or dark stone would poke through them.
        const away = Math.min(k.away, height * FLUSH - thickness(cloud, k.i, a.ox, a.oz) * 1.5);
        const out = wall.offset[column] + faceAt(wall, column, under) + away;
        stones.push({
          from: k.i,
          at: [b.x + b.ox * out, level - under, b.z + b.oz * out],
          turn: Math.atan2(b.ox, b.oz) - Math.atan2(a.ox, a.oz),
          light
        });
      }
      along += wide;
    }
  }
  return stones;
}

/** How far a splat reaches along a level direction: one standard deviation. */
function thickness({ rotations, scales }: SplatCloud, i: number, dx: number, dz: number): number {
  const [x, y, z, w] = rotations.subarray(i * 4, i * 4 + 4);
  const along = [
    dx * (1 - 2 * (y * y + z * z)) + dz * 2 * (x * z - w * y),
    dx * 2 * (x * y - w * z) + dz * 2 * (y * z + w * x),
    dx * 2 * (x * z + w * y) + dz * (1 - 2 * (x * x + y * y))
  ];
  return Math.hypot(...along.map((v, c) => v * scales[i * 3 + c]));
}

/** Turns a packed quaternion about +y. */
function turn(rotations: Float32Array, n: number, radians: number): void {
  const [x, y, z, w] = rotations.subarray(n * 4, n * 4 + 4);
  const [s, c] = [Math.sin(radians / 2), Math.cos(radians / 2)];
  rotations.set([c * x + s * z, c * y + s * w, c * z - s * x, c * w - s * y], n * 4);
}
