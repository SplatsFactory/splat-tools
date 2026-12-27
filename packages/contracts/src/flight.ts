import { isFiniteNumber, isVec2, isVec3, type ValidationResult, type Vec2, type Vec3 } from './math';

export type ScalarProfile = Array<[number, number]>;

/** A line drawn on the map from above. It always closes. */
export type FlightTrack =
  | { points: Vec2[]; closed: true }
  | { circle: { center: Vec2; radius: number; startDeg?: number; clockwise?: boolean } };

/** Where the camera stands, and a spot it looks at from there. */
export interface FlightView {
  /** How far along the path this is, from 0 to 1. */
  at: number;
  eye: Vec3;
  target: Vec3;
}

/** A path through views that were placed one by one, or flown by hand. It need not close. */
export interface FlightViewTrack {
  views: FlightView[];
  closed: boolean;
  /** Nobody chose these views one by one: they are what is left of a flight. */
  flown?: true;
}

export interface FlightHeight {
  mode: 'aboveGround' | 'absolute';
  value?: number;
  profile?: ScalarProfile;
  smooth?: number;
}

export type FlightLook =
  | { mode: 'ahead'; lead?: number; pitch?: number | ScalarProfile; pan?: number | ScalarProfile }
  | { mode: 'subject'; target: Vec3 }
  | { mode: 'keys'; keys: Array<{ s: number; target: Vec3 }> };

export interface FlightSlowZone {
  from: number;
  to: number;
  factor: number;
}

export interface FlightSpeed {
  mode: 'constant';
  slow?: FlightSlowZone[];
}

interface FlightBase {
  version: 1;
  name?: string;
  duration: number;
  fps?: number;
  size?: [number, number];
  fov?: number | ScalarProfile;
  emptyBackground?: boolean;
  limits?: Record<string, number>;
  [noteKey: `_${string}`]: unknown;
}

export interface DrawnFlightV1 extends FlightBase {
  track: FlightTrack;
  height: FlightHeight;
  look?: FlightLook;
  speed?: FlightSpeed;
}

/** Its views already say how high the camera is, where it looks and how fast it goes. */
export interface ViewFlightV1 extends FlightBase {
  track: FlightViewTrack;
  height?: undefined;
  look?: undefined;
  speed?: undefined;
}

export type FlightDocumentV1 = DrawnFlightV1 | ViewFlightV1;

export const hasViews = (flight: FlightDocumentV1): flight is ViewFlightV1 => 'views' in flight.track;

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'version',
  'name',
  'duration',
  'fps',
  'size',
  'fov',
  'track',
  'height',
  'look',
  'speed',
  'emptyBackground',
  'limits'
]);

function validateProfile(
  value: unknown,
  where: string,
  minVal: number,
  maxVal: number,
  errors: string[]
): void {
  if (!Array.isArray(value) || value.length < 2) {
    errors.push(`${where}: profile must have at least 2 [s, value] pairs`);
    return;
  }
  value.forEach((entry, i) => {
    if (!isVec2(entry)) {
      errors.push(`${where}[${i}]: expected [s, value]`);
      return;
    }
    const [s, v] = entry;
    if (s < 0 || s >= 1) errors.push(`${where}[${i}][0]: s must be in [0, 1)`);
    if (v < minVal || v > maxVal) errors.push(`${where}[${i}][1]: value must be in [${minVal}, ${maxVal}]`);
  });
}

function validateViews({ views, closed, flown }: Record<string, unknown>, errors: string[]): void {
  if (typeof closed !== 'boolean') errors.push('track.closed: expected boolean');
  if (flown !== undefined && flown !== true) errors.push('track.flown: expected true or nothing');
  if (!Array.isArray(views) || views.length < 1) {
    errors.push('track.views: expected at least 1 view');
    return;
  }
  let before = -Infinity;
  views.forEach((view, i) => {
    const { at, eye, target } = (view ?? {}) as Record<string, unknown>;
    if (!isFiniteNumber(at) || at < 0 || at > 1 || at <= before) {
      errors.push(`track.views[${i}].at: expected a number from 0 to 1, larger than the one before`);
    } else before = at;
    if (!isVec3(eye) || !isVec3(target) || eye.every((v, k) => v === target[k])) {
      errors.push(`track.views[${i}]: expected eye and target as two different [x, y, z]`);
    }
  });
}

/**
 * Validates a `.flight.json` version 1 document matching `splat-flight/docs/contracts.md`.
 * Unknown top-level fields are errors unless prefixed with `_` (notes).
 */
export function validateFlightDocument(input: unknown): ValidationResult<FlightDocumentV1> {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['flight: expected a JSON object'] };
  }
  const doc = input as Record<string, unknown>;

  for (const key of Object.keys(doc)) {
    if (!key.startsWith('_') && !KNOWN_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`unknown top-level field "${key}" (prefix notes with "_")`);
    }
  }

  if (doc.version !== 1) {
    errors.push(`version: expected 1, got ${JSON.stringify(doc.version)}`);
  }
  if (doc.name !== undefined && (typeof doc.name !== 'string' || doc.name.trim() === '')) {
    errors.push('name: must be a non-empty string');
  }
  if (!isFiniteNumber(doc.duration) || doc.duration <= 0) {
    errors.push('duration: must be a positive number (seconds)');
  }
  if (doc.fps !== undefined && (!isFiniteNumber(doc.fps) || doc.fps <= 0 || doc.fps > 240)) {
    errors.push('fps: must be in (0, 240]');
  }
  if (doc.size !== undefined) {
    if (
      !Array.isArray(doc.size) ||
      doc.size.length !== 2 ||
      !Number.isInteger(doc.size[0]) ||
      !Number.isInteger(doc.size[1]) ||
      doc.size[0] < 64 ||
      doc.size[1] < 64
    ) {
      errors.push('size: expected [width, height] integers >= 64');
    }
  }
  if (doc.fov !== undefined) {
    if (typeof doc.fov === 'number') {
      if (!Number.isFinite(doc.fov) || doc.fov < 5 || doc.fov > 150) {
        errors.push('fov: must be in [5, 150] degrees');
      }
    } else {
      validateProfile(doc.fov, 'fov', 5, 150, errors);
    }
  }

  // Track
  const track = doc.track as Record<string, unknown> | undefined;
  const views = track && typeof track === 'object' && track.views !== undefined;
  if (!track || typeof track !== 'object') {
    errors.push('track: required');
  } else if (views) {
    if (track.points !== undefined || track.circle !== undefined) {
      errors.push('track: must specify exactly one of "points", "circle" or "views"');
    }
    validateViews(track, errors);
    for (const key of ['height', 'look', 'speed']) {
      if (doc[key] !== undefined) errors.push(`${key}: a path through views has none of its own`);
    }
  } else {
    const hasPoints = track.points !== undefined;
    const hasCircle = track.circle !== undefined;
    if (hasPoints === hasCircle) {
      errors.push('track: must specify exactly one of "points", "circle" or "views"');
    } else if (hasPoints) {
      if (!Array.isArray(track.points) || track.points.length < 3 || !track.points.every(isVec2)) {
        errors.push('track.points: expected at least 3 [x, z] points');
      }
      if (track.closed !== true) {
        errors.push('track.closed: version 1 only supports closed tracks (closed: true)');
      }
    } else if (hasCircle) {
      const c = track.circle as Record<string, unknown>;
      if (!c || typeof c !== 'object' || !isVec2(c.center) || !isFiniteNumber(c.radius) || c.radius <= 0) {
        errors.push('track.circle: expected { center: [x, z], radius > 0 }');
      }
    }
  }

  // Height
  const height = doc.height as Record<string, unknown> | undefined;
  if (views) {
    // Every view has its own.
  } else if (!height || typeof height !== 'object') {
    errors.push('height: required');
  } else {
    if (height.mode !== 'aboveGround' && height.mode !== 'absolute') {
      errors.push('height.mode: expected "aboveGround" or "absolute"');
    }
    if (height.value === undefined && height.profile === undefined) {
      errors.push('height: requires value or profile');
    }
    if (height.value !== undefined && !isFiniteNumber(height.value)) {
      errors.push('height.value: expected finite number');
    }
    if (height.profile !== undefined) {
      validateProfile(height.profile, 'height.profile', -10_000, 10_000, errors);
    }
    if (height.smooth !== undefined && (!isFiniteNumber(height.smooth) || height.smooth < 0 || height.smooth > 0.5)) {
      errors.push('height.smooth: expected number in [0, 0.5]');
    }
  }

  // Look
  if (doc.look !== undefined && !views) {
    const look = doc.look as Record<string, unknown>;
    if (!look || typeof look !== 'object') {
      errors.push('look: expected object');
    } else if (look.mode === 'ahead') {
      if (look.lead !== undefined && (!isFiniteNumber(look.lead) || look.lead <= 0 || look.lead > 0.5)) {
        errors.push('look.lead: expected number in (0, 0.5]');
      }
      if (look.pitch !== undefined) {
        if (typeof look.pitch === 'number') {
          if (!Number.isFinite(look.pitch) || look.pitch < -89 || look.pitch > 89) {
            errors.push('look.pitch: expected degrees in [-89, 89]');
          }
        } else {
          validateProfile(look.pitch, 'look.pitch', -89, 89, errors);
        }
      }
      if (look.pan !== undefined) {
        if (typeof look.pan === 'number') {
          if (!Number.isFinite(look.pan) || look.pan < -360 || look.pan > 360) {
            errors.push('look.pan: expected degrees in [-360, 360]');
          }
        } else {
          validateProfile(look.pan, 'look.pan', -360, 360, errors);
        }
      }
    } else if (look.mode === 'subject') {
      if (!isVec3(look.target)) {
        errors.push('look.target: expected [x, y, z]');
      }
    } else if (look.mode === 'keys') {
      if (!Array.isArray(look.keys) || look.keys.length < 2) {
        errors.push('look.keys: expected at least 2 keyframes');
      } else {
        look.keys.forEach((k, i) => {
          const item = k as Record<string, unknown>;
          if (!item || !isFiniteNumber(item.s) || item.s < 0 || item.s >= 1 || !isVec3(item.target)) {
            errors.push(`look.keys[${i}]: expected { s in [0, 1), target: [x, y, z] }`);
          }
        });
      }
    } else {
      errors.push('look.mode: expected "ahead", "subject", or "keys"');
    }
  }

  // Speed
  if (doc.speed !== undefined && !views) {
    const speed = doc.speed as Record<string, unknown>;
    if (!speed || typeof speed !== 'object' || speed.mode !== 'constant') {
      errors.push('speed.mode: expected "constant"');
    } else if (speed.slow !== undefined) {
      if (!Array.isArray(speed.slow)) {
        errors.push('speed.slow: expected array');
      } else {
        speed.slow.forEach((zone, i) => {
          const z = zone as Record<string, unknown>;
          if (
            !z ||
            !isFiniteNumber(z.from) ||
            !isFiniteNumber(z.to) ||
            !isFiniteNumber(z.factor) ||
            z.from < 0 ||
            z.from >= 1 ||
            z.to <= 0 ||
            z.to > 1 ||
            z.factor <= 0
          ) {
            errors.push(`speed.slow[${i}]: expected { from in [0,1), to in (0,1], factor > 0 }`);
          }
        });
      }
    }
  }

  if (doc.emptyBackground !== undefined && typeof doc.emptyBackground !== 'boolean') {
    errors.push('emptyBackground: expected boolean');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: doc as unknown as FlightDocumentV1, errors: [] };
}
