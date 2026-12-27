import { PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { enlargeCamera } from './enlarge';

describe('enlargeCamera', () => {
  it('sees a bigger splat just as the camera sees the splat, wherever a path takes it', () => {
    const camera = new PerspectiveCamera(45, 1.6, 0.05, 200);
    camera.setViewOffset(1440, 900, 142, 0, 1440, 900);
    for (const by of [0.1, 1, 60]) {
      for (let k = 0; k < 12; k++) {
        const turn = (k / 12) * Math.PI * 2;
        camera.fov = 35 + k * 4;
        camera.up.set(0, 1, 0);
        camera.position.set(Math.cos(turn) * 7, 1 + k * 0.4, Math.sin(turn) * 7);
        camera.lookAt(0.4, 1, -0.3);
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld();
        const bigger = enlargeCamera(camera, by, new PerspectiveCamera());
        for (const spot of [new Vector3(0, 0, 0), new Vector3(2, 1.5, -1), new Vector3(-3, 0.2, 2)]) {
          const [a, b] = [spot.clone().project(camera), spot.clone().multiplyScalar(by).project(bigger)];
          // The same pixel and the same depth.
          expect(a.distanceTo(b)).toBeLessThan(1e-5);
        }
        expect([bigger.near / camera.near, bigger.far / camera.far]).toEqual([expect.closeTo(by, 9), expect.closeTo(by, 9)]);
      }
    }
  });

  it('leaves the camera of the page alone', () => {
    const camera = new PerspectiveCamera(50, 1, 0.1, 10);
    camera.position.set(1, 2, 3);
    enlargeCamera(camera, 10, new PerspectiveCamera());
    expect([camera.near, camera.far, ...camera.position.toArray()]).toEqual([0.1, 10, 1, 2, 3]);
  });
});
