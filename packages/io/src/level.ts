import { hasViews, type FlightDocumentV1, type Quat4, type Vec2, type Vec3 } from '@splat-tools/contracts';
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

/** A turn about a direction of length 1. Clockwise for someone who looks along it. */
export function turnAbout([x, y, z]: Vec3, radians: number): Quat4 {
  const s = Math.sin(radians / 2);
  return [x * s, y * s, z * s, Math.cos(radians / 2)];
}

/** The same camera path over a splat that was turned. Points on the map have no height, so they move along the ground. */
export function turnPath<F extends FlightDocumentV1>(path: F, by: Quat4): F;
export function turnPath(path: FlightDocumentV1, by: Quat4): FlightDocumentV1 {
  if (hasViews(path)) {
    const views = path.track.views.map(({ at, eye, target }) => ({ at, eye: turnPoint(by, eye), target: turnPoint(by, target) }));
    return { ...path, track: { ...path.track, views } };
  }
  const over = ([x, z]: Vec2): Vec2 => {
    const [tx, , tz] = turnPoint(by, [x, 0, z]);
    return [tx, tz];
  };
  const { track, look } = path;
  return {
    ...path,
    track: 'points' in track ? { ...track, points: track.points.map(over) } : { circle: { ...track.circle, center: over(track.circle.center) } },
    ...(look?.mode === 'subject' && { look: { ...look, target: turnPoint(by, look.target) } }),
    ...(look?.mode === 'keys' && { look: { ...look, keys: look.keys.map((k) => ({ ...k, target: turnPoint(by, k.target) })) } })
  };
}
