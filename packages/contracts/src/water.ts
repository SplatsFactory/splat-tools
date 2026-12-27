import { isFiniteNumber, isVec3, type Vec3 } from './math';

/** Where a body of water runs over its edge. */
export interface WaterSpillV1 {
  /** The lip, from one end to the other. Water stands behind it and falls in front of it. */
  line: Vec3[];
  /**
   * Stretch that was dry when it was scanned, as shares of the line's length. It stays dry, and its
   * stone is copied over the rest of the wall to stand behind the falls.
   */
  dry?: [number, number];
}

/** Straight steps down into a pool. */
export interface WaterStepsV1 {
  /** Where they meet the open floor, `[x, z]` at both ends. They fill the smaller part of the pool behind this line. */
  line: [[number, number], [number, number]];
  count: number;
}

/**
 * What makes a body of water a pool: clear water in a built basin. Scans only hold its mirror image,
 * so the floor and the walls under the water are made up from this. All of them are drawn plain.
 */
export interface WaterPoolV1 {
  /** Height of the edge around it. The walls reach up to it. */
  rim: number;
  /** Where the floor starts to slope down and where it ends, `[x, y, z]`. Without one it is level, at `floorY`. */
  slope?: [Vec3, Vec3];
  steps?: WaterStepsV1[];
  /** Color of the floor and the walls, as `#rrggbb`. */
  color?: string;
  /** Color of the tiles along the waterline, and of the coping's face over them. */
  tiles?: string;
  coping?: string;
}

/** One body of water in a scan: a pond, a lake, a pool. All lengths are in the scan's own units. */
export interface WaterBodyV1 {
  id: string;
  label: string;
  /** Outline seen from above, `[x, z]` in order. It runs in under the banks, which hide it. */
  outline: [number, number][];
  /** Height of the still surface. */
  level: number;
  /** Height the surface had in the scan. */
  scannedLevel: number;
  /** Height of the bottom. Scans rarely see it. */
  floorY: number;
  spill?: WaterSpillV1;
  /** Where more water pours in from above. */
  source?: Vec3;
  /** Whether the water in the scan stays, or is taken out when the file is opened. */
  scanned: 'keep' | 'remove';
  /** How heavily it runs, from 0 to 1. 0.5 suits most falls. */
  flow: number;
  /** How far into it one can see, from 0 (murky) to 1 (clear). */
  clarity: number;
  /** Set for a pool. Without it the water is a pond or a lake, whose floor no one sees. */
  pool?: WaterPoolV1;
}

const isPoint2 = (v: unknown): boolean => Array.isArray(v) && v.length === 2 && v.every(isFiniteNumber);
const isShare = (v: unknown): v is number => isFiniteNumber(v) && v >= 0 && v <= 1;

const isColor = (v: unknown): boolean => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

function validatePool(raw: unknown, at: string, errors: string[]): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${at}: expected object`);
    return;
  }
  const pool = raw as Record<string, unknown>;
  if (!isFiniteNumber(pool.rim)) errors.push(`${at}.rim: expected finite number`);
  const { slope, steps } = pool;
  if (slope !== undefined && !(Array.isArray(slope) && slope.length === 2 && slope.every(isVec3))) {
    errors.push(`${at}.slope: expected 2 [x, y, z] points`);
  }
  const isSteps = (v: unknown): boolean => {
    const { line, count } = (v ?? {}) as Record<string, unknown>;
    return Array.isArray(line) && line.length === 2 && line.every(isPoint2) && Number.isInteger(count) && (count as number) >= 1 && (count as number) <= 20;
  };
  if (steps !== undefined && !(Array.isArray(steps) && steps.every(isSteps))) {
    errors.push(`${at}.steps: expected a list of { line: 2 [x, z] points, count: 1 to 20 }`);
  }
  for (const key of ['color', 'tiles', 'coping']) if (pool[key] !== undefined && !isColor(pool[key])) errors.push(`${at}.${key}: expected #rrggbb`);
}

/** Appends what is wrong with a file's `water` list to `errors`. */
export function validateWaterBodies(input: unknown, errors: string[]): void {
  if (!Array.isArray(input)) {
    errors.push('water: expected an array');
    return;
  }
  const seen = new Set<string>();
  input.forEach((raw, k) => {
    const at = `water[${k}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${at}: expected object`);
      return;
    }
    const w = raw as Record<string, unknown>;
    if (typeof w.id !== 'string' || w.id.trim() === '') errors.push(`${at}.id: required non-empty string`);
    else if (seen.has(w.id)) errors.push(`${at}.id: duplicate water id "${w.id}"`);
    else seen.add(w.id);
    if (typeof w.label !== 'string' || w.label.trim() === '') errors.push(`${at}.label: required non-empty string`);
    if (!Array.isArray(w.outline) || w.outline.length < 3 || !w.outline.every(isPoint2)) {
      errors.push(`${at}.outline: expected at least 3 [x, z] points`);
    }
    for (const key of ['level', 'scannedLevel', 'floorY'] as const) {
      if (!isFiniteNumber(w[key])) errors.push(`${at}.${key}: expected finite number`);
    }
    if (isFiniteNumber(w.floorY) && isFiniteNumber(w.scannedLevel) && w.floorY >= w.scannedLevel) {
      errors.push(`${at}.floorY: expected to be under scannedLevel`);
    }
    if (w.spill !== undefined) {
      const spill = w.spill as Record<string, unknown> | null;
      if (!spill || typeof spill !== 'object' || !Array.isArray(spill.line) || spill.line.length < 2 || !spill.line.every(isVec3)) {
        errors.push(`${at}.spill.line: expected at least 2 [x, y, z] points`);
      } else if (spill.dry !== undefined) {
        const dry = spill.dry as unknown[];
        if (!Array.isArray(dry) || dry.length !== 2 || !dry.every(isShare) || (dry[0] as number) >= (dry[1] as number)) {
          errors.push(`${at}.spill.dry: expected [from, to] shares of the line, 0 to 1`);
        }
      }
    }
    if (w.source !== undefined && !isVec3(w.source)) errors.push(`${at}.source: expected [x, y, z] finite numbers`);
    if (w.scanned !== 'keep' && w.scanned !== 'remove') errors.push(`${at}.scanned: expected "keep" or "remove"`);
    if (!isShare(w.flow)) errors.push(`${at}.flow: expected number in [0, 1]`);
    if (!isShare(w.clarity)) errors.push(`${at}.clarity: expected number in [0, 1]`);
    if (w.pool !== undefined) validatePool(w.pool, `${at}.pool`, errors);
  });
}
