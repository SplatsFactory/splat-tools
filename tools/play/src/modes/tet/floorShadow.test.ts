import { describe, expect, it } from 'vitest';
import { embedSplatsInTetCage } from './barycentricEmbed';
import { sampleSplats, shadeFloor } from './floorShadow';
import { createProceduralTetSplat } from './proceduralSplats';
import { buildTetCageForCloud } from './tetCage';

const shade = (...points: number[]) => {
  const out = new Float32Array(40 * 40);
  shadeFloor(Float32Array.from(points), out, 40, 4);
  return { at: (x: number, z: number) => out[Math.floor((z + 2) * 10) * 40 + Math.floor((x + 2) * 10)], out };
};

describe('shadeFloor', () => {
  it('is dark under a touching point and clear away from it', () => {
    const { at } = shade(1.05, 0, -0.95);
    expect(at(1.05, -0.95)).toBeGreaterThan(0.9);
    expect(at(-1.05, 0.95)).toBe(0);
  });

  it('gets wider and fainter as the point rises', () => {
    const low = shade(0.05, 0.02, 0.05), high = shade(0.05, 0.3, 0.05);
    expect(high.at(0.05, 0.05)).toBeLessThan(low.at(0.05, 0.05) * 0.5);
    const wide = (s: typeof low) => s.out.filter((v) => v > 0).length;
    expect(wide(high)).toBeGreaterThan(wide(low));
  });

  it('ignores points off the floor and broken ones', () => {
    expect(Math.max(...shade(9, 0, 9, NaN, NaN, NaN).out)).toBe(0);
  });
});

describe('sampleSplats', () => {
  it('follows the cage', () => {
    const cloud = createProceduralTetSplat('gummy-bear', { targetCount: 300 });
    const cage = buildTetCageForCloud(cloud, { flatBottom: true });
    const moved = cage.positions.map((v, i) => (i % 3 === 0 ? v * 2 : v));
    const out = new Float32Array(300 * 3);
    sampleSplats(embedSplatsInTetCage(cloud, cage), cage, moved, out);
    for (let i = 0; i < out.length; i++) {
      expect(out[i]).toBeCloseTo(cloud.positions[i] * (i % 3 === 0 ? 2 : 1), 3);
    }
  });
});
