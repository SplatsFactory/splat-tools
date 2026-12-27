import { describe, expect, it } from 'vitest';
import type { WaterBodyV1 } from '@splat-tools/contracts';
import { faceAt, insideOutline, poolFloor } from '@splat-tools/io';
import { volumeAtLevel } from './bedMap';
import { DAM_CREST, DAM_LAKE } from './damScene';
import { buildShoreBed, crestAt, faceRadius, footAt, waterRegion } from './shoreBed';

const bed = buildShoreBed(DAM_LAKE, 256);
const cell = (x: number, z: number) => Math.floor((z - bed.z0) / bed.dx) * bed.nx + Math.floor((x - bed.x0) / bed.dx);

describe('lake behind a dam', () => {
  it('is deep in the middle and dry on the banks', () => {
    expect(bed.bed[cell(0, -5)]).toBeCloseTo(DAM_LAKE.floorY, 5);
    expect(bed.bed[cell(4.9, -0.2)]).toBeGreaterThan(10);
    expect(insideOutline(DAM_LAKE.shore, 0, -5)).toBe(true);
    expect(insideOutline(DAM_LAKE.shore, 0, 5)).toBe(false);
  });

  it('closes the lake with the crest: every way down starts at the lip', () => {
    const { center, radius, from, to } = DAM_CREST;
    for (let deg = from + 2; deg < to - 2; deg += 0.5) {
      const a = (deg * Math.PI) / 180;
      const at = (r: number) => cell(center[0] + Math.sin(a) * r, center[1] - Math.cos(a) * r);
      expect(bed.bed[at(radius + bed.dx)]).toBeCloseTo(crestAt(DAM_CREST, deg), 1);
      expect(bed.sink![at(radius - bed.dx * 4)]).toBe(1);
      expect(bed.sink![at(radius + bed.dx * 4)]).toBe(0);
    }
  });

  it('leaves the dry stretch higher than the lake and the rest lower', () => {
    expect(crestAt(DAM_CREST, 20.6)).toBeGreaterThan(-0.005);
    expect(crestAt(DAM_CREST, -20)).toBeLessThan(-0.03);
    expect(footAt(DAM_CREST, 0)).toBeLessThan(footAt(DAM_CREST, 40));
    expect(faceRadius(DAM_CREST, -1)).toBeLessThan(DAM_CREST.radius);
  });

  it('counts no water below the dam as lake', () => {
    const open = { ...bed, sink: undefined };
    expect(volumeAtLevel(bed, 0)).toBeLessThan(volumeAtLevel(open, 0));
  });

  it('knows how far past the lip each spot is', () => {
    expect(bed.past![cell(0, -4)]).toBeCloseTo(-(4 - DAM_CREST.radius), 1);
    expect(bed.past![cell(0, -2)]).toBeCloseTo(DAM_CREST.radius - 2, 1);
  });

  it('carries the wall measured by hand over unchanged', () => {
    const { edge, wall } = DAM_LAKE.spill!;
    expect(edge.length).toBeCloseTo((94.5 * Math.PI * DAM_CREST.radius) / 180, 2);
    const k = 200;
    const degrees = DAM_CREST.from + ((k + 0.5) / wall.columns) * (DAM_CREST.to - DAM_CREST.from);
    expect(wall.lip[k * 3 + 1]).toBeCloseTo(crestAt(DAM_CREST, degrees), 5);
    expect(wall.foot[k]).toBeCloseTo(footAt(DAM_CREST, degrees), 5);
    expect(faceAt(wall, k, 1.5)).toBeCloseTo(1.5 * DAM_CREST.batter, 4);
  });
});

describe('waterRegion', () => {
  it('takes a small pond whole and caps a big lake', () => {
    const pond: [number, number][] = [[0, 0], [2, 0], [2, 1], [0, 1]];
    const all = waterRegion(pond, null, 10);
    expect(all.minX).toBeLessThan(0);
    expect(all.maxZ).toBeGreaterThan(1);
    const some = waterRegion([[0, 0], [40, 0], [40, 1], [0, 1]], null, 10);
    expect(some.maxX - some.minX).toBeCloseTo(10);
  });

  it('stays at the falls and grows toward the lake', () => {
    const { minX, maxX, minZ, maxZ } = waterRegion(DAM_LAKE.shore, DAM_LAKE.spill!, 9.9);
    expect(maxX - minX).toBeLessThan(10);
    expect(maxZ - minZ).toBeGreaterThan(9);
    expect(minZ).toBeLessThan(-7);
    expect(maxZ).toBeGreaterThan(-1);
    expect(minX).toBeLessThan(-3);
    expect(maxX).toBeGreaterThan(3);
  });
});

describe('bed of a pool', () => {
  const outline: [number, number][] = [[0, 0], [6, 0], [6, 3], [0, 3]];
  const body: WaterBodyV1 = { id: 'p', label: 'P', outline, level: 0, scannedLevel: 0, floorY: -1.5, scanned: 'remove', flow: 0.5, clarity: 1, pool: { rim: 0.1 } };
  const basin = { floor: poolFloor(body), outline, rim: 0.1, waterline: 0, floorY: -1.5, color: '#ffffff', tiles: '#000000', coping: '#888888' };
  const pool = buildShoreBed({ region: waterRegion(outline, null, 25, 0.5), shore: outline, floorY: -1.5, basin }, 128);
  const at = (x: number, z: number) => Math.floor((z - pool.z0) / pool.dx) * pool.nx + Math.floor((x - pool.x0) / pool.dx);

  it('has upright walls that hold the water, and a floor that light finds past them', () => {
    expect(pool.bed[at(0.1, 1)]).toBe(-1.5);
    expect(pool.solid[at(0.1, 1)]).toBe(0);
    expect(pool.bed[at(-0.1, 1)]).toBeGreaterThan(0.1);
    expect(pool.solid[at(-0.1, 1)]).toBe(1);
    expect(pool.under![at(-0.1, 1)]).toBe(-1.5);
  });

  it('knows how far each spot is from the wall', () => {
    expect(pool.past![at(3, 1.5)]).toBeCloseTo(-1.5, 1);
    expect(pool.past![at(6.3, 1.5)]).toBeCloseTo(0.3, 1);
    expect(pool.coping).toBeCloseTo(0.1);
  });
});
