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
  /**
   * Slope added to the ledge along x. A splat is only upright to within a few degrees, which decides
   * where a film a millimeter thick runs.
   */
  readonly lean: number;
  /** Ends of the ledge along x. */
  readonly ledge: readonly [number, number];
  readonly pool: {
    readonly region: WaterRegion;
    /** Usual height of the pool, which its mirror image is drawn for. */
    readonly level: number;
    /** Height of the water left in the hollow to begin with. */
    readonly start: number;
    /**
     * Oval the pool keeps to: middle and half sizes along x and z. Mud and leaves around it hold the
     * water in. The splat shows them, but its heights are too rough to be watertight.
     */
    readonly basin: readonly [number, number, number, number];
    /** Where the pool runs over: middle and half width along x, and how high it stands before it does. */
    readonly notch: readonly [number, number, number];
  };
  /** Water sinks into the ground between these two distances, slowly at first. */
  readonly soak: readonly [number, number];
  /** Flow with the tap wide open. */
  readonly litersPerSecond: number;
  /** Where water that found its way through the wall drips from moss, and the height it lands at. */
  readonly drips: readonly (readonly [number, number, number, number])[];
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

/** Tap openings the film is worked out for. Everything between is blended. */
export const OPENINGS = [0.06, 0.25, 0.55, 1] as const;
const GRAVITY = 9.81;
/** How easily a film runs over rough stone (Manning, metric). */
const SMOOTH = 50;
/** Seconds per step of the film, steps until it has settled, and steps its overflow is averaged over. */
const FILM_STEP = 0.01;
const SETTLE = [1600, 700] as const;
const MEASURED = 100;
/** Below this many meters stone is only damp. */
const DAMP = 0.0003;

/** How fast water leaves the pipe toward the front. A trickle hangs down the wall. */
export const tapSpeed = (open: number): number => 0.08 + 0.5 * Math.sqrt(open);

/** Water on the ledge once it has settled, on the columns and rows of the height maps from `i0`, `j0`. */
export interface LedgeFilm {
  readonly nx: number;
  readonly nz: number;
  readonly i0: number;
  readonly j0: number;
  /** Meters of water per cell, for each opening. */
  readonly depth: readonly Float32Array[];
  /** Seconds since the water in a cell hit the ledge. */
  readonly age: Float32Array;
  /** Liters a second going over the lip per column, for each opening. */
  readonly over: readonly Float32Array[];
}

/** Lets water run over the ledge until nothing changes. It fills hollows, and parts around stones. */
export function settleLedge(shape: SpringShape, beds: SpringBeds): LedgeFilm {
  const { grid, ledge, lipZ, lean, tap } = shape;
  const { dx } = grid;
  const i0 = Math.max(0, Math.floor((ledge[0] - grid.x0) / dx));
  const j0 = Math.max(0, Math.floor((tap[2] - 0.35 - grid.z0) / dx));
  const nx = Math.min(grid.nx, Math.ceil((ledge[1] - grid.x0) / dx)) - i0;
  const nz = Math.min(grid.nz, Math.round((lipZ - grid.z0) / dx)) - j0;
  const cells = nx * nz;
  const xAt = (i: number) => grid.x0 + (i + i0 + 0.5) * dx;
  const zAt = (j: number) => grid.z0 + (j + j0 + 0.5) * dx;
  const bed = new Float64Array(cells);
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) bed[j * nx + i] = beds.ledge[(j + j0) * grid.nx + i + i0] + lean * xAt(i);
  const h = new Float64Array(cells);
  const change = new Float64Array(cells);
  /** Meters of depth passed on in a step to the next column and the next row. */
  const right = new Float64Array(cells);
  const down = new Float64Array(cells);
  const depth: Float32Array[] = [];
  const over: Float32Array[] = [];
  const age = new Float32Array(cells).fill(-1);

  const pass = (thick: number, slope: number) => SMOOTH * thick * Math.cbrt(thick * thick) * Math.sqrt(slope) * (FILM_STEP / dx);
  const flow = (c: number, e: number): number => {
    if (h[c] <= 0 && h[e] <= 0) return 0;
    const [a, b] = [bed[c] + h[c], bed[e] + h[e]];
    const giver = a > b ? h[c] : h[e];
    const thick = Math.min(giver, Math.max(a, b) - Math.max(bed[c], bed[e]));
    if (thick <= 0) return 0;
    const drop = Math.abs(a - b);
    const moved = Math.min(giver / 4, drop / 4, pass(thick, drop / dx));
    return a > b ? moved : -moved;
  };

  OPENINGS.forEach((open, k) => {
    const spill = new Float32Array(nx);
    const [hx, , hz] = landing(shape, beds, open);
    const reach = 0.05 + 0.05 * open;
    const under: [number, number][] = [];
    let total = 0;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const near = 1 - (Math.hypot(xAt(i) - hx, zAt(j) - hz) / reach) ** 2;
        if (near <= 0) continue;
        under.push([j * nx + i, near]);
        total += near;
      }
    }
    const perStep = (open * shape.litersPerSecond * FILM_STEP) / 1000 / (dx * dx) / Math.max(1e-9, total);
    const steps = SETTLE[Math.min(k, 1)];
    for (let s = 0; s < steps; s++) {
      change.fill(0);
      for (const [c, share] of under) change[c] += perStep * share;
      for (let c = 0; c < cells; c++) {
        const [i, j] = [c % nx, Math.floor(c / nx)];
        if (i + 1 < nx) {
          right[c] = flow(c, c + 1);
          change[c] -= right[c];
          change[c + 1] += right[c];
        }
        if (j + 1 < nz) {
          down[c] = flow(c, c + nx);
          change[c] -= down[c];
          change[c + nx] += down[c];
        } else if (h[c] > 0) {
          down[c] = Math.min(h[c] / 4, pass(h[c], 0.3));
          change[c] -= down[c];
          if (s >= steps - MEASURED) spill[i] += down[c];
        } else down[c] = 0;
      }
      for (let c = 0; c < cells; c++) h[c] = Math.max(0, h[c] + change[c]);
    }
    for (let i = 0; i < nx; i++) spill[i] *= (dx * dx * 1000) / (FILM_STEP * MEASURED);
    over.push(spill);
    depth.push(Float32Array.from(h));

    // Water only comes from higher up, so going from the highest cell down each one finds where its
    // water has been before it. Cells that were wet with less water keep what they had.
    const source = new Map(under);
    const order = Array.from({ length: cells }, (_, c) => c).filter((c) => h[c] > DAMP && age[c] < 0);
    order.sort((a, b) => bed[b] + h[b] - bed[a] - h[a]);
    for (const c of order) {
      const [i, j] = [c % nx, Math.floor(c / nx)];
      let sum = 0;
      let when = 0;
      const comes = (e: number, moved: number) => {
        if (moved <= 0 || age[e] < 0) return;
        sum += moved;
        when += moved * age[e];
      };
      if (i > 0) comes(c - 1, right[c - 1]);
      if (i + 1 < nx) comes(c + 1, -right[c]);
      if (j > 0) comes(c - nx, down[c - nx]);
      if (j + 1 < nz) comes(c + nx, -down[c]);
      const fresh = (source.get(c) ?? 0) * perStep;
      const through = Math.max(sum + fresh, h[c] / 40);
      age[c] = when / Math.max(sum + fresh, 1e-12) + Math.min(0.4, (h[c] / through) * FILM_STEP);
    }
  });
  return { nx, nz, i0, j0, depth, age, over };
}

/** Where the pipe's stream meets the ledge, and after how many seconds. */
export function landing(shape: SpringShape, beds: SpringBeds, open: number): [number, number, number, number] {
  const { tap, grid, lipZ } = shape;
  for (let t = 0.05; t < 1.5; t += PATH_STEP) {
    const y = tap[1] - TAP_FALL * t - (GRAVITY / 2) * t * t;
    const z = tap[2] + tapSpeed(open) * t;
    if (z < lipZ && y <= heightAt(beds.ledge, grid, tap[0], z)) return [tap[0], y, z, t];
  }
  throw new Error('The water from the pipe misses the ledge.');
}

const PATH_STEP = 1 / 240;
/** Speeds straight down at the pipe and over the lip. */
const TAP_FALL = 0.12;
const LIP_FALL = 0.45;
/** Liters a second in one drip from the moss, for each opening. */
const SEEP = [0.006, 0.012, 0.018, 0.028] as const;

/** Water in the air: how it starts, and how much of it there is. */
export interface Ribbon {
  /** Middle of the edge it leaves. */
  readonly from: readonly [number, number, number];
  /** Meters per second sideways, down and to the front. */
  readonly speed: readonly [number, number, number];
  /** How much further to the front the tap wide open throws it, in meters per second. */
  readonly thrown: number;
  /** Half its width at the edge. Surface tension draws it together on its way down. */
  readonly half: number;
  /** Seconds since its water left the pipe. */
  readonly age: number;
  /** Height it ends at. */
  readonly end: number;
  /** Liters a second for each opening. */
  readonly flow: readonly number[];
}

/** A wet spot on stone. */
export interface WetSpot {
  readonly at: readonly [number, number, number];
  /** Slope of the stone along x and z. */
  readonly slope: readonly [number, number];
  readonly age: number;
  /** How age changes along x and z. */
  readonly ageSlope: readonly [number, number];
  /** How much falling water stirs it up here, from 0 to 1. */
  readonly stirred: number;
  /** Millimeters of water for each opening. */
  readonly depth: readonly number[];
}

/** Where falling water ends: on stone, or in the pool. */
export interface Strike {
  readonly at: readonly [number, number, number];
  readonly age: number;
  readonly flow: readonly number[];
  /** How fast it comes down. */
  readonly speed: number;
  readonly pool: boolean;
}

/** All the water between the pipe and the pool. */
export interface SpringWater {
  readonly ribbons: readonly Ribbon[];
  readonly film: readonly WetSpot[];
  /** Meters between wet spots. */
  readonly filmStep: number;
  readonly strikes: readonly Strike[];
  /** Usual seconds from the pipe to the pool. */
  readonly travel: number;
}

/** Seconds until water that starts at `down` meters per second is `drop` meters lower. */
export const fallTime = (down: number, drop: number): number => (Math.sqrt(down * down + 2 * GRAVITY * Math.max(0, drop)) - down) / GRAVITY;

/** Splits what goes over the lip into strands: each peak gets one, and wide stretches get several. */
function strandsOf(film: LedgeFilm, dx: number, random: () => number): { from: number; to: number }[] {
  const { nx, over } = film;
  const smooth = (list: Float32Array) => Array.from(list, (_, i) => [-2, -1, 0, 1, 2].reduce((sum, k) => sum + (list[i + k] ?? 0) * (3 - Math.abs(k)), 0) / 9);
  const peaks: number[] = [];
  for (const list of over) {
    const s = smooth(list);
    for (let i = 1; i + 1 < nx; i++) {
      if (s[i] < 0.003 || s[i] < s[i - 1] || s[i] <= s[i + 1]) continue;
      if (peaks.every((p) => Math.abs(p - i) * dx > 0.075)) peaks.push(i);
    }
  }
  const full = smooth(over[over.length - 1]);
  // A long even stretch falls as several strands of uneven width.
  for (let i = 0; i < nx; i++) {
    const room = 0.09 + 0.05 * random();
    if (full[i] > 0.012 && peaks.every((p) => Math.abs(p - i) * dx > room)) peaks.push(i);
  }
  peaks.sort((a, b) => a - b);
  return peaks.map((p, k) => {
    const lowest = (from: number, to: number) => {
      let best = from;
      for (let i = from; i <= to; i++) if (full[i] < full[best]) best = i;
      return Math.round((best + (from + to) / 2) / 2);
    };
    let from = k > 0 ? lowest(peaks[k - 1], p) : Math.max(0, p - Math.round(0.12 / dx));
    let to = k + 1 < peaks.length ? lowest(p, peaks[k + 1]) : Math.min(nx, p + Math.round(0.12 / dx));
    while (from < p && full[from] < 0.004) from++;
    while (to > p + 1 && full[to - 1] < 0.004) to--;
    return { from, to: Math.max(from + 1, to) };
  });
}

/** Works out where the water of a spring runs, from the pipe over the ledge and the stone below it to the pool. */
export function runSpring(shape: SpringShape, beds: SpringBeds): SpringWater {
  const { grid, tap, lipZ, pool, litersPerSecond, drips } = shape;
  const { dx } = grid;
  const random = randomFrom(11);
  const film = settleLedge(shape, beds);
  const { nx, nz, i0, j0 } = film;
  const ribbons: Ribbon[] = [];
  const strikes: Strike[] = [];
  const spots: WetSpot[] = [];

  const usual = 0.3;
  const [hx, hy, hz, hitAt] = landing(shape, beds, usual);
  const all = OPENINGS.map((open) => open * litersPerSecond);
  ribbons.push({ from: tap, speed: [0, TAP_FALL, tapSpeed(0)], thrown: tapSpeed(1) - tapSpeed(0), half: 0.03, age: 0, end: hy - 0.05, flow: all });
  strikes.push({ at: [hx, hy, hz], age: hitAt, flow: all, speed: TAP_FALL + GRAVITY * hitAt, pool: false });

  // Film on the ledge.
  const blur = (list: Float32Array, c: number) => {
    const [i, j] = [c % nx, Math.floor(c / nx)];
    let sum = 0;
    let n = 0;
    for (let b = Math.max(0, j - 1); b <= Math.min(nz - 1, j + 1); b++) {
      for (let a = Math.max(0, i - 1); a <= Math.min(nx - 1, i + 1); a++) {
        const e = b * nx + a;
        if (film.age[e] < 0) continue;
        const w = (a === i ? 2 : 1) * (b === j ? 2 : 1);
        sum += list[e] * w;
        n += w;
      }
    }
    return n > 0 ? sum / n : 0;
  };
  const age = film.age.map((_, c) => blur(film.age, c));
  const wet = (c: number) => film.age[c] >= 0;
  // A wide open tap throws its water further out.
  const furthest = landing(shape, beds, 1)[2];
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;
      if (!wet(c)) continue;
      const along = (list: ArrayLike<number>, step: number, k: number, n: number) => {
        const a = k > 0 && wet(c - step) ? c - step : c;
        const b = k + 1 < n && wet(c + step) ? c + step : c;
        return a === b ? 0 : (list[b] - list[a]) / (((b - a) / step) * dx);
      };
      const x = grid.x0 + (i + i0 + 0.5) * dx;
      const z = grid.z0 + (j + j0 + 0.5) * dx;
      const tilt = (ax: number, az: number) => heightAt(beds.ledge, grid, x + ax * dx, z + az * dx);
      spots.push({
        at: [x, tilt(0, 0), z],
        slope: [(tilt(1, 0) - tilt(-1, 0)) / (2 * dx), (tilt(0, 1) - tilt(0, -1)) / (2 * dx)],
        age: hitAt + age[c],
        ageSlope: [along(age, 1, i, nx), along(age, nx, j, nz)],
        stirred: Math.exp(-(((x - hx) ** 2 + (z - Math.min(furthest, Math.max(hz, z))) ** 2) / 0.085 ** 2)),
        depth: film.depth.map((d) => d[c] * 1000)
      });
    }
  }

  /** Follows a ribbon down to the stone that sticks out below the ledge, or into the pool. */
  const fall = (ribbon: Omit<Ribbon, 'end'>, past: number): void => {
    const { from, speed, flow } = ribbon;
    const last = fallTime(speed[1], from[1] - pool.level);
    for (let t = PATH_STEP; t < last; t += PATH_STEP) {
      const [x, z] = [from[0] + speed[0] * t, from[2] + speed[2] * t];
      const y = from[1] - speed[1] * t - (GRAVITY / 2) * t * t;
      const stone = z > past ? heightAt(beds.step, grid, x, z) : -Infinity;
      if (stone < y || y < stone - 0.08) continue;
      ribbons.push({ ...ribbon, end: stone - 0.02 });
      strikes.push({ at: [x, stone, z], age: ribbon.age + t, flow, speed: speed[1] + GRAVITY * t, pool: false });
      overStone(x, z, ribbon, t);
      return;
    }
    ribbons.push({ ...ribbon, end: pool.level - 0.03 });
    strikes.push({ at: [from[0] + speed[0] * last, pool.level, from[2] + speed[2] * last], age: ribbon.age + last, flow, speed: speed[1] + GRAVITY * last, pool: true });
  };

  /** Water that hit the stone spreads over it to its front edge and falls on from there. */
  const overStone = (x: number, z: number, ribbon: Omit<Ribbon, 'end'>, seconds: number): void => {
    let edge = z;
    while (Number.isFinite(heightAt(beds.step, grid, x, edge + dx / 2)) && edge < z + 0.6) edge += dx / 2;
    const pace = 0.6;
    const spread = ribbon.half + 0.04;
    for (let b = z - 0.06; b < edge; b += dx) {
      for (let a = -spread; a <= spread; a += dx) {
        const y = heightAt(beds.step, grid, x + a, b);
        if (!Number.isFinite(y)) continue;
        const tilt = (s: number, t: number) => {
          const h = heightAt(beds.step, grid, x + a + s * dx, b + t * dx);
          return Number.isFinite(h) ? h : y;
        };
        const thin = 1 - (a / (spread + dx)) ** 2;
        spots.push({
          at: [x + a, y, b],
          slope: [(tilt(1, 0) - tilt(-1, 0)) / (2 * dx), (tilt(0, 1) - tilt(0, -1)) / (2 * dx)],
          age: ribbon.age + seconds + Math.abs(b - z) / pace,
          ageSlope: [0, (b < z ? -1 : 1) / pace],
          stirred: Math.exp(-((a * a + (b - z) ** 2) / 0.06 ** 2)),
          depth: ribbon.flow.map((q) => (q / 1000 / (2 * spread * pace)) * 1000 * thin)
        });
      }
    }
    const y = heightAt(beds.step, grid, x, edge - dx / 2);
    ribbonAt([x, Number.isFinite(y) ? y : pool.level + 1, edge], ribbon.half * 0.8, ribbon.age + seconds + (edge - z) / pace, ribbon.flow, edge + dx);
  };

  const ribbonAt = (from: readonly [number, number, number], half: number, since: number, flow: readonly number[], past: number): void =>
    fall({ from, speed: [(random() - 0.5) * 0.06, LIP_FALL, 0.2 + 0.24 * random()], thrown: 0, half, age: since, flow }, past);

  for (const { from, to } of strandsOf(film, dx, random)) {
    const flow = film.over.map((list) => list.subarray(from, to).reduce((a, b) => a + b, 0));
    if (flow[flow.length - 1] < 0.02) continue;
    // In the middle of its water, which is not always the middle of its width.
    let middle = 0;
    let when = 0;
    let sum = 0;
    for (let i = from; i < to; i++) {
      const q = film.over.reduce((a, list) => a + list[i], 0);
      middle += q * (i + 0.5);
      when += q * Math.max(0, film.age[(nz - 1) * nx + i]);
      sum += q;
    }
    const x = grid.x0 + (middle / sum + i0) * dx;
    ribbonAt([x, heightAt(beds.ledge, grid, x, lipZ - dx), lipZ - 0.01], ((to - from) * dx) / 2, hitAt + when / sum, flow, lipZ - 0.02);
  }

  for (const [x, y, z, end] of drips) {
    const flow = SEEP.map((share) => share * (0.7 + 0.6 * random()));
    const [age, drop] = [2 + 3 * random(), fallTime(0.05, y - end)];
    ribbons.push({ from: [x, y, z], speed: [0, 0.05, 0], thrown: 0, half: 0.004, age, end, flow });
    strikes.push({ at: [x, end, z], age: age + drop, flow, speed: GRAVITY * drop, pool: false });
  }

  const ends = strikes.filter((s) => s.pool);
  const total = ends.reduce((sum, s) => sum + s.flow[1], 0);
  return { ribbons, film: spots, filmStep: dx, strikes, travel: ends.reduce((sum, s) => sum + s.age * s.flow[1], 0) / Math.max(1e-9, total) };
}

/** Ground under the spring for the water simulation, with where water arrives and where it soaks away. */
export function buildSpringBed(shape: SpringShape, beds: SpringBeds, strikes: readonly Strike[], cells: number): BedMap {
  const { region, basin, notch, level } = shape.pool;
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
      const [x, z] = [region.minX + (i + 0.5) * dx, region.minZ + (j + 0.5) * dx];
      const h = heightAt(beds.floor, shape.grid, x, z);
      // The bank rises a little over the pool. In the notch it stays lower and then ends.
      const out = Math.hypot((x - basin[0]) / basin[2], (z - basin[1]) / basin[3]);
      const inNotch = z > basin[1] ? Math.max(0, 1 - ((x - notch[0]) / notch[1]) ** 2) : 0;
      const top = level + 0.05 + (notch[2] - level - 0.05) * inNotch;
      const rise = Math.min(1, Math.max(0, (out - 0.93) / 0.14)) * (1 - inNotch * Math.min(1, Math.max(0, (out - 1.15) / 0.3)));
      bed[j * nx + i] = !Number.isFinite(h) ? PAST_EDGE : h >= top ? h : h + (top - h) * rise * rise * (3 - 2 * rise);
      if (Number.isFinite(h)) floorY = Math.min(floorY, h);
    }
  }
  // The surface runs on flat under the bank, so the ground cuts it off along its own smooth line.
  const solid = Uint8Array.from(bed, (h) => (h > level + 0.015 ? 1 : 0));
  // Each landing wets a small round patch.
  const reach = 0.034;
  const span = Math.ceil(reach / dx);
  let total = 0;
  for (const { at, flow, pool } of strikes) {
    if (!pool) continue;
    const share = flow[1] / OPENINGS[1] + flow[3];
    const x = (at[0] - region.minX) / dx - 0.5;
    const z = (at[2] - region.minZ) / dx - 0.5;
    for (let j = Math.max(0, Math.round(z) - span); j <= Math.min(nz - 1, Math.round(z) + span); j++) {
      for (let i = Math.max(0, Math.round(x) - span); i <= Math.min(nx - 1, Math.round(x) + span); i++) {
        const away = Math.hypot(i - x, j - z) / span;
        if (away >= 1) continue;
        feed[j * nx + i] += (1 - away) * share;
        total += (1 - away) * share;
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
  return { nx, nz, x0: region.minX, z0: region.minZ, dx, floorY, bed, feed, solid, rim: new Float32Array(nx * nz).fill(1) };
}
