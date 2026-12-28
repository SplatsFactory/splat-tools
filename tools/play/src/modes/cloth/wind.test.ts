import { describe, expect, it } from 'vitest';
import { ClothSimulation, vertexAreas } from './ClothSimulation';
import { CLOTH_SCENE_PRESETS, getClothMaterial } from './presets';

/** The flag in the wind, without a solver: what the air pulls, and how much the solver slows the cloth down. */
function flagInWind(windSpeed: number, gusts = 0) {
  const mesh = CLOTH_SCENE_PRESETS.flag.buildMesh();
  const areas = vertexAreas(mesh.positions, mesh.triangles);
  const material = { ...getClothMaterial('cotton') };
  let forces = new Float32Array(mesh.vertexCount * 3);
  const sim = new ClothSimulation({} as GPUDevice, { bytes: new Uint8Array(), precision: 'f16', url: 'local', source: 'same-origin-fetch' });
  Object.assign(sim, {
    areas,
    cpuPositions: mesh.positions,
    cpuNormals: new Float32Array(mesh.positions.length).map((_, i) => (i % 3 === 2 ? 1 : 0)),
    windForces: forces,
    currentMaterial: 'cotton',
    cloth: {
      material,
      vertexCount: mesh.vertexCount,
      setMaterial: (patch: object) => Object.assign(material, patch),
      setExternalForces: (f: Float32Array) => (forces = f.slice()),
      clearForces: () => (forces = new Float32Array(forces.length))
    }
  });
  for (let i = 0; i < gusts; i++) sim.triggerWindBurst();
  (sim as unknown as { applyWindField(p: object, time: number, dt: number): void }).applyWindField(
    { windSpeed, windAngleDeg: 14, gustsEnabled: true }, 1.3, 1 / 60
  );
  // Where the pull and the solver's slowing down are equal, a loose piece of the cloth keeps its speed.
  const speeds = Array.from(areas, (area, v) =>
    Math.hypot(forces[v * 3], forces[v * 3 + 1], forces[v * 3 + 2]) / (area * material.density * (material.dampingRate ?? 0)));
  return { mesh, areas, speeds, material };
}

describe('wind on the cloth', () => {
  it('shares the cloth out over its points, an edge half and a corner less', () => {
    const { mesh, areas } = flagInWind(6);
    expect(areas.reduce((a, b) => a + b, 0)).toBeCloseTo(1.5 * 0.96, 4);
    const inside = areas[33 * 10 + 16];
    expect(areas[33 * 10 + 32] / inside).toBeCloseTo(0.5, 2);
    expect(areas[mesh.vertexCount - 1] / inside).toBeLessThan(0.4);
  });

  it('never drives a point much faster than the wind, not even at the free end in a gust', () => {
    for (const [wind, gusts, strongest] of [[1.8, 0, 1.8], [6, 1, 15.5], [14, 3, 28]]) {
      const { speeds } = flagInWind(wind, gusts);
      expect(Math.max(...speeds)).toBeLessThan(strongest * 2.2);
      expect(Math.min(...speeds)).toBeGreaterThan(0);
    }
  });

  it('leaves the cloth to the solver when there is no wind', () => {
    const { speeds, material } = flagInWind(0);
    expect(Math.max(...speeds)).toBe(0);
    expect(material.dampingRate).toBe(getClothMaterial('cotton').dampingRate);
  });
});
