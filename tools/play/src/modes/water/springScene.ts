import type { SpringShape } from './springRun';

/**
 * Cedar Mountain Spring: a pipe in the back wall of a stone alcove, a ledge of loose stones under it,
 * and a hollow in the ground below. The splat stands as upright as its own trickle, which hangs
 * straight down, and faces the ledge. That trickle is the origin and is taken out of the file, so
 * all the water on screen is drawn by the page.
 *
 * `cedar-spring.beds` holds three height maps read from the splat: the ledge, the stone that sticks
 * out under it, and the ground. The oval, the notch and the drips were read off the splat by hand:
 * the dark wet hollow, its low side at the front, and the moss that already had drops hanging from it.
 */
export const CEDAR_SPRING: SpringShape = {
  grid: { nx: 176, nz: 200, dx: 0.025, x0: -2.2, z0: -1 },
  tap: [0, 0.11, 0.005],
  lipZ: 1.075,
  lean: 0.05,
  ledge: [-1.2, 1.12],
  pool: { region: { minX: -1.5, maxX: 1.9, minZ: 0.25, maxZ: 3.55 }, level: -3.235, start: -3.25, basin: [-0.25, 1.36, 1.02, 0.66], notch: [0.25, 0.24, -3.25] },
  soak: [2.3, 3.2],
  litersPerSecond: 7,
  drips: [
    [-1.055, -2.42, 0.56, -3.0],
    [-0.905, -2.4, 0.6, -3.03],
    [0.04, -2.42, 0.71, -2.93]
  ]
};
