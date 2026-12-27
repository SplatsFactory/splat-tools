import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@splat-tools/contracts';
import { insideOutline, outlineArea, pickAround, pickWater, scanShape, startWater, type SplatCloud } from './index';

type Add = (at: Vec3, size: number, opacity: number) => void;

function build(fill: (add: Add, random: () => number) => void): SplatCloud {
  const at: number[] = [];
  const sizes: number[] = [];
  const opacities: number[] = [];
  let seed = 7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  fill((p, size, opacity) => {
    at.push(...p);
    sizes.push(size, size, size);
    opacities.push(opacity);
  }, random);
  const count = opacities.length;
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4 + 3] = 1;
  return { count, positions: Float32Array.from(at), scales: Float32Array.from(sizes), rotations, colors: new Float32Array(count * 3).fill(0.4), opacities: Float32Array.from(opacities) };
}

/**
 * A lake 12 by 12 behind a dam 3 high, as a drone sees it. Near the dam the water is a film of splats.
 * Farther out there are none: one sees the mirror image of the far trees, through haze over the lake.
 */
const dam = build((add, random) => {
  const some = (n: number, make: () => void) => {
    for (let k = 0; k < n; k++) make();
  };
  const spread = (wide: number) => (random() - 0.5) * wide;
  some(14_000, () => add([spread(12), spread(0.05), -random() * 3], 0.03, 0.5));
  // The film stands a little higher by the banks, as scans of still water do.
  some(5_000, () => add([(random() < 0.5 ? -1 : 1) * (5 + random()), 0.06 + spread(0.05), -3 - random() * 9], 0.03, 0.5));
  some(45_000, () => {
    const s = random() * 36;
    const [x, z] = s < 12 ? [-6.4, -s] : s < 24 ? [s - 18, -12.4] : [6.4, -(s - 24)];
    add([x + spread(0.8), 0.15 + random() * 2, z + spread(0.8)], 0.05, 0.9);
  });
  some(9_000, () => add([spread(12), -0.1 - random() * 1.8, -12 + spread(0.8)], 0.08, 0.6));
  some(500, () => add([spread(11), 0.15 + random() * 0.6, -4 - random() * 7], 0.5, 0.1));
  some(30_000, () => add([spread(12), -random() * 3, 0.05 + spread(0.04)], 0.03, 0.9));
  some(20_000, () => add([spread(13), -3 + spread(0.4), 0.4 + random() * 5], 0.04, 0.9));
  some(12_000, () => add([-5 + spread(1.2), -3 + random() * 6, 4 + spread(1)], 0.06, 0.9));
  // Mist over the falls lies flat, too.
  some(200, () => add([spread(1.5), 0.8 + spread(0.03), 0.8 + random() * 0.6], 0.03, 0.12));
});
const shape = scanShape(dam);
const eye: Vec3 = [0.5, 3, 8];
const toward = (x: number, z: number): Vec3 => [x - eye[0], -eye[1], z - eye[2]];
const click = (x: number, z: number) => {
  const at = pickWater(dam, eye, toward(x, z), shape) ?? pickAround(dam, eye, toward(x, z))!;
  return { at, ...startWater(dam, at, 'water-1', 'Lake', shape) };
};

describe('a click on a scanned lake', () => {
  const spots = [-4.5, 0.4, 2.5].flatMap((x) => [-1, -5, -8, -11].map((z) => [x, z] as const));

  it('gives the same level wherever it lands, through haze and over the mirror image', () => {
    for (const [x, z] of spots) {
      const { at, body, found } = click(x, z);
      const where = `click at ${x}, ${z}`;
      expect(found, where).toBe(true);
      expect(Math.abs(body.level), where).toBeLessThan(0.03);
      expect(Math.hypot(at[0] - x, at[2] - z), where).toBeLessThan(0.6);
      expect(outlineArea(body.outline), where).toBeGreaterThan(130);
      expect(outlineArea(body.outline), where).toBeLessThan(175);
      const run = body.spill?.line.map((p) => p[0]) ?? [];
      expect(Math.max(...run) - Math.min(...run), where).toBeGreaterThan(9);
    }
  });

  it('finds the lake from a point in the haze or in the mirror image', () => {
    for (const y of [-1.2, 0.3, 0.6]) {
      const { body, found } = startWater(dam, [0.4, y, -8], 'water-1', 'Lake', shape);
      expect(found, `from ${y}`).toBe(true);
      expect(Math.abs(body.level), `from ${y}`).toBeLessThan(0.03);
      expect(body.spill, `from ${y}`).toBeDefined();
    }
  });

  it('stays on what stands in front of the lake', () => {
    // A tree in front of the left end of the dam.
    const from: Vec3 = [-4, 1.5, 9];
    const ray: Vec3 = [-0.9, -0.3, -5];
    const at = pickWater(dam, from, ray, shape) ?? pickAround(dam, from, ray)!;
    expect(at[2]).toBeCloseTo(4.4, 0);
  });
});

describe('a click on something else that is flat', () => {
  it('stays on the floor and on the table of a room', () => {
    const room = build((add, random) => {
      for (let k = 0; k < 40_000; k++) add([random() * 6 - 3, random() * 0.02, random() * 6 - 3], 0.03, 0.9);
      for (let k = 0; k < 12_000; k++) add([random() * 1.6 - 0.8, 0.75 + random() * 0.02, random() - 0.5], 0.02, 0.9);
      for (let k = 0; k < 12_000; k++) add([random() * 6 - 3, random() * 2.4, -3 + random() * 0.02], 0.03, 0.9);
    });
    const indoors = scanShape(room);
    const from: Vec3 = [0, 2.6, 2];
    expect(pickWater(room, from, [1.5, -2.6, -1], indoors)![1]).toBeCloseTo(0.01, 1);
    expect(pickWater(room, from, [0, -1.84, -2], indoors)![1]).toBeCloseTo(0.76, 1);
    expect(pickWater(room, from, [0, -1, -5], indoors)).toBeNull();
  });

  it('keeps the water of a pond in a field', () => {
    const [px, pz, r, level] = [2, -1, 1.4, -0.5];
    const field = build((add, random) => {
      for (let k = 0; k < 90_000; k++) {
        const [x, z] = [random() * 16 - 8, random() * 12 - 6];
        if (Math.hypot(x - px, z - pz) > r) add([x, Math.sin(x) * 0.3 * Math.cos(z) + 0.2 + random() * 0.05, z], 0.04, 0.9);
        else add([x, level + random() * 0.02, z], 0.03, 0.5);
      }
      for (let k = 0; k < 20_000; k++) {
        const a = random() * Math.PI * 2;
        add([px + Math.cos(a) * (r + 0.05), level + random() * 0.8, pz + Math.sin(a) * (r + 0.05)], 0.04, 0.9);
      }
    });
    const ground = scanShape(field);
    for (const [x, z] of [[2, -1], [2.8, -1], [1.3, -1.4]]) {
      const at = pickWater(field, [2, 8, 3], [x - 2, level - 8, z - 3], ground)!;
      const { body, found } = startWater(field, at, 'pond', 'Pond', ground);
      expect(found).toBe(true);
      expect(body.level).toBeCloseTo(level + 0.01, 1);
      expect(insideOutline(body.outline, px, pz)).toBe(true);
      expect(outlineArea(body.outline)).toBeLessThan(9);
    }
  });
});
