import type { GaussianSplatScene } from '../../splat/types';

/** Rectangle of the scene the water covers, in world meters. */
export interface WaterRegion {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

/**
 * What the water stands on: one height per grid cell, read from the splats.
 * Cell `(i, j)` is centered at `(x0 + (i + 0.5) * dx, z0 + (j + 0.5) * dx)`.
 */
export interface BedMap {
  readonly nx: number;
  readonly nz: number;
  readonly x0: number;
  readonly z0: number;
  readonly dx: number;
  readonly floorY: number;
  /** Height of the floor, or of the top of whatever stands on it. */
  readonly bed: Float32Array;
  /** 1 where something stands on the floor, 0 on open floor and past the edge of the scan. */
  readonly solid: Uint8Array;
  /** 0 where the water area ends, 1 further in. Water is drawn rounded off where this runs out. */
  readonly rim: Float32Array;
  /** 1 where water leaves for good, such as below a dam. */
  readonly sink?: Uint8Array;
  /** Distance past the edge that water falls from, negative behind it. Water is drawn up to 0. */
  readonly past?: Float32Array;
  /**
   * On sloping ground, where water arrives and leaves. Above 0: this cell's share of the inflow, per
   * square meter. Below 0: the share of its depth that soaks away per second.
   */
  readonly feed?: Float32Array;
  /** In a pool, the floor as light and sight meet it. It goes on past the walls, where `solid` is 1. */
  readonly under?: Float32Array;
  /** How far the edge of a pool stands over the still water. */
  readonly coping?: number;
}

export interface BedMapOptions {
  region?: WaterRegion;
  /** Cells along the longer side of the region. */
  cells?: number;
  /** Size of the occupancy voxels in meters. */
  voxel?: number;
  /** Splats fainter than this do not hold water. */
  minOpacity?: number;
  /** Nothing above this height over the floor counts as an obstacle. */
  maxHeight?: number;
}

/** Highest a surface can rise above the floor and still be floor (grass, thresholds, uneven ground). */
const FLOOR_TOLERANCE = 0.1;
/** Voxels around a column that decide whether it is still on the scan. */
const EDGE_BLUR = 5;
/** Share of them that must be ground. Below 0.5, so the inside corner of a room still counts. */
const EDGE_SHARE = 0.4;
/** Height that keeps water off cells past the edge of the scan. */
export const PAST_EDGE = 50;
/** Width in meters over which free-standing water rounds off to the floor. */
const RIM = 0.32;
/** Anything lower than this on the border is grass or clutter, not a wall that holds water up. */
const WALL_HEIGHT = 0.8;
/** Separate pockets smaller than this share of the open floor are the insides of furniture. */
const MIN_ROOM_SHARE = 0.15;

function percentile(sorted: Float32Array, t: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(t * (sorted.length - 1))))];
}

/** The scene's footprint without stray splats, capped so one grid still resolves ripples. */
export function defaultWaterRegion(scene: GaussianSplatScene, maxSide = 9): WaterRegion {
  const step = Math.max(1, Math.floor(scene.count / 200_000));
  const n = Math.floor(scene.count / step);
  const xs = new Float32Array(n);
  const zs = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    xs[k] = scene.positions[k * step * 3];
    zs[k] = scene.positions[k * step * 3 + 2];
  }
  xs.sort();
  zs.sort();
  const fit = (lo: number, hi: number): [number, number] => {
    const mid = (lo + hi) / 2;
    const half = Math.max(0.25, Math.min(maxSide, hi - lo) / 2);
    return [mid - half, mid + half];
  };
  const [minX, maxX] = fit(percentile(xs, 0.002), percentile(xs, 0.998));
  const [minZ, maxZ] = fit(percentile(zs, 0.002), percentile(zs, 0.998));
  return { minX, maxX, minZ, maxZ };
}

/**
 * Height of the main floor: the lowest strong peak in the area of upward-facing splats.
 * Tables and ceilings also peak, so the lowest one wins rather than the tallest.
 */
export function estimateFloorY(scene: GaussianSplatScene, minOpacity = 0.3): number {
  const { count, positions, scales, rotations, opacities } = scene;
  const binSize = 0.02;
  const minY = scene.bounds.min[1];
  const bins = Math.min(20_000, Math.max(1, Math.ceil((scene.bounds.max[1] - minY) / binSize) + 1));
  const area = new Float64Array(bins);
  for (let i = 0; i < count; i++) {
    if (opacities[i] < minOpacity) continue;
    const s = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
    const thin = s[0] <= s[1] && s[0] <= s[2] ? 0 : s[1] <= s[2] ? 1 : 2;
    if (Math.abs(axisOf(rotations, i, thin)[1]) < 0.8) continue;
    const a = Math.min(0.3, s[(thin + 1) % 3]) * Math.min(0.3, s[(thin + 2) % 3]);
    const b = Math.min(bins - 1, Math.max(0, Math.floor((positions[i * 3 + 1] - minY) / binSize)));
    area[b] += a * opacities[i];
  }
  const smooth = new Float64Array(bins);
  let peak = 0;
  for (let b = 0; b < bins; b++) {
    smooth[b] = (area[b - 1] ?? 0) + area[b] * 2 + (area[b + 1] ?? 0);
    peak = Math.max(peak, smooth[b]);
  }
  if (peak <= 0) return minY;
  for (let b = 0; b < bins; b++) {
    if (smooth[b] < peak * 0.35) continue;
    // Climb to the top of this first strong hill.
    let top = b;
    while (top + 1 < bins && smooth[top + 1] >= smooth[top]) top++;
    return minY + (top + 0.5) * binSize;
  }
  return minY;
}

/** World direction of a splat's local axis 0, 1 or 2. */
function axisOf(rot: Float32Array, i: number, axis: number): [number, number, number] {
  const x = rot[i * 4];
  const y = rot[i * 4 + 1];
  const z = rot[i * 4 + 2];
  const w = rot[i * 4 + 3];
  if (axis === 0) return [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)];
  if (axis === 1) return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
  return [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)];
}

/**
 * Reads the floor and everything standing on it from a splat scene.
 *
 * Each column of voxels is climbed from the floor for as long as it stays occupied, so a wheel or a
 * wall blocks water while a wing or a tabletop overhead does not. Floor the scan never saw (under
 * furniture, inside a pedestal) is filled in: pockets closed off from the open floor become solid,
 * and small holes take the height of the floor around them.
 */
export function buildBedMap(scene: GaussianSplatScene, options: BedMapOptions = {}): BedMap {
  const region = options.region ?? defaultWaterRegion(scene);
  const voxel = options.voxel ?? 0.05;
  const minOpacity = options.minOpacity ?? 0.3;
  const maxHeight = options.maxHeight ?? 2.2;
  const cells = Math.max(8, Math.round(options.cells ?? 256));
  const width = region.maxX - region.minX;
  const depth = region.maxZ - region.minZ;
  const floorY = estimateFloorY(scene, minOpacity);

  // 1. Occupancy: the top of the splats in each voxel, or -Infinity when it is empty.
  const vx = Math.max(2, Math.ceil(width / voxel));
  const vz = Math.max(2, Math.ceil(depth / voxel));
  const baseY = floorY - 0.3;
  const vy = Math.max(4, Math.ceil((maxHeight + 0.3) / voxel));
  const top = new Float32Array(vx * vz * vy).fill(-Infinity);
  const mark = (x: number, y: number, z: number) => {
    const i = Math.floor((x - region.minX) / voxel);
    const j = Math.floor((z - region.minZ) / voxel);
    const k = Math.floor((y - baseY) / voxel);
    if (i < 0 || j < 0 || k < 0 || i >= vx || j >= vz || k >= vy) return;
    const at = (j * vx + i) * vy + k;
    if (y > top[at]) top[at] = y;
  };
  const { count, positions, scales, rotations, opacities } = scene;
  for (let n = 0; n < count; n++) {
    if (opacities[n] < minOpacity) continue;
    const px = positions[n * 3];
    const py = positions[n * 3 + 1];
    const pz = positions[n * 3 + 2];
    const s = [scales[n * 3], scales[n * 3 + 1], scales[n * 3 + 2]];
    const thin = s[0] <= s[1] && s[0] <= s[2] ? 0 : s[1] <= s[2] ? 1 : 2;
    const u = (thin + 1) % 3;
    const v = (thin + 2) % 3;
    // Stamp the splat's face, not just its center: floor splats are wider than a voxel.
    const eu = Math.min(1.2 * s[u], 0.5);
    const ev = Math.min(1.2 * s[v], 0.5);
    const nu = Math.ceil(eu / voxel);
    const nv = Math.ceil(ev / voxel);
    if (nu <= 1 && nv <= 1 && eu < voxel * 0.5 && ev < voxel * 0.5) {
      mark(px, py, pz);
      continue;
    }
    const au = axisOf(rotations, n, u);
    const av = axisOf(rotations, n, v);
    for (let a = -nu; a <= nu; a++) {
      for (let b = -nv; b <= nv; b++) {
        const fa = a / nu;
        const fb = b / nv;
        if (fa * fa + fb * fb > 1.01) continue;
        const du = fa * eu;
        const dv = fb * ev;
        mark(px + au[0] * du + av[0] * dv, py + au[1] * du + av[1] * dv, pz + au[2] * du + av[2] * dv);
      }
    }
  }

  // 2. Climb each column from the floor.
  const columns = vx * vz;
  const floorSearch = Math.ceil((0.3 + 0.25) / voxel);
  const climb = (levels: Float32Array, o: number): number => {
    let k = 0;
    while (k <= floorSearch && levels[o + k] === -Infinity) k++;
    if (k > floorSearch) return Number.NaN;
    let h = levels[o + k];
    for (let q = k + 1, gap = 0; q < vy; q++) {
      if (levels[o + q] !== -Infinity) {
        h = levels[o + q];
        gap = 0;
        // One empty voxel is scan noise; two is open air.
      } else if (++gap === 2) break;
    }
    return h;
  };
  const height = new Float32Array(columns);
  const highest = new Float32Array(columns).fill(-Infinity);
  for (let c = 0; c < columns; c++) {
    height[c] = climb(top, c * vy);
    for (let q = 0; q < vy; q++) highest[c] = Math.max(highest[c], top[c * vy + q]);
  }

  // 3. Label the open floor. Columns with no floor join it for now. Thin scans leave gaps in
  // furniture, so for this step each column is climbed together with its neighbors.
  const isOpen = (c: number) => !(height[c] > floorY + FLOOR_TOLERANCE + voxel);
  const merged = new Float32Array(vy);
  const climbWide = (c: number): number => {
    const i = c % vx;
    const j = (c - i) / vx;
    merged.fill(-Infinity);
    for (let b = Math.max(0, j - 1); b <= Math.min(vz - 1, j + 1); b++) {
      for (let a = Math.max(0, i - 1); a <= Math.min(vx - 1, i + 1); a++) {
        const o = (b * vx + a) * vy;
        for (let q = 0; q < vy; q++) if (top[o + q] > merged[q]) merged[q] = top[o + q];
      }
    }
    return climb(merged, 0);
  };
  const wide = new Float32Array(columns);
  for (let c = 0; c < columns; c++) wide[c] = climbWide(c);
  const label = new Int32Array(columns);
  const sizes = [0];
  const queue = new Int32Array(columns);
  const clear = new Uint8Array(columns);
  for (let c = 0; c < columns; c++) clear[c] = isOpen(c) && !(wide[c] > floorY + FLOOR_TOLERANCE + voxel) ? 1 : 0;
  for (let c = 0; c < columns; c++) {
    if (label[c] !== 0 || !clear[c]) continue;
    const id = sizes.length;
    let head = 0;
    let tail = 0;
    label[c] = id;
    queue[tail++] = c;
    while (head < tail) {
      const at = queue[head++];
      const i = at % vx;
      const j = (at - i) / vx;
      const near = [i > 0 ? at - 1 : -1, i < vx - 1 ? at + 1 : -1, j > 0 ? at - vx : -1, j < vz - 1 ? at + vx : -1];
      for (const nb of near) {
        if (nb < 0 || label[nb] !== 0 || !clear[nb]) continue;
        label[nb] = id;
        queue[tail++] = nb;
      }
    }
    sizes.push(tail);
  }
  // Hand the rim back one voxel deep. Deeper than that is the inside of something thin-walled.
  for (let c = 0; c < columns; c++) {
    if (label[c] !== 0 || !isOpen(c)) continue;
    const i = c % vx;
    const j = (c - i) / vx;
    for (let b = Math.max(0, j - 1); b <= Math.min(vz - 1, j + 1) && label[c] === 0; b++) {
      for (let a = Math.max(0, i - 1); a <= Math.min(vx - 1, i + 1); a++) {
        const nb = b * vx + a;
        if (clear[nb]) label[c] = label[nb];
      }
    }
  }
  const largest = Math.max(...sizes);

  // 4. Closed pockets are solid: up to whatever covers them, or else as high as the walls around them.
  // Other holes take the floor around them. Both read the scan as climbed, never each other.
  const nearest = (c: number, reach: number, accept: (nb: number) => boolean, value: (nb: number) => number) => {
    const i = c % vx;
    const j = (c - i) / vx;
    for (let r = 1; r <= reach; r++) {
      let sum = 0;
      let hits = 0;
      for (let b = -r; b <= r; b++) {
        for (let a = -r; a <= r; a++) {
          if (Math.max(Math.abs(a), Math.abs(b)) !== r) continue;
          if (i + a < 0 || j + b < 0 || i + a >= vx || j + b >= vz) continue;
          const nb = c + a + b * vx;
          if (!accept(nb)) continue;
          sum += value(nb);
          hits++;
        }
      }
      if (hits > 0) return sum / hits;
    }
    return Number.NaN;
  };
  // Ground share around each column. Where it runs low is the edge of the scan, which gives a smooth
  // outline where single columns would leave a ragged one.
  const ground = new Float32Array(columns);
  for (let j = 0; j < vz; j++) {
    for (let i = 0; i < vx; i++) {
      let hits = 0;
      let all = 0;
      for (let b = Math.max(0, j - EDGE_BLUR); b <= Math.min(vz - 1, j + EDGE_BLUR); b++) {
        for (let a = Math.max(0, i - EDGE_BLUR); a <= Math.min(vx - 1, i + EDGE_BLUR); a++) {
          all++;
          if (!Number.isNaN(height[b * vx + a])) hits++;
        }
      }
      ground[j * vx + i] = hits / all;
    }
  }
  // Past the edge is bare ground that connects to the border. Holes inside the scan get filled below.
  const past = new Uint8Array(columns);
  let tail = 0;
  const flood = (c: number) => {
    if (past[c] || ground[c] >= EDGE_SHARE) return;
    past[c] = 1;
    queue[tail++] = c;
  };
  for (let i = 0; i < vx; i++) [i, (vz - 1) * vx + i].forEach(flood);
  for (let j = 0; j < vz; j++) [j * vx, j * vx + vx - 1].forEach(flood);
  for (let head = 0; head < tail; head++) {
    const at = queue[head];
    const i = at % vx;
    if (i > 0) flood(at - 1);
    if (i < vx - 1) flood(at + 1);
    if (at >= vx) flood(at - vx);
    if (at < columns - vx) flood(at + vx);
  }
  const isFloor = (c: number) => height[c] <= floorY + FLOOR_TOLERANCE + voxel;
  const isWall = (c: number) => !isOpen(c);
  const filled = new Float32Array(columns);
  for (let c = 0; c < columns; c++) {
    if (isWall(c)) {
      filled[c] = Math.max(height[c], wide[c]);
    } else if (past[c]) {
      filled[c] = PAST_EDGE;
    } else if (label[c] === 0 || sizes[label[c]] < largest * MIN_ROOM_SHARE) {
      const covered = highest[c] > floorY + FLOOR_TOLERANCE + voxel;
      const h = covered ? highest[c] : nearest(c, vx + vz, isWall, (nb) => wide[nb]);
      filled[c] = Number.isNaN(h) ? floorY : h;
    } else if (Number.isNaN(height[c])) {
      const h = nearest(c, 8, isFloor, (nb) => height[nb]);
      filled[c] = Number.isNaN(h) ? floorY : h;
    } else {
      filled[c] = height[c];
    }
  }

  // 5. A median pass drops lone spikes, then the voxel map is sampled onto the finer water grid.
  const calm = new Float32Array(columns);
  const window: number[] = [];
  for (let j = 0; j < vz; j++) {
    for (let i = 0; i < vx; i++) {
      window.length = 0;
      for (let b = -1; b <= 1; b++) {
        for (let a = -1; a <= 1; a++) {
          const x = Math.min(vx - 1, Math.max(0, i + a));
          const z = Math.min(vz - 1, Math.max(0, j + b));
          window.push(filled[z * vx + x]);
        }
      }
      window.sort((p, q) => p - q);
      calm[j * vx + i] = window[4];
    }
  }

  const dx = Math.max(width, depth) / cells;
  const nx = Math.max(8, Math.round(width / dx));
  const nz = Math.max(8, Math.round(depth / dx));
  const bed = new Float32Array(nx * nz);
  const solid = new Uint8Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    const gz = Math.min(vz - 1, Math.max(0, ((j + 0.5) * dx) / voxel - 0.5));
    const j0 = Math.min(vz - 2, Math.floor(gz));
    for (let i = 0; i < nx; i++) {
      const gx = Math.min(vx - 1, Math.max(0, ((i + 0.5) * dx) / voxel - 0.5));
      const i0 = Math.min(vx - 2, Math.floor(gx));
      const fx = gx - i0;
      const fz = gz - j0;
      const corners = [j0 * vx + i0, j0 * vx + i0 + 1, (j0 + 1) * vx + i0, (j0 + 1) * vx + i0 + 1];
      const shares = [(1 - fx) * (1 - fz), fx * (1 - fz), (1 - fx) * fz, fx * fz];
      let sum = 0;
      let share = 0;
      let covered = 0;
      for (let k = 0; k < 4; k++) {
        covered += ground[corners[k]] * shares[k];
        if (calm[corners[k]] === PAST_EDGE) continue;
        sum += calm[corners[k]] * shares[k];
        share += shares[k];
      }
      const edge = share < 1e-6 || (share < 1 - 1e-6 && covered < EDGE_SHARE);
      const h = edge ? PAST_EDGE : sum / share;
      bed[j * nx + i] = h;
      solid[j * nx + i] = !edge && h > floorY + FLOOR_TOLERANCE ? 1 : 0;
    }
  }
  return { nx, nz, x0: region.minX, z0: region.minZ, dx, floorY, bed, solid, rim: rimOf(bed, floorY + WALL_HEIGHT, nx, nz, RIM / dx) };
}

/**
 * Distance to where water would stand free, as a share of `reach` cells: ground the scan never saw, or
 * the border. A wall on the border holds the water up, so it does not count.
 */
function rimOf(bed: Float32Array, wallY: number, nx: number, nz: number, reach: number): Float32Array {
  const dist = new Float32Array(nx * nz);
  const near = (i: number, j: number) => (i < 0 || j < 0 || i >= nx || j >= nz ? Infinity : dist[j * nx + i]);
  const D = Math.SQRT2;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;
      const border = i === 0 || j === 0 || i === nx - 1 || j === nz - 1;
      if (bed[c] === PAST_EDGE || (border && bed[c] < wallY)) continue;
      dist[c] = Math.min(near(i - 1, j) + 1, near(i, j - 1) + 1, near(i - 1, j - 1) + D, near(i + 1, j - 1) + D);
    }
  }
  for (let j = nz - 1; j >= 0; j--) {
    for (let i = nx - 1; i >= 0; i--) {
      const c = j * nx + i;
      dist[c] = Math.min(dist[c], near(i + 1, j) + 1, near(i, j + 1) + 1, near(i + 1, j + 1) + D, near(i - 1, j + 1) + D);
    }
  }
  // Averaging takes the staircase out of the outline. Pulled in first, so it still ends inside the scan.
  const inset = 3;
  const out = new Float32Array(nx * nz);
  for (let c = 0; c < out.length; c++) out[c] = Math.min(1, Math.max(0, (dist[c] - inset) / reach));
  for (let pass = 0; pass < 2; pass++) {
    const from = out.slice();
    for (let j = 1; j < nz - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        let sum = 0;
        for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) sum += from[(j + b) * nx + i + a];
        out[j * nx + i] = sum / 9;
      }
    }
  }
  return out;
}

/** Cubic meters needed to fill the bed to `level`. */
export function volumeAtLevel(map: BedMap, level: number): number {
  let sum = 0;
  for (let i = 0; i < map.bed.length; i++) if (!map.sink?.[i]) sum += Math.max(0, level - map.bed[i]);
  return sum * map.dx * map.dx;
}

/**
 * How many times over upward-facing splats at floor height cover the map. Around 1 for a scan that
 * stands upright, and close to 0 for one that is tilted, where nothing level sits at one height.
 */
export function levelFloorCover(scene: GaussianSplatScene, map: BedMap): number {
  const { count, positions, scales, rotations, opacities } = scene;
  const [w, d] = [map.nx * map.dx, map.nz * map.dx];
  let area = 0;
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3] - map.x0;
    const z = positions[i * 3 + 2] - map.z0;
    if (x < 0 || z < 0 || x > w || z > d || Math.abs(positions[i * 3 + 1] - map.floorY) > 0.15) continue;
    const s = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
    const thin = s[0] <= s[1] && s[0] <= s[2] ? 0 : s[1] <= s[2] ? 1 : 2;
    if (Math.abs(axisOf(rotations, i, thin)[1]) < 0.8) continue;
    area += Math.PI * Math.min(0.3, s[(thin + 1) % 3]) * Math.min(0.3, s[(thin + 2) % 3]) * opacities[i];
  }
  return area / (w * d);
}

/** Bed height at a world position, clamped to the map. */
export function bedAt(map: BedMap, x: number, z: number): number {
  const i = Math.min(map.nx - 1, Math.max(0, Math.floor((x - map.x0) / map.dx)));
  const j = Math.min(map.nz - 1, Math.max(0, Math.floor((z - map.z0) / map.dx)));
  return map.bed[j * map.nx + i];
}

/**
 * Square meters a hose of this radius covers, weighted the way the simulation pours: most in the
 * middle, none at the rim, nothing onto solid cells.
 */
export function hoseArea(map: BedMap, x: number, z: number, radius: number): number {
  let sum = 0;
  for (let j = 0; j < map.nz; j++) {
    const dz = (map.z0 + (j + 0.5) * map.dx - z) / radius;
    if (Math.abs(dz) >= 1) continue;
    for (let i = 0; i < map.nx; i++) {
      const dx = (map.x0 + (i + 0.5) * map.dx - x) / radius;
      const away = dx * dx + dz * dz;
      const c = j * map.nx + i;
      if (away < 1 && !map.solid[c] && map.bed[c] !== PAST_EDGE) sum += (1 - away) * 2;
    }
  }
  return sum * map.dx * map.dx;
}

/** The open floor spot farthest from anything solid: where the hose goes. */
export function clearestSpot(map: BedMap): [number, number] {
  const { nx, nz, solid } = map;
  const dist = new Float32Array(nx * nz);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;
      if (solid[c] || map.bed[c] === PAST_EDGE) continue;
      const left = i > 0 ? dist[c - 1] : 0;
      const up = j > 0 ? dist[c - nx] : 0;
      dist[c] = Math.min(left, up) + 1;
    }
  }
  let best = 0;
  let at = 0;
  for (let j = nz - 1; j >= 0; j--) {
    for (let i = nx - 1; i >= 0; i--) {
      const c = j * nx + i;
      const right = i < nx - 1 ? dist[c + 1] : 0;
      const down = j < nz - 1 ? dist[c + nx] : 0;
      dist[c] = Math.min(dist[c], Math.min(right, down) + 1);
      if (dist[c] > best) {
        best = dist[c];
        at = c;
      }
    }
  }
  const i = at % nx;
  return [map.x0 + (i + 0.5) * map.dx, map.z0 + ((at - i) / nx + 0.5) * map.dx];
}
