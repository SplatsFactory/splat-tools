import { describe, expect, it } from 'vitest';
import type { FlightDocumentV1, Quat4 } from '@splat-tools/contracts';
import { turnAbout, turnBoth, turnCloud, turnPath, turnPoint } from './index';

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

  it('takes a camera path along, and what it looks at', () => {
    const path: FlightDocumentV1 = {
      version: 1,
      duration: 8,
      track: { points: [[1, 0], [0, 1], [-1, 0]], closed: true },
      height: { mode: 'aboveGround', value: 2 },
      look: { mode: 'subject', target: [1, 2, 3] }
    };
    const by = turnAbout([0, 1, 0], Math.PI / 2);
    const turned = turnPath(path, by);
    const [x, , z] = turnPoint(by, [1, 0, 0]);
    if (!('points' in turned.track) || turned.look?.mode !== 'subject') throw new Error('It became another kind of path.');
    close(turned.track.points[0], [x, z]);
    close(turned.look.target, turnPoint(by, [1, 2, 3]));
    expect(turned.height).toEqual(path.height);
  });
});
