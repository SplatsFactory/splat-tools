import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import type { SplatCloud } from './clearWater';
import { nearestWithin, refineSim3Icp } from './icp';
import { applySim3, crossVec3, normVec3, solveSim3, subVec3, type Sim3Success } from './sim3';

/** One place, clicked in two splats. Each point is in the coordinates of its splat's file. */
export interface Spot {
  readonly id: string;
  readonly target?: Vec3;
  readonly source?: Vec3;
}
type Pair = Spot & { readonly target: Vec3; readonly source: Vec3 };

/** How far a spot may be off, as a share of the distance between the spots. Clicks by hand are off by 1% or so. */
const GOOD = 0.02;
const BAD = 0.06;
/** Spots within a strip this narrow, as a share of its length, leave the turn about that line open. */
const LINE = 0.06;

export type Grade = 'good' | 'off' | 'bad';

export interface SpotFit {
  /** From the source's coordinates to the target's. */
  readonly solved: Sim3Success | null;
  /** The spot that doesn't match the others. It is left out. */
  readonly odd: string | null;
  /** What keeps the spots from lining up: too few, all in one line, or some that don't match. */
  readonly trouble: 'few' | 'line' | 'mismatch' | null;
}

const isPair = (spot: Spot): spot is Pair => Boolean(spot.target && spot.source);
const gap = (transform: Sim3Transform, { source, target }: Pair) => normVec3(subVec3(applySim3(transform, source), target));

/** The longest distance between points, and how far the others are from that line. */
function spread(points: readonly Vec3[]): { long: number; wide: number } {
  let [a, b] = [points[0], points[0]];
  let long = 0;
  for (const p of points)
    for (const q of points) {
      const d = normVec3(subVec3(p, q));
      if (d > long) [a, b, long] = [p, q, d];
    }
  const along = subVec3(b, a);
  return { long, wide: long && Math.max(...points.map((p) => normVec3(crossVec3(subVec3(p, a), along)) / long)) };
}

const inLine = (points: readonly Vec3[]) => {
  const { long, wide } = spread(points);
  return wide <= long * LINE;
};

/** How well a spot fits, or null when it is missing in one of the splats. */
export function gradeSpot(spot: Spot, spots: readonly Spot[], transform: Sim3Transform): Grade | null {
  if (!isPair(spot)) return null;
  const off = gap(transform, spot) / spread(spots.filter(isPair).map((s) => s.target)).long;
  return off <= GOOD ? 'good' : off <= BAD ? 'off' : 'bad';
}

function solve(pairs: readonly Pair[]): { solved: Sim3Success | null; worst: number } {
  const [source, target] = [pairs.map((p) => p.source), pairs.map((p) => p.target)];
  const solved = solveSim3(source, target);
  return solved.ok ? { solved, worst: Math.max(...solved.residuals) / spread(target).long } : { solved: null, worst: Infinity };
}

/** Lines up the spots, and finds out what is wrong with them if they don't. */
export function fitSpots(spots: readonly Spot[]): SpotFit {
  const pairs = spots.filter(isPair);
  if (pairs.length < 3) return { solved: null, odd: null, trouble: 'few' };
  const straight = (some: readonly Pair[]) => inLine(some.map((p) => p.source)) || inLine(some.map((p) => p.target));
  if (straight(pairs)) return { solved: null, odd: null, trouble: 'line' };
  const all = solve(pairs);
  if (all.worst <= BAD) return { solved: all.solved, odd: null, trouble: null };
  // With three, any of them could be the wrong one.
  const without = pairs.map((odd) => ({ odd, rest: pairs.filter((p) => p !== odd) })).filter(({ rest }) => rest.length > 2 && !straight(rest));
  const [best, second] = without.map(({ odd, rest }) => ({ odd, ...solve(rest) })).sort((a, b) => a.worst - b.worst);
  if (best?.solved && best.worst <= GOOD * 2 && best.worst * 2 < (second?.worst ?? Infinity)) return { solved: best.solved, odd: best.odd.id, trouble: null };
  return { solved: all.solved, odd: null, trouble: 'mismatch' };
}

/** How far to look for the other surface, as shares of the splat: first far, then close. */
const REACHES = [0.06, 0.03, 0.015, 0.0075, 0.004] as const;
/** Splats that are looked at up close. More take longer and change nothing. */
const SAMPLES = 5000;
/** How much of the source has to lie on the target. */
const OVERLAP = 0.08;
/** Fainter and bigger splats are haze, not surface. */
const SOLID = 0.3;
const BIG = 0.02;
/** A fit that closes this much of the gap between the surfaces is right, even where the clicks were not. */
const SURE = 0.5;

function surface({ count, positions, scales, opacities }: SplatCloud, biggest: number, limit = Infinity): Vec3[] {
  const points: Vec3[] = [];
  const step = Math.max(1, count / limit);
  for (let k = 0; k < count; k += step) {
    const i = Math.floor(k) * 3;
    if (opacities[i / 3] >= SOLID && Math.max(scales[i], scales[i + 1], scales[i + 2]) <= biggest)
      points.push([positions[i], positions[i + 1], positions[i + 2]]);
  }
  return points;
}

export interface FineTuned {
  readonly transform: Sim3Transform;
  /** Share of the source that lies on the target. */
  readonly overlap: number;
  /** Why the fit stays as it was. */
  readonly kept: 'overlap' | 'worse' | null;
}

/**
 * Improves a fit where the splats overlap. `long` is the size of the target. Nearest points alone are easily
 * pleased, so splats that weren't used have the last word. The spots may only be pulled apart for a much better fit.
 */
export function fineTune(source: SplatCloud, target: SplatCloud, start: Sim3Transform, long: number, spots: readonly Spot[] = []): FineTuned {
  const ground = surface(target, long * BIG);
  const all = surface(source, (long * BIG) / start.scale, SAMPLES * 5);
  const near = nearestWithin(ground, long * REACHES[1]);
  const over = all.filter((p) => near(applySim3(start, p)) >= 0);
  const overlap = over.length / Math.max(1, all.length);
  if (overlap < OVERLAP || over.length < 200) return { transform: start, overlap, kept: 'overlap' };

  let transform = start;
  const used = over.filter((_, i) => i % 2 === 0);
  REACHES.forEach((share, i) => {
    const reach = long * share;
    // From afar, some of the splats will do.
    const step = Math.max(1, Math.floor(ground.length / (20_000 * 3 ** i)));
    const some = step > 1 ? ground.filter((_, k) => k % step === 0) : ground;
    transform = refineSim3Icp(used, some, transform, { reach, maxSamples: SAMPLES, maxIterations: 25 * (1 + i), tolerance: long * 1e-7 }).transform;
  });

  const others = over.filter((_, i) => i % 2 === 1);
  const reach = long * REACHES[2];
  const close = nearestWithin(ground, reach);
  const distance = (fit: Sim3Transform) =>
    others.reduce((sum, p) => {
      const moved = applySim3(fit, p);
      const found = close(moved);
      return sum + (found < 0 ? reach : normVec3(subVec3(moved, ground[found])));
    }, 0);
  const pairs = spots.filter(isPair);
  const pulled = (fit: Sim3Transform) => Math.max(0, ...pairs.map((p) => gap(fit, p)));
  const free = pairs.length ? spread(pairs.map((p) => p.target)).long * BAD : 0;
  const left = distance(transform) / distance(start);
  const better = left < SURE || (left < 0.99 && pulled(transform) <= Math.max(pulled(start) * 2, free));
  return better ? { transform, overlap, kept: null } : { transform: start, overlap, kept: 'worse' };
}
