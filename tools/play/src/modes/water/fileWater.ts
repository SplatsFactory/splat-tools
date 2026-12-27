import type { ColliderDocumentV1, Vec3, WaterBodyV1 } from '@splat-tools/contracts';
import { columnAt, dropHeight, isOutdoors, levelRange, lipOf, pickSurface, poolFloor, prepareWater, scanExtent, scanShape, type ScanExtent, type Spill, type SplatCloud } from '@splat-tools/io';
import { OUTDOORS } from '../../splat/backdrop';
import type { GaussianSplatScene } from '../../splat/types';
import { waterRegion } from './shoreBed';
import type { WaterSetup } from './waterScenes';

/** The water is tuned for scans about this long. Others are scaled to it while they run. */
const USUAL_LONG = 17;
const FITS = [5, 26] as const;
/** Longest side of the simulated part. More makes its cells too coarse for waves. */
const MOST = 9.9;
/** Beach balls are at least this share of the scan, or no one would see them. */
const BALL_SHARE = 0.0254;

/** Color of a pool's floor and tiles, where its file does not say. */
const PLASTER = '#cfd9d8';
const TILES = '#1d3a5c';
const COPING = '#8a857d';

const mix = (from: readonly number[], to: readonly number[], t: number) =>
  from.map((v, k) => v * (to[k] / v) ** t) as [number, number, number];

/** Longest and shortest side of a pool while its water runs. */
const POOL_SIDES = [3, 25] as const;
/** Meters around a pool that are simulated too, for the light that shows on its walls. */
const POOL_PAD = 0.5;

const sideOf = ({ outline }: WaterBodyV1): number =>
  Math.max(...[0, 1].map((axis) => Math.max(...outline.map((p) => p[axis])) - Math.min(...outline.map((p) => p[axis]))));

/** How much bigger a scan is while its water runs. A pool runs at its real size, so its ripples do too. */
export function waterScale({ long }: ScanExtent, body?: WaterBodyV1, metersPerUnit = 1): number {
  if (!body?.pool) return long >= FITS[0] && long <= FITS[1] ? 1 : USUAL_LONG / long;
  const side = sideOf(body);
  return Math.min(POOL_SIDES[1], Math.max(POOL_SIDES[0], side * metersPerUnit)) / side;
}

export function scaleWater(body: WaterBodyV1, k: number): WaterBodyV1 {
  if (k === 1) return body;
  const by = <T extends readonly number[]>(v: T) => v.map((n) => n * k) as unknown as T;
  return {
    ...body,
    outline: body.outline.map(by),
    level: body.level * k,
    scannedLevel: body.scannedLevel * k,
    floorY: body.floorY * k,
    ...(body.spill && { spill: { ...body.spill, line: body.spill.line.map(by) } }),
    ...(body.source && { source: by(body.source) }),
    ...(body.pool && {
      pool: {
        ...body.pool,
        rim: body.pool.rim * k,
        ...(body.pool.slope && { slope: body.pool.slope.map(by) as [Vec3, Vec3] }),
        ...(body.pool.steps && { steps: body.pool.steps.map((s) => ({ ...s, line: s.line.map(by) as typeof s.line })) })
      }
    })
  };
}

function scaleScan(scan: GaussianSplatScene, k: number): GaussianSplatScene {
  if (k === 1) return scan;
  const by = (v: Float32Array) => v.map((n) => n * k);
  const triple = (v: readonly number[]) => v.map((n) => n * k) as [number, number, number];
  const { min, max, center, radius } = scan.bounds;
  return {
    ...scan,
    positions: by(scan.positions),
    scales: by(scan.scales),
    bounds: { min: triple(min), max: triple(max), center: triple(center), radius: radius * k }
  };
}

/** Puts the splats that cover the most first. The mirror image only draws those. */
function biggestFirst(cloud: SplatCloud): SplatCloud {
  const { count, scales, opacities } = cloud;
  const cover = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const [a, b, c] = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
    cover[i] = (opacities[i] * a * b * c) / Math.max(1e-12, Math.min(a, b, c));
  }
  // A quarter of a doubling is close enough, and lets a counting sort do it.
  const bin = (v: number) => Math.min(255, Math.max(0, Math.round(-Math.log2(Math.max(v, 1e-30)) * 4 + 40)));
  const start = new Uint32Array(257);
  for (let i = 0; i < count; i++) start[bin(cover[i]) + 1]++;
  for (let k = 1; k < 257; k++) start[k] += start[k - 1];
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[start[bin(cover[i])]++] = i;
  const pick = (from: Float32Array, size: number) => {
    const to = new Float32Array(count * size);
    for (let n = 0; n < count; n++) for (let c = 0; c < size; c++) to[n * size + c] = from[order[n] * size + c];
    return to;
  };
  return {
    count,
    positions: pick(cloud.positions, 3),
    scales: pick(scales, 3),
    rotations: pick(cloud.rotations, 4),
    colors: pick(cloud.colors, 3),
    opacities: pick(opacities, 1)
  };
}

/** Rocks and banks that stand in the water, read from what is left of the scan. */
function standingIn(cloud: SplatCloud, body: WaterBodyV1, long: number): (x: number, z: number) => number {
  const g = long / 300;
  const xs = body.outline.map((p) => p[0]);
  const zs = body.outline.map((p) => p[1]);
  const [x0, z0] = [Math.min(...xs), Math.min(...zs)];
  const nx = Math.ceil((Math.max(...xs) - x0) / g) + 1;
  const nz = Math.ceil((Math.max(...zs) - z0) / g) + 1;
  const seen = new Uint16Array(nx * nz);
  const [low, high] = [body.scannedLevel + long * 0.003, body.scannedLevel + long * 0.025];
  for (let i = 0; i < cloud.count; i++) {
    const y = cloud.positions[i * 3 + 1];
    if (y < low || y > high || cloud.opacities[i] < 0.3) continue;
    if (Math.max(cloud.scales[i * 3], cloud.scales[i * 3 + 1], cloud.scales[i * 3 + 2]) > long * 0.02) continue;
    const u = Math.floor((cloud.positions[i * 3] - x0) / g);
    const v = Math.floor((cloud.positions[i * 3 + 2] - z0) / g);
    if (u >= 0 && v >= 0 && u < nx && v < nz) seen[v * nx + u]++;
  }
  const top = body.scannedLevel + long * 0.03;
  return (x, z) => {
    const u = Math.floor((x - x0) / g);
    const v = Math.floor((z - z0) / g);
    return u >= 0 && v >= 0 && u < nx && v < nz && seen[v * nx + u] >= 3 ? top : -Infinity;
  };
}

/** Sets up the water that a file says a scan has. `which` picks one body when there are more. */
export function fileWaterSetup(name: string, scan: GaussianSplatScene, document: ColliderDocumentV1, which = 0): WaterSetup | null {
  const saved = document.water?.[which];
  if (!saved) return null;
  const k = waterScale(scanExtent(scan), saved, document.scene?.metersPerUnit);
  const body = scaleWater(saved, k);
  const full = scaleScan(scan, k);
  const extent = scanExtent(full);
  const { long } = extent;
  const { cloud, water } = prepareWater(full, [body]);
  const { spill } = water[0];
  const region = waterRegion(body.outline, spill, Math.min(MOST, long * 0.56));
  const xs = body.outline.map((p) => p[0]);
  const zs = body.outline.map((p) => p[1]);
  const whole = region.minX <= Math.min(...xs) && region.maxX >= Math.max(...xs) && region.minZ <= Math.min(...zs) && region.maxZ >= Math.max(...zs);
  const metersPerUnit = (document.scene?.metersPerUnit ?? 1) / k;
  const depth = body.level - body.floorY;
  const deep = body.scannedLevel - body.floorY;
  const [low, high] = levelRange(body, spill);
  const drop = spill ? dropHeight(spill.wall) : long * 0.11;
  const { clarity } = body;
  const outdoors = isOutdoors(scanShape(full));
  const shown = biggestFirst(cloud);
  if (body.pool) return poolSetup(name, { ...full, ...shown }, body, metersPerUnit, outdoors, long);
  return {
    name,
    scene: { ...full, ...shown },
    depth,
    depths: [low - body.floorY, high - body.floorY],
    sky: OUTDOORS.sky,
    outdoors,
    exposure: outdoors ? OUTDOORS.exposure : 1,
    sunAzimuthDeg: 60,
    metersPerUnit,
    ...(spill ? facing(spill, body) : overlooking(body, shown)),
    maxDistance: long,
    far: long * 5,
    lake: { region, shore: body.outline, floorY: body.floorY, spill: spill ?? undefined, standing: standingIn(cloud, body, long) },
    lipY: lipOf(body),
    source: body.source,
    heavy: body.flow * 2,
    openBorder: whole ? 0 : 0.7,
    ballScale: Math.max(1 / metersPerUnit, long * BALL_SHARE),
    look: {
      absorb: mix([5.4, 2.4, 3], [0.55, 0.13, 0.09], clarity).map((v) => v / deep) as [number, number, number],
      tint: mix([0.012, 0.05, 0.04], [0.016, 0.105, 0.115], clarity),
      clear: clarity > 0.05,
      mirrorReach: long * 0.22,
      lipBand: drop * 0.032,
      ripples: whole && metersPerUnit * long < 20 ? 0.012 : 0.028
    },
    dropAt: dropSpot(body, spill)
  };
}

/** Clear water that light and sight go through to the floor. */
function poolSetup(name: string, scene: GaussianSplatScene & SplatCloud, body: WaterBodyV1, metersPerUnit: number, outdoors: boolean, long: number): WaterSetup {
  const { outline, floorY, clarity, scannedLevel, pool } = body;
  const { rim, color = PLASTER, tiles = TILES, coping = COPING } = pool!;
  const region = waterRegion(outline, null, POOL_SIDES[1], POOL_PAD);
  const [low, high] = levelRange(body, null);
  const basin = { floor: poolFloor(body), outline, rim, waterline: scannedLevel, floorY, color, tiles, coping };
  return {
    name,
    scene,
    depth: body.level - floorY,
    depths: [low - floorY, high - floorY],
    sky: OUTDOORS.sky,
    outdoors,
    exposure: outdoors ? OUTDOORS.exposure : 1,
    sunAzimuthDeg: 60,
    metersPerUnit,
    ...overlooking(body, scene),
    maxDistance: long,
    far: long * 5,
    lake: { region, shore: outline, floorY, basin },
    openBorder: 0,
    breeze: 1,
    ballScale: 1 / metersPerUnit,
    look: {
      absorb: mix([1.7, 0.8, 0.9], [0.34, 0.07, 0.045], clarity),
      tint: mix([0.03, 0.075, 0.06], [0.012, 0.09, 0.11], clarity),
      clear: true,
      mirrorReach: 5,
      ripples: 0.006,
      shore: undefined,
      basin
    },
    dropAt: dropSpot(body, null)
  };
}

/** Where to stand to see falls: in front of them, a little over the water. */
function facing({ wall }: Spill, { level, outline }: WaterBodyV1): { eye: [number, number, number]; target: [number, number, number] } {
  const c = columnAt(wall, wall.length / 2);
  const [a, b] = [0, wall.columns - 1];
  // Across from the two ends, because the lip may bend.
  const [dx, dz] = [wall.lip[b * 3] - wall.lip[a * 3], wall.lip[b * 3 + 2] - wall.lip[a * 3 + 2]];
  const run = Math.hypot(dx, dz) || 1;
  const side = Math.sign(-dz * wall.out[c * 2] + dx * wall.out[c * 2 + 1]) || 1;
  const drop = dropHeight(wall);
  const back = Math.max(...outline.map(([x, z]) => Math.hypot(x - wall.lip[c * 3], z - wall.lip[c * 3 + 2])));
  const far = Math.max(wall.length * 1.6, drop * 2.6, back * 0.6);
  const at = (out: number, y: number): [number, number, number] => [
    wall.lip[c * 3] + ((-dz * side) / run) * out,
    y,
    wall.lip[c * 3 + 2] + ((dx * side) / run) * out
  ];
  return { eye: at(far, level + drop * 0.7), target: at(0, level - drop * 0.25) };
}

/** Splats that are looked through to find a free view. The biggest ones hide the most. */
const IN_THE_WAY = 60_000;

/** Where to stand to see water that lies still: over it, on the side where the least stands in front. */
export function overlooking(body: WaterBodyV1, cloud: SplatCloud): { eye: [number, number, number]; target: [number, number, number] } {
  const [x, z] = dropSpot(body, null);
  const reach = Math.max(...body.outline.map((p) => Math.hypot(p[0] - x, p[1] - z)));
  const biggest = { ...cloud, count: Math.min(cloud.count, IN_THE_WAY) };
  const spots = [[x, z], ...[0, 1, 2, 3].map((k) => body.outline[Math.floor((k * body.outline.length) / 4)].map((v, axis) => v + ([x, z][axis] - v) * 0.4))];
  let best = { seen: -1, eye: [x, body.level + reach * 2, z] as [number, number, number] };
  for (const up of [0.6, 0.9, 1.2]) {
    for (let k = 0; k < 12; k++) {
      const turn = (k * Math.PI) / 6;
      const out = Math.cos(up) * reach * 2;
      const eye: [number, number, number] = [x + Math.sin(turn) * out, body.level + Math.sin(up) * reach * 2, z + Math.cos(turn) * out];
      const seen = spots.filter(([sx, sz]) => {
        const toward: [number, number, number] = [sx - eye[0], body.level - eye[1], sz - eye[2]];
        const front = pickSurface(biggest, eye, toward);
        return !front || front[1] < body.level + reach * 0.05;
      }).length;
      if (seen > best.seen) best = { seen, eye };
    }
  }
  return { eye: best.eye, target: [x, body.level, z] };
}

/** Balls drop where one can watch them float to the edge: on the water, a little behind its middle. */
function dropSpot(body: WaterBodyV1, spill: Spill | null): [number, number] {
  if (spill) {
    const { wall } = spill;
    const c = columnAt(wall, wall.length * 0.45);
    const back = Math.max(wall.length * 0.08, 0.35);
    return [wall.lip[c * 3] - wall.out[c * 2] * back, wall.lip[c * 3 + 2] - wall.out[c * 2 + 1] * back];
  }
  let [area, x, z] = [0, 0, 0];
  body.outline.forEach(([ax, az], i) => {
    const [bx, bz] = body.outline[(i + 1) % body.outline.length];
    const w = ax * bz - bx * az;
    area += w;
    x += (ax + bx) * w;
    z += (az + bz) * w;
  });
  return Math.abs(area) < 1e-9 ? [...body.outline[0]] : [x / (3 * area), z / (3 * area)];
}
