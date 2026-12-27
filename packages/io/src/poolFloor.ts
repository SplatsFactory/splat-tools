import type { WaterBodyV1, WaterPoolV1, WaterStepsV1 } from '@splat-tools/contracts';
import { insideOutline } from './spillWall';
import type { Point2 } from './shore';
import { nearestOnOutline, outlineArea, section } from './waterBody';

/** A flat or evenly sloping piece of a pool's floor. */
export interface PoolPart {
  readonly outline: readonly Point2[];
  heightAt(x: number, z: number): number;
}

/** An upright face between two steps. */
export interface PoolRiser {
  readonly from: Point2;
  readonly to: Point2;
  readonly low: number;
  readonly high: number;
}

/** The floor of a pool, made up from what its file says. */
export interface PoolFloor {
  readonly parts: readonly PoolPart[];
  readonly risers: readonly PoolRiser[];
  /** Height of the floor under a spot. It goes on past the walls, for light and sight that pass them. */
  heightAt(x: number, z: number): number;
}

/** Depth of the top step at most, as a share of the side of a square as big as the pool: a seat's height in most. */
const TOP_STEP = 0.08;

/** Height of a step where a new flight is made, as a share of the same: 23 cm in most. */
const STEP = 0.04;
/** How much deeper the deep end is until someone says. */
const DEEPER = 2;

const sideOf = (body: WaterBodyV1): number => Math.sqrt(outlineArea(body.outline));

/** How deep a pool is where its floor starts to slope, and at its deep end. The same without a slope. */
export function poolDepths({ scannedLevel, floorY, pool }: WaterBodyV1): [number, number] {
  const [from, to] = pool?.slope?.map((p) => p[1]) ?? [floorY, floorY];
  return [scannedLevel - from, scannedLevel - to];
}

/** Ends of the depth sliders: 30 cm to 3.5 m in most pools. */
export const depthRange = (body: WaterBodyV1): [number, number] => [sideOf(body) * 0.05, sideOf(body) * 0.6];

export function withDepths(body: WaterBodyV1, [from, to]: readonly [number, number]): WaterBodyV1 {
  const { pool, scannedLevel } = body;
  const most = pool?.slope ? Math.max(from, to) : from;
  const floorY = scannedLevel - most;
  const next = { ...body, floorY, level: Math.max(body.level, floorY + most * 0.15) };
  if (!pool?.slope) return next;
  const [[ax, , az], [bx, , bz]] = pool.slope;
  const slope: WaterPoolV1['slope'] = [[ax, scannedLevel - from, az], [bx, scannedLevel - to, bz]];
  return { ...next, pool: { ...pool, slope } };
}

/** Lets the floor of a pool slope down from one spot to another. */
export function withSlope(body: WaterBodyV1, from: Point2, to: Point2): WaterBodyV1 {
  const [shallow, deep] = poolDepths(body);
  const slope: WaterPoolV1['slope'] = [[from[0], 0, from[1]], [to[0], 0, to[1]]];
  const deeper = deep > shallow ? deep : Math.min(depthRange(body)[1], shallow * DEEPER);
  return withDepths({ ...body, pool: { ...body.pool!, slope } }, [shallow, deeper]);
}

/** Adds steps to a pool, up from a line between two spots on its edge. */
export function withSteps(body: WaterBodyV1, from: Point2, to: Point2): WaterBodyV1 {
  const foot = poolFloor(body).heightAt((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
  const count = Math.min(20, Math.max(1, Math.round((body.scannedLevel - foot) / (sideOf(body) * STEP)) - 1));
  return { ...body, pool: { ...body.pool!, steps: [...(body.pool?.steps ?? []), { line: [from, to], count }] } };
}

interface Flight {
  readonly part: readonly Point2[];
  readonly treads: readonly PoolPart[];
  readonly risers: readonly PoolRiser[];
  /** Height of the tread a spot is on or in line with, or null. */
  over(x: number, z: number): number | null;
}

export function poolFloor(body: WaterBodyV1): PoolFloor {
  const slope = body.pool?.slope;
  const ground = (x: number, z: number): number => {
    if (!slope) return body.floorY;
    const [a, b] = slope;
    const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
    const t = ((x - a[0]) * dx + (z - a[2]) * dz) / Math.max(1e-12, dx * dx + dz * dz);
    return a[1] + (b[1] - a[1]) * Math.min(1, Math.max(0, t));
  };
  let open: Point2[] = body.outline;
  const flights: Flight[] = [];
  for (const steps of body.pool?.steps ?? []) {
    const cut = flight(open, steps, body, ground);
    if (!cut) continue;
    flights.push(cut.flight);
    open = cut.rest;
  }
  const pieces: PoolPart[] = [];
  const add = (outline: Point2[]) => {
    if (outline.length >= 3 && outlineArea(outline) > 0) pieces.push({ outline, heightAt: ground });
  };
  if (slope) {
    const [a, b] = slope;
    const down: Point2 = [b[0] - a[0], b[2] - a[2]];
    const up: Point2 = [-down[0], -down[1]];
    add(half(open, [a[0], a[2]], up));
    add(half(half(open, [a[0], a[2]], down), [b[0], b[2]], up));
    add(half(open, [b[0], b[2]], down));
  } else {
    add(open);
  }
  return {
    parts: [...pieces, ...flights.flatMap((f) => f.treads)],
    risers: flights.flatMap((f) => f.risers),
    heightAt(x, z) {
      const past = !insideOutline(body.outline, x, z);
      for (const f of flights) {
        const y = past || insideOutline(f.part, x, z) ? f.over(x, z) : null;
        if (y !== null) return y;
      }
      return ground(x, z);
    }
  };
}

/** Cuts the smaller side of a line off a pool and fills it with steps. */
function flight(open: readonly Point2[], { line, count }: WaterStepsV1, body: WaterBodyV1, ground: (x: number, z: number) => number): { flight: Flight; rest: Point2[] } | null {
  const [from, to] = line.map((p) => nearestOnOutline(open, p));
  const [a, b] = [from.point, to.point];
  const wide = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (wide < 1e-6) return null;
  const sides = [section(open, from, to), section(open, to, from)].sort((p, q) => outlineArea(p) - outlineArea(q));
  const [part, rest] = sides;
  if (part.length < 3) return null;
  const along: Point2 = [(b[0] - a[0]) / wide, (b[1] - a[1]) / wide];
  let back: Point2 = [-along[1], along[0]];
  const depthOf = ([x, z]: readonly [number, number]) => (x - a[0]) * back[0] + (z - a[1]) * back[1];
  if (part.reduce((sum, p) => sum + depthOf(p), 0) < 0) back = [along[1], -along[0]];
  const reach = Math.max(...part.map(depthOf));
  if (!(reach > 1e-6)) return null;
  const foot = ground((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  const deep = body.scannedLevel - foot;
  const top = body.scannedLevel - Math.min(deep / (count + 1), TOP_STEP * sideOf(body));
  const heights = Array.from({ length: count }, (_, k) => foot + ((top - foot) * (k + 1)) / count);
  const at = (k: number): Point2 => [a[0] + (back[0] * reach * k) / count, a[1] + (back[1] * reach * k) / count];
  const toward: Point2 = [-back[0], -back[1]];
  const treads = heights.map((y, k): PoolPart => {
    const behind = k > 0 ? half(part, at(k), back) : part;
    return { outline: k < count - 1 ? half(behind, at(k + 1), toward) : behind, heightAt: () => y };
  });
  const risers = heights.flatMap((high, k) => {
    const low = k > 0 ? heights[k - 1] : Math.min(foot, ground(...a), ground(...b));
    const spans = k > 0 ? across(part, at(k), along) : [[a, b] as const];
    return spans.map(([p, q]): PoolRiser => ({ from: p, to: q, low, high }));
  });
  const over = (x: number, z: number): number | null => {
    const d = depthOf([x, z]);
    const s = (x - a[0]) * along[0] + (z - a[1]) * along[1];
    if (!insideOutline(part, x, z) && (d < 0 || d > reach * 1.5 || s < -wide * 0.3 || s > wide * 1.3)) return null;
    return heights[Math.min(count - 1, Math.max(0, Math.floor((d / reach) * count)))];
  };
  return { flight: { part, treads: treads.filter((t) => t.outline.length >= 3), risers, over }, rest };
}

/** The part of an outline on one side of a line through `at`, the side that `toward` points to. */
function half(outline: readonly Point2[], at: Point2, toward: Point2): Point2[] {
  const side = ([x, z]: Point2) => (x - at[0]) * toward[0] + (z - at[1]) * toward[1];
  const out: Point2[] = [];
  outline.forEach((p, k) => {
    const q = outline[(k + 1) % outline.length];
    const [s, t] = [side(p), side(q)];
    if (s >= 0) out.push(p);
    if (s >= 0 !== t >= 0) out.push([p[0] + ((q[0] - p[0]) * s) / (s - t), p[1] + ((q[1] - p[1]) * s) / (s - t)]);
  });
  return out;
}

/** The stretches of a line that lie inside an outline. */
function across(outline: readonly Point2[], at: Point2, along: Point2): [Point2, Point2][] {
  const off = ([x, z]: Point2) => (x - at[0]) * -along[1] + (z - at[1]) * along[0];
  const met: number[] = [];
  outline.forEach((p, k) => {
    const q = outline[(k + 1) % outline.length];
    const [s, t] = [off(p), off(q)];
    if (s >= 0 === t >= 0) return;
    const x = p[0] + ((q[0] - p[0]) * s) / (s - t);
    const z = p[1] + ((q[1] - p[1]) * s) / (s - t);
    met.push((x - at[0]) * along[0] + (z - at[1]) * along[1]);
  });
  met.sort((p, q) => p - q);
  const spot = (d: number): Point2 => [at[0] + along[0] * d, at[1] + along[1] * d];
  const spans: [Point2, Point2][] = [];
  for (let k = 0; k + 1 < met.length; k += 2) spans.push([spot(met[k]), spot(met[k + 1])]);
  return spans;
}
