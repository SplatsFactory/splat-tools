import { describe, expect, it } from 'vitest';
import { OPENINGS, buildSpringBed, fallTime, heightAt, landing, parseSpringBeds, runSpring, settleLedge, type SpringBeds, type SpringShape } from './springRun';

/** A ledge that slopes to the front with a groove in it, a stone sticking out below, and a hollow to land in. */
const shape: SpringShape = {
  grid: { nx: 80, nz: 80, dx: 0.05, x0: -2, z0: -1 },
  tap: [0, 0, 0],
  lipZ: 1,
  lean: 0,
  ledge: [-1.2, 1.2],
  pool: {
    region: { minX: -1.5, maxX: 1.5, minZ: 0, maxZ: 2.8 },
    level: -2.9,
    start: -2.95,
    basin: [0, 1.4, 0.9, 0.7],
    notch: [0.3, 0.2, -2.92]
  },
  soak: [2.2, 2.7],
  litersPerSecond: 5,
  drips: [[-0.6, -2, 0.9, -2.8]]
};
const STONE = { y: -1.8, minX: -0.5, maxX: 0.5, maxZ: 1.4 };

function layers(): ArrayBuffer {
  const { nx, nz, dx, x0, z0 } = shape.grid;
  const view = new DataView(new ArrayBuffer(nx * nz * 6));
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const [x, z] = [x0 + (i + 0.5) * dx, z0 + (j + 0.5) * dx];
      const c = j * nx + i;
      const groove = 0.04 * Math.exp(-(((x - 0.7) / 0.15) ** 2));
      const onStone = x > STONE.minX && x < STONE.maxX && z < STONE.maxZ;
      view.setInt16(c * 2, Math.round((-0.8 - 0.3 * z - groove) * 1000), true);
      view.setInt16((nx * nz + c) * 2, onStone ? STONE.y * 1000 : -9000, true);
      view.setInt16((nx * nz * 2 + c) * 2, Math.round((-2.8 - 0.2 * Math.exp(-(x * x + (z - 1.4) ** 2))) * 1000), true);
    }
  }
  return view.buffer as ArrayBuffer;
}

const beds: SpringBeds = parseSpringBeds(layers(), shape.grid);
const film = settleLedge(shape, beds);
const water = runSpring(shape, beds);
const sum = (list: Iterable<number>) => [...list].reduce((a, b) => a + b, 0);

describe('spring water', () => {
  it('reads heights in millimeters and knows where there is no stone', () => {
    expect(heightAt(beds.ledge, shape.grid, 0.3, 0.5)).toBeCloseTo(-0.95, 2);
    expect(heightAt(beds.step, shape.grid, 1.5, 0)).toBe(-Infinity);
    expect(() => parseSpringBeds(new ArrayBuffer(12), shape.grid)).toThrow(/expected/);
  });

  it('falls as fast as gravity says', () => {
    expect(fallTime(0, 4.905)).toBeCloseTo(1, 6);
    expect(0.45 * fallTime(0.45, 2) + 4.905 * fallTime(0.45, 2) ** 2).toBeCloseTo(2, 6);
    const [, y, z, t] = landing(shape, beds, 0.5);
    expect(y).toBeLessThanOrEqual(heightAt(beds.ledge, shape.grid, 0, z));
    expect(t).toBeCloseTo(Math.sqrt((2 * 0.85) / 9.81), 1);
  });

  it('lets as much water over the lip as comes out of the pipe', () => {
    OPENINGS.forEach((open, k) => {
      const share = sum(film.over[k]) / (open * shape.litersPerSecond);
      expect(share).toBeGreaterThan(0.85);
      expect(share).toBeLessThan(1.05);
    });
  });

  it('wets more of the ledge as the tap opens, and takes longer to get further', () => {
    const wet = film.depth.map((list) => list.filter((d) => d > 0.0003).length);
    for (let k = 1; k < wet.length; k++) expect(wet[k]).toBeGreaterThan(wet[k - 1]);
    const middle = Math.round((0 - shape.grid.x0) / shape.grid.dx) - film.i0;
    const under = Math.round((landing(shape, beds, 0.55)[2] - shape.grid.z0) / shape.grid.dx) - film.j0;
    const ages = [under + 1, under + 6, film.nz - 1].map((j) => film.age[j * film.nx + middle]);
    expect(ages[0]).toBeGreaterThanOrEqual(0);
    expect(ages[1]).toBeGreaterThan(ages[0]);
    expect(ages[2]).toBeGreaterThan(ages[1]);
  });

  it('drops strands from the lip onto the stone, and on from its edge into the pool', () => {
    const [pipe, ...others] = water.ribbons;
    expect(pipe.from).toEqual(shape.tap);
    const fromLip = others.filter((r) => Math.abs(r.from[2] - shape.lipZ) < 0.02);
    const fromStone = others.filter((r) => Math.abs(r.from[1] - STONE.y) < 0.02 && r.from[2] > shape.lipZ + 0.02);
    expect(fromLip.length).toBeGreaterThan(1);
    expect(fromStone.length).toBeGreaterThan(0);
    expect(fromStone.every((r) => r.end < shape.pool.level)).toBe(true);
    // Everything that leaves the lip ends up in the pool.
    const landed = water.strikes.filter((s) => s.pool);
    expect(sum(landed.map((s) => s.flow[3]))).toBeCloseTo(sum(fromLip.map((r) => r.flow[3])), 5);
    for (const { at } of landed) expect(at[1]).toBe(shape.pool.level);
  });

  it('keeps wet spots on the stone and drips apart from the pool', () => {
    for (const { at } of water.film) {
      const onLedge = Math.abs(at[1] - heightAt(beds.ledge, shape.grid, at[0], at[2]));
      expect(Math.min(onLedge, Math.abs(at[1] - STONE.y))).toBeLessThan(0.001);
    }
    const drip = water.ribbons.find((r) => r.from[1] === -2)!;
    expect(drip.end).toBe(-2.8);
    expect(water.strikes.some((s) => s.at[1] === -2.8 && !s.pool)).toBe(true);
  });

  it('is the same on every visit', () => {
    expect(runSpring(shape, beds)).toEqual(water);
  });

  it('banks the pool up all around but for the notch', () => {
    const bed = buildSpringBed(shape, beds, water.strikes, 128);
    const { basin, notch, level } = shape.pool;
    const at = (x: number, z: number) => Math.floor((z - bed.z0) / bed.dx) * bed.nx + Math.floor((x - bed.x0) / bed.dx);
    expect(bed.bed[at(basin[0], basin[1])]).toBeLessThan(level);
    for (let turn = 0; turn < 24; turn++) {
      const angle = (turn / 24) * Math.PI * 2;
      const [x, z] = [basin[0] + Math.cos(angle) * basin[2] * 1.1, basin[1] + Math.sin(angle) * basin[3] * 1.1];
      if (z > basin[1] && Math.abs(x - notch[0]) < notch[1]) continue;
      expect(bed.bed[at(x, z)]).toBeGreaterThan(level + 0.04);
      expect(bed.solid![at(x, z)]).toBe(1);
    }
    expect(bed.bed[at(notch[0], basin[1] + basin[3])]).toBeLessThan(level);
  });

  it('feeds the pool exactly the water that lands and soaks it up before the border', () => {
    const bed = buildSpringBed(shape, beds, water.strikes, 128);
    const feed = bed.feed!;
    expect(sum(feed.map((f) => Math.max(0, f))) * bed.dx * bed.dx).toBeCloseTo(1, 1);
    for (let i = 0; i < bed.nx; i++) expect(feed[(bed.nz - 1) * bed.nx + i]).toBeLessThan(-3);
  });
});
