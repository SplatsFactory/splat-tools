import { describe, expect, it } from 'vitest';
import { validateFlightDocument, type FlightViewTrack, type Quat4, type Vec3, type ViewFlightV1 } from '@splat-tools/contracts';
import { turnAbout, turnPath, turnPoint } from '@splat-tools/io';
import { evaluateCameraPose } from './flightPath';
import { flownTrack } from './flownPath';
import { atRest, flyOn, type Flying, type Stick } from './pilot';
import { alongViews, paceViews, progress, shortestTurn, spotOf, stanceOf, unwound, type Spot, type Stance } from './viewPath';

const DEGREE = Math.PI / 180;
const at = (eye: Vec3, yaw: number, pitch = 0, reach = 4): Spot => spotOf({ eye, yaw: yaw * DEGREE, pitch: pitch * DEGREE, reach });
/** Stands around a middle and looks at it. */
const around = (degrees: number, radius = 5, height = 2): Spot => ({
  eye: [radius * Math.cos(degrees * DEGREE), height, radius * Math.sin(degrees * DEGREE)],
  target: [0, 1, 0]
});
const flight = (track: FlightViewTrack, duration = 12): ViewFlightV1 => ({ version: 1, duration, fov: 55, track });
const near = (a: readonly number[], b: readonly number[], digits = 6) => a.forEach((v, k) => expect(v).toBeCloseTo(b[k], digits));

/** Metres and degrees for every one of many equal moments. */
function watch(path: ViewFlightV1, moments = 1200) {
  const spots = Array.from({ length: moments + 1 }, (_, i) => {
    const { position, lookAt } = evaluateCameraPose(path, i / moments);
    return stanceOf({ eye: position, target: lookAt });
  });
  const pairs = unwound(spots).slice(1).map((b, i, all) => [i ? all[i - 1] : unwound(spots)[0], b] as const);
  return {
    spots: unwound(spots),
    moved: pairs.map(([a, b]) => Math.hypot(...a.eye.map((v, k) => b.eye[k] - v))),
    turned: pairs.map(([a, b]) => Math.abs(b.yaw - a.yaw) / DEGREE),
    tilted: pairs.map(([a, b]) => Math.abs(b.pitch - a.pitch) / DEGREE)
  };
}
const total = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
/** Without the gentle start and end of a path with two ends. */
const middle = (list: readonly number[]) => list.slice(Math.round(list.length * 0.1), Math.round(list.length * 0.9));

const WALK = [at([0, 1, 0], 0, -10), at([4, 1.5, -3], 80, 5), at([9, 6, -2], 170, -40), at([8, 2, 6], -100, 0), at([1, 1, 5], -20, 20)];

describe('a path through placed views', () => {
  it.each([false, true])('goes through every view and looks the way it looked (loop: %s)', (closed) => {
    const { track } = paceViews(WALK, closed);
    track.views.forEach((view, i) => {
      const { eye, target } = spotOf(alongViews(track, view.at));
      near(eye, WALK[i].eye);
      near(target, WALK[i].target);
    });
    expect(validateFlightDocument(flight(track))).toMatchObject({ ok: true });
  });

  it('starts at the first view and ends at the last, or comes back to the first', () => {
    const open = flight(paceViews(WALK, false).track);
    near(evaluateCameraPose(open, 0).position, WALK[0].eye);
    near(evaluateCameraPose(open, 1).position, WALK[4].eye);
    near(evaluateCameraPose(open, 1).lookAt, WALK[4].target);
    const loop = flight(paceViews(WALK, true).track);
    near(evaluateCameraPose(loop, 1 - 1e-9).position, WALK[0].eye);
    near(evaluateCameraPose(loop, 1).position, WALK[0].eye);
  });

  it('turns the short way, also past north', () => {
    expect(shortestTurn(350 * DEGREE, 10 * DEGREE)).toBeCloseTo(20 * DEGREE);
    expect(shortestTurn(-170 * DEGREE, 170 * DEGREE)).toBeCloseTo(-20 * DEGREE);
    const { turned } = watch(flight(paceViews([at([0, 1, 0], 170), at([3, 1, 0], -160), at([6, 1, 0], 150)], false).track));
    expect(total(turned)).toBeCloseTo(30 + 50, 3);
  });

  it('goes once around in a loop of views around something, and keeps it in view', () => {
    const path = flight(paceViews([0, 90, 180, 270].map((d) => around(d)), true).track);
    const { spots, turned } = watch(path);
    expect(total(turned)).toBeCloseTo(360, 3);
    for (const { eye, yaw } of spots) {
      expect(Math.hypot(eye[0], eye[2])).toBeGreaterThan(4.8);
      expect(Math.hypot(eye[0], eye[2])).toBeLessThan(5.2);
      expect(Math.abs(shortestTurn(yaw, Math.atan2(-eye[0], eye[2]))) / DEGREE).toBeLessThan(3);
    }
  });

  it('keeps an even pace, however far apart the views are', () => {
    for (const closed of [false, true]) {
      const uneven = [around(0), around(15), around(100, 6, 3), around(120, 6, 2), around(250, 4, 2)];
      const moved = middle(watch(flight(paceViews(uneven, closed).track)).moved);
      const usual = total(moved) / moved.length;
      expect(Math.min(...moved)).toBeGreaterThan(usual * 0.85);
      expect(Math.max(...moved)).toBeLessThan(usual * 1.1);
    }
  });

  it('has no jumps in speed, not where views meet and not where a loop starts over', () => {
    const path = flight(paceViews(WALK, true).track);
    const { moved, turned } = watch(path, 4800);
    for (const list of [moved, turned]) {
      const most = Math.max(...list);
      list.forEach((v, i) => expect(Math.abs(v - list[(i + 1) % list.length])).toBeLessThan(most * 0.05));
    }
  });

  it('never dips below the lower of two views, or tilts past them', () => {
    const track = paceViews([at([0, 0.3, 0], 0), at([2, 0.3, 0], 0), at([4, 6, 0], 0, -60), at([6, 6, 0], 0, -60)], false).track;
    const { spots } = watch(flight(track));
    expect(Math.min(...spots.map((s) => s.eye[1]))).toBeGreaterThanOrEqual(0.3 - 1e-9);
    expect(Math.min(...spots.map((s) => s.pitch)) / DEGREE).toBeGreaterThanOrEqual(-60 - 1e-6);
  });

  it('gives a turn on one spot its time', () => {
    const track = paceViews([at([0, 1, 0], 0), at([0, 1, 0], 90), at([3, 1, 0], 90)], false).track;
    expect(track.views[1].at).toBeGreaterThan(0.2);
    expect(track.views[1].at).toBeLessThan(0.8);
  });

  it('takes one or two views, or two on one spot', () => {
    near(evaluateCameraPose(flight(paceViews([WALK[1]], false).track), 0.4).position, WALK[1].eye);
    const two = flight(paceViews(WALK.slice(0, 2), false).track);
    near(evaluateCameraPose(two, 0.5).position, [2, 1.25, -1.5], 2);
    expect(validateFlightDocument(flight(paceViews([WALK[0], WALK[0]], false).track))).toMatchObject({ ok: true });
  });

  it('starts and stops gently, and loops without stopping', () => {
    const { track } = paceViews(WALK, false);
    const path = flight(track, 10);
    expect([progress(path, 0), progress(path, 0.5), progress(path, 1)]).toEqual([0, 0.5, 1]);
    const { moved } = watch(path);
    expect(moved[0]).toBeLessThan(moved[200] * 0.05);
    expect(moved[1199]).toBeLessThan(moved[1000] * 0.05);
    expect(progress(flight({ ...track, closed: true }), 0.01)).toBe(0.01);
  });
});

describe('the file', () => {
  it('gives the same path after it is saved and opened', () => {
    for (const track of [paceViews(WALK, true).track, flownTrack(lap(), 12, 1)!]) {
      const saved = validateFlightDocument(JSON.parse(JSON.stringify(flight(track))));
      if (!saved.ok) throw new Error(saved.errors[0]);
      for (let i = 0; i <= 50; i++) expect(evaluateCameraPose(saved.value, i / 50)).toEqual(evaluateCameraPose(flight(track), i / 50));
    }
  });

  it('turns with a splat that is set straight', () => {
    const by: Quat4 = turnAbout([0, 0, -1], 0.3);
    const path = flight(paceViews(WALK, false).track);
    const turned = turnPath(path, by);
    turned.track.views.forEach((v, i) => {
      near(v.eye, turnPoint(by, path.track.views[i].eye));
      near(v.target, turnPoint(by, path.track.views[i].target));
    });
    expect(turned.track.views.map((v) => v.at)).toEqual(path.track.views.map((v) => v.at));
  });
});

const STILL: Stick = { move: [0, 0, 0], turn: [0, 0], fast: false };

/** Flies with the controls held for some seconds each, and returns what was on the way. */
function fly(from: Stance, parts: readonly (Partial<Stick> & { seconds: number })[], speed = 1.5): { flown: Stance[]; seconds: number } {
  let now: Flying = atRest(from);
  const flown: Stance[] = [now];
  let seconds = 0;
  for (const { seconds: long, ...stick } of [...parts, { seconds: 1 }]) {
    for (let t = 0; t < long; t += 1 / 60) {
      now = flyOn(now, { ...STILL, ...stick }, 1 / 60, speed);
      flown.push(now);
      seconds += 1 / 60;
    }
  }
  return { flown, seconds };
}
const START: Stance = { eye: [0, 2, 5], yaw: 0, pitch: 0, reach: 4 };
/** Once around, back to the start. */
const lap = (): Stance[] => fly(START, [{ move: [0, 0, 1], turn: [30, 0], seconds: 12 }]).flown;

describe('flying', () => {
  it('goes where the camera looks, level to the sides, and faster with Shift', () => {
    const [ahead] = fly({ ...START, pitch: -30 * DEGREE }, [{ move: [0, 0, 1], seconds: 2 }]).flown.slice(-1);
    expect(ahead.eye[2]).toBeLessThan(3);
    expect(ahead.eye[1]).toBeLessThan(1.6);
    const [right] = fly({ ...START, pitch: -30 * DEGREE }, [{ move: [1, 0, 0], seconds: 2 }]).flown.slice(-1);
    near(right.eye, [3, 2, 5], 1);
    const [fast] = fly(START, [{ move: [1, 0, 0], fast: true, seconds: 2 }]).flown.slice(-1);
    expect(fast.eye[0]).toBeCloseTo(right.eye[0] * 3, 3);
  });

  it('is the same flight at any frame rate', () => {
    const run = (dt: number) => {
      let now = atRest(START);
      for (let i = 0; i < Math.round(2 / dt); i++) now = flyOn(now, { ...STILL, move: [0.4, 0, 1] }, dt, 1.5);
      return now.eye;
    };
    near(run(1 / 120), run(1 / 20), 6);
  });

  it('cannot tip over', () => {
    const [up] = fly(START, [{ turn: [0, 200], seconds: 3 }]).flown.slice(-1);
    expect(up.pitch / DEGREE).toBeCloseTo(85, 3);
  });
});

describe('a path from a flight', () => {
  it('keeps its ends and stays close to what was flown', () => {
    const { flown, seconds } = fly(START, [
      { move: [0, 0, 1], seconds: 3 },
      { move: [0, 0.5, 1], turn: [25, -5], seconds: 4 },
      { move: [0, 0, 1], fast: true, seconds: 1.5 }
    ]);
    const track = flownTrack(flown, seconds, 1)!;
    expect(track).toMatchObject({ closed: false, flown: true });
    near(track.views[0].eye, flown[0].eye, 4);
    near(track.views[track.views.length - 1].eye, flown[flown.length - 1].eye, 4);
    for (let i = 0; i <= 100; i++) {
      const { eye } = alongViews(track, i / 100);
      expect(Math.min(...flown.map((s) => Math.hypot(...s.eye.map((v, k) => v - eye[k]))))).toBeLessThan(0.2);
    }
  });

  it('has an even pace, whatever the pauses, the hurry and the sudden turns', () => {
    const { flown, seconds } = fly(START, [
      { move: [0, 0, 1], seconds: 3 },
      { move: [0, 0, 1], fast: true, seconds: 2 },
      { move: [0, 0, 1], turn: [120, 0], seconds: 0.7 },
      { move: [0, 0, 1], seconds: 3 },
      { seconds: 2 },
      { move: [1, 0, 0], seconds: 3 }
    ]);
    const { moved, turned } = watch(flight(flownTrack(flown, seconds, 1)!, seconds));
    const steady = middle(moved);
    const usual = total(steady) / steady.length;
    expect(Math.max(...steady)).toBeLessThan(usual * 1.5);
    // Degrees a second.
    expect(Math.max(...turned) / (seconds / 1200)).toBeLessThan(75);
    moved.slice(1).forEach((v, i) => expect(Math.abs(v - moved[i])).toBeLessThan(usual * 0.08));
  });

  it('goes on past a spot where someone stopped and looked left and right', () => {
    const { flown, seconds } = fly(START, [
      { move: [0, 0, 1], seconds: 4 },
      { turn: [30, 0], seconds: 0.8 },
      { turn: [-30, 0], seconds: 1.6 },
      { turn: [30, 0], seconds: 0.8 },
      { move: [0, 0, 1], seconds: 4 }
    ]);
    const steady = middle(watch(flight(flownTrack(flown, seconds, 1)!, seconds)).moved);
    expect(Math.min(...steady)).toBeGreaterThan((total(steady) / steady.length) * 0.35);
  });

  it('takes the shakes out of the hand', () => {
    const { flown, seconds } = fly(START, [{ move: [0, 0, 1], seconds: 8 }]);
    const shaky = flown.map((s, i) => ({ ...s, yaw: s.yaw + Math.sin(i * 1.3) * 2 * DEGREE, pitch: s.pitch + Math.cos(i * 1.7) * 2 * DEGREE }));
    const shakes = total(shaky.slice(1).map((s, i) => Math.abs(s.yaw - shaky[i].yaw) / DEGREE));
    const { turned, tilted } = watch(flight(flownTrack(shaky, seconds, 1)!, seconds));
    expect(total(turned) + total(tilted)).toBeLessThan(shakes * 0.01);
  });

  it('becomes a loop when it ends where it began, all the way around', () => {
    const flown = lap();
    const track = flownTrack(flown, 12, 1)!;
    expect(track.closed).toBe(true);
    const { moved, turned } = watch(flight(track));
    expect(total(turned)).toBeCloseTo(360, 0);
    expect(Math.abs(moved[0] - moved[1199])).toBeLessThan(moved[600] * 0.05);
  });

  it('is nothing when the camera went nowhere', () => {
    expect(flownTrack([START], 0, 1)).toBeNull();
    expect(flownTrack([START, START, START], 1, 1)).toBeNull();
  });
});
