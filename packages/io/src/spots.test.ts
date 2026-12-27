import { describe, expect, it } from 'vitest';
import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import type { SplatCloud } from './clearWater';
import { nearestWithin } from './icp';
import { applySim3, invertSim3, normVec3, quaternionToMat3, solveSim3, subVec3 } from './sim3';
import { fineTune, fitSpots, type Spot } from './spots';

let seed = 7;
const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

const truth: Sim3Transform = { scale: 1.3, rotation: quaternionToMat3([0.95, 0.1, 0.28, -0.05]), translation: [0.6, -0.2, 1.1] };
const back = invertSim3(truth);

/** Hills, a wall and a box. Seen from two sides, no splat is in both. */
function place(from: number, to: number, count = 24_000): Vec3[] {
  return Array.from({ length: count }, (_, i): Vec3 => {
    const x = from + random() * (to - from);
    const z = random() * 4 - 2;
    if (i % 4 === 0) return [x, random() * 1.5, -2];
    if (i % 7 === 0) return [Math.min(to, Math.max(from, 0.4 + random() * 0.6)), 0.8, 0.3 + random() * 0.6];
    return [x, 0.25 * Math.sin(x * 2.1) * Math.cos(z * 1.7), z];
  });
}
const cloud = (points: readonly Vec3[], size: number): SplatCloud => ({
  count: points.length,
  positions: Float32Array.from(points.flat()),
  scales: new Float32Array(points.length * 3).fill(size),
  rotations: Float32Array.from(points.flatMap(() => [0, 0, 0, 1])),
  colors: new Float32Array(points.length * 3).fill(0.5),
  opacities: new Float32Array(points.length).fill(0.9)
});
const spot = (id: string, at: Vec3, off: Vec3 = [0, 0, 0]): Spot => ({ id, target: at, source: applySim3(back, [at[0] + off[0], at[1] + off[1], at[2] + off[2]]) });
const farthest = (fit: Sim3Transform) => Math.max(...([[-1, 0, -2], [1, 1, 2], [1, 0, -2]] as Vec3[]).map((p) => normVec3(subVec3(applySim3(fit, applySim3(back, p)), p))));

describe('fitSpots', () => {
  const spots = [spot('1', [-1, 0, -1]), spot('2', [1, 0.2, -1]), spot('3', [0, 0.9, 1]), spot('4', [1, 0, 1.5])];

  it('leaves out the one spot that does not match', () => {
    const moved = spots.map((s) => (s.id === '2' ? spot('2', s.target!, [0.5, 0.4, 0]) : s));
    const { solved, odd, trouble } = fitSpots(moved);
    expect([odd, trouble]).toEqual(['2', null]);
    expect(farthest(solved!.transform)).toBeLessThan(1e-6);
  });

  it('says why there is no fit', () => {
    expect(fitSpots(spots.slice(0, 2)).trouble).toBe('few');
    expect(fitSpots([spot('1', [0, 0, 0]), spot('2', [1, 0, 0]), spot('3', [2, 0.05, 0])]).trouble).toBe('line');
    expect(fitSpots([spots[0], spots[1], spot('3', [0, 0.9, 1], [1, 0, 0])]).trouble).toBe('mismatch');
  });

  it('takes spots on a wall, where clicks a little off look like a mirror image', () => {
    const wall = [spot('1', [-1, 0, 0], [0, 0, 0.004]), spot('2', [1, 0, 0.004], [0, 0, -0.008]), spot('3', [0, 1, 0]), spot('4', [0.2, -1, 0.004], [0, 0, -0.008])];
    expect(fitSpots(wall)).toMatchObject({ odd: null, trouble: null });
  });
});

it('still tells a mirror image', () => {
  const corners: Vec3[] = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];
  expect(solveSim3(corners, corners.map(([x, y, z]) => [-x, y, z])).ok).toBe(false);
});

it('finds the nearest point within reach', () => {
  const points = place(-1, 1, 3000);
  const near = nearestWithin(points, 0.2);
  for (const at of place(-1.5, 1.5, 200)) {
    const all = points.map((p) => normVec3(subVec3(p, at)));
    const best = Math.min(...all);
    const found = near(at);
    if (best >= 0.2) expect(found).toBe(-1);
    else expect(all[found]).toBeCloseTo(best, 10);
  }
});

describe('fineTune', () => {
  const target = cloud(place(-3, 1), 0.02);
  const source = cloud(place(-1, 3).map((p) => applySim3(back, p)), 0.02 / truth.scale);
  const spots = [spot('1', [-0.8, 0, -1], [0.03, -0.02, 0.04]), spot('2', [0.9, 0, -1.4], [-0.04, 0.03, 0.02]), spot('3', [0, 0, 1.6], [0.02, 0.03, -0.04])];
  const start = fitSpots(spots).solved!.transform;

  it('gets clicks that are a little off right, with the same size', () => {
    const { transform, overlap, kept } = fineTune(source, target, start, 6, spots);
    expect(kept).toBeNull();
    expect(overlap).toBeGreaterThan(0.4);
    // The splats are 0.03 apart here, and none is in both.
    expect(farthest(start)).toBeGreaterThan(0.09);
    expect(farthest(transform)).toBeLessThan(0.02);
    expect(transform.scale / truth.scale).toBeCloseTo(1, 2);
  });

  it('goes by the surfaces when a click was far off', () => {
    const far = [spots[0], spots[1], spot('3', [0, 0, 1.6], [0.35, 0.1, -0.3])];
    const rough = fitSpots(far).solved!.transform;
    expect(farthest(rough)).toBeGreaterThan(0.3);
    const { transform, kept } = fineTune(source, target, rough, 6, far);
    expect(kept).toBeNull();
    expect(farthest(transform)).toBeLessThan(0.02);
  });

  it('keeps the fit when it is as good as it gets, or when the splats hardly overlap', () => {
    const { transform } = fineTune(source, target, start, 6, spots);
    expect(fineTune(source, target, transform, 6, spots)).toMatchObject({ transform, kept: 'worse' });
    const beside = cloud(place(5, 8).map((p) => applySim3(back, p)), 0.02);
    expect(fineTune(beside, target, start, 6)).toMatchObject({ transform: start, kept: 'overlap' });
  });
});
