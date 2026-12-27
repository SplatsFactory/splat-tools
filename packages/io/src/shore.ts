import type { SplatCloudForCollision } from './collisionHull';

export type Point2 = [number, number];

/** A scan's extent without its stray splats. */
export interface ScanExtent {
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  /** Longest side. Every tolerance below is a share of it, so scans of any size read alike. */
  readonly long: number;
}

export interface Shore {
  /** Outline of the water seen from above, `[x, z]` in order. */
  readonly outline: Point2[];
  /** Height of the still surface. */
  readonly level: number;
  /** The stretch of the outline where the ground falls away behind it, in outline order. */
  readonly spill: Point2[] | null;
}

/** Fainter splats are haze, reflections and glare. */
const MIN_OPACITY = 0.2;
/** Cells along the scan's longest side. */
const CELLS = 222;
/** Bigger splats than this share of the scan are haze too. */
const HAZE = 0.02;
/** Anything this far over the water stands on the shore. */
const BANK = 0.0068;
const BANK_TOP = 0.14;
/** Anything this far under the water is ground that the water falls to. */
const DROP = 0.0085;
/** Share of directions that must meet the shore, so water does not run off where the scan ends. */
const ENCLOSED = 0.66;
const DIRECTIONS = 24;
/**
 * A shorter edge than this is a gap in the scan, not a spill. It is a share of the side of a square as big as the water,
 * because a ragged shore can be many times longer than a smooth one. A round pond spills over a 20th of its outline or more.
 */
const LEAST_SPILL = 0.22;
/** Share of the water that must be left once narrow gaps are closed. With less, the water is just narrow. */
const MOST = 0.6;
/** Cells the water reaches in under the bank, which then hides its edge. */
const TUCK = 3;

export function scanExtent(cloud: SplatCloudForCollision, trim = 0.005): ScanExtent {
  const { count, positions, opacities } = cloud;
  const step = Math.max(1, Math.floor(count / 200_000));
  const min: [number, number, number] = [0, 0, 0];
  const max: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    const seen: number[] = [];
    for (let i = 0; i < count; i += step) {
      const v = positions[i * 3 + axis];
      if (opacities[i] >= MIN_OPACITY && Number.isFinite(v)) seen.push(v);
    }
    const sorted = Float32Array.from(seen).sort();
    if (sorted.length === 0) continue;
    min[axis] = sorted[Math.round(trim * (sorted.length - 1))];
    max[axis] = sorted[Math.round((1 - trim) * (sorted.length - 1))];
  }
  return { min, max, long: Math.max(1e-3, max[0] - min[0], max[1] - min[1], max[2] - min[2]) };
}

/**
 * Finds the water around a point on it: out to whatever stands higher, to where the ground drops
 * away, and to where the scan ends. Returns null when the point is not on open water.
 */
export function findShore(cloud: SplatCloudForCollision, at: readonly [number, number, number], extent = scanExtent(cloud)): Shore | null {
  const { long } = extent;
  const g = long / CELLS;
  const x0 = extent.min[0] - g * 4;
  const z0 = extent.min[2] - g * 4;
  const nx = Math.ceil((extent.max[0] - extent.min[0]) / g) + 8;
  const nz = Math.ceil((extent.max[2] - extent.min[2]) / g) + 8;
  const size = nx * nz;
  const level = at[1];
  const bank = new Uint16Array(size);
  const surface = new Uint16Array(size);
  const ground = new Uint16Array(size);
  const { count, positions, scales, opacities } = cloud;
  for (let i = 0; i < count; i++) {
    if (opacities[i] < MIN_OPACITY || Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]) > long * HAZE) continue;
    const u = Math.floor((positions[i * 3] - x0) / g);
    const v = Math.floor((positions[i * 3 + 2] - z0) / g);
    if (u < 0 || v < 0 || u >= nx || v >= nz) continue;
    const over = positions[i * 3 + 1] - level;
    if (over > long * BANK_TOP) continue;
    const c = v * nx + u;
    if (over > long * BANK) bank[c]++;
    else if (over > -long * DROP) surface[c]++;
    else ground[c]++;
  }
  const isBank = (c: number) => bank[c] >= 2;
  const isDrop = (c: number) => surface[c] === 0 && ground[c] >= 2;
  const wall = new Uint8Array(size);
  for (let c = 0; c < size; c++) wall[c] = isBank(c) || isDrop(c) ? 1 : 0;
  closeGaps(wall, nx, nz);

  const start = Math.floor((at[2] - z0) / g) * nx + Math.floor((at[0] - x0) / g);
  if (!(start >= 0 && start < size)) return null;
  const first = nearestOpen(wall, nx, nz, start, 4);
  if (first < 0) return null;
  const enough = Math.ceil(DIRECTIONS * ENCLOSED);
  const enclosed = (c: number) => {
    let met = 0;
    for (let k = 0; k < DIRECTIONS && met < enough && met + DIRECTIONS - k >= enough; k++) {
      const a = (k / DIRECTIONS) * Math.PI * 2;
      const [du, dv] = [Math.cos(a), Math.sin(a)];
      let u = (c % nx) + 0.5;
      let v = Math.floor(c / nx) + 0.5;
      while (u >= 0 && v >= 0 && u < nx && v < nz) {
        if (wall[Math.floor(v) * nx + Math.floor(u)]) {
          met++;
          break;
        }
        u += du;
        v += dv;
      }
    }
    return met >= enough;
  };
  const reached = new Uint8Array(size);
  const queue = [first];
  reached[first] = 1;
  let onBorder = false;
  for (let head = 0; head < queue.length; head++) {
    const c = queue[head];
    for (const nb of neighbors(c, nx, nz)) {
      if (nb < 0) {
        onBorder = true;
        continue;
      }
      if (reached[nb] || wall[nb] || !enclosed(nb)) continue;
      reached[nb] = 1;
      queue.push(nb);
    }
  }
  if (queue.length < 12 || (onBorder && queue.length > size * 0.7)) return null;
  const { wet, seed } = withoutPockets(reached, queue, wall, first, nx, nz);

  // Tuck the edge in under the bank, never out over a drop.
  for (let pass = 0; pass < TUCK; pass++) {
    const from = wet.slice();
    for (let c = 0; c < size; c++) {
      if (from[c] || isDrop(c) || !isBank(c)) continue;
      if (neighbors(c, nx, nz).some((nb) => nb >= 0 && from[nb] === 1)) wet[c] = 1;
    }
  }
  fillHoles(wet, nx, nz);

  const path = smooth(trace(wet, nx, nz, seed));
  const drop = dropStretch(path, wet, isDrop, nx, nz);
  // The spill keeps its curve. The banks only need enough points to drag.
  const edge = drop && simplifyLine(drop.edge, 0.3);
  const cells = drop && edge ? [...edge, ...simplifyLine([edge[edge.length - 1], ...drop.rest, edge[0]], 1.4).slice(1, -1)] : simplify(path, 1.4);
  if (cells.length < 3) return null;
  const toWorld = ([u, v]: Point2): Point2 => [x0 + u * g, z0 + v * g];
  return { outline: cells.map(toWorld), level, spill: edge && edge.map(toWorld) };
}

function neighbors(c: number, nx: number, nz: number): number[] {
  const u = c % nx;
  return [u > 0 ? c - 1 : -1, u < nx - 1 ? c + 1 : -1, c >= nx ? c - nx : -1, c < nx * (nz - 1) ? c + nx : -1];
}

/** Joins shore cells up to two cells apart, so water does not slip between two trees. */
function closeGaps(mask: Uint8Array, nx: number, nz: number): void {
  const from = mask.slice();
  for (let v = 1; v < nz - 2; v++) {
    for (let u = 1; u < nx - 2; u++) {
      const c = v * nx + u;
      if (from[c]) continue;
      const across = (step: number) => from[c - step] && (from[c + step] || from[c + 2 * step]);
      const [d1, d2] = [nx + 1, nx - 1];
      if (across(1) || across(nx) || (from[c - d1] && from[c + d1]) || (from[c - d2] && from[c + d2])) mask[c] = 1;
    }
  }
}

/** Leaves out what the water only reaches through a gap of one or two cells, such as the hollow behind a wall. */
function withoutPockets(reached: Uint8Array, cells: readonly number[], wall: Uint8Array, first: number, nx: number, nz: number): { wet: Uint8Array; seed: number } {
  const narrow = new Uint8Array(wall.length).fill(1);
  for (const c of cells) narrow[c] = neighbors(c, nx, nz).some((nb) => nb >= 0 && wall[nb]) ? 1 : 0;
  const all = { wet: reached, seed: first };
  const seed = nearestOpen(narrow, nx, nz, first, 4);
  if (seed < 0) return all;
  const wet = new Uint8Array(wall.length);
  const queue = [seed];
  wet[seed] = 1;
  for (let head = 0; head < queue.length; head++) {
    for (const nb of neighbors(queue[head], nx, nz)) {
      if (nb < 0 || wet[nb] || !reached[nb]) continue;
      wet[nb] = 1;
      // The last cell before the shore is wet too, but leads nowhere.
      if (!narrow[nb]) queue.push(nb);
    }
  }
  return wet.reduce((sum, w) => sum + w, 0) < cells.length * MOST ? all : { wet, seed };
}

function nearestOpen(wall: Uint8Array, nx: number, nz: number, at: number, reach: number): number {
  const [u, v] = [at % nx, Math.floor(at / nx)];
  for (let r = 0; r <= reach; r++) {
    for (let b = Math.max(0, v - r); b <= Math.min(nz - 1, v + r); b++) {
      for (let a = Math.max(0, u - r); a <= Math.min(nx - 1, u + r); a++) {
        if (Math.max(Math.abs(a - u), Math.abs(b - v)) === r && !wall[b * nx + a]) return b * nx + a;
      }
    }
  }
  return -1;
}

/** Makes islands part of the water: whatever stands there pokes through by itself. */
function fillHoles(mask: Uint8Array, nx: number, nz: number): void {
  const outside = new Uint8Array(nx * nz);
  const queue: number[] = [];
  const visit = (c: number) => {
    if (outside[c] || mask[c]) return;
    outside[c] = 1;
    queue.push(c);
  };
  for (let u = 0; u < nx; u++) [u, (nz - 1) * nx + u].forEach(visit);
  for (let v = 0; v < nz; v++) [v * nx, v * nx + nx - 1].forEach(visit);
  for (let head = 0; head < queue.length; head++) for (const nb of neighbors(queue[head], nx, nz)) if (nb >= 0) visit(nb);
  for (let c = 0; c < mask.length; c++) if (!outside[c]) mask[c] = 1;
}

/** Follows the border of the wet cells around `inside`, along cell corners, with water on the left. */
function trace(mask: Uint8Array, nx: number, nz: number, inside: number): Point2[] {
  const wet = (u: number, v: number) => u >= 0 && v >= 0 && u < nx && v < nz && mask[v * nx + u] === 1;
  // Walk left to the edge of the water, which is on the outer border now that holes are filled.
  let u = inside % nx;
  const v = Math.floor(inside / nx);
  while (wet(u - 1, v)) u--;
  let at: Point2 = [u, v];
  const first: Point2 = [u, v];
  let dir = 1; // 0 +u, 1 +v, 2 -u, 3 -v. Down the left side of the first cell.
  const step: Point2[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  // Cells ahead of a corner, on the water side and on the far side, for each direction.
  const waterSide: Point2[] = [[0, -1], [0, 0], [-1, 0], [-1, -1]];
  const farSide: Point2[] = [[0, 0], [-1, 0], [-1, -1], [0, -1]];
  const path: Point2[] = [];
  do {
    path.push(at);
    at = [at[0] + step[dir][0], at[1] + step[dir][1]];
    const on = ([a, b]: Point2) => wet(at[0] + a, at[1] + b);
    if (on(farSide[dir])) dir = (dir + 1) % 4;
    else if (!on(waterSide[dir])) dir = (dir + 3) % 4;
  } while ((at[0] !== first[0] || at[1] !== first[1]) && path.length < mask.length * 4);
  return path;
}

/** Takes the staircase out of a path along cell corners. */
function smooth(path: Point2[]): Point2[] {
  let out = path;
  for (let pass = 0; pass < 8; pass++) {
    const from = out;
    const n = from.length;
    out = from.map((p, k): Point2 => {
      const [a, b] = [from[(k + n - 1) % n], from[(k + 1) % n]];
      return [(a[0] + p[0] * 2 + b[0]) / 4, (a[1] + p[1] * 2 + b[1]) / 4];
    });
  }
  return out;
}

/** Drops points that a straight line already covers to within `tolerance`. Keeps both ends. */
export function simplifyLine(points: readonly Point2[], tolerance: number): Point2[] {
  if (points.length < 3) return [...points];
  const [a, b] = [points[0], points[points.length - 1]];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  let worst = 0;
  let at = 0;
  for (let k = 1; k < points.length - 1; k++) {
    const [px, pz] = points[k];
    const away =
      length > 1e-9
        ? Math.abs((b[0] - a[0]) * (a[1] - pz) - (a[0] - px) * (b[1] - a[1])) / length
        : Math.hypot(px - a[0], pz - a[1]);
    if (away > worst) [worst, at] = [away, k];
  }
  if (worst <= tolerance) return [a, b];
  return [...simplifyLine(points.slice(0, at + 1), tolerance).slice(0, -1), ...simplifyLine(points.slice(at), tolerance)];
}

/** `simplifyLine` for a closed outline. */
export function simplify(outline: readonly Point2[], tolerance: number): Point2[] {
  return outline.length < 4 ? [...outline] : simplifyLine([...outline, outline[0]], tolerance).slice(0, -1);
}

/** Splits an outline at its longest run with a drop close behind: that run, and everything else. */
function dropStretch(
  path: Point2[],
  wet: Uint8Array,
  isDrop: (c: number) => boolean,
  nx: number,
  nz: number
): { edge: Point2[]; rest: Point2[] } | null {
  const n = path.length;
  const ahead = 4;
  const falls = path.map((_, k) => {
    // Outward, across the way the outline runs here.
    const [p, a, b] = [path[k], path[(k + n - ahead) % n], path[(k + ahead) % n]];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const out: Point2 = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    let hits = 0;
    for (const away of [1.5, 2.5, 3.5, 4.5]) {
      const u = Math.floor(p[0] + out[0] * away);
      const v = Math.floor(p[1] + out[1] * away);
      if (u >= 0 && v >= 0 && u < nx && v < nz && !wet[v * nx + u] && isDrop(v * nx + u)) hits++;
    }
    return hits >= 2;
  });
  // A post or a tree in front of the drop does not end the spill.
  const bridged = falls.map((f, k) => {
    if (f) return true;
    let before = false;
    let after = false;
    for (let r = 1; r <= 6; r++) {
      before ||= falls[(k + n - r) % n];
      after ||= falls[(k + r) % n];
    }
    return before && after;
  });
  const least = Math.max(6, LEAST_SPILL * Math.sqrt(wet.reduce((sum, w) => sum + w, 0)));
  let best: { edge: Point2[]; rest: Point2[] } | null = null;
  for (let k = 0; k < n; k++) {
    if (!bridged[k] || bridged[(k + n - 1) % n]) continue;
    let run = 0;
    while (run < n && bridged[(k + run) % n]) run++;
    if (run < least || (best && run <= best.edge.length)) continue;
    const turned = [...path.slice(k), ...path.slice(0, k)];
    best = { edge: turned.slice(0, run), rest: turned.slice(run) };
  }
  return best;
}
