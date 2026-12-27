import { decodeTrimeshBuffers, queryColliderSignedDistance, resolveColliderQuaternion, type ColliderEntryV1, type Vec3 } from '@splat-tools/contracts';
import { turnPoint } from '@splat-tools/io';

/** A ball that was dropped. Changed in place on every step. */
export interface Ball {
  readonly at: Vec3;
  readonly speed: Vec3;
  /** Seconds it has hardly moved. */
  still: number;
}

/** Speed kept straight up after a bounce, and along the ground. */
const BOUNCE = 0.58;
const SLIDE = 0.985;
const REST_SECONDS = 0.6;
/** A mesh from a file can reach much further than the splat does. */
const MOST_CELLS = 2_000_000;

/** The shell and the meshes that came with a file, as one list of triangles. */
function joined(positions: Float32Array, indices: Uint32Array, meshes: readonly ColliderEntryV1[]): [Float32Array, Uint32Array] {
  const [points, corners] = [[positions], [indices]];
  let count = positions.length / 3;
  for (const e of meshes) {
    const form = e.mesh && decodeTrimeshBuffers(e.mesh);
    if (!form) continue;
    const turn = resolveColliderQuaternion(e);
    const placed = new Float32Array(form.positions.length);
    for (let i = 0; i < placed.length; i += 3) {
      const at = turnPoint(turn, e.dimensions.map((size, k) => size * form.positions[i + k]) as Vec3);
      placed.set(at.map((v, k) => v + e.position[k]), i);
    }
    const from = count;
    points.push(placed);
    corners.push(form.indices.map((n) => n + from));
    count += placed.length / 3;
  }
  if (points.length === 1) return [positions, indices];
  const all: [Float32Array, Uint32Array] = [new Float32Array(count * 3), new Uint32Array(corners.reduce((sum, c) => sum + c.length, 0))];
  let [p, c] = [0, 0];
  points.forEach((part, k) => {
    all[0].set(part, p);
    all[1].set(corners[k], c);
    p += part.length;
    c += corners[k].length;
  });
  return all;
}

/** Triangles sorted into a grid, so a ball only looks at the ones around it. */
export class Ground {
  private readonly low: Vec3 = [Infinity, Infinity, Infinity];
  private readonly size: Vec3 = [1, 1, 1];
  private readonly first: Uint32Array;
  private readonly sorted: Uint32Array;
  /** Below this a ball is gone. */
  readonly bottom: number;
  private readonly positions: Float32Array;
  private readonly indices: Uint32Array;
  private readonly shapes: readonly ColliderEntryV1[];
  private readonly cell: number;

  constructor(
    shell: Float32Array,
    triangles: Uint32Array,
    cell: number,
    /** Shapes placed by hand, and what else came with a file. */
    entries: readonly ColliderEntryV1[] = []
  ) {
    const [positions, indices] = joined(shell, triangles, entries.filter((e) => e.kind === 'trimesh'));
    const shapes = entries.filter((e) => e.kind !== 'trimesh');
    [this.positions, this.indices, this.shapes] = [positions, indices, shapes];
    const high: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i++) {
      const k = i % 3;
      if (positions[i] < this.low[k]) this.low[k] = positions[i];
      if (positions[i] > high[k]) high[k] = positions[i];
    }
    if (!positions.length) this.low.fill(0);
    this.bottom = Math.min(this.low[1], ...shapes.map((s) => s.position[1])) - cell * 20;
    const cells = () => high.reduce((n, top, k) => n * (Math.floor((top - this.low[k]) / cell) + 1), 1);
    while (positions.length && cells() > MOST_CELLS) cell *= 2;
    this.cell = cell;
    if (positions.length) for (let k = 0; k < 3; k++) this.size[k] = Math.floor((high[k] - this.low[k]) / cell) + 1;
    // Two passes: count what falls in each cell, then fill them in.
    this.first = new Uint32Array(this.size[0] * this.size[1] * this.size[2] + 1);
    for (let t = 0; t < indices.length; t += 3) this.each(t, (c) => this.first[c + 1]++);
    for (let c = 1; c < this.first.length; c++) this.first[c] += this.first[c - 1];
    const next = this.first.slice();
    this.sorted = new Uint32Array(this.first[this.first.length - 1]);
    for (let t = 0; t < indices.length; t += 3) this.each(t, (c) => (this.sorted[next[c]++] = t));
  }

  private each(t: number, act: (cell: number) => void): void {
    const { positions: p, indices } = this;
    const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
    const box = [0, 1, 2].map((k) => [Math.min(p[a + k], p[b + k], p[c + k]), Math.max(p[a + k], p[b + k], p[c + k])]);
    this.cells(box, act);
  }

  private cells(box: number[][], act: (cell: number) => void): void {
    const { low, size, cell } = this;
    const [x, y, z] = box.map(([from, to], k) => [
      Math.max(0, Math.floor((from - low[k]) / cell)),
      Math.min(size[k] - 1, Math.floor((to - low[k]) / cell))
    ]);
    for (let i = x[0]; i <= x[1]; i++)
      for (let j = y[0]; j <= y[1]; j++) for (let k = z[0]; k <= z[1]; k++) act((k * size[1] + j) * size[0] + i);
  }

  /** The closest solid thing within `reach`: how far, and the way out. */
  nearest(at: Vec3, reach: number): { readonly far: number; readonly out: Vec3 } | null {
    const { positions: p, indices, first, sorted } = this;
    let far = reach;
    let out: Vec3 | null = null;
    this.cells(at.map((v) => [v - reach, v + reach]), (cell) => {
      for (let n = first[cell]; n < first[cell + 1]; n++) {
        const t = sorted[n];
        const near = closest(at, p, indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3);
        const away: Vec3 = [at[0] - near[0], at[1] - near[1], at[2] - near[2]];
        const d = Math.hypot(...away);
        if (d >= far || d < 1e-9) continue;
        far = d;
        out = [away[0] / d, away[1] / d, away[2] / d];
      }
    });
    for (const shape of this.shapes) {
      const d = queryColliderSignedDistance(at, shape);
      if (d >= far) continue;
      const h = reach * 0.01;
      const slope = [0, 1, 2].map((k) => {
        const [a, b]: Vec3[] = [[...at], [...at]];
        a[k] += h;
        b[k] -= h;
        return queryColliderSignedDistance(a, shape) - queryColliderSignedDistance(b, shape);
      });
      const size = Math.hypot(...slope);
      if (size < 1e-12) continue;
      far = d;
      out = slope.map((v) => v / size) as Vec3;
    }
    return out && { far, out };
  }
}

/** The point of a triangle closest to `q`. */
function closest(q: Vec3, p: Float32Array, a: number, b: number, c: number): Vec3 {
  const [ax, ay, az] = [p[a], p[a + 1], p[a + 2]];
  const [ux, uy, uz] = [p[b] - ax, p[b + 1] - ay, p[b + 2] - az];
  const [vx, vy, vz] = [p[c] - ax, p[c + 1] - ay, p[c + 2] - az];
  const [wx, wy, wz] = [q[0] - ax, q[1] - ay, q[2] - az];
  const at = (u: number, v: number): Vec3 => [ax + ux * u + vx * v, ay + uy * u + vy * v, az + uz * u + vz * v];
  const uu = ux * ux + uy * uy + uz * uz;
  const uv = ux * vx + uy * vy + uz * vz;
  const vv = vx * vx + vy * vy + vz * vz;
  const wu = wx * ux + wy * uy + wz * uz;
  const wv = wx * vx + wy * vy + wz * vz;
  const area = uu * vv - uv * uv;
  if (area > 1e-18) {
    const [s, t] = [(vv * wu - uv * wv) / area, (uu * wv - uv * wu) / area];
    if (s >= 0 && t >= 0 && s + t <= 1) return at(s, t);
  }
  // Outside the triangle: the closest point is on one of its three sides.
  const share = (n: number, d: number) => (d > 0 ? Math.min(1, Math.max(0, n / d)) : 0);
  const k = share(wv - wu + uu - uv, uu + vv - 2 * uv);
  const sides = [at(share(wu, uu), 0), at(0, share(wv, vv)), at(1 - k, k)];
  const far = sides.map((s) => (s[0] - q[0]) ** 2 + (s[1] - q[1]) ** 2 + (s[2] - q[2]) ** 2);
  return sides[far.indexOf(Math.min(...far))];
}

/** Lets balls of one size fall and bounce for `dt` seconds. Returns the ones that are still there. */
export function bounce(balls: readonly Ball[], ground: Ground, radius: number, gravity: number, dt: number): Ball[] {
  const fastest = Math.max(0, ...balls.map((b) => Math.hypot(...b.speed))) + gravity * dt;
  // Never further than half a ball in one go, or it would pass through.
  const steps = Math.min(40, Math.max(1, Math.ceil((fastest * dt) / (radius * 0.5))));
  const h = dt / steps;
  for (let n = 0; n < steps; n++) {
    for (const ball of balls) {
      if (ball.still > REST_SECONDS) continue;
      const { at, speed } = ball;
      speed[1] -= gravity * h;
      for (let k = 0; k < 3; k++) at[k] += speed[k] * h;
      for (let hits = 0; hits < 3; hits++) {
        const hit = ground.nearest(at, radius);
        if (!hit) break;
        const into = speed[0] * hit.out[0] + speed[1] * hit.out[1] + speed[2] * hit.out[2];
        // Slow touches end the bouncing instead of trembling on.
        const back = into < 0 ? into * (1 + (into < -gravity * 0.05 ? BOUNCE : 0)) : 0;
        for (let k = 0; k < 3; k++) {
          at[k] += hit.out[k] * (radius - hit.far);
          speed[k] = (speed[k] - hit.out[k] * back) * (into < 0 ? SLIDE : 1);
        }
      }
    }
    apart(balls, radius);
  }
  const slow = gravity * 0.03;
  for (const ball of balls) {
    if (ball.still <= REST_SECONDS) ball.still = Math.hypot(...ball.speed) < slow ? ball.still + dt : 0;
  }
  return balls.filter((b) => b.at[1] > ground.bottom);
}

/** Pushes balls that touch apart, and swaps their speed toward each other. */
function apart(balls: readonly Ball[], radius: number): void {
  for (let i = 1; i < balls.length; i++) {
    for (let j = 0; j < i; j++) {
      const [a, b] = [balls[i], balls[j]];
      const way = a.at.map((v, k) => v - b.at[k]);
      const far = Math.hypot(...way);
      if (far >= radius * 2 || far < 1e-9) continue;
      const toward = way.reduce((sum, v, k) => sum + ((a.speed[k] - b.speed[k]) * v) / far, 0);
      for (let k = 0; k < 3; k++) {
        const out = way[k] / far;
        const push = (radius * 2 - far) / 2;
        a.at[k] += out * push;
        b.at[k] -= out * push;
        if (toward >= 0) continue;
        a.speed[k] -= out * toward * 0.9;
        b.speed[k] += out * toward * 0.9;
      }
      if (toward < -radius) a.still = b.still = 0;
    }
  }
}

export const resting = (balls: readonly Ball[]): boolean => balls.every((b) => b.still > REST_SECONDS);
