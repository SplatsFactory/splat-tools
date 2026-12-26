import type { SpringShape } from './springRun';

/**
 * Cedar Mountain Spring: a pipe in the back wall of a stone alcove, a ledge of loose stones under it,
 * and a hollow in the ground below. The scan is stood upright by the scanned trickle, which hangs
 * straight down, and turned to face the ledge. That trickle is the origin and is taken out of the
 * file, so all the water on screen is drawn by the page.
 *
 * `cedar-spring.beds` holds three height maps read from the scan: the ledge, the stone that sticks
 * out under it, and the ground.
 */
export const CEDAR_SPRING: SpringShape = {
  grid: { nx: 176, nz: 200, dx: 0.025, x0: -2.2, z0: -1 },
  tap: [0, 0.11, 0.005],
  lipZ: 1.09,
  ledge: [-1.2, 1.12],
  pool: { region: { minX: -1.5, maxX: 1.9, minZ: 0.25, maxZ: 3.55 }, level: -3.29, start: -3.31 },
  soak: [2.7, 3.45],
  litersPerSecond: 7
};
