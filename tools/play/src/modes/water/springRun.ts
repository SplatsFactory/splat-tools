import { PAST_EDGE, type BedMap, type WaterRegion } from './bedMap';

export interface HeightGrid {
  readonly nx: number;
  readonly nz: number;
  readonly dx: number;
  readonly x0: number;
  readonly z0: number;
}

/** A spring: where its water comes out, what it runs over, and where it ends up. */
export interface SpringShape {
  readonly grid: HeightGrid;
  /** Mouth of the pipe. */
  readonly tap: readonly [number, number, number];
  /** Where the ledge ends and water falls free. */
  readonly lipZ: number;
  /** Ends of the ledge along x. */
  readonly ledge: readonly [number, number];
  readonly pool: {
    readonly region: WaterRegion;
    /** Usual height of the pool, which its mirror image is drawn for. */
    readonly level: number;
    /** Height of the water left in the hollow to begin with. */
    readonly start: number;
  };
  /** Water sinks into the ground between these two distances, slowly at first. */
  readonly soak: readonly [number, number];
  /** Flow with the tap wide open. */
  readonly litersPerSecond: number;
}

/** Height maps of one spring, top layer first. */
export interface SpringBeds {
  readonly grid: HeightGrid;
  readonly ledge: Float32Array;
  readonly step: Float32Array;
  readonly floor: Float32Array;
}

/** Height that stands for "no stone here". */
const NOTHING = -8;

/** Reads three layers of 16-bit heights in millimeters. */
export function parseSpringBeds(buffer: ArrayBuffer, grid: HeightGrid): SpringBeds {
  const cells = grid.nx * grid.nz;
  if (buffer.byteLength !== cells * 6) throw new Error(`Spring heights have ${buffer.byteLength} bytes, expected ${cells * 6}.`);
  const view = new DataView(buffer);
  const layer = (k: number) => Float32Array.from({ length: cells }, (_, i) => view.getInt16((k * cells + i) * 2, true) / 1000);
  return { grid, ledge: layer(0), step: layer(1), floor: layer(2) };
}

/** Height at a point between cells. A corner without stone makes the whole spot empty. */
export function heightAt(layer: Float32Array, grid: HeightGrid, x: number, z: number): number {
  const gx = Math.min(grid.nx - 1.001, Math.max(0, (x - grid.x0) / grid.dx - 0.5));
  const gz = Math.min(grid.nz - 1.001, Math.max(0, (z - grid.z0) / grid.dx - 0.5));
  const i = Math.floor(gx);
  const j = Math.floor(gz);
  const c = j * grid.nx + i;
  const [a, b, d, e] = [layer[c], layer[c + 1], layer[c + grid.nx], layer[c + grid.nx + 1]];
  if (Math.min(a, b, d, e) < NOTHING) return -Infinity;
  const fx = gx - i;
  const fz = gz - j;
  return (a * (1 - fx) + b * fx) * (1 - fz) + (d * (1 - fx) + e * fx) * fz;
}

/** Small repeatable random numbers, so the water looks the same on every visit. */
export function randomFrom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The way one drop takes from the pipe to the pool. */
export interface RunPath {
  /** How far the tap has to be open before water takes this way, 0 to 1. */
  readonly needs: number;
  /** x, y, z every `PATH_STEP` seconds. */
  readonly points: Float32Array;
  /** 1 while it slides over stone, 0 while it falls. */
  readonly touching: Uint8Array;
  /** Steps at which it hit something hard. */
  readonly hits: readonly number[];
  readonly seconds: number;
}

export const PATH_STEP = 1 / 120;
const LONGEST = 5.5;
/** Stretch before the lip over which water gathers into strands. */
const GATHER = 0.32;
/** Most that water piles up for steering, in meters. */
const HEAP = 0.09;

/** A place on the lip where water comes together and falls as one strand. */
interface DripPoint {
  readonly x: number;
  readonly needs: number;
}

/** Drip points along the lip, uneven like real ones. Those near the middle run first. */
function dripPoints([from, to]: readonly [number, number], random: () => number): DripPoint[] {
  const points: DripPoint[] = [];
  const middle = (from + to) / 2 + 0.05;
  const half = (to - from) / 2;
  for (let x = from + 0.2; x < to - 0.14; x += 0.055 + 0.11 * random()) {
    points.push({ x, needs: Math.min(0.92, Math.max(0, (Math.abs(x - middle) / half) * 0.75 + (random() - 0.35) * 0.45)) });
  }
  return points;
}

/**
 * Lets drops go at the pipe and follows them down: free fall, a splash where they land, a slide over
 * the stones that finds the gaps between them, and off the lip.
 */
export function traceRun(shape: SpringShape, beds: SpringBeds, count: number, gravity = 9.81): RunPath[] {
  const { grid, tap, lipZ, ledge, pool } = shape;
  const random = randomFrom(11);
  const paths: RunPath[] = [];
  const drips = dripPoints(ledge, random);
  const steps = Math.floor(LONGEST / PATH_STEP);
  const E = grid.dx;
  // Water that is already there pushes later water aside, so a full flow covers the stones instead of
  // following one channel. `steer` is the ledge with that water on it.
  const steer = beds.ledge.slice();
  const heap = (x: number, z: number) => {
    const i = Math.floor((x - grid.x0) / E);
    const j = Math.floor((z - grid.z0) / E);
    for (let b = -1; b <= 1; b++) {
      for (let a = -1; a <= 1; a++) {
        const c = (j + b) * grid.nx + i + a;
        steer[c] += (beds.ledge[c] + HEAP - steer[c]) * (a === 0 && b === 0 ? 0.004 : 0.0015);
      }
    }
  };
  for (let k = 0; k < count; k++) {
    const needs = (k + 0.5) / count;
    // A trickle hangs down the wall. More water shoots further out and spreads wider.
    const wide = 0.007 + 0.016 * Math.sqrt(needs);
    const turn = random() * Math.PI * 2;
    const off = Math.sqrt(random()) * wide;
    let x = tap[0] + Math.cos(turn) * off;
    let y = tap[1] + Math.sin(turn) * off;
    let z = tap[2] + 0.01 * random();
    let vx = (random() - 0.5) * 0.06;
    let vy = -0.15;
    let vz = 0.04 + needs * (0.5 + 0.25 * random());
    const film = 0.004 + 0.012 * random();
    const drag = 5 + 3 * random();
    // A strand is thin on its own and frays into a sheet when the tap is wide open.
    const aside = (random() + random() - 1) * (0.008 + 0.05 * needs ** 3);
    const sway = 0.5 + random() * 1.2;
    const swayAt = random() * 6.28;
    const points: number[] = [];
    const touching: number[] = [];
    const hits: number[] = [];
    let ended = false;
    let still = 0;
    let drip: DripPoint | null = null;
    for (let s = 0; s < steps; s++) {
      points.push(x, y, z);
      vy -= gravity * PATH_STEP;
      const nx = x + vx * PATH_STEP;
      let ny = y + vy * PATH_STEP;
      const nz = z + vz * PATH_STEP;
      if (z < lipZ && nz >= lipZ) {
        // Water lets go of the lip and falls straight.
        vx *= 0.12;
        vz = 0.25 + 0.35 * Math.min(1, Math.max(0, vz));
      }
      let layer: Float32Array | null = null;
      let ground = -Infinity;
      if (nz < lipZ && nx > ledge[0] && nx < ledge[1]) {
        ground = heightAt(beds.ledge, grid, nx, nz);
        layer = beds.ledge;
      } else {
        const stone = heightAt(beds.step, grid, nx, nz);
        if (Number.isFinite(stone) && y > stone - 0.05) {
          ground = stone;
          layer = beds.step;
        }
      }
      let touches = 0;
      if (layer && ny < ground + film) {
        touches = 1;
        ny = Math.max(ground + film, y - 0.03);
        const slope = layer === beds.ledge ? steer : layer;
        const rise = (a: number, b: number) => (Number.isFinite(a) && Number.isFinite(b) ? (a - b) / (2 * E) : 0);
        const sx = rise(heightAt(slope, grid, nx + E, nz), heightAt(slope, grid, nx - E, nz));
        const sz = rise(heightAt(slope, grid, nx, nz + E), heightAt(slope, grid, nx, nz - E));
        const len = Math.hypot(sx, 1, sz);
        const n = [-sx / len, 1 / len, -sz / len];
        const into = vx * n[0] + vy * n[1] + vz * n[2];
        if (into < 0) {
          const hard = into < -1.2;
          const soft = layer === beds.ledge ? 1 : 0.35;
          const bounce = hard ? 1 + 0.16 * soft * random() : 1;
          vx -= bounce * into * n[0];
          vy -= bounce * into * n[1];
          vz -= bounce * into * n[2];
          if (hard) {
            // Water that lands spreads out in every direction and then runs downhill.
            hits.push(s);
            const way = random() * Math.PI * 2;
            const push = -into * soft * (0.05 + 0.3 * random());
            vx += Math.cos(way) * push;
            vz += Math.sin(way) * push * 0.6;
          }
        }
        const slow = Math.exp(-drag * PATH_STEP);
        vx = vx * slow + Math.sin(s * PATH_STEP * 5 + swayAt) * sway * PATH_STEP;
        vy *= slow;
        // Water behind pushes water ahead over small bumps.
        vz = vz * slow + 0.5 * PATH_STEP;
        if (layer === beds.ledge) {
          heap(nx, nz);
          const near = (nz - (lipZ - GATHER)) / GATHER;
          if (near > 0) {
            drip ??= drips.reduce<DripPoint | null>((best, d) => (d.needs <= needs && (!best || Math.abs(d.x - nx) < Math.abs(best.x - nx)) ? d : best), null);
            if (drip && Math.abs(drip.x - nx) < 0.1 + 0.55 * (1 - needs) ** 4) vx += ((drip.x + aside - nx) * 11 - vx) * Math.min(1, near * 1.4) * 0.35;
          }
        }
      }
      touching.push(touches);
      still = Math.hypot(vx, vy, vz) < 0.04 ? still + 1 : 0;
      x = nx;
      y = ny;
      z = nz;
      const bottom = Math.max(pool.level, heightAt(beds.floor, grid, x, z));
      if (!touches && z > lipZ - 0.1 && y <= bottom) {
        points.push(x, bottom, z);
        touching.push(0);
        ended = true;
        break;
      }
      if (still > 40) break;
    }
    // Drops that get stuck between stones are left out: others show the way around.
    if (!ended) continue;
    paths.push({
      needs,
      points: Float32Array.from(points),
      touching: Uint8Array.from(touching),
      hits,
      seconds: (points.length / 3 - 1) * PATH_STEP
    });
  }
  return paths;
}

/** Position along a path, between its steps. */
export function pathAt(path: RunPath, seconds: number): [number, number, number] {
  const last = path.points.length / 3 - 1;
  const t = Math.min(last, Math.max(0, seconds / PATH_STEP));
  const k = Math.min(last - 1, Math.floor(t));
  const f = t - k;
  const p = path.points;
  const mix = (o: number) => p[k * 3 + o] * (1 - f) + p[k * 3 + 3 + o] * f;
  return [mix(0), mix(1), mix(2)];
}

/** Ground under the spring for the water simulation, with where water arrives and where it soaks away. */
export function buildSpringBed(shape: SpringShape, beds: SpringBeds, paths: readonly RunPath[], cells: number): BedMap {
  const { region } = shape.pool;
  const width = region.maxX - region.minX;
  const depth = region.maxZ - region.minZ;
  const dx = Math.max(width, depth) / cells;
  const nx = Math.round(width / dx);
  const nz = Math.round(depth / dx);
  const bed = new Float32Array(nx * nz);
  const feed = new Float32Array(nx * nz);
  let floorY = Infinity;
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const h = heightAt(beds.floor, shape.grid, region.minX + (i + 0.5) * dx, region.minZ + (j + 0.5) * dx);
      bed[j * nx + i] = Number.isFinite(h) ? h : PAST_EDGE;
      if (Number.isFinite(h)) floorY = Math.min(floorY, h);
    }
  }
  // Each landing wets a small round patch.
  const reach = 0.06;
  const span = Math.ceil(reach / dx);
  let total = 0;
  for (const { points } of paths) {
    const x = (points[points.length - 3] - region.minX) / dx - 0.5;
    const z = (points[points.length - 1] - region.minZ) / dx - 0.5;
    for (let j = Math.max(0, Math.round(z) - span); j <= Math.min(nz - 1, Math.round(z) + span); j++) {
      for (let i = Math.max(0, Math.round(x) - span); i <= Math.min(nx - 1, Math.round(x) + span); i++) {
        const away = Math.hypot(i - x, j - z) / span;
        if (away >= 1) continue;
        feed[j * nx + i] += 1 - away;
        total += 1 - away;
      }
    }
  }
  for (let j = 0; j < nz; j++) {
    const z = region.minZ + (j + 0.5) * dx;
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;
      const side = Math.min(i, nx - 1 - i) * dx;
      const t = Math.max((z - shape.soak[0]) / (shape.soak[1] - shape.soak[0]), 1 - side / 0.25);
      if (t > 0) feed[c] = -4 * Math.min(1, t) ** 2;
      else if (total > 0) feed[c] /= total * dx * dx;
    }
  }
  return { nx, nz, x0: region.minX, z0: region.minZ, dx, floorY, bed, feed, solid: new Uint8Array(nx * nz), rim: new Float32Array(nx * nz).fill(1) };
}
