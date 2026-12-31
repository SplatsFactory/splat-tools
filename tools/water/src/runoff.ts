import { fillHoles, neighbors, type ScanExtent, type SplatCloudForCollision } from '@splat-tools/io';

/** Cell centers (x0 + (i + 0.5) dx, z0 + (j + 0.5) dx), in the upright splat's units. */
export interface RainGrid {
  readonly x0: number;
  readonly z0: number;
  readonly nx: number;
  readonly nz: number;
  readonly dx: number;
  /** NaN = unobserved. Not a zero-height drain. */
  readonly bed: Float64Array;
}

export interface Storm {
  readonly mmPerHour: number;
  readonly minutes: number;
  readonly metersPerUnit: number;
}
export type Crossing = readonly [number, number];

/** A coarse surface estimate, not bare-earth survey data. Do not force uneven ground onto a floor. */
export function rainGrid(cloud: SplatCloudForCollision, { min, max, long }: ScanExtent, cells = 112): RainGrid {
  const dx = Math.max(max[0] - min[0], max[2] - min[2]) / cells;
  if (!(dx > 0)) throw new Error('No terrain in this splat');
  const [x0, , z0] = min;
  const nx = Math.ceil((max[0] - x0) / dx);
  const nz = Math.ceil((max[2] - z0) / dx);
  const bins = Array.from({ length: nx * nz }, (): number[] => []);
  const { count, positions, opacities, scales } = cloud;
  // Bound the scratch space even for multi-million point files.
  const stride = Math.max(1, Math.ceil(count / 600_000));
  for (let k = 0; k < count; k += stride) {
    const p = 3 * k;
    if (opacities[k] < 0.2 || Math.max(scales[p], scales[p + 1], scales[p + 2]) > long * 0.02) continue;
    const u = Math.floor((positions[p] - x0) / dx);
    const v = Math.floor((positions[p + 2] - z0) / dx);
    const y = positions[p + 1];
    if (u >= 0 && v >= 0 && u < nx && v < nz && y >= min[1] && y <= max[1]) bins[v * nx + u].push(y);
  }
  // A low quantile suppresses canopy where ground is visible, without selecting the deepest stray point.
  const raw = bins.map((ys) => ys.sort((a, b) => a - b)[Math.floor(ys.length / 4)] ?? NaN);
  const bed = Float64Array.from(raw);
  for (let c = 0; c < raw.length; c++) {
    const nearby: number[] = [];
    const u = c % nx;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const y = raw[c + i + j * nx];
      if (u + i >= 0 && u + i < nx && Number.isFinite(y)) nearby.push(y);
    }
    // Close pinholes only. Preserve banks and ditches with support in adjacent cells.
    if (nearby.length < 3) bed[c] = NaN;
    else if (nearby.length >= 5) {
      nearby.sort((a, b) => a - b);
      const mid = nearby.length >> 1;
      const median = (nearby[mid] + nearby[(nearby.length - 1) >> 1]) / 2;
      if (!Number.isFinite(raw[c]) || raw[c] < nearby[1] - dx || raw[c] > nearby[nearby.length - 2] + dx) bed[c] = median;
      else bed[c] = (raw[c] + median) / 2;
    }
  }
  if (bed.filter(Number.isFinite).length < 16) throw new Error('Not enough connected ground for rain');
  return { x0, z0, nx, nz, dx, bed };
}

// Simulated seconds. Independent of frame rate and the speed selected for playback.
const STEP = 5;

/**
 * Exploratory, impermeable surface routing. Each shared face transfers the same volume out of
 * one cell and into the other. No groundwater, channel survey or inferred pipe dimensions.
 * Both scenarios advance in lockstep so a switch never compares different instants.
 */
export class Runoff {
  private readonly ground: Float64Array;
  private readonly active: Int32Array;
  private readonly edges: Int32Array;
  private readonly outlets: Int32Array;
  private readonly closed: Float64Array;
  private readonly open: Float64Array;
  private readonly change: Float64Array;
  private readonly area: number;
  private readonly share: number;
  private remainder = 0;
  private outOpen = 0;
  private outClosed = 0;
  seconds = 0;

  constructor(readonly grid: RainGrid, readonly storm: Storm, readonly culvert?: Crossing) {
    const { bed, nx, nz, dx } = grid;
    if (culvert && (culvert[0] === culvert[1] || culvert.some((i) => !Number.isFinite(bed[i])))) {
      throw new Error('Mark two different ground cells');
    }
    const { metersPerUnit } = storm;
    this.ground = bed.map((y) => y * metersPerUnit);
    this.area = (dx * metersPerUnit) ** 2;
    // Limit travel on wide cells. At most a quarter of a donor's depth per face,
    // even on cliffs. The culvert is a separate exchange after the surface step.
    this.share = 0.24 * Math.min(1, STEP * 0.4 / (dx * metersPerUnit));
    this.closed = new Float64Array(bed.length);
    this.open = culvert ? new Float64Array(bed.length) : this.closed;
    this.change = new Float64Array(bed.length);
    const inside = Uint8Array.from(bed, (y) => Number.isFinite(y) ? 1 : 0);
    fillHoles(inside, nx, nz);
    const edges = [], outlets = [], active = [];
    for (let i = 0; i < bed.length; i++) {
      if (!Number.isFinite(bed[i])) continue;
      active.push(i);
      const around = neighbors(i, nx, nz);
      if (around.some((j) => j < 0 || !inside[j])) outlets.push(i);
      for (const j of around) if (j > i && Number.isFinite(bed[j])) edges.push(i, j);
    }
    this.active = Int32Array.from(active);
    this.edges = Int32Array.from(edges);
    this.outlets = Int32Array.from(outlets);
  }

  depth(blocked: boolean): Float64Array {
    return blocked ? this.closed : this.open;
  }

  reset(): void {
    this.open.fill(0);
    this.closed.fill(0);
    this.remainder = this.seconds = this.outOpen = this.outClosed = 0;
  }

  /** Advances only whole steps, retaining fractional time across frames. */
  advance(seconds: number): void {
    this.remainder += seconds;
    while (this.remainder >= STEP) {
      const raining = Math.max(0, Math.min(STEP, this.storm.minutes * 60 - this.seconds));
      const rain = raining * this.storm.mmPerHour / 3_600_000;
      this.outClosed += this.step(this.closed, rain);
      if (this.culvert) this.outOpen += this.step(this.open, rain, this.culvert);
      this.seconds += STEP;
      this.remainder -= STEP;
    }
  }

  private step(h: Float64Array, rain: number, pipe?: Crossing): number {
    const { ground, change, edges, share, active, outlets } = this;
    change.fill(0);
    for (let k = 0; k < active.length; k++) h[active[k]] += rain;
    for (let k = 0; k < edges.length; k += 2) {
      const a = edges[k], b = edges[k + 1];
      const head = ground[a] + h[a] - (ground[b] + h[b]);
      const transfer = share * Math.max(-h[b], Math.min(h[a], head));
      change[a] -= transfer;
      change[b] += transfer;
    }
    for (let k = 0; k < active.length; k++) h[active[k]] += change[active[k]];
    if (pipe) {
      // An ideal link below the ridge, not a sized culvert. Can back up in either direction.
      const [a, b] = pipe;
      const equalize = (ground[a] + h[a] - (ground[b] + h[b])) / 2;
      const flow = Math.max(-h[b], Math.min(h[a], equalize));
      h[a] -= flow;
      h[b] += flow;
    }
    let out = 0;
    for (let k = 0; k < outlets.length; k++) {
      const i = outlets[k];
      out += h[i];
      h[i] = 0;
    }
    return out;
  }

  measure(blocked: boolean) {
    const { mmPerHour, minutes } = this.storm;
    const rainM3 = this.active.length * this.area * mmPerHour * Math.min(this.seconds, minutes * 60) / 3_600_000;
    const storedM3 = this.depth(blocked).reduce((sum, h) => sum + h, 0) * this.area;
    const drainedM3 = (blocked || !this.culvert ? this.outClosed : this.outOpen) * this.area;
    return { rainM3, storedM3, drainedM3, cells: this.active.length };
  }
}
