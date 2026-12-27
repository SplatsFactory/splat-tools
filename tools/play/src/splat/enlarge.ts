import type { PerspectiveCamera } from 'three';

/** Puts `to` where `from` stands in a splat that is drawn `by` times its size. Both see the same picture. */
export function enlargeCamera(from: PerspectiveCamera, by: number, to: PerspectiveCamera): PerspectiveCamera {
  to.copy(from, false);
  to.position.multiplyScalar(by);
  to.near = from.near * by;
  to.far = from.far * by;
  to.updateProjectionMatrix();
  to.updateMatrixWorld();
  return to;
}
