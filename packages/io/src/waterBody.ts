import type { Vec3, WaterBodyV1, WaterPoolV1 } from '@splat-tools/contracts';
import { clearWater, type SplatCloud } from './clearWater';
import type { SplatCloudForCollision } from './collisionHull';
import { commonHeights, flatPatches, STEP, type FlatPatch } from './film';
import { findPool, FREEBOARD } from './pool';
import { isOutdoors, scanShape, type ScanShape } from './scanShell';
import { findShore, scanExtent, type Point2, type ScanExtent, type Shore } from './shore';
import { dropHeight, edgeOf, insideOutline, readSpillWall, type Spill } from './spillWall';

/** How deep water is where no one can see its bottom, as a share of the scan. */
const DEPTH = 0.034;
/** Usual height of the water over the lip, as a share of how far it falls. */
export const OVERFLOW = 0.02;
/** How far a dry stretch stands over the rest of the lip, as a share of the fall. */
const DRY_RISE = 0.025;
const POOL_POINTS = 12;
const POOL_RADIUS = 0.06;
/** How far a scanned surface strays from level, as a share of the scan. */
const STRAY = 0.0085;
/** How far over or under the water a click may land and still find it, as a share of the scan. */
const BETWEEN_BANKS = 0.14;
/** Fewer flat patches than this are no lake. */
const LEAST_VOTES = 3;
/** How far from an edge that water runs over its height is read, as a share of the scan. */
const BY_THE_EDGE = 0.17;

/**
 * Usual height of the water in a shore. A scanned surface bulges here and there, and has far more
 * splats in some spots than in others, so every patch of it gets one vote. Where water runs over an
 * edge only the part by that edge counts.
 */
function stillLevel({ count, positions, opacities }: SplatCloudForCollision, { outline, spill }: Shore, about: number, long: number): number {
  const cell = long * 0.012;
  const patches = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const [x, y, z] = [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
    if (opacities[i] < 0.1 || Math.abs(y - about) > long * STRAY) continue;
    if (spill && !spill.some((p) => Math.hypot(p[0] - x, p[1] - z) <= long * BY_THE_EDGE)) continue;
    if (!insideOutline(outline, x, z)) continue;
    const key = `${Math.floor(x / cell)},${Math.floor(z / cell)}`;
    const patch = patches.get(key);
    if (patch) patch.push(y);
    else patches.set(key, [y]);
  }
  const middle = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1];
  const votes = [...patches.values()].filter((v) => v.length >= 3).map(middle);
  return votes.length < 5 ? about : middle(votes);
}

/**
 * Height of the water in a shore that was found from some height in between its banks. Where someone
 * clicks a lake there can be haze over it, or only the mirror image under it. But most of what lies
 * flat between the banks is the water, so every flat patch there gets one vote.
 */
function commonLevel(patches: readonly FlatPatch[], { outline }: Shore, about: number, long: number): number {
  const step = long * STEP;
  const inside = patches.filter((p) => Math.abs(p.bin * step - about) <= long * BETWEEN_BANKS && insideOutline(outline, p.x, p.z));
  const [best] = commonHeights(inside);
  if (!best || best.count < LEAST_VOTES) return about;
  // A clear pond has a flat bottom too. Stay with another surface that about as many vote for.
  const usual = best.bin * step;
  const here = inside.filter((p) => Math.abs(p.bin * step - about) <= step * 2).length;
  return Math.abs(usual - about) > step * 2 && here * 2 >= best.count ? about : usual;
}

/** How deep a pool is where nothing tells, as a share of the side of a square as big as it: 1.2 m in most. */
const POOL_DEPTH = 0.2;

/** Makes a body of water a pool, with a level floor and a guess at whatever the scan does not show. */
export function asPool(body: WaterBodyV1, seen: Partial<WaterPoolV1> = {}): WaterBodyV1 {
  const side = Math.sqrt(outlineArea(body.outline));
  const still = { ...body };
  delete still.spill;
  delete still.source;
  return { ...still, floorY: body.scannedLevel - side * POOL_DEPTH, clarity: 0.85, pool: { rim: body.scannedLevel + side * FREEBOARD, ...seen } };
}

/** Makes a pool a pond or a lake again. */
export function asLake(body: WaterBodyV1, long: number): WaterBodyV1 {
  const still = { ...body };
  delete still.pool;
  return { ...still, floorY: body.scannedLevel - long * DEPTH, clarity: 0.15 };
}

/** Starts a body of water from one point on it. Off the water that is a round pool to shape by hand. */
export function startWater(
  cloud: SplatCloud,
  at: readonly [number, number, number],
  id: string,
  label: string,
  shape: ScanShape = scanShape(cloud)
): { body: WaterBodyV1; found: boolean } {
  const { long } = shape;
  const basin = findPool(cloud, at, shape);
  if (basin) {
    const { outline, level, ...seen } = basin;
    const body: WaterBodyV1 = { id, label, outline, level, scannedLevel: level, floorY: level, scanned: 'remove', flow: 0.5, clarity: 1 };
    return { body: asPool(body, seen), found: true };
  }
  let shore = findShore(cloud, at, shape);
  let level = at[1];
  // Where someone clicks should not matter: read the height off the whole lake, then look again.
  const look = (height: number) => {
    if (height === level) return;
    level = height;
    shore = findShore(cloud, [at[0], level, at[2]], shape) ?? shore;
  };
  if (shore && isOutdoors(shape)) look(commonLevel(flatPatches(cloud, shape), shore, level, long));
  for (let pass = 0; shore && pass < 2; pass++) look(stillLevel(cloud, shore, level, long));
  const pool = Array.from({ length: POOL_POINTS }, (_, k): Point2 => {
    const a = (k / POOL_POINTS) * Math.PI * 2;
    return [at[0] + Math.cos(a) * long * POOL_RADIUS, at[2] + Math.sin(a) * long * POOL_RADIUS];
  });
  const body: WaterBodyV1 = {
    id,
    label,
    outline: shore?.outline ?? pool,
    level,
    scannedLevel: level,
    floorY: level - long * DEPTH,
    scanned: shore ? 'remove' : 'keep',
    flow: 0.5,
    clarity: shore ? 0.15 : 0.7
  };
  return { body: shore?.spill ? withSpill(cloud, body, shore.spill, shape) : body, found: shore !== null };
}

/** Lets water run over a stretch of its outline. */
export function withSpill(cloud: SplatCloudForCollision, body: WaterBodyV1, edge: readonly Point2[], extent: ScanExtent = scanExtent(cloud)): WaterBodyV1 {
  const wall = readSpillWall(cloud, edgeOf(edge, body.outline), body.scannedLevel, extent);
  const y = body.scannedLevel - dropHeight(wall) * OVERFLOW;
  return { ...body, spill: moveSpill(body.spill, edge.map(([x, z]): Vec3 => [x, y, z])) };
}

/** Point at a share of a line's length, seen from above. */
export function pointAtShare(line: readonly Vec3[], share: number): Vec3 {
  const steps = line.slice(1).map((p, k) => Math.hypot(p[0] - line[k][0], p[2] - line[k][2]));
  let left = share * steps.reduce((a, b) => a + b, 0);
  for (let k = 0; k < steps.length; k++) {
    if (left <= steps[k] || k === steps.length - 1) {
      const t = steps[k] > 0 ? Math.min(1, left / steps[k]) : 0;
      return line[k].map((v, c) => v + (line[k + 1][c] - v) * t) as Vec3;
    }
    left -= steps[k];
  }
  return line[0];
}

/** Share of a line's length that lies nearest to a point, seen from above. */
function shareNearest(line: readonly Vec3[], [px, , pz]: Vec3): number {
  let [best, share, along] = [Infinity, 0, 0];
  for (let k = 1; k < line.length; k++) {
    const [ax, , az] = line[k - 1];
    const [dx, dz] = [line[k][0] - ax, line[k][2] - az];
    const length = Math.hypot(dx, dz);
    const t = length > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / (length * length))) : 0;
    const away = Math.hypot(ax + dx * t - px, az + dz * t - pz);
    if (away < best) [best, share] = [away, along + length * t];
    along += length;
  }
  return along > 0 ? share / along : 0;
}

/** A spill along a new line. Its dry stretch stays on the same stone, or goes if that is no longer under the line. */
function moveSpill(old: WaterBodyV1['spill'], line: Vec3[]): NonNullable<WaterBodyV1['spill']> {
  if (!old?.dry) return { line };
  const [a, b] = old.dry.map((share) => shareNearest(line, pointAtShare(old.line, share)));
  const dry: [number, number] = [Math.min(a, b), Math.max(a, b)];
  return dry[1] - dry[0] < 0.01 ? { line } : { line, dry };
}

/** Reads the wall under a body's spill from the scan. */
export function spillOf(cloud: SplatCloudForCollision, body: WaterBodyV1, extent: ScanExtent = scanExtent(cloud)): Spill | null {
  if (!body.spill) return null;
  const { line, dry } = body.spill;
  const edge = edgeOf(line.map(([x, , z]): Point2 => [x, z]), body.outline);
  const wall = readSpillWall(cloud, edge, body.scannedLevel, extent);
  const height = dropHeight(wall);
  let k = 1;
  for (let c = 0; c < wall.columns; c++) {
    const share = (c + 0.5) / wall.columns;
    const along = share * edge.length;
    while (k < line.length - 1 && edge.at[k] < along) k++;
    const t = (along - edge.at[k - 1]) / Math.max(1e-9, edge.at[k] - edge.at[k - 1]);
    let y = line[k - 1][1] + (line[k][1] - line[k - 1][1]) * t;
    // Real lips are never quite even. That is what makes a thin overflow break into strands.
    y += height * 0.0016 * (Math.sin(share * 160) + Math.sin(share * 406 + 1) + Math.sin(share * 860 + 4));
    if (dry) {
      const soft = 0.009;
      const into = Math.min(share - dry[0], dry[1] - share) + soft;
      const rise = Math.min(1, Math.max(0, into / (soft * 2)));
      y += height * DRY_RISE * rise * rise * (3 - 2 * rise);
    }
    wall.lip[c * 3 + 1] = y;
  }
  return { edge, wall };
}

/** Ends of the level slider, for a body as it was scanned. */
export function levelRange(body: WaterBodyV1, spill: Spill | null): [number, number] {
  const { scannedLevel, floorY } = body;
  const depth = scannedLevel - floorY;
  if (body.pool) return [floorY + depth * 0.15, body.pool.rim];
  const lip = lipOf(body);
  if (!spill || lip === undefined) return [floorY + depth * 0.15, scannedLevel + depth * 0.6];
  const over = Math.max(1e-4, dropHeight(spill.wall) * OVERFLOW);
  return [lip - over * 1.5, lip + over * 3];
}

/** The lowest point of the edge a body runs over. */
export const lipOf = (body: WaterBodyV1): number | undefined => body.spill && Math.min(...body.spill.line.map((p) => p[1]));

export interface ReadyWater {
  readonly body: WaterBodyV1;
  readonly spill: Spill | null;
}

/** Gets a scan ready to hold its water: walls read, and scanned water taken out where the file says so. */
export function prepareWater(cloud: SplatCloud, bodies: readonly WaterBodyV1[]): { cloud: SplatCloud; water: ReadyWater[] } {
  const extent = scanExtent(cloud);
  const water = bodies.map((body): ReadyWater => ({ body, spill: spillOf(cloud, body, extent) }));
  let clean = cloud;
  for (const { body, spill } of water) {
    if (body.scanned !== 'remove') continue;
    clean = clearWater(
      clean,
      { outline: body.outline, level: body.scannedLevel, spill: spill ?? undefined, dry: body.spill?.dry, rim: body.pool?.rim },
      extent
    ).cloud;
  }
  return { cloud: clean, water };
}

export function outlineArea(outline: readonly Point2[]): number {
  let twice = 0;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) twice += outline[j][0] * outline[i][1] - outline[i][0] * outline[j][1];
  return Math.abs(twice) / 2;
}

interface OnOutline {
  /** Outline segment, from point `segment` to the next. */
  readonly segment: number;
  readonly t: number;
  readonly point: Point2;
  readonly distance: number;
}

/** Nearest spot on a closed outline. */
export function nearestOnOutline(outline: readonly Point2[], [x, z]: Point2): OnOutline {
  let best: OnOutline = { segment: 0, t: 0, point: [...outline[0]], distance: Infinity };
  outline.forEach(([ax, az], segment) => {
    const [bx, bz] = outline[(segment + 1) % outline.length];
    const run = (bx - ax) ** 2 + (bz - az) ** 2;
    const t = run > 0 ? Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / run)) : 0;
    const point: Point2 = [ax + (bx - ax) * t, az + (bz - az) * t];
    const distance = Math.hypot(point[0] - x, point[1] - z);
    if (distance < best.distance) best = { segment, t, point, distance };
  });
  return best;
}

/** The outline from one spot on it to another, in the order its points run. */
export function section(outline: readonly Point2[], from: OnOutline, to: OnOutline): Point2[] {
  const n = outline.length;
  const out: Point2[] = [from.point];
  let steps = (to.segment - from.segment + n) % n;
  if (steps === 0 && to.t < from.t) steps = n;
  for (let k = 1; k <= steps; k++) out.push(outline[(from.segment + k) % n]);
  out.push(to.point);
  return out.filter((p, k) => k === 0 || Math.hypot(p[0] - out[k - 1][0], p[1] - out[k - 1][1]) > 1e-9);
}

function lineLength(points: readonly Point2[]): number {
  let sum = 0;
  for (let k = 1; k < points.length; k++) sum += Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]);
  return sum;
}

/** The shorter way along an outline between the spots nearest to two points. */
export function outlineBetween(outline: readonly Point2[], a: Point2, b: Point2): Point2[] {
  const [from, to] = [nearestOnOutline(outline, a), nearestOnOutline(outline, b)];
  const [one, two] = [section(outline, from, to), section(outline, to, from)];
  return lineLength(one) <= lineLength(two) ? one : two;
}

function crossings(outline: readonly Point2[], stroke: readonly Point2[]): { at: number; point: Point2 }[] {
  const found: { at: number; point: Point2 }[] = [];
  for (let k = 1; k < stroke.length; k++) {
    const [[ax, az], [bx, bz]] = [stroke[k - 1], stroke[k]];
    outline.forEach(([cx, cz], i) => {
      const [dx, dz] = outline[(i + 1) % outline.length];
      const cross = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
      if (Math.abs(cross) < 1e-12) return;
      const t = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / cross;
      const u = ((cx - ax) * (bz - az) - (cz - az) * (bx - ax)) / cross;
      if (t >= 0 && t < 1 && u >= 0 && u < 1) found.push({ at: k - 1 + t, point: [ax + (bx - ax) * t, az + (bz - az) * t] });
    });
  }
  return found.sort((a, b) => a.at - b.at);
}

/**
 * Applies a line drawn over the water to its outline. Drawn across, it cuts the smaller side off.
 * Drawn along a bank, it becomes the new bank.
 */
export function drawOnOutline(outline: readonly Point2[], stroke: readonly Point2[]): Point2[] {
  if (stroke.length < 2 || outline.length < 3) return [...outline];
  let line = [...stroke];
  const met = crossings(outline, stroke);
  if (met.length >= 2) {
    const [first, last] = [met[0], met[met.length - 1]];
    line = [first.point, ...stroke.filter((_, k) => k > first.at && k < last.at), last.point];
  }
  const from = nearestOnOutline(outline, line[0]);
  const to = nearestOnOutline(outline, line[line.length - 1]);
  if (Math.hypot(from.point[0] - to.point[0], from.point[1] - to.point[1]) < 1e-6) return [...outline];
  const one = [...line, ...section(outline, to, from)];
  const two = [...[...line].reverse(), ...section(outline, from, to)];
  return outlineArea(one) >= outlineArea(two) ? one : two;
}

/** Swaps a body's outline. A spill stays where its line still lies on the outline. */
export function withOutline(body: WaterBodyV1, outline: Point2[], tolerance: number): WaterBodyV1 {
  const next = { ...body, outline };
  if (!body.spill) return next;
  const line = body.spill.line.filter(([x, , z]) => nearestOnOutline(outline, [x, z]).distance <= tolerance);
  if (line.length === body.spill.line.length) return next;
  if (line.length >= 2) return { ...next, spill: moveSpill(body.spill, line) };
  delete next.spill;
  return next;
}

/** Moves one point of an outline, and the spill with it where the two meet. */
export function moveOutlinePoint(body: WaterBodyV1, index: number, to: Point2): WaterBodyV1 {
  const [fx, fz] = body.outline[index];
  const outline = body.outline.map((p, k): Point2 => (k === index ? to : p));
  const next = { ...body, outline };
  if (body.spill) {
    const line = body.spill.line.map((p): Vec3 => (Math.hypot(p[0] - fx, p[2] - fz) < 1e-6 ? [to[0], p[1], to[1]] : p));
    next.spill = moveSpill(body.spill, line);
  }
  return next;
}
