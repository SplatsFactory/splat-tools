import type { TetSplatCloud } from './types';

/** A scan as read from its file, in its own coordinates. Rotations are x, y, z, w. */
export type RawCloud = Omit<TetSplatCloud, 'bounds'>;

export interface LiftedObject {
  readonly cloud: RawCloud;
  /** True when the scan had ground under the object. The object is then upright, with the ground gone. */
  readonly hadGround: boolean;
}

/** Splats fainter than this don't say where things are. */
const FAINT = 0.08;
/** Points looked at when searching for the ground. */
const SAMPLES = 4000;
/** Most cells along the longest side when splitting the scan into separate things. */
const CELLS = 60;
/** How full a cell must be to belong to a thing, next to the cell of a usual splat. */
const SOLID_SHARE = 0.06;

type Vec3 = [number, number, number];

function seededRandom(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values: Float32Array, q: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))];
}

function take(cloud: RawCloud, keep: Uint32Array): RawCloud {
  const count = keep.length;
  const pick = (from: Float32Array, size: number) => {
    const to = new Float32Array(count * size);
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < size; k++) to[i * size + k] = from[keep[i] * size + k];
    }
    return to;
  };
  return {
    name: cloud.name,
    count,
    positions: pick(cloud.positions, 3),
    scales: pick(cloud.scales, 3),
    rotations: pick(cloud.rotations, 4),
    colors: pick(cloud.colors, 3),
    opacities: pick(cloud.opacities, 1)
  };
}

/** The middle of the scan and how far its bulk reaches. A sky far outside doesn't count. */
function findCore(cloud: RawCloud): { center: Vec3; radius: number } {
  const step = Math.max(1, Math.floor(cloud.count / 60_000));
  const xs: number[][] = [[], [], []];
  for (let i = 0; i < cloud.count; i += step) {
    if (cloud.opacities[i] < FAINT) continue;
    for (let k = 0; k < 3; k++) xs[k].push(cloud.positions[i * 3 + k]);
  }
  if (xs[0].length === 0) return { center: [0, 0, 0], radius: 0 };
  const center = xs.map((v) => percentile(Float32Array.from(v), 0.5)) as Vec3;
  const reach = Float32Array.from(xs[0], (x, i) =>
    Math.hypot(x - center[0], xs[1][i] - center[1], xs[2][i] - center[2])
  );
  return { center, radius: Math.min(percentile(reach, 0.75) * 3, percentile(reach, 1)) };
}

/** The flat ground under the object: a unit normal pointing up, and its height along that normal. */
function findGround(
  points: Float32Array,
  radius: number
): { up: Vec3; height: number; rough: number } | null {
  const n = points.length / 3;
  if (n < 100) return null;
  const band = radius * 0.012;
  const random = seededRandom(5);
  const at = () => Math.floor(random() * n) * 3;
  let best = 0;
  let up: Vec3 = [0, 1, 0];
  let height = 0;
  for (let t = 0; t < 600; t++) {
    const a = at(), b = at(), c = at();
    const ux = points[b] - points[a], uy = points[b + 1] - points[a + 1], uz = points[b + 2] - points[a + 2];
    const vx = points[c] - points[a], vy = points[c + 1] - points[a + 1], vz = points[c + 2] - points[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < radius * radius * 0.02) continue;
    const x = nx / len, y = ny / len, z = nz / len;
    const h = x * points[a] + y * points[a + 1] + z * points[a + 2];
    let inside = 0;
    for (let i = 0; i < n * 3; i += 3) {
      if (Math.abs(x * points[i] + y * points[i + 1] + z * points[i + 2] - h) < band) inside++;
    }
    if (inside > best) {
      best = inside;
      up = [x, y, z];
      height = h;
    }
  }

  // Fit the plane to everything near it, a few times.
  let rough = band;
  for (let pass = 0; pass < 4; pass++) {
    const side: Vec3 = Math.abs(up[0]) < 0.8 ? [1, 0, 0] : [0, 0, 1];
    const u = unit(cross(up, side));
    const v = cross(up, u);
    let n1 = 0, su = 0, sv = 0, sh = 0, suu = 0, suv = 0, svv = 0, suh = 0, svh = 0, shh = 0;
    for (let i = 0; i < n; i++) {
      const p: Vec3 = [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
      const h = dot(up, p) - height;
      if (Math.abs(h) > band * 2) continue;
      const a = dot(u, p), b = dot(v, p);
      n1++; su += a; sv += b; sh += h; suu += a * a; suv += a * b; svv += b * b; suh += a * h; svh += b * h; shh += h * h;
    }
    if (n1 < 20) return null;
    const mu = su / n1, mv = sv / n1, mh = sh / n1;
    const cuu = suu / n1 - mu * mu, cuv = suv / n1 - mu * mv, cvv = svv / n1 - mv * mv;
    const cuh = suh / n1 - mu * mh, cvh = svh / n1 - mv * mh;
    const det = cuu * cvv - cuv * cuv;
    if (det < 1e-12) return null;
    const ga = (cuh * cvv - cvh * cuv) / det, gb = (cvh * cuu - cuh * cuv) / det;
    const center = [0, 1, 2].map((k) => u[k] * mu + v[k] * mv + up[k] * (height + mh)) as Vec3;
    up = unit([0, 1, 2].map((k) => up[k] - ga * u[k] - gb * v[k]) as Vec3);
    height = dot(up, center);
    rough = Math.sqrt(Math.max(0, shh / n1 - mh * mh - ga * cuh - gb * cvh));
  }

  // Ground is a good part of the scan, has nearly everything else on one side, and reaches past it.
  let above = 0, below = 0, flat = 0;
  const mid: Record<'flat' | 'rest', number[]> = { flat: [0, 0, 0, 0], rest: [0, 0, 0, 0] };
  const clear = Math.max(band * 4, rough * 3);
  const count = (which: number[], i: number) => {
    const x = points[i], y = points[i + 1], z = points[i + 2];
    which[0] += x; which[1] += y; which[2] += z; which[3] += x * x + y * y + z * z;
  };
  for (let i = 0; i < n * 3; i += 3) {
    const h = up[0] * points[i] + up[1] * points[i + 1] + up[2] * points[i + 2] - height;
    if (h > clear) above++;
    else if (h < -clear) below++;
    else flat++;
    count(Math.abs(h) <= clear ? mid.flat : mid.rest, i);
  }
  const rest = above + below;
  if (flat < n * 0.15 || rest < n * 0.03 || Math.min(above, below) > rest * 0.3) return null;
  const spread = (m: number[], c: number) =>
    Math.sqrt(Math.max(0, m[3] / c - (m[0] / c) ** 2 - (m[1] / c) ** 2 - (m[2] / c) ** 2));
  if (spread(mid.flat, flat) < spread(mid.rest, rest) * 1.05) return null;
  return below > above
    ? { up: [-up[0], -up[1], -up[2]], height: -height, rough }
    : { up, height, rough };
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];
const unit = (a: Vec3): Vec3 => {
  const len = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / len, a[1] / len, a[2] / len];
};

/** Turns the scan by a quaternion (x, y, z, w). */
export function turnCloud(cloud: RawCloud, q: readonly [number, number, number, number]): RawCloud {
  const [x, y, z, w] = q;
  const positions = new Float32Array(cloud.positions.length);
  const rotations = new Float32Array(cloud.rotations.length);
  for (let i = 0; i < cloud.count; i++) {
    const px = cloud.positions[i * 3], py = cloud.positions[i * 3 + 1], pz = cloud.positions[i * 3 + 2];
    const tx = 2 * (y * pz - z * py), ty = 2 * (z * px - x * pz), tz = 2 * (x * py - y * px);
    positions[i * 3] = px + w * tx + y * tz - z * ty;
    positions[i * 3 + 1] = py + w * ty + z * tx - x * tz;
    positions[i * 3 + 2] = pz + w * tz + x * ty - y * tx;
    const a = cloud.rotations[i * 4], b = cloud.rotations[i * 4 + 1], c = cloud.rotations[i * 4 + 2], d = cloud.rotations[i * 4 + 3];
    rotations[i * 4] = w * a + x * d + y * c - z * b;
    rotations[i * 4 + 1] = w * b - x * c + y * d + z * a;
    rotations[i * 4 + 2] = w * c + x * b - y * a + z * d;
    rotations[i * 4 + 3] = w * d - x * a - y * b - z * c;
  }
  return { ...cloud, positions, rotations };
}

/** The shortest turn that takes `up` to straight up. */
function uprightTurn(up: Vec3): [number, number, number, number] {
  if (up[1] < -0.9999) return [1, 0, 0, 0];
  const w = Math.sqrt((1 + up[1]) / 2);
  return [-up[2] / (2 * w), 0, up[0] / (2 * w), w];
}

/**
 * How high the ground is at each spot, for land that isn't flat: the low side of what is there,
 * smoothed. Falls back to the flat ground where nothing was scanned.
 */
function groundUnder(
  cloud: RawCloud,
  among: Uint32Array,
  ground: { up: Vec3; height: number; rough: number },
  center: Vec3,
  radius: number
): (i: number) => number {
  const side: Vec3 = Math.abs(ground.up[0]) < 0.8 ? [1, 0, 0] : [0, 0, 1];
  const u = unit(cross(ground.up, side));
  const v = cross(ground.up, u);
  const cells = 28;
  const size = (radius * 2) / cells;
  const at = (i: number, k: Vec3) =>
    k[0] * cloud.positions[i * 3] + k[1] * cloud.positions[i * 3 + 1] + k[2] * cloud.positions[i * 3 + 2];
  const cu = dot(u, center) - radius;
  const cv = dot(v, center) - radius;
  const slot = (value: number) => Math.max(0, Math.min(cells - 1, Math.floor(value / size)));
  const heights: number[][] = Array.from({ length: cells * cells }, () => []);
  const step = Math.max(1, Math.floor(among.length / 300_000));
  // Land rises and dips this far from flat at most. Anything higher is a thing standing on it.
  const reach = radius * 0.12;
  for (let s = 0; s < among.length; s += step) {
    const i = among[s];
    const h = at(i, ground.up) - ground.height;
    if (cloud.opacities[i] >= FAINT && Math.abs(h) < reach) heights[slot(at(i, u) - cu) * cells + slot(at(i, v) - cv)].push(h);
  }
  const low = Float32Array.from(heights, (h) => (h.length < 8 ? NaN : percentile(Float32Array.from(h), 0.25)));
  const smooth = new Float32Array(low.length);
  for (let a = 0; a < cells; a++) {
    for (let b = 0; b < cells; b++) {
      const near: number[] = [];
      for (let x = Math.max(0, a - 1); x <= Math.min(cells - 1, a + 1); x++) {
        for (let y = Math.max(0, b - 1); y <= Math.min(cells - 1, b + 1); y++) {
          if (!Number.isNaN(low[x * cells + y])) near.push(low[x * cells + y]);
        }
      }
      smooth[a * cells + b] = near.length ? percentile(Float32Array.from(near), 0.5) : 0;
    }
  }
  const mix = (a: number, b: number, t: number) => a + (b - a) * t;
  return (i) => {
    const x = Math.max(0, Math.min(cells - 1.001, (at(i, u) - cu) / size - 0.5));
    const y = Math.max(0, Math.min(cells - 1.001, (at(i, v) - cv) / size - 0.5));
    const a = Math.floor(x), b = Math.floor(y);
    const row = (k: number) => mix(smooth[k * cells + b], smooth[k * cells + b + 1], y - b);
    return at(i, ground.up) - ground.height - mix(row(a), row(a + 1), x - a);
  };
}

/** Splats of the main connected thing among `among`: big, and near the middle, where scans have their subject. */
function mainThing(cloud: RawCloud, among: Uint32Array, center: Vec3, radius: number): Uint32Array {
  if (among.length < 50) return among;
  const lo: Vec3 = [0, 0, 0];
  const hi: Vec3 = [0, 0, 0];
  const step = Math.max(1, Math.floor(among.length / 60_000));
  for (let k = 0; k < 3; k++) {
    const values: number[] = [];
    for (let i = 0; i < among.length; i += step) values.push(cloud.positions[among[i] * 3 + k]);
    const line = Float32Array.from(values);
    lo[k] = percentile(line, 0.002);
    hi[k] = percentile(line, 0.998);
  }
  const cell = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6) /
    Math.max(8, Math.min(CELLS, Math.sqrt(among.length / 5)));
  const n = [0, 1, 2].map((k) => Math.ceil((hi[k] - lo[k]) / cell) + 3) as Vec3;
  const cellOf = (i: number): number => {
    let id = 0;
    for (let k = 0; k < 3; k++) {
      const c = Math.floor((cloud.positions[i * 3 + k] - lo[k]) / cell) + 1;
      if (c < 0 || c >= n[k]) return -1;
      id = id * n[k] + c;
    }
    return id;
  };
  const weight = new Float32Array(n[0] * n[1] * n[2]);
  for (const i of among) {
    const id = cellOf(i);
    if (id >= 0) weight[id] += cloud.opacities[i];
  }
  // A cell counts as solid when it holds a fair share of what is around a usual splat. Haze doesn't.
  const crowd = new Float32Array(Math.ceil(among.length / step));
  for (let i = 0; i < crowd.length; i++) crowd[i] = weight[Math.max(0, cellOf(among[i * step]))];
  const solid = Math.max(percentile(crowd, 0.5) * SOLID_SHARE, 1e-6);
  const label = new Int32Array(weight.length).fill(-1);
  const queue = new Int32Array(weight.length);
  const around: number[] = [];
  for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
    if (x || y || z) around.push((x * n[1] + y) * n[2] + z);
  }
  let best = -1, bestWeight = 0, things = 0;
  for (let s = 0; s < weight.length; s++) {
    if (weight[s] < solid || weight[s] === 0 || label[s] !== -1) continue;
    let head = 0, tail = 0, total = 0;
    const middle: Vec3 = [0, 0, 0];
    queue[tail++] = s;
    label[s] = things;
    while (head < tail) {
      const c = queue[head++];
      total += weight[c];
      const z = c % n[2], y = Math.floor(c / n[2]) % n[1], x = Math.floor(c / (n[1] * n[2]));
      middle[0] += weight[c] * x; middle[1] += weight[c] * y; middle[2] += weight[c] * z;
      for (const d of around) {
        const m = c + d;
        if (m < 0 || m >= weight.length || label[m] !== -1 || weight[m] === 0 || weight[m] < solid) continue;
        label[m] = things;
        queue[tail++] = m;
      }
    }
    const away = Math.hypot(...middle.map((m, k) => lo[k] + (m / total - 0.5) * cell - center[k])) / (radius * 0.4);
    const score = total * Math.exp(-away * away);
    if (score > bestWeight) {
      bestWeight = score;
      best = things;
    }
    things++;
  }
  // Its soft edge is in the cells next to it.
  const mine = new Uint8Array(weight.length);
  for (let c = 0; c < label.length; c++) {
    if (label[c] !== best) continue;
    mine[c] = 1;
    for (const d of around) if (c + d >= 0 && c + d < mine.length) mine[c + d] = 1;
  }
  const sizeOf = (i: number) => Math.max(cloud.scales[i * 3], cloud.scales[i * 3 + 1], cloud.scales[i * 3 + 2]);
  const kept = among.filter((i) => {
    const id = cellOf(i);
    return id >= 0 && mine[id] === 1;
  });
  // Clouds and blur are splats far wider than the object's own, most of all just off its edge.
  const usual = percentile(Float32Array.from(kept, sizeOf), 0.75);
  return kept.filter((i) => sizeOf(i) < usual * (label[cellOf(i)] === best ? 10 : 3));
}

/**
 * Takes the main object out of a scan: no sky, no ground, no stray splats.
 * A scan with ground also comes out upright, whichever way its file leans.
 */
export function liftObject(raw: RawCloud): LiftedObject {
  const { center, radius } = findCore(raw);
  if (!(radius > 0)) return { cloud: raw, hadGround: false };

  const near: number[] = [];
  const solid: number[] = [];
  for (let i = 0; i < raw.count; i++) {
    const p = i * 3;
    const away = Math.hypot(
      raw.positions[p] - center[0],
      raw.positions[p + 1] - center[1],
      raw.positions[p + 2] - center[2]
    );
    const size = Math.max(raw.scales[p], raw.scales[p + 1], raw.scales[p + 2]);
    if (!(away <= radius) || size > radius * 0.12 || raw.opacities[i] < 0.02) continue;
    near.push(i);
    if (raw.opacities[i] >= FAINT) solid.push(i);
  }
  if (near.length < 50) return { cloud: raw, hadGround: false };

  const step = Math.max(1, solid.length / SAMPLES);
  const points = new Float32Array(Math.floor(solid.length / step) * 3);
  for (let s = 0; s < points.length / 3; s++) {
    const i = solid[Math.floor(s * step)] * 3;
    points.set([raw.positions[i], raw.positions[i + 1], raw.positions[i + 2]], s * 3);
  }

  const ground = findGround(points, radius);
  let among = Uint32Array.from(near);
  if (ground) {
    const height = groundUnder(raw, among, ground, center, radius);
    const cut = Math.max(radius * 0.008, ground.rough * 2.5);
    among = among.filter((i) => height(i) > cut);
  }
  const kept = take(raw, mainThing(raw, among, center, radius));
  return { cloud: ground ? turnCloud(kept, uprightTurn(ground.up)) : kept, hadGround: ground !== null };
}
