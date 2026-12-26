import { PAST_EDGE, type BedMap, type WaterRegion } from './bedMap';

/** The curved top of a dam that water runs over. Angles are degrees from straight upstream (-z). */
export interface Crest {
  /** Center of the arch. */
  readonly center: readonly [number, number];
  readonly radius: number;
  readonly from: number;
  readonly to: number;
  /** Height of the lip. */
  readonly y: number;
  /** Stretches that stand higher than the rest, so less water or none runs over them. */
  readonly raised: readonly { readonly at: number; readonly width: number; readonly by: number }[];
  /** Where falling water lands: angle and height, in order of angle. */
  readonly foot: readonly (readonly [number, number])[];
  /** How far the wall comes forward per meter down. */
  readonly batter: number;
}

export interface LakeShape {
  readonly region: WaterRegion;
  /** Outline of the water. Drawn inside the banks, which then hide it. */
  readonly shore: readonly (readonly [number, number])[];
  readonly floorY: number;
  readonly crest?: Crest;
}

/** Height of the lip at an angle along the crest. */
export function crestAt(crest: Crest, degrees: number): number {
  let y = crest.y;
  // Real lips are never quite even. That is what makes a thin overflow break into strands.
  y += 0.0035 * (Math.sin(degrees * 1.7) + Math.sin(degrees * 4.3 + 1) + Math.sin(degrees * 9.1 + 4));
  for (const { at, width, by } of crest.raised) {
    const t = Math.min(1, Math.max(0, (width / 2 + 0.8 - Math.abs(degrees - at)) / 1.6));
    y += by * t * t * (3 - 2 * t);
  }
  return y;
}

export function footAt(crest: Crest, degrees: number): number {
  const { foot } = crest;
  if (degrees <= foot[0][0]) return foot[0][1];
  for (let k = 1; k < foot.length; k++) {
    if (degrees > foot[k][0]) continue;
    const t = (degrees - foot[k - 1][0]) / (foot[k][0] - foot[k - 1][0]);
    return foot[k - 1][1] + (foot[k][1] - foot[k - 1][1]) * t;
  }
  return foot[foot.length - 1][1];
}

/** Radius of the wall's face at a height below the lip. */
export function faceRadius(crest: Crest, y: number): number {
  return crest.radius + crest.batter * Math.min(0, y - crest.y);
}

export function insideShore(shore: LakeShape['shore'], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = shore.length - 1; i < shore.length; j = i++) {
    const [ax, az] = shore[i];
    const [bx, bz] = shore[j];
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

/** Bed for water with a known outline: a lake, whose bottom no scan can see. */
export function buildShoreBed(shape: LakeShape, cells: number): BedMap {
  const { region, shore, floorY, crest } = shape;
  const width = region.maxX - region.minX;
  const depth = region.maxZ - region.minZ;
  const dx = Math.max(width, depth) / cells;
  const nx = Math.round(width / dx);
  const nz = Math.round(depth / dx);
  const bed = new Float32Array(nx * nz).fill(PAST_EDGE);
  const sink = new Uint8Array(nx * nz);
  const lip = dx * 2.5;
  for (let j = 0; j < nz; j++) {
    const z = region.minZ + (j + 0.5) * dx;
    for (let i = 0; i < nx; i++) {
      const x = region.minX + (i + 0.5) * dx;
      const c = j * nx + i;
      if (crest) {
        const angle = (Math.atan2(x - crest.center[0], crest.center[1] - z) * 180) / Math.PI;
        const away = Math.hypot(x - crest.center[0], z - crest.center[1]);
        if (angle > crest.from && angle < crest.to && away < crest.radius + lip) {
          const foot = footAt(crest, angle);
          if (away >= crest.radius - lip * 0.2) {
            bed[c] = crestAt(crest, angle);
          } else {
            // Below the dam: the leaning wall, then the ground. Balls that go over land on it.
            sink[c] = 1;
            bed[c] = Math.max(foot, crest.y - (crest.radius - away) / crest.batter);
          }
          continue;
        }
      }
      if (insideShore(shore, x, z)) bed[c] = floorY;
    }
  }
  return {
    nx,
    nz,
    x0: region.minX,
    z0: region.minZ,
    dx,
    floorY,
    bed,
    solid: new Uint8Array(nx * nz),
    rim: new Float32Array(nx * nz).fill(1),
    sink
  };
}
