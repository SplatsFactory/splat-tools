import type { SplatCloud } from './clearWater';
import type { Point2 } from './shore';
import { distanceToOutline, insideOutline } from './spillWall';

/** Height of the deck, and how far under it the water stands. */
export const DECK = 0.3;
export const DOWN = 0.12;
/** 8 by 4 meters with a round end, in a splat 24 meters long. */
export const EDGE: readonly Point2[] = [
  [-5, -2],
  [3, -2],
  ...Array.from({ length: 11 }, (_, k): Point2 => [3 + Math.sin(((k + 1) / 12) * Math.PI) * 2, -Math.cos(((k + 1) / 12) * Math.PI) * 2]),
  [3, 2],
  [-5, 2]
];

/**
 * A made-up garden with a pool, the way a scan shows one: a sharp edge, a few thin sheets of
 * its water, and the mirror image of the garden under it instead of a floor.
 */
export function madePool(dense = 1): SplatCloud {
  const at: number[] = [];
  const size: number[] = [];
  const paint: number[] = [];
  const show: number[] = [];
  let seed = 7;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const between = (a: number, b: number) => a + (b - a) * random();
  const add = (p: number[], s: number[], [r, g, b]: number[], opacity = 0.97) => {
    const light = between(0.92, 1.08);
    at.push(...p);
    size.push(...s);
    paint.push(r * light, g * light, b * light);
    show.push(opacity);
  };
  const edge = [...EDGE];

  // Pavers up to the pool, with a paler coping. Smaller ones near the edge keep it sharp.
  const step = 0.09 / dense;
  for (let x = -8; x < 8; x += step) {
    for (let z = -5; z < 5; z += step) {
      const away = distanceToOutline(edge, x, z);
      if (insideOutline(edge, x, z) || away < 0.03) continue;
      const near = away < 0.45;
      const joint = !near && (Math.abs(((x + 80) % 0.8) - 0.4) > 0.37 || Math.abs(((z + 80) % 0.8) - 0.4) > 0.37);
      const stone = 0.05 * Math.sin(Math.floor((x + 80) / 0.8) * 7 + Math.floor((z + 80) / 0.8) * 13);
      const color = near ? [0.74, 0.7, 0.63] : joint ? [0.42, 0.38, 0.33] : [0.62 + stone, 0.55 + stone, 0.47 + stone];
      const wide = Math.min(step * 0.62, Math.max(0.018, away * 0.5));
      add([x, DECK + between(-0.004, 0.004), z], [wide, 0.004, wide], color);
      if (away < 0.12) add([x + between(-0.02, 0.02), DECK, z + between(-0.02, 0.02)], [0.02, 0.004, 0.02], color);
    }
  }
  // Lawn, hedges on three sides and a wall with windows.
  for (let k = 0; k < 26_000 * dense; k++) {
    const [x, z] = [between(-12, 12), between(-9, 9)];
    if (Math.abs(x) < 8 && Math.abs(z) < 5) continue;
    add([x, DECK - 0.05 + between(-0.05, 0.05), z], [0.09, 0.03, 0.09], [between(0.2, 0.32), between(0.36, 0.5), 0.16]);
  }
  for (let k = 0; k < 26_000 * dense; k++) {
    const s = random() * 42;
    const [x, z] = s < 9 ? [-11, -s] : s < 33 ? [s - 21, 8] : [11, 33 - s];
    const y = DECK + random() * 2.2;
    const leaf = between(0.12, 0.3) * (0.6 + (y - DECK) * 0.25);
    add([x + between(-0.5, 0.5), y, z + between(-0.5, 0.5)], [0.07, 0.07, 0.07], [leaf, leaf * 1.7, leaf * 0.6], 0.9);
  }
  for (let x = -8; x < 8; x += step * 1.4) {
    for (let y = DECK; y < DECK + 3.4; y += step * 1.4) {
      const window = Math.abs(((x + 80) % 3.2) - 1.6) < 0.8 && y > DECK + 0.7 && y < DECK + 2.6;
      add([x, y, -7], [step, step, 0.01], window ? [0.22, 0.3, 0.38] : [0.88, 0.85, 0.78]);
    }
  }
  // What is left of the water: thin sheets that miss most of it, and a dark mirror image far below.
  for (let k = 0; k < 90; k++) {
    const [x, z] = [between(-4.6, 4.4), between(-1.7, 1.7)];
    if (distanceToOutline(edge, x, z) < 0.3 || !insideOutline(edge, x, z)) continue;
    add([x, DECK - DOWN + between(-0.01, 0.01), z], [between(0.06, 0.16), 0.004, between(0.06, 0.16)], [0.25, 0.62, 0.66], 0.6);
  }
  for (let k = 0; k < 7_000 * dense; k++) {
    add([between(-6, 6), DECK - between(1.4, 3.4), between(-3, 3)], [0.12, 0.08, 0.12], [0.14, 0.34, 0.36], 0.7);
  }

  const count = show.length;
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4 + 3] = 1;
  return {
    count,
    positions: Float32Array.from(at),
    scales: Float32Array.from(size),
    rotations,
    colors: Float32Array.from(paint, (v) => Math.min(1, v)),
    opacities: Float32Array.from(show)
  };
}
