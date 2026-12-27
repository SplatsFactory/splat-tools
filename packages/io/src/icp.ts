import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import { applySim3, solveSim3 } from './sim3';

export interface IcpRefineOptions {
  /** Maximum ICP iterations (default 15). */
  maxIterations?: number;
  /** Fraction of closest pairs kept as inliers each step (default 0.75). */
  trimFraction?: number;
  /** Stop when trimmed RMSE improvement falls below this delta (default 1e-5). */
  tolerance?: number;
  /** Max source samples evaluated per iteration (default 1200). */
  maxSamples?: number;
  /**
   * Points farther apart than this don't pair up. All of the target is searched then, however big, and
   * nothing is trimmed. A thinned target would pull the source together: its points are too far apart.
   */
  reach?: number;
}

export interface IcpRefineResult {
  transform: Sim3Transform;
  initialRmse: number;
  finalRmse: number;
  iterations: number;
  inlierCount: number;
  inlierRatio: number;
  improved: boolean;
}

function deterministicSubsample(points: readonly Vec3[], limit: number): Vec3[] {
  if (points.length <= limit) return [...points];
  const step = points.length / limit;
  const sampled: Vec3[] = [];
  for (let i = 0; i < limit; i += 1) {
    sampled.push(points[Math.floor(i * step)]);
  }
  return sampled;
}

function sqDist(a: Vec3, b: Vec3): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz;
}

interface Match {
  srcInliers: Vec3[];
  tgtInliers: Vec3[];
  trimmedRmse: number;
}

function matchAndTrim(source: readonly Vec3[], target: readonly Vec3[], transform: Sim3Transform, trimFraction: number): Match {
  const pairs: Array<{ src: Vec3; tgt: Vec3; d2: number }> = [];
  for (let i = 0; i < source.length; i += 1) {
    const srcPt = source[i];
    const moved = applySim3(transform, srcPt);
    let bestD2 = Infinity;
    let bestTarget = target[0];
    for (let j = 0; j < target.length; j += 1) {
      const d2 = sqDist(moved, target[j]);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestTarget = target[j];
      }
    }
    pairs.push({ src: srcPt, tgt: bestTarget, d2: bestD2 });
  }

  pairs.sort((a, b) => a.d2 - b.d2);
  const keepCount = Math.max(4, Math.min(pairs.length, Math.floor(pairs.length * trimFraction)));
  const kept = pairs.slice(0, keepCount);
  const meanSq = kept.reduce((acc, item) => acc + item.d2, 0) / kept.length;
  return {
    srcInliers: kept.map(item => item.src),
    tgtInliers: kept.map(item => item.tgt),
    trimmedRmse: Math.sqrt(meanSq)
  };
}

/** Cells from the middle to the edge of the reach. Smaller cells find near points sooner and miss slower. */
const RINGS = 4;

/** Finds the nearest of many points within `reach`, looking from the middle outward. -1 when there is none. */
export function nearestWithin(points: readonly Vec3[], reach: number): (at: Vec3) => number {
  const size = reach / RINGS;
  const mask = (1 << Math.max(8, Math.min(20, Math.ceil(Math.log2(points.length + 1))))) - 1;
  const cell = (v: number) => Math.floor(v / size);
  const slot = (x: number, y: number, z: number) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & mask;
  const slots = Uint32Array.from(points, ([x, y, z]) => slot(cell(x), cell(y), cell(z)));
  const starts = new Uint32Array(mask + 2);
  for (const s of slots) starts[s + 1] += 1;
  for (let s = 0; s <= mask; s += 1) starts[s + 1] += starts[s];
  const next = starts.slice();
  const order = new Uint32Array(points.length);
  const places = new Float64Array(points.length * 3);
  slots.forEach((s, i) => {
    order[next[s]] = i;
    places.set(points[i], next[s]++ * 3);
  });
  return ([px, py, pz]) => {
    let best = -1;
    let bestD2 = reach * reach;
    const [cx, cy, cz] = [cell(px), cell(py), cell(pz)];
    for (let ring = 0; ring <= RINGS; ring += 1) {
      // Nothing in this ring is closer than the rings within it.
      if (bestD2 <= (Math.max(0, ring - 1) * size) ** 2) break;
      for (let x = -ring; x <= ring; x += 1)
        for (let y = -ring; y <= ring; y += 1) {
          const step = Math.abs(x) === ring || Math.abs(y) === ring ? 1 : 2 * ring;
          for (let z = -ring; z <= ring; z += step) {
            const s = slot(cx + x, cy + y, cz + z);
            for (let k = starts[s]; k < starts[s + 1]; k += 1) {
              const [dx, dy, dz] = [places[k * 3] - px, places[k * 3 + 1] - py, places[k * 3 + 2] - pz];
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 < bestD2) [best, bestD2] = [order[k], d2];
            }
          }
        }
    }
    return best;
  };
}

/** Pairs within reach. Points without one count as if their pair were just out of reach. */
function matchWithin(source: readonly Vec3[], target: readonly Vec3[], nearest: (at: Vec3) => number, transform: Sim3Transform, reach: number): Match {
  const srcInliers: Vec3[] = [];
  const tgtInliers: Vec3[] = [];
  let sum = 0;
  for (const point of source) {
    const moved = applySim3(transform, point);
    const found = nearest(moved);
    if (found >= 0) {
      srcInliers.push(point);
      tgtInliers.push(target[found]);
    }
    sum += found >= 0 ? sqDist(moved, target[found]) : reach * reach;
  }
  return { srcInliers, tgtInliers, trimmedRmse: Math.sqrt(sum / source.length) };
}

/**
 * Trimmed point-to-point ICP fine alignment seeded by a coarse Sim3 transform.
 * Monotonically guarded: never returns a transform with worse trimmed RMSE than `initial`.
 */
export function refineSim3Icp(
  sourcePoints: readonly Vec3[],
  targetPoints: readonly Vec3[],
  initial: Sim3Transform,
  options: IcpRefineOptions = {}
): IcpRefineResult {
  const maxIterations = options.maxIterations ?? 15;
  const trimFraction = Math.min(1, Math.max(0.25, options.trimFraction ?? 0.75));
  const tolerance = options.tolerance ?? 1e-5;
  const maxSamples = options.maxSamples ?? 1200;
  const { reach } = options;

  if (sourcePoints.length < 4 || targetPoints.length < 4) {
    return {
      transform: initial,
      initialRmse: 0,
      finalRmse: 0,
      iterations: 0,
      inlierCount: 0,
      inlierRatio: 0,
      improved: false
    };
  }

  const src = deterministicSubsample(sourcePoints, maxSamples);
  const tgt = reach ? targetPoints : deterministicSubsample(targetPoints, maxSamples * 2);
  const nearest = reach ? nearestWithin(tgt, reach) : null;
  const matchAt = (transform: Sim3Transform) =>
    reach && nearest ? matchWithin(src, tgt, nearest, transform, reach) : matchAndTrim(src, tgt, transform, trimFraction);

  let current = initial;
  const firstMatch = matchAt(current);
  let match = firstMatch;
  const initialRmse = firstMatch.trimmedRmse;
  let bestRmse = initialRmse;
  let bestInlierCount = firstMatch.srcInliers.length;
  let iterations = 0;

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const solved = solveSim3(match.srcInliers, match.tgtInliers);
    if (!solved.ok) break;

    const candidateMatch = matchAt(solved.transform);
    iterations += 1;

    if (candidateMatch.trimmedRmse >= bestRmse) {
      break;
    }

    const delta = bestRmse - candidateMatch.trimmedRmse;
    current = solved.transform;
    match = candidateMatch;
    bestRmse = candidateMatch.trimmedRmse;
    bestInlierCount = candidateMatch.srcInliers.length;

    if (delta < tolerance) {
      break;
    }
  }

  return {
    transform: current,
    initialRmse,
    finalRmse: bestRmse,
    iterations,
    inlierCount: bestInlierCount,
    inlierRatio: bestInlierCount / src.length,
    improved: bestRmse < initialRmse - 1e-9
  };
}
