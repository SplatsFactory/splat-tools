import { describe, expect, it } from 'vitest';
import type { Vec3, WaterBodyV1 } from '@splat-tools/contracts';
import type { SplatCloud } from '@splat-tools/io';
import { overlooking, scaleWater, waterScale } from './fileWater';

const pond: WaterBodyV1 = {
  id: 'water-1',
  label: 'Pond',
  outline: [[-2, -2], [2, -2], [2, 2], [-2, 2]],
  level: 0.5,
  scannedLevel: 0.5,
  floorY: -0.5,
  scanned: 'remove',
  flow: 0.5,
  clarity: 0.5
};

/** A solid wall on every side of the pond but one. */
function walledIn(open: number): SplatCloud {
  const at: number[] = [];
  for (let side = 0; side < 4; side++) {
    if (side === open) continue;
    const turn = (side * Math.PI) / 2;
    for (let u = -3; u <= 3; u += 0.15) for (let y = 0; y <= 6; y += 0.15) at.push(Math.sin(turn) * 3 + Math.cos(turn) * u, y, Math.cos(turn) * 3 - Math.sin(turn) * u);
  }
  const count = at.length / 3;
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4 + 3] = 1;
  return { count, positions: Float32Array.from(at), scales: new Float32Array(count * 3).fill(0.12), rotations, colors: new Float32Array(count * 3), opacities: new Float32Array(count).fill(1) };
}

describe('water from a file', () => {
  it('is first seen from above, on the open side', () => {
    for (const open of [0, 1, 2, 3]) {
      const { eye, target } = overlooking(pond, walledIn(open));
      const out: Vec3 = [Math.sin((open * Math.PI) / 2), 0, Math.cos((open * Math.PI) / 2)];
      const flat = Math.hypot(eye[0], eye[2]);
      expect((eye[0] * out[0] + eye[2] * out[2]) / flat).toBeGreaterThan(0.8);
      expect(eye[1]).toBeGreaterThan(pond.level + 1);
      expect(target[1]).toBe(pond.level);
    }
  });

  it('runs scans of any size at the size the water is tuned for', () => {
    const extent = (long: number) => ({ min: [0, 0, 0] as Vec3, max: [long, 1, 1] as Vec3, long });
    expect(waterScale(extent(12))).toBe(1);
    expect(waterScale(extent(170))).toBeCloseTo(0.1, 6);
    const big = scaleWater({ ...pond, source: [1, 2, 3], spill: { line: [[-2, 0.5, 2], [2, 0.5, 2]], dry: [0.2, 0.3] } }, 10);
    expect(big.outline[2]).toEqual([20, 20]);
    expect(big.spill).toEqual({ line: [[-20, 5, 20], [20, 5, 20]], dry: [0.2, 0.3] });
    expect([big.level, big.floorY, big.flow, big.source]).toEqual([5, -5, 0.5, [10, 20, 30]]);
  });
});
