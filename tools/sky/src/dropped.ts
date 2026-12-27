import type { GaussianSplatScene } from '../../play/src/splat/types';

const RED = [1, 0.12, 0.2];

/** The splats with a 1 in `dropped` in red. */
export function markSplats(scene: GaussianSplatScene, dropped: Uint8Array): GaussianSplatScene {
  const [colors, opacities] = [scene.colors.slice(), scene.opacities.slice()];
  dropped.forEach((drop, i) => {
    if (!drop) return;
    colors.set(RED, i * 3);
    opacities[i] = Math.max(0.6, opacities[i]);
  });
  return { ...scene, colors, opacities };
}

/** The splats without the ones that have a 1 in `dropped`. */
export function withoutSplats(scene: GaussianSplatScene, dropped: Uint8Array): GaussianSplatScene {
  const keep = (values: Float32Array, size: number) => values.filter((_, k) => !dropped[Math.floor(k / size)]);
  const opacities = keep(scene.opacities, 1);
  return {
    ...scene,
    count: opacities.length,
    positions: keep(scene.positions, 3),
    scales: keep(scene.scales, 3),
    rotations: keep(scene.rotations, 4),
    colors: keep(scene.colors, 3),
    opacities
  };
}
