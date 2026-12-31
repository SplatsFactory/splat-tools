/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import type { Sim3Transform, Vec3 } from '@splat-tools/contracts';
import {
  applySim3,
  byteSourceFromUint8Array,
  collectMergedPlyBytes,
  createSyntheticAlignmentPair,
  createSyntheticStitchPair,
  normVec3,
  parsePlyHeaderFromBytes,
  streamMergedPlyChunks,
  subVec3
} from '@splat-tools/io';
import { parsePlySplat } from '../../play/src/splat/loaders';
import { advice, EMPTY, exportSession, importSession, judge, nextId, putSpot, startMerge } from './state';
import { between, joinScenes } from './together';

const sources = import.meta.glob('./*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const second = new File(['x'], 'second.ply');
const away = (fit: Sim3Transform, { source, target }: { source: Vec3; target: Vec3 }) => normVec3(subVec3(applySim3(fit, source), target));

describe('Merge', () => {
  it('fits two splats after clicking the same spots in both, and tells what to do until then', () => {
    const { landmarks } = createSyntheticAlignmentPair(1);
    const { steps } = startMerge({ ...EMPTY, second });
    const say = () => advice(steps.current, judge(steps.current));
    for (const { target, source } of landmarks) {
      steps.push({ ...steps.current, spots: putSpot(steps.current.spots, 'target', target) });
      steps.push({ ...steps.current, spots: putSpot(steps.current.spots, 'source', source) });
      expect(say()).toBe(steps.current.spots.length < 3 ? 'Click the same spot in both' : 'Fits roughly. Try Fine-Tune');
    }
    expect(steps.current.spots.map((s) => s.id)).toEqual(['1', '2', '3', '4']);
    const { transform, grades } = judge(steps.current);
    for (const spot of landmarks) expect(away(transform!, spot)).toBeLessThan(1e-6);
    expect([...grades.values()]).toEqual(['good', 'good', 'good', 'good']);

    steps.undo();
    steps.undo();
    steps.undo();
    expect(say()).toBe('Click the same spot in both');
    steps.redo();
    expect(say()).toBe('Fits roughly. Try Fine-Tune');
    steps.push({ ...steps.current, tuned: transform });
    expect(say()).toBe('Fits well');
  });

  it('fits splats that only touch, without being told so', () => {
    const { landmarks } = createSyntheticStitchPair(2);
    const { transform } = judge({ ...EMPTY, second, spots: landmarks.map(({ target, source }, i) => ({ id: String(i + 1), target, source })) });
    for (const spot of landmarks) expect(away(transform!, spot)).toBeLessThan(1e-6);
  });

  it('puts a click where a side is missing, first in the oldest row', () => {
    let spots = putSpot([], 'target', [1, 0, 0]);
    spots = putSpot(spots, 'target', [2, 0, 0]);
    spots = putSpot(spots, 'source', [3, 0, 0]);
    expect(spots).toEqual([{ id: '1', target: [1, 0, 0], source: [3, 0, 0] }, { id: '2', target: [2, 0, 0] }]);
    expect(putSpot(spots, 'source', [4, 0, 0], '1')[0].source).toEqual([4, 0, 0]);
    expect(nextId(spots.slice(1))).toBe('1');
  });

  it('names the spot that does not match, and says when spots are in one line', () => {
    const good = createSyntheticAlignmentPair(0).landmarks.map(({ target, source }, i) => ({ id: String(i + 1), target, source }));
    const wrong = [...good, { id: '5', target: [0, 0, 0] as Vec3, source: [2, 3, 1] as Vec3 }];
    const say = (spots: typeof good) => advice({ ...EMPTY, second, spots }, judge({ ...EMPTY, second, spots }));
    expect(say(wrong)).toBe('Spot 5 doesn’t match. Move it or remove it');
    const fineTuned = (spots: typeof good) => {
      const step = { ...EMPTY, second, spots, tuned: judge({ ...EMPTY, second, spots: good }).transform };
      return advice(step, judge(step));
    };
    expect(fineTuned(wrong)).toBe('Fits well without spot 5');
    expect(fineTuned(good)).toBe('Fits well');
    expect(judge({ ...EMPTY, second, spots: wrong }).transform).toEqual(judge({ ...EMPTY, second, spots: good }).transform);
    expect(say([good[0], good[1], { ...good[2], source: good[3].source }])).toBe('One spot doesn’t match. Move it, or click a fourth');
    const line = [0, 1, 2].map((v, i) => ({ id: String(i + 1), target: [v, 0, 0.01 * i * i] as Vec3, source: [v, 1, 0] as Vec3 }));
    expect(say(line)).toBe('The spots are in one line. Click one beside it');
  });

  it('writes a session and reads it back, checking mismatches and rejecting non-merge v1 files', () => {
    const { landmarks, knownSourceToTarget } = createSyntheticAlignmentPair(1);
    const first = new File(['abc'], 'first.ply');
    const step = { ...EMPTY, second, spots: landmarks.map(({ target, source }, i) => ({ id: String(i + 1), target, source })), tuned: knownSourceToTarget };
    const session = JSON.parse(JSON.stringify(exportSession(step, first)));
    expect(session).toMatchObject({ schemaVersion: 2, activeTransform: 'refined', privacy: { localOnly: true } });
    expect(importSession(session, { first, second })).toEqual({ spots: step.spots, tuned: knownSourceToTarget, mismatch: false });
    expect(importSession(session, { first: new File(['different-size'], 'other.ply'), second })).toMatchObject({ mismatch: true });

    // Undo / Redo across an imported session
    const { steps } = startMerge({ ...EMPTY, second });
    const imported = importSession(session, { first, second });
    steps.push({ ...steps.current, spots: imported.spots, tuned: imported.tuned });
    expect(steps.current.spots).toHaveLength(4);
    steps.undo();
    expect(steps.current.spots).toHaveLength(0);
    steps.redo();
    expect(steps.current.spots).toHaveLength(4);

    // Valid v2 session with 0 spots and disabled/one-sided landmarks
    const emptySession = JSON.parse(JSON.stringify(exportSession({ ...EMPTY, second }, first)));
    expect(importSession(emptySession, { first, second })).toEqual({ spots: [], tuned: null, mismatch: false });
    const mixedSession = {
      ...emptySession,
      landmarks: [
        { id: '1', kind: 'match', target: [1, 2, 3], enabled: true, quality: 'unset' },
        { id: '2', kind: 'match', target: [4, 5, 6], source: [7, 8, 9], enabled: false, quality: 'good' }
      ]
    };
    expect(importSession(mixedSession)).toEqual({ spots: [{ id: '1', target: [1, 2, 3], source: undefined }], tuned: null, mismatch: false });

    // Rejects invalid files, flight/collider v1 files without landmarks, and non-ply-native frames
    expect(() => importSession({ schemaVersion: 2 })).toThrow('Not a merge session');
    expect(() => importSession(null)).toThrow('Not a merge session');
    expect(() => importSession('invalid')).toThrow('Not a merge session');
    expect(() => importSession({ hello: 'world' })).toThrow('Not a merge session');
    expect(() => importSession({ version: 1, track: { waypoints: [] } })).toThrow('Not a merge session');
    expect(() => importSession({ version: 1, colliders: [] })).toThrow('Not a merge session');
    expect(() => importSession({ ...session, coordinateFrame: 'flight-y-up' })).toThrow('Not a merge session');
  });

  it('migrates legacy v1 sessions and preserves spots', () => {
    const { landmarks, knownSourceToTarget } = createSyntheticAlignmentPair(1);
    const v1 = {
      version: 1,
      mode: 'overlap',
      target: { fileType: 'PLY' },
      source: { fileType: 'PLY' },
      landmarks: landmarks.map(({ target, source }, i) => ({
        id: `P${i + 1}`,
        kind: 'match',
        target,
        source,
        enabled: true,
        quality: 'good'
      })),
      transform: knownSourceToTarget,
      rmse: 0.001,
      warnings: []
    };
    const imported = importSession(JSON.parse(JSON.stringify(v1)));
    expect(imported.spots).toEqual(landmarks.map(({ target, source }, i) => ({ id: String(i + 1), target, source })));
    expect(imported.tuned).toBeNull();
    expect(imported.mismatch).toBe(false);
    expect(judge({ ...EMPTY, second, ...imported }).transform).toBeTruthy();
  });

  it('merges in pieces to the same file as in one go, with all color data', async () => {
    const { targetBytes, sourceBytes, knownSourceToTarget } = createSyntheticAlignmentPair(2);
    const [first, other] = [byteSourceFromUint8Array(targetBytes), byteSourceFromUint8Array(sourceBytes)];
    const parts: Uint8Array[] = [];
    for await (const part of streamMergedPlyChunks(first, other, knownSourceToTarget, { chunkVertices: 64 })) parts.push(part);
    expect(parts.length).toBeGreaterThan(4);
    const merged = new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
    expect(merged).toEqual(await collectMergedPlyBytes(first, other, knownSourceToTarget));
    const { vertexCount, shDegree } = parsePlyHeaderFromBytes(merged);
    expect(shDegree).toBe(2);
    expect(vertexCount).toBe(parsePlyHeaderFromBytes(targetBytes).vertexCount + parsePlyHeaderFromBytes(sourceBytes).vertexCount);
  });

  it('shows in Together what will be in the file', async () => {
    const { targetBytes, sourceBytes, knownSourceToTarget } = createSyntheticAlignmentPair(0);
    const read = (bytes: Uint8Array) => parsePlySplat(bytes.slice().buffer);
    const both = joinScenes(read(targetBytes), read(sourceBytes), between([0, 0, 0, 1], knownSourceToTarget, [0, 0, 0, 1]));
    const saved = read(await collectMergedPlyBytes(byteSourceFromUint8Array(targetBytes), byteSourceFromUint8Array(sourceBytes), knownSourceToTarget));
    expect(both.count).toBe(saved.count);
    for (const key of ['positions', 'scales', 'rotations', 'colors', 'opacities'] as const)
      expect(Math.max(...both[key].map((v, i) => Math.abs(v - saved[key][i])))).toBeLessThan(1e-5);
  });

  it('sends nothing anywhere', () => {
    expect(Object.keys(sources)).toContain('./index.ts');
    for (const [name, text] of Object.entries(sources)) if (!name.endsWith('.test.ts')) expect(text, name).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|sendBeacon|https?:\/\//);
  });
});
