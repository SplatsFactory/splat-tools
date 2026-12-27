import type { GaussianSplatScene } from './types';

/** The `maxCount` splats you see the most of, for phones and browsers that draw slowly. */
export function thinScene(
  scene: GaussianSplatScene,
  maxCount: number
): GaussianSplatScene {
  if (scene.count <= maxCount || maxCount <= 0) return scene;
  const n = scene.count;
  const indices = new Uint32Array(n);
  const weights = new Float32Array(n);
  const { scales, opacities } = scene;
  for (let i = 0; i < n; i++) {
    indices[i] = i;
    const i3 = i * 3;
    const maxS = Math.max(scales[i3], scales[i3 + 1], scales[i3 + 2]);
    weights[i] = opacities[i] * Math.min(maxS, 0.4);
  }
  indices.sort((a, b) => weights[b] - weights[a]);

  const positions = new Float32Array(maxCount * 3);
  const outScales = new Float32Array(maxCount * 3);
  const rotations = new Float32Array(maxCount * 4);
  const colors = new Float32Array(maxCount * 3);
  const outOpacities = new Float32Array(maxCount);

  for (let k = 0; k < maxCount; k++) {
    const src = indices[k];
    const d3 = k * 3;
    const s3 = src * 3;
    const d4 = k * 4;
    const s4 = src * 4;
    positions[d3] = scene.positions[s3];
    positions[d3 + 1] = scene.positions[s3 + 1];
    positions[d3 + 2] = scene.positions[s3 + 2];
    outScales[d3] = scales[s3];
    outScales[d3 + 1] = scales[s3 + 1];
    outScales[d3 + 2] = scales[s3 + 2];
    rotations[d4] = scene.rotations[s4];
    rotations[d4 + 1] = scene.rotations[s4 + 1];
    rotations[d4 + 2] = scene.rotations[s4 + 2];
    rotations[d4 + 3] = scene.rotations[s4 + 3];
    colors[d3] = scene.colors[s3];
    colors[d3 + 1] = scene.colors[s3 + 1];
    colors[d3 + 2] = scene.colors[s3 + 2];
    outOpacities[k] = opacities[src];
  }

  return {
    name: scene.name,
    sourceFormat: scene.sourceFormat,
    count: maxCount,
    positions,
    scales: outScales,
    rotations,
    colors,
    opacities: outOpacities,
    bounds: scene.bounds
  };
}
