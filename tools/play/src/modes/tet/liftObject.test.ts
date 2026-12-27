/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import sr22SplatDataUri from '../../../../../apps/hub/public/demos/sr-22.splat?url&inline';
import { parseDotSplat } from '../../splat/loaders';
import { decodeDataUriBytes } from '../../stage/nedoWeights';
import { liftObject, turnCloud, type RawCloud } from './liftObject';

type Spot = { at: [number, number, number]; size?: number; alpha?: number };

function cloudOf(spots: Spot[]): RawCloud {
  return {
    name: 'test',
    count: spots.length,
    positions: Float32Array.from(spots.flatMap((s) => s.at)),
    scales: Float32Array.from(spots.flatMap((s) => [s.size ?? 0.01, s.size ?? 0.01, s.size ?? 0.01])),
    rotations: Float32Array.from(spots.flatMap(() => [0, 0, 0, 1])),
    colors: new Float32Array(spots.length * 3).fill(0.5),
    opacities: Float32Array.from(spots.map((s) => s.alpha ?? 0.9))
  };
}

/** A ball of radius 0.4 resting on `ground`, and nothing else unless asked for. */
function ball(count = 3000, y = 0.4): Spot[] {
  return Array.from({ length: count }, (_, i) => {
    const h = 1 - (2 * (i + 0.5)) / count;
    const r = Math.sqrt(1 - h * h);
    const a = i * 2.39996;
    return { at: [0.4 * r * Math.cos(a), y + 0.4 * h, 0.4 * r * Math.sin(a)] };
  });
}

function lawn(height: (x: number, z: number) => number): Spot[] {
  const spots: Spot[] = [];
  for (let x = -1.5; x <= 1.5; x += 0.03) {
    for (let z = -1.5; z <= 1.5; z += 0.03) spots.push({ at: [x, height(x, z), z] });
  }
  return spots;
}

function box(cloud: RawCloud) {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < cloud.positions.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3], cloud.positions[i]);
    hi[i % 3] = Math.max(hi[i % 3], cloud.positions[i]);
  }
  return { lo, size: hi.map((h, k) => h - lo[k]) };
}

describe('liftObject', () => {
  it('takes a ball off a bumpy lawn and leaves the lawn behind', () => {
    const bumps = (x: number, z: number) => 0.05 * Math.sin(2 * x) * Math.cos(1.6 * z);
    const { cloud, hadGround } = liftObject(cloudOf([...ball(), ...lawn(bumps)]));
    expect(hadGround).toBe(true);
    expect(cloud.count).toBeGreaterThan(2500);
    expect(cloud.count).toBeLessThan(3200);
    for (const side of box(cloud).size) {
      expect(side).toBeGreaterThan(0.7);
      expect(side).toBeLessThan(0.95);
    }
  });

  it('turns a leaning or upside-down scan upright', () => {
    // A post on a lawn, so up is easy to tell from sideways.
    const post: Spot[] = Array.from({ length: 2000 }, (_, i) => ({
      at: [0.08 * Math.cos(i * 2.4), (i / 2000) * 1.2, 0.08 * Math.sin(i * 2.4)]
    }));
    const level = cloudOf([...post, ...lawn(() => 0)]);
    const s = Math.sin(1.1), c = Math.cos(1.1);
    for (const turn of [[0, 0, 0, 1], [1, 0, 0, 0], [s * 0.6, 0, s * 0.8, c]] as const) {
      const { cloud, hadGround } = liftObject(turnCloud(level, turn));
      expect(hadGround).toBe(true);
      const { size } = box(cloud);
      expect(size[1]).toBeGreaterThan(1.05);
      expect(size[0]).toBeLessThan(0.25);
      expect(size[2]).toBeLessThan(0.25);
    }
  });

  it('leaves out the sky, strays and blur', () => {
    const sky: Spot[] = ball(400).map((b) => ({ at: [b.at[0] * 100, b.at[1] * 100, b.at[2] * 100], size: 4 }));
    const strays: Spot[] = [{ at: [1.4, 1.3, 0] }, { at: [-1.2, 1.1, 0.9] }];
    const blur: Spot[] = [{ at: [0, 0.9, 0], size: 0.3, alpha: 0.4 }];
    const { cloud } = liftObject(cloudOf([...ball(), ...lawn(() => 0), ...sky, ...strays, ...blur]));
    expect(Math.max(...box(cloud).size)).toBeLessThan(0.95);
    expect(Math.max(...cloud.scales)).toBeLessThan(0.05);
  });

  it('keeps an object that has no ground whole and as it was', () => {
    const { cloud, hadGround } = liftObject(cloudOf(ball(3000, 7)));
    expect(hadGround).toBe(false);
    expect(cloud.count).toBe(3000);
    expect(box(cloud).lo[1]).toBeCloseTo(6.6, 2);
  });

  it('lifts the SR-22 off its grass with its wings, tail and wheels', () => {
    const file = decodeDataUriBytes(sr22SplatDataUri).slice().buffer as ArrayBuffer;
    const { cloud, hadGround } = liftObject(parseDotSplat(file, 'SR-22', { normalize: false }));
    expect(hadGround).toBe(true);
    const { size } = box(cloud);
    expect(size[0]).toBeGreaterThan(5.5);
    expect(size[2]).toBeGreaterThan(3.7);
    expect(size[1]).toBeGreaterThan(1.1);
    let green = 0;
    for (let i = 0; i < cloud.count; i++) {
      const [r, g, b] = cloud.colors.subarray(i * 3, i * 3 + 3);
      if (g > r * 1.12 && g > b * 1.25 && g > 0.25) green++;
    }
    expect(green / cloud.count).toBeLessThan(0.03);
  });

  it('gives back a scan it can make nothing of', () => {
    const few = cloudOf([{ at: [0, 0, 0] }, { at: [1, 0, 0] }]);
    expect(liftObject(few)).toEqual({ cloud: few, hadGround: false });
  });
});
