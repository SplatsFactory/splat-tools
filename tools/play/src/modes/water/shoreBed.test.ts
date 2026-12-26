import { describe, expect, it } from 'vitest';
import { volumeAtLevel } from './bedMap';
import { DAM_CREST, DAM_LAKE } from './damScene';
import { buildShoreBed, crestAt, faceRadius, footAt, insideShore } from './shoreBed';

const bed = buildShoreBed(DAM_LAKE, 256);
const cell = (x: number, z: number) => Math.floor((z - bed.z0) / bed.dx) * bed.nx + Math.floor((x - bed.x0) / bed.dx);

describe('lake behind a dam', () => {
  it('is deep in the middle and dry on the banks', () => {
    expect(bed.bed[cell(0, -5)]).toBeCloseTo(DAM_LAKE.floorY, 5);
    expect(bed.bed[cell(4.9, -0.2)]).toBeGreaterThan(10);
    expect(insideShore(DAM_LAKE.shore, 0, -5)).toBe(true);
    expect(insideShore(DAM_LAKE.shore, 0, 5)).toBe(false);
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
});
