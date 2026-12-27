import { describe, expect, it } from 'vitest';
import type { WaterBodyV1 } from '@splat-tools/contracts';
import { History, writePly, type SolidState, type SplatCloud } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import { hasWater } from '../../splat/work';
import { openWater } from './openWater';

/** A pond of 4 x 4 in ground that reaches 6 to every side, `by` times as big. */
const pond = (by: number): WaterBodyV1 => ({
  id: 'water-1',
  label: 'Pond',
  outline: [[-2, -2], [2, -2], [2, 2], [-2, 2]].map(([x, z]) => [x * by, z * by] as [number, number]),
  level: -0.2 * by,
  scannedLevel: -0.1 * by,
  floorY: -0.8 * by,
  scanned: 'remove',
  flow: 0.5,
  clarity: 0.5
});

function ground(by: number): SplatCloud {
  const at: number[] = [];
  for (let x = -6; x <= 6; x += 0.15) for (let z = -6; z <= 6; z += 0.15) at.push(x * by, 0, z * by);
  const count = at.length / 3;
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) rotations[i * 4 + 3] = 1;
  return { count, positions: Float32Array.from(at), scales: new Float32Array(count * 3).fill(0.1 * by), rotations, colors: new Float32Array(count * 3).fill(0.5), opacities: new Float32Array(count).fill(1) };
}

function splatOf(by: number, metersPerUnit: number, water: WaterBodyV1[]): OpenSplat {
  const turn: OpenSplat['turn'] = [0, 0, 0, 1];
  const solids = new History<SolidState>({ settings: { detail: 1, fill: 0 }, entries: [], water, metersPerUnit });
  return { id: 'file', name: 'pond.ply', file: new File([writePly(ground(by)) as BlobPart], 'pond.ply'), turn, usual: turn, work: { solids } } as unknown as OpenSplat;
}

describe('openWater', () => {
  it('says how much bigger than the splat its water runs, for splats of any size', async () => {
    for (const [by, metersPerUnit] of [[1, 1], [60, 1], [60, 0.25], [0.05, 20]]) {
      const body = pond(by);
      const splat = splatOf(by, metersPerUnit, [body]);
      expect(hasWater(splat)).toBe(true);
      const { setup, scale } = (await openWater(splat))!;
      // Back at the size of the splat, the water is where it was marked. This is what a camera path is held against.
      const shore = setup.lake!.shore.map(([x, z]) => [x / scale / by, z / scale / by]);
      expect(shore.flat().map((v) => Number(v.toFixed(4)))).toEqual([-2, -2, 2, -2, 2, 2, -2, 2]);
      expect(setup.lake!.floorY / scale / by).toBeCloseTo(-0.8, 5);
      expect((setup.lake!.floorY + setup.depth) / scale / by).toBeCloseTo(-0.2, 5);
      // One meter stays one meter.
      expect(setup.metersPerUnit * scale).toBeCloseTo(metersPerUnit, 6);
    }
  });

  it('runs no water where none was made', async () => {
    const splat = splatOf(1, 1, []);
    expect(hasWater(splat)).toBe(false);
    expect(await openWater(splat)).toBeNull();
  });
});

describe('hasWater', () => {
  const example = (id: string, work: object = {}, turn = [0, 0, 0, 1]) => ({ id, name: id, turn, usual: [0, 0, 0, 1], work }) as unknown as OpenSplat;
  const ran = { water: { changed: false, sun: 58, depth: 0.3, which: null } };

  it('is so where water is part of the place, and for a flood once it ran', () => {
    expect(['dam', 'spring', 'sr22', 'atelier', 'bear'].filter((id) => hasWater(example(id)))).toEqual(['dam', 'spring']);
    expect(['dam', 'spring', 'sr22', 'atelier', 'bear'].filter((id) => hasWater(example(id, ran)))).toEqual(['dam', 'spring', 'sr22', 'atelier']);
  });

  it('is no longer so once the example was turned', () => {
    expect(hasWater(example('dam', ran, [0, 0, 0.1, 0.995]))).toBe(false);
  });
});
