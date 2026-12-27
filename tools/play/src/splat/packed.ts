import { computeSplatBounds } from './loaders';
import type { GaussianSplatScene } from './types';

/** Two versions of one place share a file: as it was scanned, and with its water taken out. */
export type Version = 'wet' | 'dry';

/**
 * Limit on how many splats `PackedSplat` unpacks from a progressive file.
 * - A finite number caps splats directly (always snapping to complete step boundaries).
 * - `{ share, min, max }` computes `clamp(round(total * share), min, max)` from the file's
 *   total splats for this version, so large scenes keep a usable share while staying bounded.
 */
export type PackedSplatCap =
  | number
  | {
      readonly share: number;
      readonly min: number;
      readonly max: number;
    };

/** Resolves a numeric or share-based cap against a file's total splats for the chosen version. */
export function resolvePackedCap(cap: PackedSplatCap, totalSplats: number): number {
  if (typeof cap === 'number') return Number.isFinite(cap) ? Math.max(1, Math.floor(cap)) : Infinity;
  const scaled = Math.round(totalSplats * cap.share);
  return Math.max(1, Math.min(cap.max, Math.max(cap.min, scaled)));
}

/** Whether a cap stops before the end of a large progressive file. */
export const isCapped = (cap: PackedSplatCap): boolean => typeof cap !== 'number' || Number.isFinite(cap);

/** Bytes of the box that 256 splats share, and bytes of a splat. */
const BOX = 48;
const ROW = 16;
/** Same limits as in a .splat file. */
const [THINNEST, LARGEST] = [1e-4, 2];

interface Header {
  readonly boxes: number;
  readonly rows: number;
  /** How many splats of each step are in both versions, only in `wet` and only in `dry`. */
  readonly steps: readonly (readonly [number, number, number])[];
}

/** Whether a file is one that `scripts/pack-splat.mjs` wrote. */
export const isPacked = (bytes: Uint8Array): boolean => /^comment step both /m.test(new TextDecoder('latin1').decode(bytes.subarray(0, 4096)));

function readHeader(bytes: Uint8Array): Header | null {
  const text = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const end = text.indexOf('end_header\n');
  if (end < 0 && bytes.length < 4096) return null;
  const chunks = /^element chunk (\d+)$/m.exec(text);
  const steps = [...text.matchAll(/^comment step both (\d+) wet (\d+) dry (\d+)$/gm)].map(([, ...n]) => n.map(Number) as [number, number, number]);
  if (end < 0 || !chunks || !steps.length) throw new Error('Not a packed splat');
  const boxes = end + 'end_header\n'.length;
  return { boxes, rows: boxes + Number(chunks[1]) * BOX, steps };
}

/**
 * Reads what `scripts/pack-splat.mjs` writes, while it arrives. The splats you see the most of come first,
 * in steps that each double what is there.
 */
export class PackedSplat {
  /** Whether all requested steps are in. */
  whole = false;
  /** Bytes from the start of the file needed to finish all requested steps, once the header is read. */
  neededBytes: number | null = null;
  private header: Header | null = null;
  private targetSteps = 0;
  private step = 0;
  private readonly completedSteps: number[] = [];
  /** Rows read, and splats kept from them. */
  private row = 0;
  private count = 0;
  private positions = new Float32Array();
  private scales = new Float32Array();
  private rotations = new Float32Array();
  private colors = new Float32Array();
  private opacities = new Float32Array();

  constructor(
    private readonly name: string,
    private readonly version: Version,
    private readonly maxSplats: PackedSplatCap = Infinity
  ) {}

  /** Takes in the steps that are complete by now. `bytes` is the file from its start. Returns how many splats there are. */
  read(bytes: Uint8Array): number {
    if (!this.header) {
      this.header = readHeader(bytes);
      if (!this.header) return 0;
      const total = this.header.steps.reduce((sum, [both, wet, dry]) => sum + both + (this.version === 'wet' ? wet : dry), 0);
      const limit = resolvePackedCap(this.maxSplats, total);
      let keepSteps = 0;
      let all = 0;
      let totalRows = 0;
      for (const [both, wet, dry] of this.header.steps) {
        const next = all + both + (this.version === 'wet' ? wet : dry);
        if (keepSteps > 0 && next > limit) break;
        keepSteps++;
        all = next;
        totalRows += both + wet + dry;
      }
      this.targetSteps = keepSteps;
      this.neededBytes = this.header.rows + totalRows * ROW;
      this.positions = new Float32Array(all * 3);
      this.scales = new Float32Array(all * 3);
      this.rotations = new Float32Array(all * 4);
      this.colors = new Float32Array(all * 3);
      this.opacities = new Float32Array(all);
    }
    const { steps, rows } = this.header;
    for (; this.step < this.targetSteps; this.step++) {
      const [both, wet, dry] = steps[this.step];
      if (bytes.length < rows + (this.row + both + wet + dry) * ROW) break;
      this.take(bytes, both, true);
      this.take(bytes, wet, this.version === 'wet');
      this.take(bytes, dry, this.version === 'dry');
      this.completedSteps.push(this.count);
    }
    this.whole = this.step === this.targetSteps;
    return this.count;
  }

  private take(bytes: Uint8Array, rows: number, keep: boolean): void {
    const from = this.row;
    this.row += rows;
    if (!keep) return;
    const { boxes, rows: table } = this.header!;
    const { positions, scales, rotations, colors, opacities } = this;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const box = new Float32Array(BOX / 4);
    let chunk = -1;
    for (let i = from; i < from + rows; i++) {
      if (chunk !== i >> 8) {
        chunk = i >> 8;
        for (let k = 0; k < box.length; k++) box[k] = view.getFloat32(boxes + chunk * BOX + k * 4, true);
      }
      const n = this.count++;
      const [n3, n4, at] = [n * 3, n * 4, table + i * ROW];
      const place = view.getUint32(at, true);
      const turn = view.getUint32(at + 4, true);
      const size = view.getUint32(at + 8, true);
      const color = view.getUint32(at + 12, true);
      for (let k = 0; k < 3; k++) {
        const [shift, top] = k === 0 ? [21, 2047] : k === 1 ? [11, 1023] : [0, 2047];
        const mix = (word: number, low: number) => box[low + k] + (box[low + 3 + k] - box[low + k]) * (((word >>> shift) & top) / top);
        positions[n3 + k] = mix(place, 0);
        scales[n3 + k] = Math.min(LARGEST, Math.max(THINNEST, Math.exp(mix(size, 6))));
        colors[n3 + k] = ((color >>> (24 - k * 8)) & 255) / 255;
      }
      opacities[n] = (color & 255) / 255;
      // The largest of w, x, y and z is left out, since the others tell it.
      const skipped = turn >>> 30;
      let rest = 1;
      for (let k = 0, shift = 20; k < 4; k++) {
        if (k === skipped) continue;
        const v = (((turn >>> shift) & 1023) / 1023 - 0.5) * Math.SQRT2;
        rotations[n4 + ((k + 3) & 3)] = v;
        rest -= v * v;
        shift -= 10;
      }
      rotations[n4 + ((skipped + 3) & 3)] = Math.sqrt(Math.max(0, rest));
    }
  }

  /** The splats so far. */
  get scene(): GaussianSplatScene {
    const { name, count } = this;
    const positions = this.positions.subarray(0, count * 3);
    return {
      name,
      sourceFormat: 'ply',
      count,
      positions,
      scales: this.scales.subarray(0, count * 3),
      rotations: this.rotations.subarray(0, count * 4),
      colors: this.colors.subarray(0, count * 3),
      opacities: this.opacities.subarray(0, count),
      bounds: computeSplatBounds(positions),
      steps: [...this.completedSteps]
    };
  }
}
