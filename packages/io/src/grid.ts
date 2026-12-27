import type { Point2 } from './shore';

// Masks over a grid of `nx` by `nz` cells, row by row.

export function neighbors(c: number, nx: number, nz: number): number[] {
  const u = c % nx;
  return [u > 0 ? c - 1 : -1, u < nx - 1 ? c + 1 : -1, c >= nx ? c - nx : -1, c < nx * (nz - 1) ? c + nx : -1];
}

export function nearestOpen(wall: Uint8Array, nx: number, nz: number, at: number, reach: number): number {
  const [u, v] = [at % nx, Math.floor(at / nx)];
  for (let r = 0; r <= reach; r++) {
    for (let b = Math.max(0, v - r); b <= Math.min(nz - 1, v + r); b++) {
      for (let a = Math.max(0, u - r); a <= Math.min(nx - 1, u + r); a++) {
        if (Math.max(Math.abs(a - u), Math.abs(b - v)) === r && !wall[b * nx + a]) return b * nx + a;
      }
    }
  }
  return -1;
}

/** Makes islands part of the water: whatever stands there pokes through by itself. */
export function fillHoles(mask: Uint8Array, nx: number, nz: number): void {
  const outside = new Uint8Array(nx * nz);
  const queue: number[] = [];
  const visit = (c: number) => {
    if (outside[c] || mask[c]) return;
    outside[c] = 1;
    queue.push(c);
  };
  for (let u = 0; u < nx; u++) [u, (nz - 1) * nx + u].forEach(visit);
  for (let v = 0; v < nz; v++) [v * nx, v * nx + nx - 1].forEach(visit);
  for (let head = 0; head < queue.length; head++) for (const nb of neighbors(queue[head], nx, nz)) if (nb >= 0) visit(nb);
  for (let c = 0; c < mask.length; c++) if (!outside[c]) mask[c] = 1;
}

/** Follows the border of the wet cells around `inside`, along cell corners, with water on the left. */
export function trace(mask: Uint8Array, nx: number, nz: number, inside: number): Point2[] {
  const wet = (u: number, v: number) => u >= 0 && v >= 0 && u < nx && v < nz && mask[v * nx + u] === 1;
  // Walk left to the edge of the water, which is on the outer border now that holes are filled.
  let u = inside % nx;
  const v = Math.floor(inside / nx);
  while (wet(u - 1, v)) u--;
  let at: Point2 = [u, v];
  const first: Point2 = [u, v];
  let dir = 1; // 0 +u, 1 +v, 2 -u, 3 -v. Down the left side of the first cell.
  const step: Point2[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  // Cells ahead of a corner, on the water side and on the far side, for each direction.
  const waterSide: Point2[] = [[0, -1], [0, 0], [-1, 0], [-1, -1]];
  const farSide: Point2[] = [[0, 0], [-1, 0], [-1, -1], [0, -1]];
  const path: Point2[] = [];
  do {
    path.push(at);
    at = [at[0] + step[dir][0], at[1] + step[dir][1]];
    const on = ([a, b]: Point2) => wet(at[0] + a, at[1] + b);
    if (on(farSide[dir])) dir = (dir + 1) % 4;
    else if (!on(waterSide[dir])) dir = (dir + 3) % 4;
  } while ((at[0] !== first[0] || at[1] !== first[1]) && path.length < mask.length * 4);
  return path;
}

/** Takes the staircase out of a path along cell corners. */
export function smooth(path: Point2[], passes = 8): Point2[] {
  let out = path;
  for (let pass = 0; pass < passes; pass++) {
    const from = out;
    const n = from.length;
    out = from.map((p, k): Point2 => {
      const [a, b] = [from[(k + n - 1) % n], from[(k + 1) % n]];
      return [(a[0] + p[0] * 2 + b[0]) / 4, (a[1] + p[1] * 2 + b[1]) / 4];
    });
  }
  return out;
}
