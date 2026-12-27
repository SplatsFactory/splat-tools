import type { SplatCloud } from './clearWater';
import { fillHoles, nearestOpen, neighbors, smooth, trace } from './grid';
import { simplify, type Point2, type ScanExtent } from './shore';

export interface FoundPool {
  /** The inner edge of the coping, `[x, z]` in order. */
  readonly outline: Point2[];
  /** Height of the still water. */
  readonly level: number;
  /** Height of the coping. */
  readonly rim: number;
  /** Guess at the color of the floor, from the color of the water, and that of the coping. */
  readonly color?: string;
  readonly coping?: string;
}

// Shares of the scan's longest side, unless they say otherwise.
const CELL = 0.001;
/** How far over or under a click the deck may lie. */
const NEAR = 0.02;
/** How far from a click the pool may go on. */
const REACH = 0.8;
/** How far around a click the deck shows its height. */
const AROUND = 0.12;
const STEP = 0.0004;
/** How far under the deck something may lie and still be part of it. The tightest that closes the pool wins. */
const TOLERANCES = [0.0006, 0.0012, 0.002] as const;
/** How far from the deck's height something still lies flat with it. */
const FLUSH = 0.002;
const HAZE = 0.02;
const MIN_OPACITY = 0.2;
/** Share of a cell that is covered at the edge of the deck. */
const EDGE = 0.45;
/** Cells of deck around the water that must lie flat, and the share of them. No lake has such a shore. */
const RING = 8;
const RING_FLAT = 0.7;
/** Side of a square as big as the smallest and the biggest pool. */
const SIDES = [0.012, 0.75] as const;
/** Share of the water that must lie at one height to be its surface. Clear pools are mostly holes in a scan. */
const FILM = 0.35;
/** How far the water stands under the coping, as a share of the side of a square as big as the pool: about 12 cm in most. */
export const FREEBOARD = 0.02;

/** Where one splat covers the ground, seen from above. */
interface Print {
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly alpha: number;
  /** Inverse of its spread in x and z. */
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly rx: number;
  readonly rz: number;
}

function print({ positions, scales, rotations, opacities }: SplatCloud, i: number, soft: number): Print {
  const [x, y, z, w] = [rotations[i * 4], rotations[i * 4 + 1], rotations[i * 4 + 2], rotations[i * 4 + 3]];
  const [sx, sy, sz] = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
  const [ax, ay, az] = [(1 - 2 * (y * y + z * z)) * sx, 2 * (x * y - w * z) * sy, 2 * (x * z + w * y) * sz];
  const [bx, by, bz] = [2 * (x * z - w * y) * sx, 2 * (y * z + w * x) * sy, (1 - 2 * (x * x + y * y)) * sz];
  const xx = ax * ax + ay * ay + az * az + soft * soft;
  const zz = bx * bx + by * by + bz * bz + soft * soft;
  const xz = ax * bx + ay * by + az * bz;
  const det = xx * zz - xz * xz;
  return {
    x: positions[i * 3],
    y: positions[i * 3 + 1],
    z: positions[i * 3 + 2],
    alpha: Math.min(0.99, opacities[i]),
    a: zz / det,
    b: -xz / det,
    c: xx / det,
    rx: 2 * Math.sqrt(xx),
    rz: 2 * Math.sqrt(zz)
  };
}

/** Heights that much of the ground lies at, the one that covers most first. */
function heights(prints: readonly Print[], step: number, middle: number): number[] {
  const bins = new Map<number, number>();
  for (const p of prints) {
    const bin = Math.round((p.y - middle) / step);
    bins.set(bin, (bins.get(bin) ?? 0) + p.alpha * p.rx * p.rz);
  }
  const at = (bin: number) => (bins.get(bin - 1) ?? 0) / 2 + (bins.get(bin) ?? 0) + (bins.get(bin + 1) ?? 0) / 2;
  return [...bins.keys()]
    .filter((bin) => [1, 2, 3].every((k) => at(bin) >= at(bin - k) && at(bin) > at(bin + k)))
    .sort((p, q) => at(q) - at(p))
    .slice(0, 5)
    .map((bin) => middle + bin * step);
}

/** Half of the weight lies under this height. */
function middleOf(list: readonly { readonly y: number; readonly w: number }[]): number {
  const sorted = [...list].sort((p, q) => p.y - q.y);
  let left = sorted.reduce((sum, p) => sum + p.w, 0) / 2;
  for (const { y, w } of sorted) if ((left -= w) <= 0) return y;
  return sorted[sorted.length - 1].y;
}

/**
 * Finds a swimming pool around a point on it. A pool lies in a flat deck, a hand's breadth under it.
 * Its water is clear or a mirror, so a scan has little there: seen from above the pool is a hole in
 * the deck with a sharp edge. Returns null where no flat deck runs all the way around.
 */
export function findPool(cloud: SplatCloud, at: readonly [number, number, number], { min, max, long }: ScanExtent): FoundPool | null {
  const g = long * CELL;
  if (at[0] < min[0] || at[0] > max[0] || at[2] < min[2] || at[2] > max[2]) return null;
  const span = (axis: 0 | 2) => [Math.max(min[axis] - g * RING, at[axis] - long * REACH), Math.min(max[axis] + g * RING, at[axis] + long * REACH)];
  const [[x0, x1], [z0, z1]] = [span(0), span(2)];
  const nx = Math.ceil((x1 - x0) / g);
  const nz = Math.ceil((z1 - z0) / g);
  const cellAt = (x: number, z: number) => (x < x0 || z < z0 || x >= x0 + nx * g || z >= z0 + nz * g ? -1 : Math.floor((z - z0) / g) * nx + Math.floor((x - x0) / g));
  const start = cellAt(at[0], at[2]);

  const prints: Print[] = [];
  const { count, positions, scales, opacities } = cloud;
  for (let i = 0; i < count; i++) {
    if (opacities[i] < MIN_OPACITY || Math.abs(positions[i * 3 + 1] - at[1]) > long * NEAR) continue;
    if (Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]) <= long * HAZE) prints.push(print(cloud, i, g * 0.4));
  }
  const close = prints.filter((p) => Math.hypot(p.x - at[0], p.z - at[2]) < long * AROUND);

  let best: { readonly pool: FoundPool; readonly flat: number } | null = null;
  for (const rim of heights(close, long * STEP, at[1])) {
    for (const tolerance of TOLERANCES) {
      const deck = cover(prints.filter((p) => p.y > rim - long * tolerance), x0, z0, g, nx, nz);
      const wet = openAround(deck, start, nx, nz);
      if (!wet) continue;
      const side = Math.sqrt(wet.reduce((sum, w) => sum + w, 0)) * g;
      if (side < long * SIDES[0] || side > long * SIDES[1]) continue;
      const ring = ringOf(wet, nx, nz);
      const level = cover(prints.filter((p) => Math.abs(p.y - rim) <= long * FLUSH), x0, z0, g, nx, nz);
      const flat = ring.reduce((sum, c) => sum + (level[c] > EDGE ? 1 : 0), 0) / ring.length;
      if (flat < RING_FLAT || (best && flat <= best.flat)) continue;
      const beside = new Set(ring);
      const coping = middleOf(prints.filter((p) => beside.has(cellAt(p.x, p.z)) && Math.abs(p.y - rim) <= long * FLUSH).map((p) => ({ y: p.y, w: p.alpha * p.rx * p.rz })));
      const film = prints.filter((p) => wet[cellAt(p.x, p.z)] === 1 && p.y < coping - long * STEP);
      const surface = heights(film, long * STEP, coping)[0] ?? coping;
      const shown = cover(film.filter((p) => Math.abs(p.y - surface) <= long * STEP * 3), x0, z0, g, nx, nz);
      const seen = shown.reduce((sum, v, c) => sum + (wet[c] && v > EDGE ? 1 : 0), 0) * g * g;
      best = {
        flat,
        pool: {
          outline: edgeOfDeck(deck, wet, start, x0, z0, g, nx, nz),
          rim: coping,
          level: seen > side * side * FILM ? surface : coping - side * FREEBOARD,
          color: floorColor(meanColor(cloud, (x, y, z) => y < coping && wet[cellAt(x, z)] === 1)),
          coping: hex(meanColor(cloud, (x, y, z) => Math.abs(y - coping) <= long * FLUSH && beside.has(cellAt(x, z))))
        }
      };
      break;
    }
  }
  return best && best.pool.outline.length >= 3 ? best.pool : null;
}

type Color = readonly [number, number, number];

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toScreen = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/** Color of the splats that `counts` picks, by how much each one shows. */
function meanColor({ count, positions, scales, opacities, colors }: SplatCloud, counts: (x: number, y: number, z: number) => boolean): Color | undefined {
  const sum = [0, 0, 0];
  let weight = 0;
  for (let i = 0; i < count; i++) {
    if (opacities[i] < 0.05 || !counts(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2])) continue;
    const [a, b, c] = [scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]];
    const w = opacities[i] * Math.max(a * b, b * c, a * c);
    for (let k = 0; k < 3; k++) sum[k] += toLinear(Math.min(1, Math.max(0, colors[i * 3 + k]))) * w;
    weight += w;
  }
  return weight > 0 ? [sum[0] / weight, sum[1] / weight, sum[2] / weight] : undefined;
}

const hex = (color: Color | undefined): string | undefined =>
  color && `#${color.map((v) => Math.round(255 * Math.min(1, Math.max(0, toScreen(v)))).toString(16).padStart(2, '0')).join('')}`;

/** Light that comes back up through a meter and a half of clear water. */
const THROUGH: Color = [0.26, 0.73, 0.8];
const LEAST_LIGHT = 0.28;

/** Color of the floor that makes clear water look the way it does in the scan. Most of its tint is the water's, not the floor's. */
function floorColor(water: Color | undefined): string | undefined {
  if (!water) return undefined;
  const floor = water.map((v, k) => v / THROUGH[k]);
  const seen = floor[0] * 0.2126 + floor[1] * 0.7152 + floor[2] * 0.0722;
  // What a scan holds of clear water is partly a dark mirror image. Few pools have a dark floor.
  const gray = Math.max(LEAST_LIGHT, seen);
  return hex(floor.map((v) => Math.min(0.75, Math.max(0.03, gray + (v - seen) * 0.4))) as unknown as Color);
}

/** How much of each cell the splats hide, from 0 to 1. */
function cover(prints: readonly Print[], x0: number, z0: number, g: number, nx: number, nz: number): Float32Array {
  const clear = new Float32Array(nx * nz).fill(1);
  for (const p of prints) {
    const [u0, u1] = [Math.max(0, Math.floor((p.x - p.rx - x0) / g)), Math.min(nx - 1, Math.floor((p.x + p.rx - x0) / g))];
    const [v0, v1] = [Math.max(0, Math.floor((p.z - p.rz - z0) / g)), Math.min(nz - 1, Math.floor((p.z + p.rz - z0) / g))];
    for (let v = v0; v <= v1; v++) {
      const dz = z0 + (v + 0.5) * g - p.z;
      for (let u = u0; u <= u1; u++) {
        const dx = x0 + (u + 0.5) * g - p.x;
        const e = p.a * dx * dx + 2 * p.b * dx * dz + p.c * dz * dz;
        if (e < 9) clear[v * nx + u] *= 1 - p.alpha * Math.exp(-0.5 * e);
      }
    }
  }
  return blur(clear.map((v) => 1 - v), nx, nz);
}

/** Closes pinholes between splats: each cell with its neighbors, 1 2 1 both ways. */
function blur(from: Float32Array, nx: number, nz: number): Float32Array {
  const across = from.map((v, c) => (from[c % nx > 0 ? c - 1 : c] + v * 2 + from[c % nx < nx - 1 ? c + 1 : c]) / 4);
  return across.map((v, c) => (across[c >= nx ? c - nx : c] + v * 2 + across[c < nx * (nz - 1) ? c + nx : c]) / 4);
}

/** The open cells around a start, without narrow side arms. Null when they run out of the scan. */
function openAround(deck: Float32Array, start: number, nx: number, nz: number): Uint8Array | null {
  const closed = Uint8Array.from(deck, (v) => (v > EDGE ? 1 : 0));
  const reach = (blocked: Uint8Array): Uint8Array | null => {
    const first = nearestOpen(blocked, nx, nz, start, 6);
    if (first < 0) return null;
    const out = new Uint8Array(nx * nz);
    out[first] = 1;
    const queue = [first];
    for (let head = 0; head < queue.length; head++) {
      for (const nb of neighbors(queue[head], nx, nz)) {
        if (nb < 0) return null;
        if (out[nb] || blocked[nb]) continue;
        out[nb] = 1;
        queue.push(nb);
      }
    }
    return out;
  };
  const wide = grow(closed, nx, nz, 2);
  const core = reach(wide);
  if (!core) return null;
  const wet = grow(core, nx, nz, 2);
  for (let c = 0; c < wet.length; c++) if (closed[c]) wet[c] = 0;
  fillHoles(wet, nx, nz);
  return wet;
}

function grow(mask: Uint8Array, nx: number, nz: number, by: number): Uint8Array {
  let out = mask;
  for (let pass = 0; pass < by; pass++) {
    const from = out;
    out = from.slice();
    for (let v = 0, c = 0; v < nz; v++) {
      for (let u = 0; u < nx; u++, c++) {
        if (from[c]) continue;
        if ((u > 0 && from[c - 1]) || (u < nx - 1 && from[c + 1]) || (v > 0 && from[c - nx]) || (v < nz - 1 && from[c + nx])) out[c] = 1;
      }
    }
  }
  return out;
}

function ringOf(wet: Uint8Array, nx: number, nz: number): number[] {
  const near = grow(wet, nx, nz, 2);
  const far = grow(near, nx, nz, RING - 2);
  const ring: number[] = [];
  far.forEach((v, c) => {
    if (v && !near[c]) ring.push(c);
  });
  return ring;
}

/** The outline of the wet cells, moved to where the deck covers just enough. */
function edgeOfDeck(deck: Float32Array, wet: Uint8Array, start: number, x0: number, z0: number, g: number, nx: number, nz: number): Point2[] {
  const inside = nearestOpen(wet.map((v) => 1 - v), nx, nz, start, 8);
  if (inside < 0) return [];
  const at = (u: number, v: number) => {
    const [a, b] = [Math.min(nx - 2, Math.max(0, Math.floor(u - 0.5))), Math.min(nz - 2, Math.max(0, Math.floor(v - 0.5)))];
    const [s, t] = [u - 0.5 - a, v - 0.5 - b];
    const c = b * nx + a;
    return (deck[c] * (1 - s) + deck[c + 1] * s) * (1 - t) + (deck[c + nx] * (1 - s) + deck[c + nx + 1] * s) * t;
  };
  const path = smooth(trace(wet, nx, nz, inside), 2).map(([u, v]): Point2 => {
    for (let pass = 0; pass < 3; pass++) {
      const [du, dv] = [at(u + 0.5, v) - at(u - 0.5, v), at(u, v + 0.5) - at(u, v - 0.5)];
      const steep = du * du + dv * dv;
      if (steep < 0.01) break;
      const step = Math.max(-0.6, Math.min(0.6, (EDGE - at(u, v)) / Math.sqrt(steep))) / Math.sqrt(steep);
      u += du * step;
      v += dv * step;
    }
    return [u, v];
  });
  return simplify(smooth(path, 4), 0.5).map(([u, v]): Point2 => [x0 + u * g, z0 + v * g]);
}
