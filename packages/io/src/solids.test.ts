import { describe, expect, it } from 'vitest';
import { validateColliderDocument, type ColliderDocumentV1, type Quat4 } from '@splat-tools/contracts';
import { History } from './history';
import { turnAbout } from './level';
import { freeId, fromDocument, lengthText, toDocument, turnEntry, turnSolids, type SolidState } from './solids';

const usual: Quat4 = [1, 0, 0, 0];
const settings = { detail: 120, fill: 0.01 };
const shell: ColliderDocumentV1 = { version: 1, scene: { file: 'yard.ply' }, colliders: [{ id: 'ground', label: 'Ground', kind: 'plane', position: [0, 0, 0], dimensions: [20, 0, 20] }] };
const turn = turnAbout([0.6, 0, 0.8], 2.9);
const state: SolidState = {
  settings: { detail: 180, fill: 0.02 },
  entries: [{ id: 'box-1', label: 'box 1', kind: 'box', position: [1, 2, 3], dimensions: [1, 1, 1] }],
  water: [],
  metersPerUnit: 2.5
};

describe('the collision file', () => {
  it('opens again as it was', () => {
    const saved = JSON.parse(JSON.stringify(toDocument(shell, state, turn, usual)));
    const read = validateColliderDocument(saved);
    expect(read.errors).toEqual([]);
    expect(read.ok && fromDocument(read.value, settings)).toEqual(state);
    expect(read.ok && read.value.scene?.rotation).toEqual(turn);
  });

  it('names a turn only when the splat was straightened', () => {
    expect(toDocument(shell, state, [...usual], usual).scene).not.toHaveProperty('rotation');
    expect(fromDocument(shell, settings)).toMatchObject({ settings, entries: [], water: [] });
  });

  it('keeps settings within reach of the sliders', () => {
    expect(fromDocument({ ...shell, _shell: { detail: 9000, fill: -1 } }, settings).settings).toEqual(settings);
  });

  it('turns a shape with the splat and back', () => {
    const back: Quat4 = [-turn[0], -turn[1], -turn[2], turn[3]];
    const there = turnEntry(turnEntry({ ...state.entries[0], rotationY: 0.8 }, turn), back);
    [1, 2, 3].forEach((v, k) => expect(there.position[k]).toBeCloseTo(v, 6));
    [0, Math.sin(0.4), 0, Math.cos(0.4)].forEach((v, k) => expect(there.rotation![k]).toBeCloseTo(v, 6));
  });
});

it('turns the shapes with the splat, and starts Undo over', () => {
  const work = new History<SolidState>({ ...state, entries: [] });
  work.push(state);
  const turned = turnSolids(work, turn);
  expect(turned.current.entries).toEqual([turnEntry(state.entries[0], turn)]);
  turned.undo();
  expect(turned.current).toEqual({ ...state, entries: [] });
  expect(turned.canUndo).toBe(false);
  expect(turnSolids(new History(work.current), turn).current.metersPerUnit).toBe(2.5);
});

it('writes lengths the way people say them', () => {
  expect([1234, 16.7, 1.24, 0.72, 0.045].map(lengthText)).toEqual(['1.2 km', '17 m', '1.2 m', '72 cm', '4.5 cm']);
  expect(freeId('box', [{ id: 'box-1' }, { id: 'box-3' }])).toEqual({ id: 'box-2', n: 2 });
});
