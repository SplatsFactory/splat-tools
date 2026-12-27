import { columnAt, distanceToOutline, dropHeight, edgeOf, edgeSpot, insideTest, type EdgeSpot, type Point2, type Spill, type SpillWall } from '@splat-tools/io';
import type { PoolBasin } from './Basin';
import { PAST_EDGE, type BedMap, type WaterRegion } from './bedMap';

/** The curved top of a dam that water runs over, measured by hand. Angles are degrees from straight upstream (-z). */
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
  /** Part of the water that is simulated. The rest is drawn flat. */
  readonly region: WaterRegion;
  /** Outline of the water. Drawn inside the banks, which then hide it. */
  readonly shore: readonly (readonly [number, number])[];
  readonly floorY: number;
  readonly spill?: Spill;
  /** Height of the rock or bank that stands in the water at a spot, or -Infinity on open water. */
  readonly standing?: (x: number, z: number) => number;
  /** Set for a pool, whose floor and walls are drawn. */
  readonly basin?: PoolBasin;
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

/** Turns a crest measured by hand into the form a wall read from a scan has. */
export function crestSpill(crest: Crest, shore: LakeShape['shore']): Spill {
  const [columns, rows, corners] = [512, 48, 128];
  const at = (degrees: number, radius: number): Point2 => {
    const a = (degrees * Math.PI) / 180;
    return [crest.center[0] + Math.sin(a) * radius, crest.center[1] - Math.cos(a) * radius];
  };
  const span = crest.to - crest.from;
  const edge = edgeOf(
    Array.from({ length: corners + 1 }, (_, k) => at(crest.from + (span * k) / corners, crest.radius)),
    shore as Point2[]
  );
  const lowest = Math.min(...crest.foot.map(([, y]) => y));
  const step = (crest.y - lowest) / (rows - 1);
  const wall: SpillWall = {
    columns,
    rows,
    step,
    length: edge.length,
    lip: new Float32Array(columns * 3),
    offset: new Float32Array(columns),
    out: new Float32Array(columns * 2),
    face: new Float32Array(columns * rows),
    foot: new Float32Array(columns)
  };
  for (let k = 0; k < columns; k++) {
    const degrees = crest.from + ((k + 0.5) / columns) * span;
    const [x, z] = at(degrees, crest.radius);
    const a = (degrees * Math.PI) / 180;
    wall.lip.set([x, crestAt(crest, degrees), z], k * 3);
    wall.out.set([-Math.sin(a), Math.cos(a)], k * 2);
    wall.foot[k] = footAt(crest, degrees);
    for (let row = 0; row < rows; row++) wall.face[k * rows + row] = crest.radius - faceRadius(crest, crest.y - row * step);
  }
  return { edge, wall };
}

/** Height of the walls of a pool over its edge, so that no wave gets out. */
const WALL = 1;

/** Bed for a pool: its floor, and walls all around that waves run back from. */
function buildPoolBed({ region, basin, floorY }: LakeShape & { readonly basin: PoolBasin }, cells: number): BedMap {
  const { floor, outline, rim, waterline } = basin;
  const [width, depth] = [region.maxX - region.minX, region.maxZ - region.minZ];
  const dx = Math.max(width, depth) / cells;
  const [nx, nz] = [Math.round(width / dx), Math.round(depth / dx)];
  const [bed, under, past] = [0, 1, 2].map(() => new Float32Array(nx * nz));
  const solid = new Uint8Array(nx * nz);
  const isInside = insideTest(outline);
  for (let c = 0; c < nx * nz; c++) {
    const [x, z] = [region.minX + ((c % nx) + 0.5) * dx, region.minZ + (Math.floor(c / nx) + 0.5) * dx];
    const inside = isInside(x, z);
    under[c] = floor.heightAt(x, z);
    past[c] = distanceToOutline(outline, x, z) * (inside ? -1 : 1);
    solid[c] = inside ? 0 : 1;
    bed[c] = inside ? under[c] : rim + WALL;
  }
  return { nx, nz, x0: region.minX, z0: region.minZ, dx, floorY, bed, solid, rim: new Float32Array(nx * nz).fill(1), past, under, coping: rim - waterline };
}

/** Bed for water with a known outline: a pool, or a lake, whose bottom no scan can see. */
export function buildShoreBed(shape: LakeShape, cells: number): BedMap {
  if (shape.basin) return buildPoolBed({ ...shape, basin: shape.basin }, cells);
  const { region, shore, floorY, spill, standing } = shape;
  const width = region.maxX - region.minX;
  const depth = region.maxZ - region.minZ;
  const dx = Math.max(width, depth) / cells;
  const nx = Math.round(width / dx);
  const nz = Math.round(depth / dx);
  const bed = new Float32Array(nx * nz).fill(PAST_EDGE);
  const solid = new Uint8Array(nx * nz);
  const sink = new Uint8Array(nx * nz);
  const past = spill ? new Float32Array(nx * nz) : undefined;
  const lip = dx * 2.5;
  const spot: EdgeSpot = { along: 0, away: 0 };
  const isInside = insideTest(shore);
  for (let j = 0; j < nz; j++) {
    const z = region.minZ + (j + 0.5) * dx;
    for (let i = 0; i < nx; i++) {
      const x = region.minX + (i + 0.5) * dx;
      const c = j * nx + i;
      if (spill && past) {
        const { edge, wall } = spill;
        const within = edgeSpot(edge, x, z, spot);
        const column = columnAt(wall, spot.along);
        const away = spot.away - wall.offset[column];
        // Past the ends the line only goes on for a little, or it would cut the lake elsewhere.
        past[c] = within || Math.abs(spot.away) < edge.length * 0.06 ? away : -1e3;
        if (within && away > -lip) {
          if (away <= lip * 0.2) {
            bed[c] = wall.lip[column * 3 + 1];
          } else {
            // Below the edge: the leaning wall, then the ground. Balls that go over land on it.
            sink[c] = 1;
            bed[c] = Math.max(wall.foot[column], wall.lip[column * 3 + 1] - depthOfFace(wall, column, away));
          }
          continue;
        }
      }
      if (!isInside(x, z)) continue;
      const top = standing?.(x, z) ?? -Infinity;
      bed[c] = Math.max(floorY, top);
      if (top > floorY) solid[c] = 1;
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
    solid,
    rim: new Float32Array(nx * nz).fill(1),
    sink,
    past
  };
}

/** How far down the wall reaches out to `away`. */
function depthOfFace(wall: SpillWall, column: number, away: number): number {
  for (let row = 0; row < wall.rows; row++) if (wall.face[column * wall.rows + row] >= away) return row * wall.step;
  return Infinity;
}

/**
 * Picks what to simulate: around the spill if there is one, with room below it, and otherwise all of
 * the water, up to `most` along a side.
 */
export function waterRegion(shore: readonly (readonly [number, number])[], spill: Spill | null, most: number, pad = most * 0.01): WaterRegion {
  const box = (points: readonly (readonly [number, number])[], pad: number): [number, number, number, number] => [
    Math.min(...points.map((p) => p[0])) - pad,
    Math.max(...points.map((p) => p[0])) + pad,
    Math.min(...points.map((p) => p[1])) - pad,
    Math.max(...points.map((p) => p[1])) + pad
  ];
  const lake = box(shore, pad);
  let [x0, x1, z0, z1] = lake;
  if (spill) {
    const height = dropHeight(spill.wall);
    const fall = box(spill.edge.points, Math.max(height * 0.8, spill.edge.length * 0.12));
    const side = Math.min(most, Math.max(fall[1] - fall[0], fall[3] - fall[2], spill.edge.length * 1.95));
    // Grow from the falls toward the lake.
    const grow = (lo: number, hi: number, lakeLo: number, lakeHi: number): [number, number] => {
      let need = side - (hi - lo);
      if (need <= 0) return [lo, hi];
      const [below, above] = [Math.max(0, lo - lakeLo), Math.max(0, lakeHi - hi)];
      const down = Math.min(below, need * (below / Math.max(1e-9, below + above)));
      need -= down;
      return [lo - down, hi + Math.min(above, need)];
    };
    [x0, x1] = grow(fall[0], fall[1], lake[0], lake[1]);
    [z0, z1] = grow(fall[2], fall[3], lake[2], lake[3]);
  } else {
    const cap = (lo: number, hi: number): [number, number] => (hi - lo <= most ? [lo, hi] : [(lo + hi - most) / 2, (lo + hi + most) / 2]);
    [x0, x1] = cap(x0, x1);
    [z0, z1] = cap(z0, z1);
  }
  return { minX: x0, maxX: x1, minZ: z0, maxZ: z1 };
}
