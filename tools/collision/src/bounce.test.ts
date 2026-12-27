import { describe, expect, it } from 'vitest';
import type { ColliderEntryV1 } from '@splat-tools/contracts';
import { bounce, Ground, resting, type Ball } from './bounce';

const floor = new Ground(new Float32Array([-5, 0, -5, 5, 0, -5, 5, 0, 5, -5, 0, 5]), new Uint32Array([0, 2, 1, 0, 3, 2]), 0.5);
const drop = (x: number, y: number, z = 0): Ball => ({ at: [x, y, z], speed: [0, 0, 0], still: 0 });
const run = (balls: Ball[], ground: Ground, seconds: number, each?: (balls: Ball[]) => void) => {
  for (let t = 0; t < seconds; t += 1 / 60) {
    balls = bounce(balls, ground, 0.1, 9.8, 1 / 60);
    each?.(balls);
  }
  return balls;
};

describe('a dropped ball', () => {
  it('bounces lower each time and comes to rest on the floor', () => {
    let lowest = Infinity;
    const [ball] = run([drop(0.3, 2)], floor, 8, ([b]) => (lowest = Math.min(lowest, b.at[1])));
    expect(lowest).toBeGreaterThan(0.09);
    expect(ball.at[1]).toBeCloseTo(0.1, 2);
    expect(ball.at[0]).toBeCloseTo(0.3, 2);
    expect(resting([ball])).toBe(true);
  });

  it('does not fall through at high speed', () => {
    const fast: Ball = { at: [0, 3, 0], speed: [0, -90, 0], still: 0 };
    run([fast], floor, 0.5, ([b]) => expect(b.at[1]).toBeGreaterThan(0));
  });

  it('is gone once it has rolled off the edge', () => {
    expect(run([{ at: [4.9, 0.2, 0], speed: [2, 0, 0], still: 0 }], floor, 6)).toEqual([]);
  });

  it('lands on a shape that was added by hand', () => {
    const box = new Ground(new Float32Array(), new Uint32Array(), 0.5, [
      { id: 'box-1', label: 'box 1', kind: 'box', position: [0, 1, 0], dimensions: [1, 0.5, 1] }
    ]);
    const [ball] = run([drop(0.2, 3)], box, 8);
    expect(ball.at[1]).toBeCloseTo(1.6, 2);
  });

  it('lands on a plane and a mesh that came with a file, however big', () => {
    const mesh = { positions: [-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], indices: [0, 2, 1, 0, 3, 2] };
    const deck = { id: 'deck', label: 'Deck', kind: 'trimesh', position: [0, 1, 0], dimensions: [4000, 1, 2], mesh } satisfies ColliderEntryV1;
    // A quarter turn around x stands it up.
    const turned = { ...deck, rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] } satisfies ColliderEntryV1;
    const own = new Ground(new Float32Array(), new Uint32Array(), 0.5, [
      deck,
      { id: 'yard', label: 'Yard', kind: 'plane', position: [0, -1, 0], dimensions: [9, 0, 9] }
    ]);
    const [on, beside] = run([drop(0.2, 3), drop(0, 3, 4)], own, 8);
    expect(on.at[1]).toBeCloseTo(1.1, 2);
    expect(beside.at[1]).toBeCloseTo(-0.9, 2);
    expect(new Ground(new Float32Array(), new Uint32Array(), 0.5, [turned]).nearest([0, 2.5, 0.2], 1)?.far).toBeCloseTo(0.2, 5);
  });

  it('leaves room for the next one', () => {
    const [a, b] = run([drop(0, 1), drop(0.02, 1.4)], floor, 8);
    expect(Math.hypot(...a.at.map((v, k) => v - b.at[k]))).toBeGreaterThan(0.195);
  });
});
