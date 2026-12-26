import type { ColliderDocumentV1, WaterBodyV1 } from '@splat-tools/contracts';
import { OVERFLOW, columnAt, dropHeight, prepareWater, scanExtent, type ScanExtent, type Spill, type SplatCloud } from '@splat-tools/io';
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

const mix = (from: readonly number[], to: readonly number[], t: number) =>
  from.map((v, k) => v * (to[k] / v) ** t) as [number, number, number];

/** How much bigger a scan is while its water runs. */
export function waterScale({ long }: ScanExtent): number {
  return long >= FITS[0] && long <= FITS[1] ? 1 : USUAL_LONG / long;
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
    ...(body.source && { source: by(body.source) })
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

/** Ends of the level slider, for a body as it was scanned. */
export function levelRange(body: WaterBodyV1, spill: Spill | null): [number, number] {
  const { scannedLevel, floorY } = body;
  const depth = scannedLevel - floorY;
  if (!spill || !body.spill) return [floorY + depth * 0.15, scannedLevel + depth * 0.6];
  const lip = Math.min(...body.spill.line.map((p) => p[1]));
  const over = Math.max(1e-4, dropHeight(spill.wall) * OVERFLOW);
  return [lip - over * 1.5, lip + over * 3];
}

/** Where water stands over: the lowest point of the edge. */
export const lipOf = (body: WaterBodyV1): number | undefined => body.spill && Math.min(...body.spill.line.map((p) => p[1]));

/** Sets up the water that a file says a scan has. `which` picks one body when there are more. */
export function fileWaterSetup(name: string, scan: GaussianSplatScene, document: ColliderDocumentV1, which = 0): WaterSetup | null {
  const saved = document.water?.[which];
  if (!saved) return null;
  const k = waterScale(scanExtent(scan));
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
  return {
    key: 'custom',
    name,
    scene: { ...full, ...biggestFirst(cloud) },
    depth,
    depths: [low - body.floorY, high - body.floorY],
    sky: [0.62, 0.74, 0.86],
    outdoors: spill !== null,
    exposure: spill ? 0.72 : 1,
    sunAzimuthDeg: 60,
    metersPerUnit,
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
