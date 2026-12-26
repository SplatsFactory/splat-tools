import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@splat-tools/contracts';
import { pickAround, pickSurface, type SplatCloud } from './index';

/** Round splats at the given places. */
const cloudOf = (splats: readonly { at: Vec3; size: number; opacity: number }[]): SplatCloud => ({
  count: splats.length,
  positions: Float32Array.from(splats.flatMap((s) => s.at)),
  scales: Float32Array.from(splats.flatMap((s) => [s.size, s.size, s.size])),
  rotations: Float32Array.from(splats.flatMap(() => [0, 0, 0, 1])),
  colors: new Float32Array(splats.length * 3),
  opacities: Float32Array.from(splats.map((s) => s.opacity))
});
const down: Vec3 = [0, -1, 0];

describe('pointing at a scan', () => {
  it('adds up faint splats until they hide what is behind them', () => {
    const haze = Array.from({ length: 40 }, (_, k) => ({ at: [0, 2 - k * 0.01, 0] as Vec3, size: 0.2, opacity: 0.03 }));
    const at = pickSurface(cloudOf([...haze, { at: [0, -5, 0], size: 0.2, opacity: 1 }]), [0, 10, 0], down);
    expect(at![1]).toBeGreaterThan(1.6);
    expect(at![1]).toBeLessThan(2);
  });

  it('takes a hole to be as far away as its rim, not as the mirror image below', () => {
    const ring = (away: number, y: number) => Array.from({ length: 24 }, (_, k) => ({ at: [Math.cos(k / 3.82) * away, y, Math.sin(k / 3.82) * away] as Vec3, size: 0.12, opacity: 1 }));
    const hole = cloudOf([...ring(0.8, 0), ...ring(1.3, 0), ...ring(0.3, -5), { at: [0, -5, 0], size: 0.2, opacity: 1 }]);
    expect(pickSurface(hole, [0, 10, 0], down)![1]).toBeLessThan(-4);
    expect(pickAround(hole, [0, 10, 0], down)![1]).toBeCloseTo(0, 0);
    expect(pickAround(cloudOf(ring(3, 0)), [0, 10, 0], down)).toBeNull();
  });
});
