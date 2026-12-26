import { describe, expect, it } from 'vitest';
import { validateColliderDocument, type ColliderDocumentV1, type Quat4 } from '@splat-tools/contracts';
import { turnAbout } from '@splat-tools/io';
import { freeId, fromDocument, lengthText, toDocument, turnEntry, type PhysicsState } from './state';

const usual: Quat4 = [1, 0, 0, 0];
const settings = { detail: 120, fill: 0.01 };
const shell: ColliderDocumentV1 = { version: 1, scene: { file: 'yard.ply' }, colliders: [{ id: 'ground', label: 'Ground', kind: 'plane', position: [0, 0, 0], dimensions: [20, 0, 20] }] };
const state: PhysicsState = {
  settings: { detail: 180, fill: 0.02 },
  entries: [{ id: 'box-1', label: 'box 1', kind: 'box', position: [1, 2, 3], dimensions: [1, 1, 1] }],
  water: [],
  metersPerUnit: 2.5,
  turn: turnAbout([0.6, 0, 0.8], 2.9)
};

describe('the file Physics saves', () => {
  it('opens again as it was', () => {
    const saved = JSON.parse(JSON.stringify(toDocument(shell, state, usual)));
    const read = validateColliderDocument(saved);
    expect(read.errors).toEqual([]);
    expect(read.ok && fromDocument(read.value, { settings, turn: usual })).toEqual(state);
  });

  it('names a turn only when the scan was straightened', () => {
    expect(toDocument(shell, { ...state, turn: [...usual] }, usual).scene).not.toHaveProperty('rotation');
    expect(fromDocument(shell, { settings, turn: usual })).toMatchObject({ settings, turn: usual, entries: [], water: [] });
  });

  it('keeps settings within reach of the sliders', () => {
    expect(fromDocument({ ...shell, _shell: { detail: 9000, fill: -1 } }, { settings, turn: usual }).settings).toEqual(settings);
  });

  it('turns a shape with the scan and back', () => {
    const { turn } = state;
    const back: Quat4 = [-turn[0], -turn[1], -turn[2], turn[3]];
    const there = turnEntry(turnEntry({ ...state.entries[0], rotationY: 0.8 }, turn), back);
    [1, 2, 3].forEach((v, k) => expect(there.position[k]).toBeCloseTo(v, 6));
    [0, Math.sin(0.4), 0, Math.cos(0.4)].forEach((v, k) => expect(there.rotation![k]).toBeCloseTo(v, 6));
  });
});

it('writes lengths the way people say them', () => {
  expect([1234, 16.7, 1.24, 0.72, 0.045].map(lengthText)).toEqual(['1.2 km', '17 m', '1.2 m', '72 cm', '4.5 cm']);
  expect(freeId('box', [{ id: 'box-1' }, { id: 'box-3' }])).toEqual({ id: 'box-2', n: 2 });
});
