import type { SplatCloudForCollision } from './collisionHull';
import { scanExtent, type Point2, type ScanExtent } from './shore';

/**
 * What water runs down after it spills: the lip, the wall under it and the ground it lands on.
 * Read from the scan in columns side by side along the edge.
 */
export interface SpillWall {
  readonly columns: number;
  /** Length of the edge. */
  readonly length: number;
  /** x, y, z of the lip per column. */
  readonly lip: Float32Array;
  /** How far out from the marked edge the lip is, per column. */
  readonly offset: Float32Array;
  /** Direction the water falls, x and z per column. */
  readonly out: Float32Array;
  /** Height steps under the lip. Row 0 is the lip. */
  readonly rows: number;
  readonly step: number;
  /** How far out from the lip the wall is, per column and row. */
  readonly face: Float32Array;
  /** Height of the ground the water lands on, per column. */
  readonly foot: Float32Array;
}

/** Where something is relative to an edge: along it, out from it (away from the water), or null when past an end. */
export interface EdgeSpot {
  along: number;
  away: number;
}

export interface Edge {
  readonly points: readonly Point2[];
  /** Distance along the edge at each point. */
  readonly at: readonly number[];
  readonly length: number;
  /** 1 when the water falls to the right of the way the points run, -1 when to the left. */
  readonly side: 1 | -1;
}

/** Distance from a point to the nearest spot on an outline. */
export function distanceToOutline(outline: readonly (readonly [number, number])[], x: number, z: number): number {
  let best = Infinity;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [ax, az] = outline[j];
    const [dx, dz] = [outline[i][0] - ax, outline[i][1] - az];
    const run = dx * dx + dz * dz;
    const t = run > 0 ? Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / run)) : 0;
    best = Math.min(best, (ax + dx * t - x) ** 2 + (az + dz * t - z) ** 2);
  }
  return Math.sqrt(best);
}

export function insideOutline(outline: readonly (readonly [number, number])[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [ax, az] = outline[i];
    const [bx, bz] = outline[j];
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

/** `insideOutline` for many points. Each one is only held against the few edges that pass its z. */
export function insideTest(outline: readonly (readonly [number, number])[]): (x: number, z: number) => boolean {
  let [low, high] = [Infinity, -Infinity];
  for (const [, z] of outline) [low, high] = [Math.min(low, z), Math.max(high, z)];
  const bands = Array.from(outline, (): (readonly [number, number])[][] => []);
  const bandOf = (z: number) => Math.min(bands.length - 1, Math.floor(((z - low) / (high - low)) * bands.length));
  if (high > low) {
    outline.forEach((a, i) => {
      const b = outline[(i || outline.length) - 1];
      for (let k = bandOf(Math.min(a[1], b[1])); k <= bandOf(Math.max(a[1], b[1])); k++) bands[k].push([a, b]);
    });
  }
  return (x, z) => {
    if (!(z >= low && z < high)) return false;
    let inside = false;
    for (const [[ax, az], [bx, bz]] of bands[bandOf(z)]) if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
    return inside;
  };
}

/** An edge of `outline` that knows which side is water. */
export function edgeOf(points: readonly Point2[], outline: readonly Point2[]): Edge {
  const at = [0];
  for (let k = 1; k < points.length; k++) at.push(at[k - 1] + Math.hypot(points[k][0] - points[k - 1][0], points[k][1] - points[k - 1][1]));
  const length = at[at.length - 1];
  let vote = 0;
  for (let k = 1; k < points.length; k++) {
    const [a, b] = [points[k - 1], points[k]];
    const run = at[k] - at[k - 1] || 1e-9;
    const reach = length * 0.02;
    const [mx, mz] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const [rx, rz] = [(-(b[1] - a[1]) / run) * reach, ((b[0] - a[0]) / run) * reach];
    if (insideOutline(outline, mx - rx, mz - rz)) vote += run;
    if (insideOutline(outline, mx + rx, mz + rz)) vote -= run;
  }
  return { points, at, length, side: vote >= 0 ? 1 : -1 };
}

/** Nearest spot on an edge. Writes to `out` and returns false when it lies past an end. */
export function edgeSpot(edge: Edge, x: number, z: number, out: EdgeSpot): boolean {
  const { points, at, side } = edge;
  let best = Infinity;
  let within = false;
  for (let k = 1; k < points.length; k++) {
    const [ax, az] = points[k - 1];
    const dx = points[k][0] - ax;
    const dz = points[k][1] - az;
    const run = at[k] - at[k - 1];
    if (run < 1e-9) continue;
    const raw = ((x - ax) * dx + (z - az) * dz) / (run * run);
    const t = Math.min(1, Math.max(0, raw));
    const px = x - ax - dx * t;
    const pz = z - az - dz * t;
    const d2 = px * px + pz * pz;
    if (d2 >= best) continue;
    best = d2;
    out.along = at[k - 1] + run * t;
    out.away = Math.sqrt(d2) * Math.sign((-dz * px + dx * pz) * side || 1);
    within = !((k === 1 && raw < 0) || (k === points.length - 1 && raw > 1));
  }
  return within;
}

/** Point and direction out at a distance along an edge, with corners rounded over `soften`. */
export function edgeAt(edge: Edge, along: number, soften: number): { x: number; z: number; ox: number; oz: number } {
  const pointAt = (s: number): Point2 => {
    const { points, at } = edge;
    const v = Math.min(edge.length, Math.max(0, s));
    let k = 1;
    while (k < points.length - 1 && at[k] < v) k++;
    const t = (v - at[k - 1]) / Math.max(1e-9, at[k] - at[k - 1]);
    return [points[k - 1][0] + (points[k][0] - points[k - 1][0]) * t, points[k - 1][1] + (points[k][1] - points[k - 1][1]) * t];
  };
  const [x, z] = pointAt(along);
  const a = pointAt(along - soften);
  const b = pointAt(along + soften);
  const run = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return { x, z, ox: (-(b[1] - a[1]) / run) * edge.side, oz: ((b[0] - a[0]) / run) * edge.side };
}

const COLUMNS = 512;
const ROWS = 48;
/** Columns the scan is read in. Coarser than what comes out, so each one sees enough splats. */
const READ = 40;
const MIN_OPACITY = 0.2;
/** Width of a step outward as a share of the scan. */
const STEP_OUT = 1 / 900;
/** Steepest lean either way, in meters out per meter down. */
const LEAN_OUT = 0.7;
const LEAN_IN = 0.25;

/** Reads the wall under a spill edge. `level` is the height of the still water behind it. */
export function readSpillWall(
  cloud: SplatCloudForCollision,
  edge: Edge,
  level: number,
  extent: ScanExtent = scanExtent(cloud)
): SpillWall {
  const { long } = extent;
  const { count, positions, scales, opacities } = cloud;
  const reach = Math.max(long * 0.03, Math.min(long * 0.09, (level - extent.min[1]) * 0.6));
  const w = long * STEP_OUT;
  const back = Math.ceil((long * 0.012) / w);
  const bins = back + Math.ceil(reach / w);
  let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const [x, z] of edge.points) {
    minX = Math.min(minX, x - reach);
    maxX = Math.max(maxX, x + reach);
    minZ = Math.min(minZ, z - reach);
    maxZ = Math.max(maxZ, z + reach);
  }

  // Splats near the edge as (column, distance out, height).
  const near: number[] = [];
  const spot: EdgeSpot = { along: 0, away: 0 };
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (opacities[i] < MIN_OPACITY || x < minX || x > maxX || z < minZ || z > maxZ || y > level + long * 0.01) continue;
    const s = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]].sort((a, b) => a - b);
    if (s[2] > long * 0.02) continue;
    if (!edgeSpot(edge, x, z, spot) || spot.away < -back * w || spot.away >= reach) continue;
    near.push(Math.min(READ - 1, Math.floor((spot.along / edge.length) * READ)), spot.away, y, opacities[i] * Math.min(1, (s[1] * s[2]) / (w * w)));
  }
  const heights: number[] = [];
  for (let k = 0; k < near.length; k += 4) if (near[k + 1] > 0) heights.push(near[k + 2]);
  heights.sort((a, b) => a - b);
  const lowest = heights.length > 20 ? heights[Math.floor(heights.length * 0.01)] : level - long * 0.05;
  const step = Math.max(long * 0.001, (level - lowest) / (ROWS - 1));

  const mass = new Float32Array(READ * ROWS * bins);
  for (let k = 0; k < near.length; k += 4) {
    const row = Math.round((level - near[k + 2]) / step);
    if (row >= ROWS) continue;
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(near[k + 1] / w) + back));
    mass[(near[k] * ROWS + Math.max(0, row)) * bins + bin] += near[k + 3];
  }
  // Read each spot together with its neighbors: scans are patchy up close.
  const seen = blur(blur(blur(mass, 1, bins, 2), bins, ROWS, 1), ROWS * bins, READ, 1);

  // Follow the wall down from the lip, one row at a time.
  const face = new Float32Array(READ * ROWS);
  const foot = new Float32Array(READ);
  for (let c = 0; c < READ; c++) {
    const at = (row: number, bin: number) => (bin < 0 || bin >= bins ? 0 : seen[(c * ROWS + row) * bins + bin]);
    let bin = back;
    let best = 0;
    for (let b = Math.floor(back * 0.3); b < back * 2.2; b++) {
      const m = at(1, b) + at(2, b) + at(3, b);
      if (m > best) [best, bin] = [m, b];
    }
    let typical = best / 3;
    let position = bin;
    let lastSeen = 0;
    for (let row = 0; row < ROWS; row++) {
      const missed = row - lastSeen + 1;
      const lo = Math.round(position - Math.max(1, (LEAN_IN * step * missed) / w));
      const hi = Math.round(position + Math.max(1, (LEAN_OUT * step * missed) / w));
      let sum = 0;
      let mean = 0;
      for (let b = lo; b <= hi; b++) {
        sum += at(row, b);
        mean += at(row, b) * b;
      }
      if (sum > typical * 0.15) {
        position += (mean / sum - position) * 0.45;
        typical += (sum / (hi - lo + 1) - typical) * 0.1;
        lastSeen = row;
      }
      face[c * ROWS + row] = (position - back + 0.5) * w;
    }
    // Ground is whatever lies in front of the wall without a break, from the bottom up. Spray and
    // branches hang in the air above it.
    const front = (row: number) => {
      const from = Math.round(face[c * ROWS + row] / w) + back + Math.ceil((long * 0.0045) / w);
      let sum = 0;
      for (let b = from; b < from + Math.ceil((long * 0.012) / w); b++) sum += at(row, b);
      return sum;
    };
    const lying = Array.from({ length: ROWS }, (_, r) => front(r));
    const enough = [...lying].sort((a, b) => b - a)[Math.floor(ROWS * 0.12)] * 0.25;
    let row = ROWS - 1;
    while (row > 0 && lying[row] <= enough) row--;
    while (row > 0 && Math.max(lying[row - 1], lying[Math.max(0, row - 2)]) > enough) row--;
    foot[c] = level - row * step;
  }
  const calmFoot = median(foot, 3);

  const out: SpillWall = {
    columns: COLUMNS,
    length: edge.length,
    lip: new Float32Array(COLUMNS * 3),
    offset: new Float32Array(COLUMNS),
    out: new Float32Array(COLUMNS * 2),
    rows: ROWS,
    step,
    face: new Float32Array(COLUMNS * ROWS),
    foot: new Float32Array(COLUMNS)
  };
  for (let k = 0; k < COLUMNS; k++) {
    const along = ((k + 0.5) / COLUMNS) * edge.length;
    const p = edgeAt(edge, along, edge.length * 0.04);
    const g = Math.min(READ - 1.001, Math.max(0, ((k + 0.5) / COLUMNS) * READ - 0.5));
    const c = Math.floor(g);
    const t = g - c;
    const mix = (from: Float32Array, i: number, j: number) => from[i] + (from[j] - from[i]) * t;
    const lipOut = mix(face, c * ROWS, (c + 1) * ROWS);
    out.offset[k] = lipOut;
    out.lip.set([p.x + p.ox * lipOut, level, p.z + p.oz * lipOut], k * 3);
    out.out.set([p.ox, p.oz], k * 2);
    for (let row = 0; row < ROWS; row++) out.face[k * ROWS + row] = mix(face, c * ROWS + row, (c + 1) * ROWS + row) - lipOut;
    out.foot[k] = mix(calmFoot, c, c + 1);
  }
  return out;
}

/** A spill edge and the wall under it. */
export interface Spill {
  readonly edge: Edge;
  readonly wall: SpillWall;
}

export function columnAt(wall: SpillWall, along: number): number {
  return Math.min(wall.columns - 1, Math.max(0, Math.floor((along / wall.length) * wall.columns)));
}

/** Tallest fall along the edge. */
export function dropHeight(wall: SpillWall): number {
  let most = 0;
  for (let k = 0; k < wall.columns; k++) most = Math.max(most, wall.lip[k * 3 + 1] - wall.foot[k]);
  return most;
}

/** Wall distance out from the lip at a depth under it. */
export function faceAt(wall: SpillWall, column: number, under: number): number {
  const g = Math.min(wall.rows - 1.001, Math.max(0, under / wall.step));
  const row = Math.floor(g);
  const a = wall.face[column * wall.rows + row];
  return a + (wall.face[column * wall.rows + row + 1] - a) * (g - row);
}

/** Running average along one axis of a packed grid: `stride` apart, `run` long. */
function blur(from: Float32Array, stride: number, run: number, reach: number): Float32Array {
  const to = new Float32Array(from.length);
  for (let i = 0; i < from.length; i++) {
    const k = Math.floor(i / stride) % run;
    let sum = 0;
    let n = 0;
    for (let d = -reach; d <= reach; d++) {
      if (k + d < 0 || k + d >= run) continue;
      sum += from[i + d * stride];
      n++;
    }
    to[i] = sum / n;
  }
  return to;
}

function median(from: Float32Array, reach: number): Float32Array {
  return from.map((_, k) => {
    const near = [...from.subarray(Math.max(0, k - reach), k + reach + 1)].sort((a, b) => a - b);
    return near[near.length >> 1];
  });
}
