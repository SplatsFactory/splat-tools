import type { Quat4, Vec3 } from '@splat-tools/contracts';
import type { SplatCloud } from './clearWater';

/** Two turns in one: first `b`, then `a`. */
export function turnBoth(a: Quat4, b: Quat4): Quat4 {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz
  ];
}

export function turnPoint([qx, qy, qz, qw]: Quat4, [x, y, z]: Vec3): Vec3 {
  const [tx, ty, tz] = [2 * (qy * z - qz * y), 2 * (qz * x - qx * z), 2 * (qx * y - qy * x)];
  return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx];
}

/** The same scan, turned about its origin. */
export function turnCloud<C extends Pick<SplatCloud, 'count' | 'positions' | 'rotations'>>(cloud: C, turn: Quat4): C {
  const { count } = cloud;
  const positions = new Float32Array(count * 3);
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const [p, r] = [i * 3, i * 4];
    positions.set(turnPoint(turn, [cloud.positions[p], cloud.positions[p + 1], cloud.positions[p + 2]]), p);
    rotations.set(turnBoth(turn, [cloud.rotations[r], cloud.rotations[r + 1], cloud.rotations[r + 2], cloud.rotations[r + 3]]), r);
  }
  return { ...cloud, positions, rotations };
}

/** The shortest turn that makes a direction point straight up. */
export function turnUpright(up: Vec3): Quat4 {
  const length = Math.hypot(...up);
  const [x, y, z] = up.map((v) => v / length);
  if (y < -0.999999) return [1, 0, 0, 0];
  const w = Math.sqrt((1 + y) / 2);
  return [-z / (2 * w), 0, x / (2 * w), w];
}

/** Degrees between a direction and straight up. */
export const tiltOf = (up: Vec3): number => (Math.acos(Math.min(1, up[1] / Math.hypot(...up))) * 180) / Math.PI;

/**
 * The way up, for three spots that lie at one height. One looks at ground and water from above, so
 * up is the side they are seen from. Null when the spots lie in one line.
 */
export function upOver([a, b, c]: readonly [Vec3, Vec3, Vec3], seenFrom: Vec3): Vec3 | null {
  const [u, v, eye] = [b, c, seenFrom].map((p) => p.map((n, k) => n - a[k]));
  const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const size = Math.hypot(...n);
  if (size < 0.05 * Math.hypot(...u) * Math.hypot(...v)) return null;
  const side = n[0] * eye[0] + n[1] * eye[1] + n[2] * eye[2] < 0 ? -1 : 1;
  return n.map((k) => (k * side) / size) as Vec3;
}
