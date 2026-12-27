import type { FlightView, FlightViewTrack, Vec3, ViewFlightV1 } from '@splat-tools/contracts';

/**
 * Camera paths through views: placed one by one, or left over from a flight.
 *
 * The camera turns about the vertical and tilts, and never rolls, so the horizon stays level.
 */

/** Where the camera stands, and a spot it looks at. */
export type Spot = Pick<FlightView, 'eye' | 'target'>;

/** The same with directions: `yaw` 0 is -Z and grows to the right, `pitch` grows upwards, both in radians. */
export interface Stance {
  readonly eye: Vec3;
  readonly yaw: number;
  readonly pitch: number;
  /** How far away the spot is. */
  readonly reach: number;
}

const TURN = Math.PI * 2;
/** A turn of one radian takes as long as moving this share of the way to what is in view. */
const TURN_WEIGHT = 0.5;
/** Seconds in which a path with two ends gets going, and in which it stops. */
const EASE = 0.8;
/** Views of a loop that are repeated before and after it, which makes the seam as smooth as the rest. */
const LAP = 12;

export function stanceOf({ eye, target }: Spot): Stance {
  const [x, y, z] = target.map((v, k) => v - eye[k]);
  const level = Math.hypot(x, z);
  return { eye, yaw: Math.atan2(x, -z), pitch: Math.atan2(y, level), reach: Math.hypot(level, y) };
}

export function spotOf({ eye, yaw, pitch, reach }: Stance): Spot {
  const level = Math.cos(pitch) * reach;
  return { eye: [...eye], target: [eye[0] + Math.sin(yaw) * level, eye[1] + Math.sin(pitch) * reach, eye[2] - Math.cos(yaw) * level] };
}

/** The shortest way to turn, left or right. */
export const shortestTurn = (from: number, to: number): number => to - from - TURN * Math.round((to - from) / TURN);

/** Counts turns on from one stance to the next, so that nothing jumps where a circle starts over. */
export function unwound(stances: readonly Stance[]): Stance[] {
  let yaw = 0;
  return stances.map((s, i) => ({ ...s, yaw: (yaw = i ? yaw + shortestTurn(yaw, s.yaw) : s.yaw) }));
}

/**
 * How much of the path's time it takes to get from one stance to another. Travel sets the pace.
 * Turning only counts where it would be faster than is pleasant to watch.
 */
export function effort(a: Stance, b: Stance, reach: number): number {
  const travel = Math.hypot(...a.eye.map((v, k) => b.eye[k] - v));
  const level = (b.yaw - a.yaw) * Math.cos((a.pitch + b.pitch) / 2);
  return Math.hypot(travel ** 2, (TURN_WEIGHT * reach * Math.hypot(level, b.pitch - a.pitch)) ** 2) ** 0.5;
}

type Curve = (t: number) => number;

/** The knot before `t`. */
function before(knots: readonly number[], t: number): number {
  let [low, high] = [0, knots.length - 2];
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (knots[middle] <= t) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The smoothest curve through all values, for moving over the ground. */
function smooth(knots: readonly number[], values: readonly number[]): Curve {
  const n = knots.length;
  const bend = new Float64Array(n);
  const up = new Float64Array(n);
  for (let i = 1; i < n - 1; i++) {
    const [h0, h1] = [knots[i] - knots[i - 1], knots[i + 1] - knots[i]];
    const pivot = 2 * (h0 + h1) - h0 * up[i - 1];
    up[i] = h1 / pivot;
    bend[i] = (6 * ((values[i + 1] - values[i]) / h1 - (values[i] - values[i - 1]) / h0) - h0 * bend[i - 1]) / pivot;
  }
  for (let i = n - 2; i > 0; i--) bend[i] -= up[i] * bend[i + 1];
  return (t) => {
    const i = before(knots, t);
    const h = knots[i + 1] - knots[i];
    const [a, b] = [(knots[i + 1] - t) / h, (t - knots[i]) / h];
    return a * values[i] + b * values[i + 1] + (((a ** 3 - a) * bend[i] + (b ** 3 - b) * bend[i + 1]) * h * h) / 6;
  };
}

/** A smooth curve that never goes past a value and back. For height, so it can't dip into the ground, and for turning. */
function direct(knots: readonly number[], values: readonly number[]): Curve {
  const n = knots.length;
  const slope = (i: number) => (values[i + 1] - values[i]) / (knots[i + 1] - knots[i]);
  const slopes = values.map((_, i) => {
    if (i === 0) return slope(0);
    if (i === n - 1) return slope(n - 2);
    const [a, b] = [slope(i - 1), slope(i)];
    if (a * b <= 0) return 0;
    const [h0, h1] = [knots[i] - knots[i - 1], knots[i + 1] - knots[i]];
    return (3 * (h0 + h1)) / ((2 * h1 + h0) / a + (h1 + 2 * h0) / b);
  });
  return (t) => {
    const i = before(knots, t);
    const h = knots[i + 1] - knots[i];
    const u = (t - knots[i]) / h;
    const v = 1 - u;
    return v * v * ((1 + 2 * u) * values[i] + u * h * slopes[i]) + u * u * ((3 - 2 * u) * values[i + 1] - v * h * slopes[i + 1]);
  };
}

type Along = (at: number) => Stance;

/** The curve through all views. It passes each one at that view's own `at`. A loop goes on before 0 and after 1. */
function curveOf({ views, closed }: FlightViewTrack): Along {
  const stances = unwound(views.map(stanceOf));
  const n = stances.length;
  if (n === 1) return () => stances[0];
  let knots = views.map((v) => v.at);
  let keys = stances;
  if (closed) {
    const round = stances[n - 1].yaw + shortestTurn(stances[n - 1].yaw, stances[0].yaw) - stances[0].yaw;
    const laps = Array.from({ length: n + 2 * LAP }, (_, i) => [Math.floor((i - LAP) / n), (((i - LAP) % n) + n) % n]);
    knots = laps.map(([lap, i]) => views[i].at + lap);
    keys = laps.map(([lap, i]) => ({ ...stances[i], yaw: stances[i].yaw + lap * round }));
  }
  const curve = (make: typeof smooth, value: (s: Stance) => number) => make(knots, keys.map(value));
  const [x, y, z] = [curve(smooth, (s) => s.eye[0]), curve(direct, (s) => s.eye[1]), curve(smooth, (s) => s.eye[2])];
  const [yaw, pitch, reach] = [curve(direct, (s) => s.yaw), curve(direct, (s) => s.pitch), curve(direct, (s) => s.reach)];
  return (t) => ({ eye: [x(t), y(t), z(t)], yaw: yaw(t), pitch: pitch(t), reach: reach(t) });
}

/** The path as a function of how far along it one is. */
function join(track: FlightViewTrack): Along {
  const { views, closed, flown } = track;
  const curve = curveOf(track);
  const knots = views.map((v) => v.at);
  const from = knots[0];
  if (closed) knots.push(from + 1);
  const to = knots[knots.length - 1];
  // A flight has an even pace already.
  const pace = flown || views.length === 1 ? (at: number) => at : evenly(curve, knots, closed);
  return (at) => curve(pace(closed ? at - Math.floor(at - from) : Math.min(to, Math.max(from, at))));
}

const STEPS = 16;

/** How much effort each small step takes from one spot on the curve to another. */
function steps(curve: Along, from: number, to: number, reach: number): number[] {
  let last = curve(from);
  return Array.from({ length: STEPS }, (_, k) => {
    const next = curve(from + ((to - from) * (k + 1)) / STEPS);
    const step = effort(last, next, reach);
    last = next;
    return step;
  });
}

const total = (list: readonly number[]) => list.reduce((sum, v) => sum + v, 0);

/** Between two views the camera would be slow here and fast there. This gives the spot on the curve that keeps its pace even. */
function evenly(curve: Along, knots: readonly number[], closed: boolean): Curve {
  const reach = total(knots.map((at) => curve(at).reach)) / knots.length;
  const at = [knots[0]];
  const spot = [knots[0]];
  for (let i = 1; i < knots.length; i++) {
    const [from, to] = [knots[i - 1], knots[i]];
    const raw = steps(curve, from, to, reach);
    // Where the camera stands still, any pace is right. Just not none.
    const least = total(raw) * 1e-3 || 1;
    const parts = raw.map((step) => Math.max(step, least));
    const whole = total(parts);
    let done = 0;
    parts.forEach((part, k) => {
      done += part;
      at.push(from + ((to - from) * done) / whole);
      spot.push(from + ((to - from) * (k + 1)) / STEPS);
    });
  }
  if (closed) {
    // One more step on both sides, or the pace would change at the seam.
    const { length } = at;
    for (const list of [at, spot]) {
      const [before, after] = [list[length - 2] - 1, list[1] + 1];
      list.unshift(before);
      list.push(after);
    }
  }
  return direct(at, spot);
}

const joined = new WeakMap<FlightViewTrack, Along>();

/** Where the camera is `at` along the path, from 0 to 1. Goes through every view at that view's own `at`. */
export function alongViews(track: FlightViewTrack, at: number): Stance {
  let along = joined.get(track);
  if (!along) joined.set(track, (along = join(track)));
  return along(at);
}

/** How far along the path the camera is after a share of the time. A path with two ends starts and stops gently. */
export function progress({ track, duration }: ViewFlightV1, time: number): number {
  if (track.closed) return time - Math.floor(time);
  const ease = Math.min(0.25, EASE / duration);
  const from = (t: number) => (t < ease ? ease * ((t / ease) ** 3 - (t / ease) ** 4 / 2) : t - ease / 2) / (1 - ease);
  const t = Math.min(1, Math.max(0, time));
  return t < 0.5 ? from(t) : 1 - from(1 - t);
}

/**
 * Joins views, in order, into one path at an even pace. `length` is in units of travel.
 * How long each stretch gets depends on the curve, and the curve on how long each stretch gets, so it takes a few rounds.
 */
export function paceViews(spots: readonly Spot[], closed: boolean): { track: FlightViewTrack; length: number } {
  const stances = unwound(spots.map(stanceOf));
  const n = stances.length;
  const reach = total(stances.map((s) => s.reach)) / n;
  const spans = closed ? n : n - 1;
  const at = new Array<number>(n).fill(0);
  let track!: FlightViewTrack;
  let length = 0;
  let lengths = Array.from({ length: spans }, (_, i) => {
    const [a, b] = [stances[i], stances[(i + 1) % n]];
    return effort(a, { ...b, yaw: a.yaw + shortestTurn(a.yaw, b.yaw) }, reach);
  });
  for (let round = 0; round < 6; round++) {
    length = total(lengths);
    // Two views on one spot still get a moment each.
    const least = length * 1e-4 || 1;
    const whole = total(lengths.map((l) => Math.max(l, least)));
    for (let i = 1; i < n; i++) at[i] = i < spans || closed ? at[i - 1] + Math.max(lengths[i - 1], least) / whole : 1;
    track = { views: spots.map(({ eye, target }, i) => ({ at: at[i], eye: [...eye], target: [...target] })), closed };
    if (n === 1) break;
    const curve = curveOf(track);
    lengths = lengths.map((_, i) => total(steps(curve, at[i], i + 1 < n ? at[i + 1] : 1, reach)));
  }
  return { track, length };
}
