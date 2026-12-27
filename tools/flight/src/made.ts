import { hasViews, type DrawnFlightV1, type FlightDocumentV1, type Quat4, type ViewFlightV1 } from '@splat-tools/contracts';
import { History, turnBoth, turnPath } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import type { Spot } from './viewPath';

/** Ways to make a path. */
export type Way = 'draw' | 'fly' | 'place';

export const wayOf = (path: FlightDocumentV1): Way => (hasViews(path) ? (path.track.flown ? 'fly' : 'place') : 'draw');

/** Views someone placed, in order. */
export interface Placed {
  readonly views: readonly Spot[];
  readonly loop: boolean;
}

/** The last path made in every way, so that trying another way loses nothing. */
export interface Made {
  readonly turn: Quat4;
  readonly paths: { draw?: DrawnFlightV1; fly?: ViewFlightV1; place?: ViewFlightV1 };
  readonly placed: History<Placed>;
}

const made = new WeakMap<OpenSplat['work'], Made>();

/** Brings them up to date with the open splat, which may have been turned or given another path. */
export function madeFor({ work, turn }: OpenSplat): Made {
  const old = made.get(work);
  const { draw, fly, place } = old?.paths ?? {};
  const by = old && old.turn !== turn && turnBoth(turn, [-old.turn[0], -old.turn[1], -old.turn[2], old.turn[3]]);
  const turned = by ? { draw: draw && turnPath(draw, by), fly: fly && turnPath(fly, by), place: place && turnPath(place, by) } : { draw, fly, place };
  const paths: Made['paths'] = { ...turned, ...(work.path && { [wayOf(work.path)]: work.path }) };
  const track = paths.place?.track;
  const placed = old && paths.place === place ? old.placed : new History<Placed>({ views: track?.views ?? [], loop: track?.closed ?? false });
  const next = { turn, paths, placed };
  made.set(work, next);
  return next;
}
