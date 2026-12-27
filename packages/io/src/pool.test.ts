import { describe, expect, it } from 'vitest';
import { validateColliderDocument, type WaterBodyV1 } from '@splat-tools/contracts';
import { asLake, asPool, clearWater, findPool, insideOutline, levelRange, nearestOnOutline, outlineArea, poolDepths, poolFloor, scanShape, startWater, withDepths, withSlope, withSteps, type Point2 } from './index';
import { DECK, DOWN, EDGE, madePool } from './pool.fixture';

const garden = madePool();
const shape = scanShape(garden);
const real = outlineArea([...EDGE]);
const started = startWater(garden, [-3, DECK - DOWN, 0.5], 'water-1', 'Pool', shape);
const pool = started.body;
const errorsOf = (body: WaterBodyV1) => {
  const document = { version: 1, colliders: [], water: [body] };
  const result = validateColliderDocument(document);
  return 'errors' in result ? result.errors : [];
};

describe('a pool from one click', () => {
  it('has the edge of the coping as its outline, wherever someone clicks', () => {
    for (const at of [[-3, DECK - DOWN, 0.5], [4.4, DECK - DOWN, 0.2], [0, DECK - 0.4, -1.6], [-4.7, DECK, 1.7]] as const) {
      const found = findPool(garden, at, shape)!;
      expect(outlineArea(found.outline) / real).toBeCloseTo(1, 1);
      for (const p of found.outline) expect(nearestOnOutline(EDGE, p).distance).toBeLessThan(0.08);
      expect(found.rim).toBeCloseTo(DECK, 2);
      expect(found.level).toBeLessThan(DECK - 0.06);
      expect(found.level).toBeGreaterThan(DECK - 0.2);
    }
  });

  it('is only found on water', () => {
    expect(findPool(garden, [-6.5, DECK, 3.5], shape)).toBeNull();
    expect(findPool(garden, [10, DECK, 0], shape)).toBeNull();
  });

  it('starts as clear water in a basin that a file can hold', () => {
    expect(started.found).toBe(true);
    expect(pool.pool!.rim).toBeCloseTo(DECK, 2);
    expect(pool.pool!.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(pool.scanned).toBe('remove');
    expect(pool.clarity).toBeGreaterThan(0.7);
    expect(poolDepths(pool)[0]).toBeGreaterThan(1);
    expect(poolDepths(pool)[0]).toBeLessThan(2);
    expect(levelRange(pool, null)[1]).toBe(pool.pool!.rim);
    expect(errorsOf(pool)).toEqual([]);
  });

  it('loses its scanned water and the mirror image, and keeps the deck', () => {
    const { cloud } = clearWater(garden, { outline: pool.outline, level: pool.scannedLevel, rim: pool.pool!.rim }, shape);
    let [inside, deck] = [0, 0];
    for (let i = 0; i < cloud.count; i++) {
      const [x, y, z] = cloud.positions.subarray(i * 3);
      if (nearestOnOutline(EDGE, [x, z]).distance < 0.1) continue;
      if (insideOutline([...EDGE], x, z)) inside++;
      else if (Math.abs(y - DECK) < 0.01) deck++;
    }
    let before = 0;
    for (let i = 0; i < garden.count; i++) {
      const [x, y, z] = garden.positions.subarray(i * 3);
      if (nearestOnOutline(EDGE, [x, z]).distance >= 0.1 && !insideOutline([...EDGE], x, z) && Math.abs(y - DECK) < 0.01) before++;
    }
    expect(inside).toBe(0);
    expect(deck).toBe(before);
  });

  it('can be made a lake, and a lake a pool', () => {
    const lake = asLake(pool, shape.long);
    expect(lake.pool).toBeUndefined();
    expect(lake.clarity).toBeLessThan(0.3);
    const again = asPool({ ...lake, spill: { line: [[-5, 0, -2], [3, 0, -2]] }, source: [0, 2, 0] });
    expect(again.spill ?? again.source).toBeUndefined();
    expect(errorsOf(again)).toEqual([]);
  });
});

describe('the floor of a pool', () => {
  const plain: WaterBodyV1 = { ...pool, outline: [...EDGE], level: 0, scannedLevel: 0, floorY: -1.2, pool: { rim: 0.1 } };
  const sloped = withDepths(withSlope(plain, [-1, 0], [2, 0]), [1.2, 2.4]);

  it('is level until it is given a slope', () => {
    expect(poolFloor(plain).heightAt(4, 1)).toBe(-1.2);
    expect(poolDepths(withSlope(plain, [-1, 0], [2, 0]))).toEqual([1.2, 2.4]);
    const { heightAt } = poolFloor(sloped);
    expect([heightAt(-4, 0), heightAt(0.5, 1), heightAt(4, 0)].map((y) => Math.round(y * 100) / 100)).toEqual([-1.2, -1.8, -2.4]);
    expect(sloped.floorY).toBe(-2.4);
    expect(errorsOf(sloped)).toEqual([]);
  });

  it('has steps that fill the smaller side of a line and rise to the edge', () => {
    const stepped = withSteps(sloped, [-3.8, -2], [-3.8, 2]);
    const { count } = stepped.pool!.steps![0];
    expect(count).toBeGreaterThan(2);
    expect(count).toBeLessThan(7);
    const { heightAt, parts, risers } = poolFloor(stepped);
    const up = Array.from({ length: count }, (_, k) => heightAt(-3.8 - ((k + 0.5) / count) * 1.2, 0.3));
    for (let k = 1; k < count; k++) expect(up[k]).toBeGreaterThan(up[k - 1] + 0.05);
    expect(up[count - 1]).toBeLessThan(-0.1);
    expect(heightAt(-3.6, 0)).toBeCloseTo(-1.2);
    expect(risers).toHaveLength(count);
    // The pieces cover the pool once.
    expect(parts.reduce((sum, p) => sum + outlineArea(p.outline), 0)).toBeCloseTo(outlineArea([...EDGE]), 3);
    expect(errorsOf(stepped)).toEqual([]);
  });

  it('never stands over the water it holds', () => {
    const shallow = withDepths({ ...plain, level: -1 }, [0.6, 0.6]);
    expect(shallow.level).toBeGreaterThan(shallow.floorY);
  });
});

it('reports what is wrong with a pool in a file', () => {
  const bad = { ...pool, pool: { rim: 'high', slope: [[0, 0, 0]], steps: [{ line: [[0, 0]], count: 0 }], color: 'blue' } };
  expect(errorsOf(bad as unknown as WaterBodyV1).map((e) => e.replace(/^.*pool/, 'pool').replace(/:.*/, ''))).toEqual(['pool.rim', 'pool.slope', 'pool.steps', 'pool.color']);
});

it('leaves water without a pool to the shore', () => {
  const point: Point2 = [0, 0];
  expect(findPool({ ...garden, count: 0 }, [point[0], DECK, point[1]], shape)).toBeNull();
});
