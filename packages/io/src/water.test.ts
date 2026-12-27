import { describe, expect, it } from 'vitest';
import { validateColliderDocument, type WaterBodyV1 } from '@splat-tools/contracts';
import {
  clearWater,
  defaultFill,
  drawOnOutline,
  dropHeight,
  edgeOf,
  extractSplatCollisionHull,
  faceAt,
  findShore,
  insideOutline,
  insideTest,
  moveOutlinePoint,
  outlineArea,
  outlineBetween,
  pointAtShare,
  prepareWater,
  readSpillWall,
  scanShape,
  shellOptions,
  startWater,
  withOutline,
  type Point2,
  type SplatCloud
} from './index';

type Add = (x: number, y: number, z: number, size: number, light: number) => void;

function build(fill: (add: Add, random: () => number) => void): SplatCloud {
  const at: number[] = [];
  const size: number[] = [];
  const light: number[] = [];
  let seed = 11;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  fill((x, y, z, s, l) => {
    at.push(x, y, z);
    size.push(s, s, s);
    light.push(l, l, l);
  }, random);
  const count = at.length / 3;
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4 + 3] = 1;
  return {
    count,
    positions: Float32Array.from(at),
    scales: Float32Array.from(size),
    rotations,
    colors: Float32Array.from(light),
    opacities: new Float32Array(count).fill(0.9)
  };
}

const LEAN = 0.15;
/** A lake 10 by 8 behind a wall 3 high. The wall is wet and white but for x from 1 to 2.5. */
const lake = build((add, random) => {
  for (let k = 0; k < 40_000; k++) add(random() * 10 - 5, (random() - 0.5) * 0.03, -random() * 8, 0.03, 0.4);
  for (let k = 0; k < 30_000; k++) {
    const y = 0.05 + random() * 1.4;
    const s = random() * 26;
    const [x, z] = s < 8 ? [-5.4, -s] : s < 18 ? [s - 13, -8.4] : [5.4, -(s - 18)];
    add(x + (random() - 0.5) * 0.8, y, z + (random() - 0.5) * 0.8, 0.04, 0.3);
  }
  for (let k = 0; k < 40_000; k++) {
    const x = random() * 10 - 5;
    const y = -random() * 3;
    const dry = x > 1 && x < 2.5;
    add(x, y, 0.05 - y * LEAN + (random() - 0.5) * 0.04, 0.03, dry ? 0.35 : 0.95);
  }
  for (let k = 0; k < 20_000; k++) add(random() * 11 - 5.5, -3 + random() * 0.05, 0.4 + random() * 4, 0.04, 0.3);
});
const shore = findShore(lake, [0.5, 0, -4])!;

describe('findShore', () => {
  it('finds the whole lake and the wall it runs over from one point', () => {
    expect(insideOutline(shore.outline, -4.6, -7.5)).toBe(true);
    expect(insideOutline(shore.outline, 4.6, -0.4)).toBe(true);
    expect(insideOutline(shore.outline, 0, 1.2)).toBe(false);
    expect(outlineArea(shore.outline)).toBeGreaterThan(76);
    expect(outlineArea(shore.outline)).toBeLessThan(96);
    const xs = shore.spill!.map((p) => p[0]);
    expect(Math.min(...xs)).toBeLessThan(-4.2);
    expect(Math.max(...xs)).toBeGreaterThan(4.2);
    for (const [, z] of shore.spill!) expect(Math.abs(z)).toBeLessThan(0.5);
  });

  it('finds nothing in the trees', () => {
    expect(findShore(lake, [-5.4, 0.8, -4])).toBeNull();
  });

  /** A lake 10 by 8 whose banks are thin walls, each from one point to another. It runs over between x -1.3 and 1.3. */
  const walled = (walls: readonly (readonly [number, number, number, number])[]) =>
    build((add, random) => {
      for (let k = 0; k < 60_000; k++) add(random() * 10 - 5, 0, -random() * 8, 0.03, 0.4);
      const banks = [[-5, 0, -1.3, 0], [1.3, 0, 5, 0], [-5, 0, -5, -8], [-5, -8, 5, -8], ...walls];
      for (const [x, z, u, v] of banks) {
        const long = Math.hypot(u - x, v - z);
        for (let k = 0; k < long * 1500; k++) {
          const t = random();
          add(x + (u - x) * t + (random() - 0.5) * 0.12, 0.2 + random(), z + (v - z) * t + (random() - 0.5) * 0.12, 0.03, 0.3);
        }
      }
      for (let k = 0; k < 20_000; k++) add(random() * 2.6 - 1.3, -0.3 - random() * 2, 0.05 + random() * 0.5, 0.03, 0.9);
    });

  it('does not run through a crack in the bank into the hollow behind it', () => {
    const hollow = [[5, 0, 5, -3], [5, -3.24, 5, -8], [5, -1, 9, -1], [9, -1, 9, -6], [9, -6, 5, -6]] as const;
    const found = findShore(walled(hollow), [0, 0, -4])!;
    expect(insideOutline(found.outline, 4.6, -3.1)).toBe(true);
    expect(insideOutline(found.outline, 7, -3)).toBe(false);
    expect(found.spill).not.toBeNull();
    // But one can still fill the hollow by itself.
    expect(insideOutline(findShore(walled(hollow), [7, 0, -3])!.outline, 7, -4)).toBe(true);
  });

  it('finds where a lake with a long, ragged shore runs over', () => {
    // Seven of them, 4 long and half a unit thick.
    const jetties = Array.from({ length: 35 }, (_, k) => -4.4 + Math.floor(k / 5) * 1.4 + (k % 5) * 0.1).map((x) => [x, -8, x, -4] as const);
    const { spill } = findShore(walled([[5, 0, 5, -8], ...jetties]), [0, 0, -2])!;
    const xs = spill!.map((p) => p[0]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(2.6, 0);
  });
});

describe('readSpillWall', () => {
  const edge = edgeOf(shore.spill!, shore.outline);
  const wall = readSpillWall(lake, edge, 0);

  it('follows the leaning wall down to the ground', () => {
    const middle = wall.columns >> 1;
    expect(wall.out[middle * 2 + 1]).toBeGreaterThan(0.98);
    expect(wall.lip[middle * 3 + 2]).toBeCloseTo(0.05, 0);
    expect(faceAt(wall, middle, 2)).toBeGreaterThan(2 * LEAN - 0.12);
    expect(faceAt(wall, middle, 2)).toBeLessThan(2 * LEAN + 0.12);
    expect(dropHeight(wall)).toBeGreaterThan(2.6);
    expect(dropHeight(wall)).toBeLessThan(3.1);
  });

  it('falls away from the water whichever way the edge runs', () => {
    const back = readSpillWall(lake, edgeOf([...shore.spill!].reverse(), shore.outline), 0);
    expect(back.out[back.columns + 1]).toBeGreaterThan(0.98);
  });
});

describe('clearWater', () => {
  const edge = edgeOf(shore.spill!, shore.outline);
  const spill = { edge, wall: readSpillWall(lake, edge, 0) };
  const share = (x: number) => {
    const k = Array.from({ length: spill.wall.columns }, (_, c) => Math.abs(spill.wall.lip[c * 3] - x));
    return (k.indexOf(Math.min(...k)) + 0.5) / spill.wall.columns;
  };
  const dry = [share(1.1), share(2.4)].sort((a, b) => a - b) as [number, number];
  const count = (c: SplatCloud, test: (x: number, y: number, z: number, light: number) => boolean) => {
    let n = 0;
    for (let i = 0; i < c.count; i++) if (test(c.positions[i * 3], c.positions[i * 3 + 1], c.positions[i * 3 + 2], c.colors[i * 3])) n++;
    return n;
  };
  const isLake = (x: number, y: number, z: number) => Math.abs(y) < 0.02 && Math.abs(x) < 4 && z < -1 && z > -7;
  const isBank = (_x: number, y: number) => y > 0.2;
  const isWhite = (x: number, y: number, _z: number, light: number) => light > 0.9 && y < -0.3 && y > -2.6 && Math.abs(x) < 4;
  const isStone = (x: number, y: number, _z: number, light: number) => light < 0.5 && y < -0.3 && y > -2.4 && x > -4 && x < 0.5;

  it('takes the lake out and leaves the banks and the scan itself', () => {
    const before = lake.positions.slice();
    const { cloud, copied } = clearWater(lake, { outline: shore.outline, level: 0, spill });
    expect(count(lake, isLake)).toBeGreaterThan(20_000);
    expect(count(cloud, isLake)).toBe(0);
    expect(count(cloud, isBank)).toBeGreaterThan(count(lake, isBank) * 0.97);
    // Without a dry stretch there is no stone to show, so the scanned falls stay.
    expect(copied).toBe(0);
    expect(count(cloud, isWhite)).toBe(count(lake, isWhite));
    expect(lake.positions).toEqual(before);
  });

  it('puts dry stone where the falls were', () => {
    const { cloud } = clearWater(lake, { outline: shore.outline, level: 0, spill, dry });
    expect(count(cloud, isWhite)).toBeLessThan(count(lake, isWhite) * 0.06);
    expect(count(lake, isStone)).toBe(0);
    expect(count(cloud, isStone)).toBeGreaterThan(count(lake, isWhite) * 0.25);
    let off = 0;
    for (let i = 0; i < cloud.count; i++) {
      const [x, y, z] = cloud.positions.subarray(i * 3, i * 3 + 3);
      if (isStone(x, y, z, cloud.colors[i * 3])) off = Math.max(off, Math.abs(z - (0.05 - y * LEAN)));
    }
    expect(off).toBeLessThan(0.2);
  });

  it('prepares a scan from what a file says', () => {
    const { body } = startWater(lake, [0.5, 0, -4], 'water-1', 'Lake');
    const kept = prepareWater(lake, [{ ...body, scanned: 'keep' }]);
    expect(kept.cloud).toBe(lake);
    expect(kept.water[0].spill!.wall.lip[1]).toBeLessThan(0);
    expect(count(prepareWater(lake, [body]).cloud, isLake)).toBe(0);
  });
});

describe('editing an outline', () => {
  const square: Point2[] = [[0, 0], [4, 0], [4, 4], [0, 4]];

  it('cuts off the smaller side of a line drawn across', () => {
    const cut = drawOnOutline(square, [[3, -1], [3, 2], [3, 5]]);
    expect(outlineArea(cut)).toBeCloseTo(12);
    expect(insideOutline(cut, 3.5, 2)).toBe(false);
    expect(insideOutline(cut, 1, 2)).toBe(true);
  });

  it('takes a line drawn along a bank as the new bank', () => {
    expect(outlineArea(drawOnOutline(square, [[4.2, 1], [6, 2], [4.2, 3]]))).toBeGreaterThan(17.5);
    expect(outlineArea(drawOnOutline(square, [[3.9, 1], [3, 2], [3.9, 3]]))).toBeLessThan(15.2);
    expect(drawOnOutline(square, [[1, 1]])).toEqual(square);
  });

  it('follows the outline between two clicks the short way', () => {
    expect(outlineBetween(square, [1, 0.2], [4.1, 1])).toEqual([[1, 0], [4, 0], [4, 1]]);
    expect(outlineBetween(square, [4.1, 1], [1, 0.2])).toEqual([[1, 0], [4, 0], [4, 1]]);
  });

  it('keeps the spill on the outline', () => {
    const { body } = startWater(lake, [0.5, 0, -4], 'water-1', 'Lake');
    const cut = drawOnOutline(body.outline, [[-2, 1], [-2, -9]]);
    const next = withOutline(body, cut, 0.05);
    expect(Math.min(...next.spill!.line.map((p) => p[0]))).toBeGreaterThan(-2.2);
    const far: Point2[] = [[-3, -7], [3, -7], [3, -3], [-3, -3]];
    expect(withOutline(body, far, 0.05).spill).toBeUndefined();
    const k = body.outline.findIndex(([x, z]) => x === body.spill!.line[0][0] && z === body.spill!.line[0][2]);
    const moved = moveOutlinePoint(body, k, [-4.9, 0.3]);
    expect(moved.outline[k]).toEqual([-4.9, 0.3]);
    expect(moved.spill!.line[0]).toEqual([-4.9, body.spill!.line[0][1], 0.3]);
  });

  it('keeps the dry stretch on the same stone when an end of the spill moves', () => {
    const { body } = startWater(lake, [0.5, 0, -4], 'water-1', 'Lake');
    const wet = { ...body, spill: { ...body.spill!, dry: [0.6, 0.75] as [number, number] } };
    const stone = (it: WaterBodyV1, k: number) => pointAtShare(it.spill!.line, it.spill!.dry![k]);
    const [x, , z] = wet.spill.line[0];
    const corner = wet.outline.findIndex((p) => p[0] === x && p[1] === z);
    const moved = moveOutlinePoint(wet, corner, [x + 1, z]);
    expect(moved.spill!.dry).not.toEqual(wet.spill.dry);
    for (const k of [0, 1]) stone(moved, k).forEach((v, axis) => expect(v).toBeCloseTo(stone(wet, k)[axis], 1));
  });

  it('starts with a round pool where there is no water', () => {
    const { body, found } = startWater(lake, [0, -2.95, 2], 'pool', 'Pool');
    expect(found).toBe(false);
    expect(body.scanned).toBe('keep');
    expect(body.outline).toHaveLength(12);
  });
});

describe('the water in a file', () => {
  const { body } = startWater(lake, [0.5, 0, -4], 'water-1', 'Lake');
  const check = (water: unknown) => validateColliderDocument({ version: 1, colliders: [], water });

  it('accepts what the tool writes, and files without water', () => {
    expect(check([body]).ok).toBe(true);
    expect(check([{ ...body, spill: { ...body.spill, dry: [0.2, 0.3] }, source: [0, 1, 0] }]).ok).toBe(true);
    expect(validateColliderDocument({ version: 1, colliders: [] }).ok).toBe(true);
    expect(validateColliderDocument({ version: 1, colliders: [], scene: { metersPerUnit: 16.7 } }).ok).toBe(true);
  });

  it('says what is wrong', () => {
    const problems = (changes: Partial<Record<keyof WaterBodyV1, unknown>>) => check([{ ...body, ...changes }]).errors.join();
    expect(problems({ outline: [[0, 0], [1, 1]] })).toContain('outline');
    expect(problems({ level: 'high' })).toContain('level');
    expect(problems({ floorY: 3 })).toContain('floorY');
    expect(problems({ flow: 1.2 })).toContain('flow');
    expect(problems({ scanned: 'maybe' })).toContain('scanned');
    expect(problems({ spill: { line: [[0, 0, 0]] } })).toContain('spill.line');
    expect(problems({ spill: { ...body.spill, dry: [0.5, 0.2] } })).toContain('spill.dry');
    expect(check([body, body]).errors.join()).toContain('duplicate');
    expect(check({}).errors.join()).toContain('array');
    expect(validateColliderDocument({ version: 1, colliders: [], scene: { metersPerUnit: 0 } }).ok).toBe(false);
    expect(validateColliderDocument({ version: 1, colliders: [], scene: { rotation: [1, 0, 0, 0] } }).ok).toBe(true);
    expect(validateColliderDocument({ version: 1, colliders: [], scene: { rotation: [1, 1, 0, 0] } }).ok).toBe(false);
  });
});

describe('a shell over the whole scan', () => {
  it('covers ground under the origin and ignores stray splats', () => {
    const stray = build((add) => {
      for (let i = 0; i < lake.count; i++) {
        add(lake.positions[i * 3], lake.positions[i * 3 + 1], lake.positions[i * 3 + 2], lake.scales[i * 3], 0.5);
      }
      for (let k = 0; k < 40; k++) add(300 + k, 200, -400, 0.05, 0.5);
    });
    const shape = scanShape(stray);
    expect(shape.floor).toBeNull();
    expect(shape.long).toBeLessThan(14);
    const { bounds, triangleCount } = extractSplatCollisionHull(stray, shellOptions(shape, 100, defaultFill(shape)));
    expect(triangleCount).toBeGreaterThan(4_000);
    expect(bounds.min[1]).toBeLessThan(-2.9);
    expect(bounds.max[1]).toBeGreaterThan(1);
    expect(bounds.max[0]).toBeLessThan(7);
  });

  it('leaves a flat floor to the ground plane', () => {
    const room = build((add, random) => {
      for (let k = 0; k < 30_000; k++) add(random() * 6 - 3, 0.5 + random() * 0.02, random() * 6 - 3, 0.03, 0.5);
      for (let k = 0; k < 10_000; k++) add(random() - 0.5, 0.5 + random(), random() - 0.5, 0.03, 0.5);
    });
    const shape = scanShape(room);
    expect(shape.floor!).toBeCloseTo(0.51, 1);
    const { bounds } = extractSplatCollisionHull(room, shellOptions(shape, 100, defaultFill(shape)));
    expect(bounds.max[0] - bounds.min[0]).toBeLessThan(1.5);
  });
});

describe('insideTest', () => {
  it('tells the same as insideOutline, also on corners and level edges', () => {
    const outlines: (readonly [number, number])[][] = [
      [[0, 0], [4, 0], [4, 3], [2, 1], [0, 3]],
      Array.from({ length: 200 }, (_, k): [number, number] => {
        const [a, r] = [(k / 200) * Math.PI * 2, 3 + Math.sin(k * 7)];
        return [Math.cos(a) * r, Math.sin(a) * r];
      }),
      [[0, 1], [5, 1], [2, 1]],
      []
    ];
    for (const outline of outlines) {
      const isInside = insideTest(outline);
      const spots = [...outline, ...Array.from({ length: 2000 }, (_, k): [number, number] => [((k * 0.37) % 10) - 5, ((k * 0.113) % 10) - 5])];
      expect(spots.filter(([x, z]) => isInside(x, z) !== insideOutline(outline, x, z))).toEqual([]);
    }
  });
});
