import { describe, expect, it } from 'vitest';
import { Runoff, rainGrid, type RainGrid } from './runoff';

// A hollow behind a ridge. An open pipe leads from the lowest point through the ridge to a ditch.
const basin = (): RainGrid => ({
  nx: 7, nz: 5, x0: 0, z0: 0, dx: 1,
  bed: Float64Array.of(
    3, 3, 3, 3, 3, 3, 3,
    3, 2, 2, 3, 2, 2, 2,
    3, 2, 1, 3, 0.8, 0.5, 0,
    3, 2, 2, 3, 2, 2, 2,
    3, 3, 3, 3, 3, 3, 3
  )
});
const storm = { mmPerHour: 25, minutes: 120, metersPerUnit: 1 };
const inlet = 16;
const outlet = 18;

describe('Rain on the open splat', () => {
  it('replays two hours of rain and four of drainage with the crossing open and blocked', () => {
    const sim = new Runoff(basin(), storm, [inlet, outlet]);
    sim.advance(7200);
    const wet = sim.measure(true);
    expect(wet.rainM3).toBeCloseTo(35 * 0.05, 10);
    expect(sim.depth(true)[inlet]).toBeGreaterThan(0.15);
    expect(sim.depth(false)[inlet]).toBeLessThan(0.01);
    sim.advance(14400);
    for (const blocked of [false, true]) {
      const { rainM3, storedM3, drainedM3 } = sim.measure(blocked);
      expect(rainM3).toBe(wet.rainM3);
      expect(storedM3 + drainedM3).toBeCloseTo(rainM3, 9);
      expect(Math.min(...sim.depth(blocked))).toBeGreaterThanOrEqual(0);
    }
    expect(sim.measure(false).drainedM3).toBeGreaterThan(sim.measure(true).drainedM3 + 0.1);
    expect(sim.measure(false).storedM3).toBeLessThan(0.001);
    const end = sim.depth(true).slice();
    sim.reset();
    expect(sim.seconds).toBe(0);
    expect(sim.measure(true).storedM3).toBe(0);
    for (let i = 0; i < 800; i++) sim.advance(27);
    expect(sim.seconds).toBe(21600);
    expect(sim.depth(true)).toEqual(end);
  });

  it('accounts for area, dry starts, storm end and time smaller than a step', () => {
    const sim = new Runoff(basin(), { ...storm, metersPerUnit: 2, minutes: 1 });
    sim.advance(4);
    expect(sim.measure(false).rainM3).toBe(0);
    sim.advance(63);
    expect(sim.measure(false).rainM3).toBeCloseTo(35 * 4 * 0.025 / 60, 10);
    const dry = new Runoff(basin(), { ...storm, mmPerHour: 0 });
    dry.advance(360);
    expect(dry.measure(false).storedM3).toBe(0);
  });

  it('neither rains on nor drains through an enclosed gap; rejects invalid links', () => {
    const grid = basin();
    grid.bed[17] = NaN;
    const sim = new Runoff(grid, storm);
    sim.advance(7200);
    expect(sim.measure(false).rainM3).toBeCloseTo(34 * 0.05, 10);
    expect(sim.depth(false)[inlet]).toBeGreaterThan(0.15);
    expect(sim.depth(false)[17]).toBe(0);
    expect(() => new Runoff(grid, storm, [16, 17])).toThrow();
    expect(() => new Runoff(grid, storm, [16, 16])).toThrow();
  });

  it('reads a slope without turning haze, a low outlier or a single missing cell into a pit', () => {
    const positions: number[] = [];
    for (let z = 0; z < 9; z++) for (let x = 0; x < 9; x++) {
      if (z === 4 && x === 4) continue;
      for (const y of [-5, x / 10, x / 10, x / 10, 6]) positions.push(x + 0.5, y, z + 0.5);
    }
    const count = positions.length / 3;
    const cloud = { count, positions: Float32Array.from(positions), scales: new Float32Array(3 * count).fill(0.03), opacities: new Float32Array(count).fill(1) };
    const grid = rainGrid(cloud, { long: 9, min: [0, -5, 0], max: [9, 6, 9] }, 9);
    expect(grid.bed[40]).toBeCloseTo(0.4, 2);
    expect(grid.bed[38]).toBeLessThan(grid.bed[42]);
    cloud.opacities.fill(0);
    expect(() => rainGrid(cloud, { long: 9, min: [0, -5, 0], max: [9, 6, 9] }, 9)).toThrow();
  });
});
