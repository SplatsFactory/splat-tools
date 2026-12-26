import { describe, expect, it } from 'vitest';
import { PATH_STEP, buildSpringBed, heightAt, parseSpringBeds, pathAt, traceRun, type SpringBeds, type SpringShape } from './springRun';

/** A ledge that slopes to the front, open ground two meters below it, and a hollow to land in. */
const shape: SpringShape = {
  grid: { nx: 80, nz: 80, dx: 0.05, x0: -2, z0: -1 },
  tap: [0, 0, 0],
  lipZ: 1,
  ledge: [-1.2, 1.2],
  pool: { region: { minX: -1.5, maxX: 1.5, minZ: 0, maxZ: 2.8 }, level: -2.9, start: -2.95 },
  soak: [2.2, 2.7],
  litersPerSecond: 5
};

function layers(): ArrayBuffer {
  const { nx, nz, dx, x0, z0 } = shape.grid;
  const view = new DataView(new ArrayBuffer(nx * nz * 6));
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const [x, z] = [x0 + (i + 0.5) * dx, z0 + (j + 0.5) * dx];
      const c = j * nx + i;
      view.setInt16(c * 2, Math.round((-0.8 - 0.3 * z) * 1000), true);
      view.setInt16((nx * nz + c) * 2, -9000, true);
      view.setInt16((nx * nz * 2 + c) * 2, Math.round((-2.8 - 0.2 * Math.exp(-(x * x + (z - 1.4) ** 2) * 3)) * 1000), true);
    }
  }
  return view.buffer as ArrayBuffer;
}

const beds: SpringBeds = parseSpringBeds(layers(), shape.grid);

describe('spring water', () => {
  it('reads heights in millimeters and knows where there is no stone', () => {
    expect(heightAt(beds.ledge, shape.grid, 0.3, 0.5)).toBeCloseTo(-0.95, 2);
    expect(heightAt(beds.step, shape.grid, 0, 0)).toBe(-Infinity);
    expect(() => parseSpringBeds(new ArrayBuffer(12), shape.grid)).toThrow(/expected/);
  });

  it('takes nearly every drop from the pipe over the lip to the pool', () => {
    const paths = traceRun(shape, beds, 300);
    expect(paths.length).toBeGreaterThan(285);
    for (const path of paths) {
      const start = pathAt(path, 0);
      const end = pathAt(path, path.seconds);
      expect(Math.hypot(start[0], start[1], start[2])).toBeLessThan(0.05);
      expect(end[1]).toBeLessThan(-2.7);
      expect(end[2]).toBeGreaterThan(shape.lipZ);
      expect(path.touching.some((t) => t === 1)).toBe(true);
    }
  });

  it('never runs through stone', () => {
    for (const { points, touching } of traceRun(shape, beds, 120)) {
      for (let s = 0; s < touching.length; s++) {
        const [x, y, z] = [points[s * 3], points[s * 3 + 1], points[s * 3 + 2]];
        if (z < shape.lipZ - 0.02) expect(y).toBeGreaterThan(heightAt(beds.ledge, shape.grid, x, z) - 0.035);
      }
    }
  });

  it('falls as fast as gravity says once it leaves the lip', () => {
    const path = traceRun(shape, beds, 40)[10];
    const last = path.points.length / 3 - 1;
    const y = (s: number) => path.points[s * 3 + 1];
    const s = last - 10;
    expect((y(s + 5) - 2 * y(s) + y(s - 5)) / (5 * PATH_STEP) ** 2).toBeCloseTo(-9.81, 1);
  });

  it('spreads wider as the tap opens, and is the same on every visit', () => {
    const paths = traceRun(shape, beds, 600);
    const width = (list: typeof paths) => {
      const xs = list.map((p) => p.points[p.points.length - 3]).sort((a, b) => a - b);
      return xs[Math.floor(xs.length * 0.9)] - xs[Math.floor(xs.length * 0.1)];
    };
    expect(width(paths.filter((p) => p.needs > 0.6))).toBeGreaterThan(width(paths.filter((p) => p.needs < 0.15)));
    expect(traceRun(shape, beds, 600)[333].points).toEqual(paths[333].points);
  });

  it('feeds the pool exactly the water that lands and soaks it up before the border', () => {
    const bed = buildSpringBed(shape, beds, traceRun(shape, beds, 200), 128);
    const feed = bed.feed!;
    let sum = 0;
    for (const f of feed) sum += Math.max(0, f);
    expect(sum * bed.dx * bed.dx).toBeCloseTo(1, 1);
    for (let i = 0; i < bed.nx; i++) expect(feed[(bed.nz - 1) * bed.nx + i]).toBeLessThan(-3);
  });
});
