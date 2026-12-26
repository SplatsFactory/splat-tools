import type { Vec3 } from '@splat-tools/contracts';
import type { SplatCloud } from './clearWater';
import type { ScanExtent } from './shore';

/** Fainter splats than this hide nothing, even many of them. */
const MIN_ALPHA = 0.004;
/** A spot counts as seen once this much of the view behind it is hidden. */
const HIDDEN = 0.5;
/** How far beside the line of sight to look when it goes through a hole, in radians: about 6 and 12 pixels. */
const BESIDE = [0.008, 0.016] as const;

/**
 * Where a line of sight meets a scan, going by what is seen there: splats add up from front to back
 * until they hide what is behind them. Returns null when it passes through.
 */
export function pickSurface(cloud: SplatCloud, from: Vec3, toward: Vec3): Vec3 | null {
  const length = Math.hypot(...toward);
  if (!(length > 0)) return null;
  const [dx, dy, dz] = toward.map((v) => v / length);
  const { count, positions, scales, rotations, opacities } = cloud;
  const met: { t: number; alpha: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (opacities[i] < MIN_ALPHA) continue;
    const px = positions[i * 3] - from[0];
    const py = positions[i * 3 + 1] - from[1];
    const pz = positions[i * 3 + 2] - from[2];
    const near = px * dx + py * dy + pz * dz;
    if (near <= 0) continue;
    const [sx, sy, sz] = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
    const reach = Math.max(sx, sy, sz) * 2.8;
    if (px * px + py * py + pz * pz - near * near > reach * reach) continue;
    // Into the splat's own axes, where it is a round blob of size 1.
    const [qx, qy, qz, qw] = [-rotations[i * 4], -rotations[i * 4 + 1], -rotations[i * 4 + 2], rotations[i * 4 + 3]];
    const turn = (x: number, y: number, z: number): Vec3 => {
      const [tx, ty, tz] = [2 * (qy * z - qz * y), 2 * (qz * x - qx * z), 2 * (qx * y - qy * x)];
      return [
        (x + qw * tx + qy * tz - qz * ty) / Math.max(1e-9, sx),
        (y + qw * ty + qz * tx - qx * tz) / Math.max(1e-9, sy),
        (z + qw * tz + qx * ty - qy * tx) / Math.max(1e-9, sz)
      ];
    };
    const [ax, ay, az] = turn(px, py, pz);
    const [bx, by, bz] = turn(dx, dy, dz);
    const bb = bx * bx + by * by + bz * bz;
    const t = (ax * bx + ay * by + az * bz) / bb;
    const alpha = opacities[i] * Math.exp(-0.5 * Math.max(0, ax * ax + ay * ay + az * az - t * t * bb));
    if (t > 0 && alpha >= MIN_ALPHA) met.push({ t, alpha });
  }
  met.sort((a, b) => a.t - b.t);
  let through = 1;
  for (const { t, alpha } of met) {
    through *= 1 - alpha;
    if (through <= 1 - HIDDEN) return [from[0] + dx * t, from[1] + dy * t, from[2] + dz * t];
  }
  return null;
}

/** What someone points at: the surface there, or the one right beside it when that spot is a hole in the scan. */
export function pickAround(cloud: SplatCloud, from: Vec3, toward: Vec3): Vec3 | null {
  const at = pickSurface(cloud, from, toward);
  const length = Math.hypot(...toward);
  if (at || !(length > 0)) return at;
  const ahead = toward.map((v) => v / length) as Vec3;
  const side = unit(cross(ahead, Math.abs(ahead[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
  const over = cross(side, ahead);
  for (const away of BESIDE) {
    for (let k = 0; k < 8; k++) {
      const [c, s] = [Math.cos((k * Math.PI) / 4) * away, Math.sin((k * Math.PI) / 4) * away];
      const beside = pickSurface(cloud, from, ahead.map((v, axis) => v + side[axis] * c + over[axis] * s) as Vec3);
      if (beside) return beside;
    }
  }
  return null;
}

const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};

/** How far around the line of sight to look for a flat surface, as shares of the scan. */
const LOOK = [0.025, 0.045, 0.08] as const;
/** Height of one step of the search, as a share of the scan. */
const STEP = 0.002;
/** Share of the splats there that must lie at one height. Water has 0.78 and up; trees, falls and rocks 0.7 at most. */
const FLAT = 0.75;
const ENOUGH = 12;

/**
 * Where a line of sight meets water. A scanned lake is a faint, flat film over its own mirror image,
 * so what one seems to look at lies far below it. This looks for the film. Returns null when there
 * is none, or when something stands in front of it.
 */
export function pickWater(cloud: SplatCloud, from: Vec3, toward: Vec3, { long }: ScanExtent): Vec3 | null {
  const length = Math.hypot(...toward);
  const [dx, dy, dz] = toward.map((v) => v / length);
  if (!(dy < 0)) return null;
  const { count, positions, scales, opacities } = cloud;
  const step = long * STEP;
  const reach = LOOK[LOOK.length - 1] * long;
  const near: { bin: number; away: number }[] = [];
  for (let i = 0; i < count; i++) {
    const y = positions[i * 3 + 1];
    if (y >= from[1] || opacities[i] < 0.1 || Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]) > long * 0.03) continue;
    const t = (y - from[1]) / dy;
    const away = Math.hypot(from[0] + dx * t - positions[i * 3], from[2] + dz * t - positions[i * 3 + 2]);
    if (away <= reach) near.push({ bin: Math.round((from[1] - y) / step), away });
  }
  const front = pickSurface(cloud, from, toward);
  const blocked = front ? Math.hypot(front[0] - from[0], front[1] - from[1], front[2] - from[2]) + long * 0.02 : Infinity;
  for (const share of LOOK) {
    const heights = new Map<number, number>();
    for (const { bin, away } of near) if (away <= share * long) heights.set(bin, (heights.get(bin) ?? 0) + 1);
    const within = (bin: number, by: number) => {
      let sum = 0;
      for (let k = bin - by; k <= bin + by; k++) sum += heights.get(k) ?? 0;
      return sum;
    };
    let best = { bin: 0, score: 0 };
    for (const bin of heights.keys()) {
      const flat = within(bin, 1);
      const part = flat / within(bin, 7);
      if (flat < ENOUGH || part < FLAT || (bin * step) / -dy > blocked) continue;
      if (flat * part > best.score) best = { bin, score: flat * part };
    }
    if (best.score > 0) {
      const t = (best.bin * step) / -dy;
      return [from[0] + dx * t, from[1] - best.bin * step, from[2] + dz * t];
    }
  }
  return null;
}
