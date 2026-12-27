import { describe, expect, it } from 'vitest';
import type { Quat4 } from '@splat-tools/contracts';
import { turnAbout, turnPoint } from './level';
import { byteSourceFromUint8Array, readPlyHeader, streamPlyVertexChunks, streamTurnedPlyChunks } from './plyStream';
import { createSyntheticAlignmentPair } from './synthetic';
import { writePly, writeSplat } from './writeSplat';

it('writes 32 bytes for each splat, in the order every viewer reads', () => {
  const turn = turnAbout([0, 0, 1], 1);
  const bytes = writeSplat({
    count: 2,
    positions: new Float32Array([0, 0, 0, 1.5, -2, 3]),
    scales: new Float32Array([1, 1, 1, 0.1, 0.2, 0.3]),
    rotations: new Float32Array([0, 0, 0, 1, ...turn]),
    colors: new Float32Array([0, 0, 0, 1, 0.5, 0]),
    opacities: new Float32Array([1, 0.2])
  });
  expect(bytes.length).toBe(64);
  const view = new DataView(bytes.buffer, 32);
  expect([0, 4, 8, 12, 16, 20].map((at) => +view.getFloat32(at, true).toFixed(4))).toEqual([1.5, -2, 3, 0.1, 0.2, 0.3]);
  expect([...bytes.slice(56, 60)]).toEqual([255, 128, 0, 51]);
  // w first, then x y z. A whole 1 has no room in a byte and stops at 255.
  expect([...bytes.slice(28, 32)]).toEqual([255, 128, 128, 128]);
  expect((bytes[60] - 128) / 128).toBeCloseTo(turn[3], 1);
  expect((bytes[63] - 128) / 128).toBeCloseTo(turn[2], 1);
});

it('writes a PLY that says the same', async () => {
  const turn = turnAbout([0, 0, 1], 1);
  const source = byteSourceFromUint8Array(
    writePly({
      count: 1,
      positions: new Float32Array([1.5, -2, 3]),
      scales: new Float32Array([0.1, 0.2, 0.3]),
      rotations: new Float32Array(turn),
      colors: new Float32Array([1, 0.5, 0]),
      opacities: new Float32Array([0.2])
    })
  );
  const header = await readPlyHeader(source);
  for await (const { bytes } of streamPlyVertexChunks(source, header)) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const read = (name: string) => view.getFloat32(header.vertexProperties.find((p) => p.name === name)!.byteOffset, true);
    expect(['x', 'y', 'z'].map(read)).toEqual([1.5, -2, 3]);
    [0.1, 0.2, 0.3].forEach((v, k) => expect(Math.exp(read(`scale_${k}`))).toBeCloseTo(v, 5));
    [1, 0.5, 0].forEach((v, k) => expect(0.5 + 0.28209479177387814 * read(`f_dc_${k}`)).toBeCloseTo(v, 5));
    expect(1 / (1 + Math.exp(-read('opacity')))).toBeCloseTo(0.2, 5);
    [turn[3], turn[0], turn[1], turn[2]].forEach((v, k) => expect(read(`rot_${k}`)).toBeCloseTo(v, 5));
  }
});

describe('a PLY that is turned', () => {
  const read = async (turn: Quat4, bytes: Uint8Array) => {
    const parts: Uint8Array[] = [];
    for await (const part of streamTurnedPlyChunks(byteSourceFromUint8Array(bytes), turn)) parts.push(part);
    return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
  };
  const rows = async (bytes: Uint8Array) => {
    const source = byteSourceFromUint8Array(bytes);
    const header = await readPlyHeader(source);
    const out: number[][] = [];
    for await (const { bytes: b } of streamPlyVertexChunks(source, header)) {
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      for (let at = 0; at < b.byteLength; at += header.vertexStride)
        out.push(header.vertexProperties.map((p) => v.getFloat32(at + p.byteOffset, true)));
    }
    return { header, out };
  };

  it('moves the splats, keeps every column, and turns back to what it was', async () => {
    const file = createSyntheticAlignmentPair(1).targetBytes;
    const turn = turnAbout([0.6, 0, 0.8], 0.7);
    const before = await rows(file);
    const turned = await read(turn, file);
    const after = await rows(turned);
    expect(after.header.properties).toEqual(before.header.properties);
    turnPoint(turn, [before.out[1][0], before.out[1][1], before.out[1][2]]).forEach((v, k) => expect(after.out[1][k]).toBeCloseTo(v, 5));
    const back = await rows(await read([-turn[0], -turn[1], -turn[2], turn[3]], turned));
    const colors = before.header.properties.indexOf('f_rest_0');
    expect(colors).toBeGreaterThan(0);
    back.out[1].slice(0, colors + 9).forEach((v, k) => expect(v).toBeCloseTo(before.out[1][k], 4));
  });
});
