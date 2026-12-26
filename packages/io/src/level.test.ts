import { describe, expect, it } from 'vitest';
import type { Quat4 } from '@splat-tools/contracts';
import { turnAbout, turnBoth, turnCloud, turnPoint } from './index';

const close = (a: readonly number[], b: readonly number[]) => a.forEach((v, k) => expect(v).toBeCloseTo(b[k], 5));

describe('turning a scan', () => {
  const clockwise = turnAbout([0, 0, -1], Math.PI / 2);

  it('goes clockwise for someone who looks along the direction', () => {
    close(turnPoint(clockwise, [0, 1, 0]), [1, 0, 0]);
    close(turnPoint(clockwise, [0, 0, 5]), [0, 0, 5]);
  });

  it('puts two turns together in order', () => {
    const next = turnAbout([0, 1, 0], 0.7);
    close(turnPoint(turnBoth(next, clockwise), [1, 2, 3]), turnPoint(next, turnPoint(clockwise, [1, 2, 3])));
  });

  it('turns splats and their directions together, and leaves the scan alone', () => {
    const lean: Quat4 = turnAbout([1, 0, 0], 0.2);
    const cloud = { count: 1, positions: Float32Array.of(1, 2, 3), rotations: Float32Array.from(lean) };
    const turned = turnCloud(cloud, clockwise);
    close([...turned.positions], turnPoint(clockwise, [1, 2, 3]));
    close([...turned.rotations], turnBoth(clockwise, lean));
    close([...cloud.positions], [1, 2, 3]);
  });
});
