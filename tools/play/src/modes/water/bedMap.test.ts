/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { DEFAULT_ATELIER_LAYOUT as L, type GaussianSplatScene } from '../../splat/types';
import { generateAtelierSplatStage } from '../../splat/proceduralStage';
import { parseDotSplat } from '../../splat/loaders';
import { decodeDataUriBytes } from '../../stage/nedoWeights';
import sr22SplatDataUri from '../../../../../apps/hub/public/demos/sr-22.splat?url&inline';
import { PAST_EDGE, bedAt, buildBedMap, clearestSpot, hoseArea, levelFloorCover, volumeAtLevel } from './bedMap';
import { longestFrame, smallestCell, substepsFor } from './WaterSim';

/** The scene turned about the Z axis. */
function rolled(scene: GaussianSplatScene, degrees: number): GaussianSplatScene {
  const angle = (degrees * Math.PI) / 180;
  const [c, s, hc, hs] = [Math.cos(angle), Math.sin(angle), Math.cos(angle / 2), Math.sin(angle / 2)];
  const positions = new Float32Array(scene.positions);
  const rotations = new Float32Array(scene.rotations);
  let lowest = Infinity;
  let highest = -Infinity;
  for (let i = 0; i < scene.count; i++) {
    const [px, py] = scene.positions.subarray(i * 3, i * 3 + 2);
    const y = s * px + c * py;
    positions[i * 3] = c * px - s * py;
    positions[i * 3 + 1] = y;
    lowest = Math.min(lowest, y);
    highest = Math.max(highest, y);
    const [qx, qy, qz, qw] = scene.rotations.subarray(i * 4, i * 4 + 4);
    rotations.set([hc * qx - hs * qy, hc * qy + hs * qx, hc * qz + hs * qw, hc * qw - hs * qz], i * 4);
  }
  const { min, max } = scene.bounds;
  return {
    ...scene,
    positions,
    rotations,
    bounds: { ...scene.bounds, min: [min[0], lowest, min[2]], max: [max[0], highest, max[2]] }
  };
}

describe('buildBedMap', () => {
  const room = buildBedMap(generateAtelierSplatStage(L, 28000));

  it('finds the floor of the Atelier room, not the tabletop or ceiling', () => {
    expect(room.floorY).toBeGreaterThan(-0.04);
    expect(room.floorY).toBeLessThan(0.03);
    expect(Math.abs(bedAt(room, 0.2, 1.9))).toBeLessThan(0.05);
    expect(Math.abs(bedAt(room, -2.2, -1.6))).toBeLessThan(0.05);
  });

  it('makes the hollow pedestal, column and table solid', () => {
    expect(bedAt(room, L.pedestal.center[0], L.pedestal.center[2])).toBeGreaterThan(0.85);
    expect(bedAt(room, L.pillar.center[0], L.pillar.center[2])).toBeGreaterThan(1.5);
    expect(bedAt(room, L.table.center[0], L.table.center[2])).toBeGreaterThan(0.6);
  });

  it('rounds water off where it stands free and keeps it up against walls', () => {
    // The Atelier has walls at the back and is open at the front.
    const middle = Math.floor(room.nx / 2);
    const front = room.rim[(room.nz - 2) * room.nx + middle];
    let wall = 0;
    while (bedAt(room, 0, room.z0 + (wall + 0.5) * room.dx) > 0.8) wall++;
    expect(front).toBeLessThan(0.2);
    expect(room.rim[(wall + 2) * room.nx + middle]).toBeGreaterThan(0.9);
    expect(room.rim[Math.floor(room.nz / 2) * room.nx + middle]).toBe(1);
  });

  it('needs less water than an empty room of the same size', () => {
    const area = room.nx * room.nz * room.dx * room.dx;
    const volume = volumeAtLevel(room, room.floorY + 0.3);
    expect(volume).toBeLessThan(area * 0.3);
    expect(volume).toBeGreaterThan(area * 0.3 * 0.7);
  });

  it('puts the hose on open floor', () => {
    const [x, z] = clearestSpot(room);
    expect(bedAt(room, x, z)).toBeLessThan(room.floorY + 0.1);
  });

  it('lets water under the wings of the SR-22 scan but not through its wheels', () => {
    const bytes = decodeDataUriBytes(sr22SplatDataUri);
    const scan = parseDotSplat(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const map = buildBedMap(scan);
    expect(Math.abs(map.floorY)).toBeLessThan(0.05);
    let solid = 0;
    for (const s of map.solid) solid += s;
    const share = solid / map.solid.length;
    expect(share).toBeGreaterThan(0.002);
    expect(share).toBeLessThan(0.12);
    // The scan is a round patch of grass, so the corners hold no water and need none.
    const [w, d] = [map.nx * map.dx, map.nz * map.dx];
    expect(bedAt(map, map.x0 + 0.1, map.z0 + 0.1)).toBe(PAST_EDGE);
    expect(bedAt(map, map.x0 + w - 0.1, map.z0 + d - 0.1)).toBe(PAST_EDGE);
    expect(volumeAtLevel(map, map.floorY + 0.2)).toBeLessThan(w * d * 0.2 * 0.95);
  });

  it('can tell a tilted scan from one standing upright', () => {
    const bytes = decodeDataUriBytes(sr22SplatDataUri);
    const scan = parseDotSplat(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const cover = (s: typeof scan) => levelFloorCover(s, buildBedMap(s));
    expect(cover(scan)).toBeGreaterThan(0.35);
    expect(cover(rolled(scan, 3))).toBeGreaterThan(0.3);
    for (const degrees of [15, 90]) expect(cover(rolled(scan, degrees))).toBeLessThan(0.2);
  });

  it('keeps the inside corners of a room, and pours only onto open floor', () => {
    expect(bedAt(room, -2.9, -2.4)).not.toBe(PAST_EDGE);
    const [x, z] = clearestSpot(room);
    const open = hoseArea(room, x, z, 0.4);
    expect(open).toBeCloseTo(Math.PI * 0.4 * 0.4, 1);
    const blocked = hoseArea(room, L.pillar.center[0], L.pillar.center[2], 0.4);
    expect(blocked).toBeLessThan(open * 0.8);
  });
});

describe('substepsFor', () => {
  it('keeps waves under a cell per step down to 30 fps', () => {
    const cell = 0.0145;
    for (const pouring of [false, true]) {
      const steps = substepsFor(1 / 30, cell, pouring);
      const wave = Math.sqrt(9.81 * 0.16);
      expect((wave * (1 / 30)) / steps).toBeLessThan(cell / Math.SQRT2);
    }
    expect(substepsFor(1 / 120, cell)).toBeLessThan(substepsFor(1 / 30, cell));
  });

  it('slows time down before waves outrun the cells of a small pool', () => {
    for (const cell of [0.004, 0.0145, 0.03]) {
      const seconds = Math.min(1 / 20, longestFrame(cell));
      expect((Math.sqrt(9.81 * 0.16) * seconds) / substepsFor(seconds, cell)).toBeLessThan(cell / Math.SQRT2);
    }
    expect(longestFrame(smallestCell(9.81), true)).toBeCloseTo(1 / 30, 5);
  });
});
