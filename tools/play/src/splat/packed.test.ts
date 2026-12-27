import { describe, expect, it } from 'vitest';
// @ts-expect-error A plain script without types.
import { pack } from '../../../../scripts/pack-splat.mjs';
import { parseDotSplat } from './loaders';
import { PackedSplat, type Version } from './packed';
import type { GaussianSplatScene } from './types';

/** Rows of a .splat file, always the same ones. */
function rows(count: number, seed: number): Uint8Array {
  let s = seed;
  const random = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const bytes = new Uint8Array(count * 32);
  const floats = new Float32Array(bytes.buffer);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      floats[i * 8 + k] = random() * 10 - 5;
      floats[i * 8 + 3 + k] = 0.002 + random() ** 4 * 0.5;
    }
    for (let k = 24; k < 32; k++) bytes[i * 32 + k] = Math.floor(random() * 256);
  }
  return bytes;
}

function joined(a: Uint8Array, b: Uint8Array): Uint8Array {
  const all = new Uint8Array(a.length + b.length);
  all.set(a);
  all.set(b, a.length);
  return all;
}
const [both, water, rock] = [rows(58_000, 1), rows(1_500, 2), rows(500, 3)];
const files = { wet: joined(both, water), dry: joined(rock, both) };
const packed = new Uint8Array(pack(files.wet, files.dry));

const read = (version: Version, bytes = packed) => {
  const splat = new PackedSplat('Test', version);
  splat.read(bytes);
  return splat;
};

/** Splats by color and opacity, which are kept exactly. */
const byColor = ({ count, colors, opacities }: GaussianSplatScene) => {
  const all = new Map<string, number>();
  for (let i = 0; i < count; i++) all.set([colors[i * 3], colors[i * 3 + 1], colors[i * 3 + 2], opacities[i]].map((v) => Math.round(v * 255)).join(), i);
  return all;
};

describe('a packed splat', () => {
  it.each(['wet', 'dry'] as const)('holds the splats of the %s file', (version) => {
    const was = parseDotSplat(files[version].slice().buffer, 'Test', { normalize: false });
    const splat = read(version);
    const { scene } = splat;
    expect(splat.whole).toBe(true);
    expect(scene.count).toBe(was.count);
    const found = byColor(scene);
    const far = { place: 0, size: 0, turn: 0 };
    for (const [color, i] of byColor(was)) {
      const n = found.get(color)!;
      expect(n).toBeDefined();
      let same = 0;
      for (let k = 0; k < 3; k++) {
        far.place = Math.max(far.place, Math.abs(scene.positions[n * 3 + k] - was.positions[i * 3 + k]));
        far.size = Math.max(far.size, Math.abs(Math.log(scene.scales[n * 3 + k] / was.scales[i * 3 + k])));
      }
      for (let k = 0; k < 4; k++) same += scene.rotations[n * 4 + k] * was.rotations[i * 4 + k];
      far.turn = Math.max(far.turn, 1 - Math.abs(same));
    }
    // Ten units across, so half of one of 1024 steps.
    expect(far.place).toBeLessThan(0.006);
    expect(far.size).toBeLessThan(0.006);
    expect(far.turn).toBeLessThan(1e-4);
  });

  it('is read in steps while it arrives, the most visible splats first', () => {
    const splat = new PackedSplat('Test', 'wet');
    expect(splat.read(packed.subarray(0, 100))).toBe(0);
    expect(splat.read(packed.subarray(0, 20_000))).toBe(0);
    const some = splat.read(packed.subarray(0, 700_000));
    expect(some).toBeGreaterThan(20_000);
    expect(some).toBeLessThan(30_000);
    expect(splat.whole).toBe(false);
    const first = splat.scene;
    const seen = ({ opacities, scales }: GaussianSplatScene, from: number, to: number) => {
      let sum = 0;
      for (let i = from; i < to; i++) sum += opacities[i] * Math.max(scales[i * 3], scales[i * 3 + 1], scales[i * 3 + 2]);
      return sum / (to - from);
    };
    expect(splat.read(packed)).toBe(59_500);
    expect(splat.whole).toBe(true);
    // What was read stays where it is.
    expect(splat.scene.positions.subarray(0, some * 3)).toEqual(first.positions);
    expect(seen(splat.scene, 0, some)).toBeGreaterThan(3 * seen(splat.scene, some, 59_500));
  });

  it('is not whole when its end is missing', () => {
    const splat = read('dry', packed.subarray(0, packed.length - 1));
    expect(splat.whole).toBe(false);
  });

  it('stops at a complete step within maxSplats and reports neededBytes and steps', () => {
    const splat = new PackedSplat('Test', 'wet', 35_000);
    expect(splat.read(packed)).toBeGreaterThan(20_000);
    expect(splat.scene.count).toBeLessThan(35_000);
    expect(splat.whole).toBe(true);
    expect(splat.neededBytes).not.toBeNull();
    expect(splat.neededBytes!).toBeLessThan(packed.length);
    expect(splat.scene.steps).toEqual([splat.scene.count]);
    // Reading just `neededBytes` finishes identically.
    const prefix = new PackedSplat('Test', 'wet', 35_000);
    prefix.read(packed.subarray(0, splat.neededBytes!));
    expect(prefix.whole).toBe(true);
    expect(prefix.scene.count).toBe(splat.scene.count);
  });

  it('supports share-based caps relative to the file total', () => {
    const splat = new PackedSplat('Test', 'wet', { share: 0.6, min: 10_000, max: 40_000 });
    splat.read(packed);
    expect(splat.whole).toBe(true);
    expect(splat.scene.count).toBeGreaterThan(20_000);
    expect(splat.scene.count).toBeLessThan(40_000);
  });

  it('says so when it is another file', () => {
    expect(() => read('wet', rows(200, 4))).toThrow('Not a packed splat');
  });
});
