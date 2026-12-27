import type { FlightViewTrack, Vec3 } from '@splat-tools/contracts';
import { effort, shortestTurn, spotOf, unwound, type Stance } from './viewPath';

/** How often a flight is measured, and how far apart the views are that stay, in seconds. */
const TICK = 1 / 15;
const GAP = 0.4;
/** How far bumps are spread out, in seconds. Without them the pace is a bit uneven again, so it takes a second, lighter round. */
const SPREADS = [0.5, 0.2] as const;
/** A flight closes into a loop when it ends about where it began, looking about the same way. */
const SAME_WAY = Math.PI / 3;
const STEEP = Math.PI * 0.49;

type Row = readonly [x: number, y: number, z: number, yaw: number, pitch: number];

/**
 * Turns what was flown into a path at an even pace, without the shakes.
 * `seconds` is how long the camera was moving. A flight that ends within `near` of its start becomes a loop.
 * Null when it went nowhere.
 */
export function flownTrack(flown: readonly Stance[], seconds: number, near: number): FlightViewTrack | null {
  if (flown.length < 2 || !(seconds > 0)) return null;
  const { reach } = flown[0];
  const rows: Stance[] = unwound(flown);
  const [first, last] = [rows[0], rows[rows.length - 1]];
  const away = (s: Stance) => Math.hypot(...s.eye.map((v, k) => v - first.eye[k]));
  const back = shortestTurn(last.yaw, first.yaw);
  const closed = away(last) < near && Math.abs(back) < SAME_WAY && rows.some((s) => away(s) > near * 4);
  /** How far a loop turns in all. */
  const round = closed ? last.yaw + back - first.yaw : 0;
  if (closed) rows.push({ ...first, yaw: first.yaw + round });

  // A row for every tick, and one for the end.
  const ticks = Math.max(24, Math.min(12_000, Math.round(seconds / TICK)));
  let calm = rows.map(({ eye, yaw, pitch }): Row => [...eye, yaw, pitch]);
  if (pathOf(calm, reach).whole < near / 4) return null;
  for (const spread of SPREADS) calm = smoothed(evenly(calm, ticks, reach), Math.min(spread / TICK, ticks / 12), closed ? round : null);

  const stay = Math.max(4, Math.round((ticks * TICK) / GAP));
  const views = evenly(calm, stay, reach).map(([x, y, z, yaw, pitch], i) => {
    const { eye, target } = spotOf({ eye: [x, y, z], yaw, pitch: Math.max(-STEEP, Math.min(STEEP, pitch)), reach });
    return { at: i / stay, eye: short(eye), target: short(target) };
  });
  // A loop goes on with its first view.
  return { views: closed ? views.slice(0, -1) : views, closed, flown: true };
}

/** How much effort it takes to get to each row. */
function pathOf(rows: readonly Row[], reach: number): { along: number[]; whole: number } {
  const stances = rows.map(([x, y, z, yaw, pitch]): Stance => ({ eye: [x, y, z], yaw, pitch, reach }));
  const along = [0];
  for (let i = 1; i < rows.length; i++) along.push(along[i - 1] + effort(stances[i - 1], stances[i], reach));
  return { along, whole: along[along.length - 1] };
}

/** Cuts the path into stretches that take the same effort, and gives their ends. */
function evenly(rows: readonly Row[], stretches: number, reach: number): Row[] {
  const { along, whole } = pathOf(rows, reach);
  let k = 0;
  return Array.from({ length: stretches + 1 }, (_, i) => {
    const at = (whole * i) / stretches;
    while (k < rows.length - 2 && along[k + 1] < at) k++;
    const part = Math.min(1, (at - along[k]) / (along[k + 1] - along[k] || 1));
    return rows[k].map((v, c) => v + (rows[k + 1][c] - v) * part) as unknown as Row;
  });
}

/**
 * Every row becomes the middle of what is around it. A loop turns by `round` in all, and goes on past its ends.
 * Beyond the ends of another path comes its mirror image, which keeps the ends where they are.
 */
function smoothed(rows: readonly Row[], spread: number, round: number | null): Row[] {
  const end = rows.length - 1;
  const row = (i: number): Row => {
    if (round !== null) {
      const lap = Math.floor(i / end);
      return rows[i - lap * end].map((v, c) => (c === 3 ? v + lap * round : v)) as unknown as Row;
    }
    if (i >= 0 && i <= end) return rows[i];
    const edge = i < 0 ? 0 : end;
    const mirrored = rows[Math.min(end, Math.max(0, 2 * edge - i))];
    return rows[edge].map((v, c) => 2 * v - mirrored[c]) as unknown as Row;
  };
  const far = Math.ceil(spread * 3);
  const weights = Array.from({ length: 2 * far + 1 }, (_, k) => Math.exp(-((k - far) ** 2) / (2 * spread * spread)));
  const sum = weights.reduce((a, b) => a + b);
  return rows.map((_, i) => {
    const out = [0, 0, 0, 0, 0];
    weights.forEach((w, k) => row(i + k - far).forEach((v, c) => (out[c] += (v * w) / sum)));
    return out as unknown as Row;
  });
}

const short = (spot: Vec3) => spot.map((v) => Number(v.toPrecision(7))) as Vec3;
