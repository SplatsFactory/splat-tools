import * as T from 'three';
import {
  evaluateFlightClearance,
  evaluatePathClearance,
  hasViews,
  validateFlightDocument,
  type DrawnFlightV1,
  type FlightClearanceReport,
  type FlightDocumentV1,
  type Vec2,
  type Vec3
} from '@splat-tools/contracts';
import {
  button,
  errorText,
  finite,
  Frame,
  pageCommands,
  point3,
  row,
  section,
  slider,
  type Args,
  type Look,
  type Page,
  type ToolHost
} from '@splat-tools/ui';
import type { SplatWater } from '../../play/src/modes/water/openWater';
import { pressedQuality, QUALITY_PANEL, qualityCommand, showQuality } from '../../play/src/modes/water/qualityChoice';
import { SplatView } from '../../play/src/splat/SplatView';
import { documentOf, hasWater, homeLook, showOpen, type Shown } from '../../play/src/splat/work';
import {
  buildFlightDocumentFromDraft,
  buildPresetPoints,
  computeAutoLiftHeight,
  evaluateCameraPose,
  interpolateProfile,
  sampleClosedCatmullRomXZ,
  simplifyClosedStroke,
  type FlightPresetId
} from './flightPath';
import { flownTrack } from './flownPath';
import { madeFor, wayOf, type Way } from './made';
import { FlightMapCanvas, type MapMark } from './mapCanvas';
import { atRest, flyOn, isMoving, Pilot, type Flying } from './pilot';
import { alongViews, effort, paceViews, progress, spotOf, stanceOf, unwound, type Spot, type Stance } from './viewPath';
import './camera.css';

const WAYS: Readonly<Record<string, Way>> = { Draw: 'draw', Fly: 'fly', 'Place Views': 'place' };
/** Who moves the camera: the path, the person looking at the path from outside, or the person making one. */
type Stand = 'ride' | 'overview' | 'free';

const PRESETS: Readonly<Record<string, FlightPresetId>> = { Orbit: 'orbit', 'Figure-8': 'figure8', 'Low Pass': 'lowpass' };
const SECONDS = [4, 30] as const;
const FOV = [35, 90] as const;
/** Over everything else, so the path is never hidden. */
const OVER = 30;

/** Shares of the room's radius: how far one flies in a second, how far placed views let the camera go in one, and how near counts as back. */
const FLY = 0.35;
const TRAVEL = 0.5;
const NEAR = 0.25;
/** The longest flight, in seconds. */
const LONGEST = 600;
/** Seconds a path through placed views may take, until someone picks a duration. */
const USUAL = [4, 60] as const;
/** How many spots of a path are tested between two frames. */
const SLICE = 8;
const FLY_KEYS = 'WASD to move, E and Q for up and down, drag to look, Shift for faster';

const PANEL =
  section(
    'Path',
    row(...Object.keys(WAYS)),
    `<div data-way="draw">${row('Edit Points')}</div>`,
    `<div data-way="fly">${row(button('Fly Again', 'Flight'))}</div>`,
    `<div data-way="place">${row(button('Add View', 'Add View', 'class="primary"'))}</div>`,
    '<canvas class="cam-map" width="568" height="568" aria-label="The path from above"></canvas>',
    `<div data-way="draw">${row(...Object.keys(PRESETS))}</div>`,
    `<div data-close hidden>${row(button('Lift Path Clear', 'Lift', 'title="Part of the path goes through the splat or very close to it"'))}</div>`,
    `<div data-view hidden>${row(button('Move To', 'Move To', 'title="Go to this view"'), button('Replace', 'Replace', 'title="Put the view you see now in its place"'), 'Delete')}</div>`,
    `<div data-views hidden>${row('Loop', 'Undo', 'Redo')}</div>`
  ) +
  section(
    'Camera',
    `<div data-way="draw">${row('Focus Target', 'Look Ahead')}</div>`,
    `<div class="ui-lines">${slider('height', 'Height', 0, 1, 'any')}${slider('duration', 'Duration', ...SECONDS, 1)}${slider('fov', 'FOV', ...FOV, 1)}</div>`
  ) +
  `<div data-water hidden>${QUALITY_PANEL}</div>`;
const BAR =
  button('Pause') +
  button('Reset') +
  '<input class="cam-time" data-key="time" type="range" min="0" max="1" step="any" value="0" aria-label="Time"><output class="cam-clock"></output>' +
  button('Ride') +
  button('Overview');

/** Sizes that suit the splat, in its own units. */
interface Room {
  /** What the camera flies around. */
  readonly middle: Vec3;
  readonly radius: number;
  /** Heights are measured from here. */
  readonly ground: number;
  /** Lowest, usual and highest flight. */
  readonly heights: readonly [number, number, number];
}

function roomOf(shown: Shown): Room {
  const { eye, target } = homeLook(shown);
  const { floor, min } = shown.shape;
  const radius = Math.hypot(...eye.map((v, k) => v - target[k])) * 0.55;
  const ground = floor ?? min[1];
  // Over a floor the camera flies near it. In a landscape it flies around what you look at, however deep the valley is.
  const base = floor === null ? target[1] - ground : 0;
  const usual = floor === null ? eye[1] - ground : radius * 0.36;
  return { middle: target, radius, ground, heights: [base + radius * 0.058, usual, Math.max(usual, base + radius * 1.28)] };
}

/** A drawn path always comes back to where it starts. */
const loops = (path: FlightDocumentV1): boolean => !hasViews(path) || path.track.closed;
const pointsOf = ({ track }: DrawnFlightV1): Vec2[] => {
  if ('points' in track) return track.points;
  const { center, radius } = track.circle;
  return buildPresetPoints('orbit', radius, center);
};
const heightOf = ({ height }: DrawnFlightV1): number => height.value ?? height.profile?.[0][1] ?? 1.5;
const fovOf = ({ fov = 55 }: FlightDocumentV1, at: number): number => (typeof fov === 'number' ? fov : interpolateProfile(fov, at));
const mapped = ([x, , z]: Vec3): Vec2 => [x, z];
const markOf = ({ eye, target }: Spot): MapMark => ({ spot: mapped(eye), toward: mapped(target) });

/** Makes a camera path around the open splat: drawn on a map, flown, or through placed views. Then rides along it. */
export function mountCamera(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat!;
  const kept = madeFor(splat);
  const frame = new Frame(root, { panel: PANEL, bar: BAR }, { press, slide });
  frame.get('.ui-foot').classList.add('wide');
  const view = new SplatView(frame.stage, frame.view, frame.canvas);
  const time = frame.get<HTMLInputElement>('.cam-time');
  const clock = frame.get('.cam-clock');

  let gone = false;
  let shown: Shown | null = null;
  let room: Room | null = null;
  let path: FlightDocumentV1 | null = null;
  let preset: string | null = null;
  let way: Way = 'draw';
  let editing = false;
  let stand: Stand = 'ride';
  let playing = true;
  /** How much of the path's time has passed, from 0 to 1. */
  let at = 0;
  /** Where the camera stands in Overview. */
  let overview: Look = host.look ?? { eye: [0, 0, 1], target: [0, 0, 0] };
  /** Whether all of the path shows from there. */
  let outside = true;
  /** The placed view that is selected. */
  let selected: number | null = null;
  /** What was flown so far, the same as a line on the map, and the way that was open before. */
  let flight: { now: Flying; readonly flown: Stance[]; readonly trail: Vec2[]; seconds: number; readonly from: Way } | null = null;
  /** How the camera glides while the person looks for a view. */
  let glide: Flying | null = null;
  let clearance: FlightClearanceReport | null = null;
  let checking = 0;
  let water: SplatWater | null = null;
  /** Set until the water runs. The camera waits at the start of its path, so nobody sees it stop while the water is made. */
  let filling: Promise<void> | null = null;

  const line = new T.Line(new T.BufferGeometry(), new T.LineBasicMaterial({ color: 0x38bdf8 }));
  const plane = new T.Mesh(new T.ConeGeometry(0.033, 0.08, 8).rotateX(Math.PI / 2), new T.MeshBasicMaterial({ color: 0x4ade80 }));
  const target = new T.Mesh(new T.SphereGeometry(0.023, 14, 12), new T.MeshBasicMaterial({ color: 0xfacc15 }));
  /** Where the placed views are. */
  const spots = new T.Group();
  const spotLook = [new T.SphereGeometry(0.018, 14, 12), new T.MeshBasicMaterial({ color: 0xe0f2fe })] as const;
  const marks = new T.Group().add(line, plane, target, spots);
  line.frustumCulled = false;
  line.renderOrder = OVER;
  for (const m of [plane, target]) m.renderOrder = OVER + 1;
  marks.visible = false;
  view.over.add(marks);

  const map = new FlightMapCanvas(frame.get<HTMLCanvasElement>('.cam-map'), {
    onPointsChange: (points) => run('setPoints', { points }),
    onTargetChange: (to) => run('setTarget', { target: to }),
    onSelect: (index) => run('selectView', { view: index === null || index === selected ? null : index + 1 })
  });
  const pilot = new Pilot(
    frame.canvas,
    () => {
      if (stand === 'free') go();
      else if (way === 'place') takeOver();
    },
    () => run('stopFlying')
  );

  // Dragging or zooming during the ride through placed views stops there, to look for a view. This runs before the orbit sees the drag.
  for (const type of ['pointerdown', 'wheel'] as const)
    frame.view.addEventListener(type, () => way === 'place' && stand === 'ride' && path && takeOver(), { capture: true, passive: true });
  view.orbit.addEventListener('change', () => stand === 'free' && !flight && path && showMap());

  const fail = (error: unknown) => {
    if (gone) return;
    frame.say('');
    frame.fail(errorText(error));
  };
  const need = () => {
    if (!shown || !room || !path) throw new Error('The splat is still loading');
    return { shown, room, path };
  };
  /** The path, if it was drawn. */
  const drawn = (): DrawnFlightV1 => {
    const { path } = need();
    if (hasViews(path)) throw new Error('This works on a drawn path. Views keep the height and direction they have.');
    return path;
  };
  const targetOf = (path: FlightDocumentV1): Vec3 | null => {
    if (hasViews(path) || path.look?.mode === 'ahead') return null;
    const { look } = path;
    return look?.mode === 'subject' ? look.target : look?.mode === 'keys' ? look.keys[0].target : need().room.middle;
  };
  /** Whether there is a path to ride that was made in the way that is open. */
  const rideable = (): boolean => path !== null && !flight && wayOf(path) === way && (way !== 'place' || kept.placed.current.views.length > 1);

  /** What the path starts as. */
  function fresh(room = need().room): DrawnFlightV1 {
    return buildFlightDocumentFromDraft({
      name: splat.name,
      points: aroundRoom(room, 'orbit'),
      heightMeters: room.heights[1],
      durationSec: 12,
      lookMode: 'subject',
      lookTarget: room.middle,
      fov: 55
    });
  }

  /** From here on the path belongs to the splat: it can be saved, and is there after a visit to another page. */
  function put(doc: FlightDocumentV1): void {
    const check = validateFlightDocument(doc);
    if (!check.ok) throw new Error(check.errors[0]);
    if (hasViews(doc) || (path && hasViews(path))) clearance = null;
    outside = !hasViews(doc);
    path = splat.work.path = doc;
    Object.assign(kept.paths, { [wayOf(doc)]: doc });
  }

  /** Changes the drawn path. */
  function change(next: Partial<DrawnFlightV1>): void {
    put({ ...drawn(), ...next });
    refresh();
  }

  /** Draws the path over. */
  function redraw(next: Partial<DrawnFlightV1>, from: string | null): void {
    if (flight) land();
    const old = need().path;
    put({ ...(hasViews(old) ? (kept.paths.draw ?? fresh()) : old), ...next });
    if (hasViews(old)) fitMap();
    preset = from;
    way = 'draw';
    if (stand === 'free') setView('ride');
    refresh();
  }

  function refresh(): void {
    if (gone || !shown || !room || !path) return;
    const { metersPerUnit } = shown.solids.current;
    const { views, loop } = kept.placed.current;
    if (selected !== null && selected >= views.length) selected = null;
    frame.choose(Object.keys(WAYS), Object.keys(WAYS).find((name) => WAYS[name] === way)!);
    for (const w of Object.values(WAYS)) frame.show(`[data-way=${w}]`, w === way);
    // Without a keyboard only a path that was flown elsewhere shows this.
    frame.get('[data-action=Fly]').classList.toggle('flown', kept.paths.fly !== undefined);
    frame.press('Edit Points', editing);
    frame.choose(Object.keys(PRESETS), preset);
    frame.rename('Flight', flight ? 'Stop Flying' : 'Fly Again');
    frame.get('[data-action=Flight]').classList.toggle('primary', flight !== null);
    frame.show('[data-view]', way === 'place' && selected !== null);
    frame.show('[data-views]', way === 'place' && (views.length > 0 || kept.placed.canUndo || kept.placed.canRedo));
    frame.enable('Loop', views.length > 2);
    frame.press('Loop', loop && views.length > 2);
    frame.enable('Undo', kept.placed.canUndo);
    frame.enable('Redo', kept.placed.canRedo);
    frame.show('label:has([data-key=height])', !hasViews(path) && way === 'draw');
    if (!hasViews(path)) {
      const height = heightOf(path);
      const meters = height * metersPerUnit;
      frame.press('Focus Target', path.look?.mode !== 'ahead');
      frame.press('Look Ahead', path.look?.mode === 'ahead');
      frame.slide('height', height, `${meters.toFixed(Math.abs(meters) < 10 ? 2 : 0)} m`, [room.heights[0], Math.max(room.heights[2], height)]);
    }
    frame.show('label:has([data-key=duration])', rideable());
    frame.slide('duration', path.duration, `${Number(path.duration.toFixed(1))} s`, [Math.min(SECONDS[0], path.duration), Math.max(SECONDS[1], path.duration)]);
    frame.slide('fov', fovOf(path, 0), `${Math.round(fovOf(path, 0))}°`);
    frame.show('.ui-bar', rideable());
    const wet = water && !filling ? water : null;
    frame.show('[data-water]', wet !== null);
    if (wet) showQuality(frame, wet.quality);
    frame.choose(['Ride', 'Overview'], stand === 'free' ? null : stand === 'ride' ? 'Ride' : 'Overview');
    frame.rename('Pause', playing && stand !== 'free' ? 'Pause' : 'Play');
    frame.say(status(views.length));
    // While someone draws, the map stays as it is.
    if (hasViews(path) && !flight) fitMap();
    showPath();
    check();
    follow();
  }

  function status(views: number): string {
    if (flight) return FLY_KEYS;
    if (filling) return 'Filling…';
    if (way !== 'place' || stand !== 'free') return '';
    if (!views) return 'Move to a view you like, then press Add View';
    if (selected !== null) return `View ${selected + 1} of ${views}`;
    return views === 1 ? '1 view. Another one makes a path.' : `${views} views`;
  }

  /** Makes the map reach as far as the path does, or the flight and some room to go on. */
  function fitMap(): void {
    const { path, room, shown } = need();
    const all = flight ? flight.trail : hasViews(path) ? path.track.views.map((v) => mapped(v.eye)) : pointsOf(path);
    const center = mapped(room.middle);
    const far = all.reduce((most, [x, z]) => Math.max(most, Math.hypot(x - center[0], z - center[1])), 0);
    const extent = Math.max(room.radius * 1.5, far * (flight ? 1.4 : 1.1));
    if (extent !== map.extent) map.setSplatFootprint(shown.cloud, center, extent, (shown.shape.floor ?? -Infinity) + room.radius * 0.03);
  }

  /** How many pieces the path is tested and drawn in. */
  function stepsOf(path: FlightDocumentV1): number {
    if (!hasViews(path)) return 96;
    // The views of a flight are close together already.
    const { views, flown } = path.track;
    return Math.min(480, Math.max(96, SLICE * Math.ceil((views.length * (flown ? 1.5 : 12)) / SLICE)));
  }

  function showPath(): void {
    const { path, room } = need();
    const steps = hasViews(path) ? stepsOf(path) : 128;
    const track = Array.from({ length: steps + 1 }, (_, i) =>
      hasViews(path) ? alongViews(path.track, i / steps).eye : evaluateCameraPose(path, (i % steps) / steps, room.ground).position
    );
    line.geometry.dispose();
    line.geometry = new T.BufferGeometry().setFromPoints(track.map((p) => new T.Vector3(...p)));
    const close = clearance !== null && !clearance.ok;
    line.material.color.set(close ? 0xf87171 : 0x38bdf8);
    // Views stay where someone put them, so for those the red line has to do.
    frame.show('[data-close]', close && way === 'draw' && !hasViews(path));
    const look = targetOf(path);
    target.visible = look !== null;
    if (look) target.position.fromArray(look);
    const views = wayOf(path) === 'place' ? kept.placed.current.views : [];
    spots.clear();
    for (const { eye } of views) {
      const spot = new T.Mesh(...spotLook);
      spot.position.fromArray(eye);
      spot.scale.setScalar(room.radius);
      spot.renderOrder = OVER + 1;
      spots.add(spot);
    }
    marks.visible = stand === 'overview';
  }

  /** Looks for spots where the path hits the splat, once the person stops changing it. */
  function check(): void {
    clearTimeout(checking);
    checking = window.setTimeout(() => {
      if (gone || flight) return;
      const { path, room, shown } = need();
      const minClearance = room.radius * 0.06;
      const solid = documentOf(shown);
      const waterAt = water?.levelAt;
      const done = (report: FlightClearanceReport) => {
        clearance = report;
        showPath();
        follow();
      };
      if (!hasViews(path)) return done(evaluateFlightClearance(path, solid, { minClearance, samples: stepsOf(path), waterAt }));
      // The ride has begun, so a few spots at a time.
      const slices = stepsOf(path) / SLICE;
      const reports: FlightClearanceReport[] = [];
      const next = () => {
        const k = reports.length;
        reports.push(evaluatePathClearance((s) => alongViews(path.track, (k + s) / slices).eye, solid, { minClearance, samples: SLICE, waterAt }));
        if (k + 1 < slices) checking = window.setTimeout(next, 20);
        else
          done({
            ...reports[0],
            ok: reports.every(({ ok }) => ok),
            minClearanceFound: Math.min(...reports.map((report) => report.minClearanceFound)),
            sampleCount: slices * SLICE,
            violations: reports.flatMap(({ violations }, i) => violations.map((v) => ({ ...v, s: (i + v.s) / slices })))
          });
      };
      next();
    }, 250);
  }

  /** Puts the camera, or its marker, where it is on the path now. */
  function follow(): void {
    const { path, room } = need();
    const pose = evaluateCameraPose(path, at, room.ground);
    const { camera } = view;
    // Someone who makes a path sees what it will film.
    const fov = stand === 'overview' && !hasViews(path) ? 45 : fovOf(path, at);
    if (camera.fov !== fov) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
    if (stand === 'ride') {
      camera.position.fromArray(pose.position);
      camera.lookAt(...pose.lookAt);
      camera.updateMatrixWorld();
    } else {
      plane.position.fromArray(pose.position);
      plane.lookAt(...pose.lookAt);
    }
    time.value = String(at);
    clock.textContent = `${(at * path.duration).toFixed(1)} s / ${path.duration.toFixed(1)} s`;
    showMap();
    view.wake();
  }

  function showMap(): void {
    const { path } = need();
    const seen = stand === 'free' ? view.look() : null;
    const made = !flight && wayOf(path) === way;
    const lookTarget = made ? targetOf(path) : null;
    const points = hasViews(path) ? [] : pointsOf(path);
    const pose = seen ? null : evaluateCameraPose(path, at, need().room.ground);
    map.updateState({
      mode: flight || way === 'fly' ? 'still' : way === 'place' ? 'views' : editing ? 'edit' : 'draw',
      points: made ? [...points] : [],
      lookTarget,
      line: !made ? null : hasViews(path) ? (s) => mapped(alongViews(path.track, s).eye) : (s) => sampleClosedCatmullRomXZ(points, s),
      loop: loops(path),
      steps: stepsOf(path),
      camera: seen
        ? markOf(seen)
        : hasViews(path)
          ? markOf({ eye: pose!.position, target: pose!.lookAt })
          : { spot: sampleClosedCatmullRomXZ(points, at), toward: sampleClosedCatmullRomXZ(points, at + 0.02) },
      views: way === 'place' ? kept.placed.current.views.map(markOf) : [],
      selected,
      trail: flight?.trail ?? [],
      clearance,
      simplifyStroke: simplifyClosedStroke
    });
  }

  /** What the camera sees now. */
  function seeing(): Spot {
    if (stand !== 'ride') return view.look();
    const { path, room } = need();
    const { position, lookAt } = evaluateCameraPose(path, at, room.ground);
    return { eye: position, target: lookAt };
  }

  /** Views may be farther out than Overview. */
  function stepBack(look: Look): Look {
    const { path } = need();
    if (!hasViews(path)) return look;
    const far = Math.max(...path.track.views.map((v) => Math.hypot(...v.eye.map((e, k) => e - look.target[k]))));
    const stance = stanceOf(look);
    // The view turned about what it looks at.
    const { target } = spotOf({ ...stance, eye: look.target, yaw: stance.yaw + Math.PI, pitch: -stance.pitch, reach: Math.max(stance.reach, far * 2) });
    return { eye: target, target: look.target };
  }

  /** Riding, the path steers the camera on every frame. In Overview the person does. */
  function setView(next: 'ride' | 'overview'): void {
    const { shown } = need();
    if (stand === 'overview' && next === 'ride') overview = view.look();
    else if (stand !== 'overview' && next === 'overview') {
      if (!outside) overview = stepBack(overview);
      outside = true;
      view.camera.up.set(0, 1, 0);
      view.frameScan(shown.shape, overview.eye, overview.target);
    }
    // While someone made the path, it stood still.
    if (stand === 'free') {
      at = 0;
      playing = true;
    }
    stand = next;
    go();
    refresh();
  }

  /** Lets the person move the camera, from where it is or from another spot. */
  function takeOver(from: Spot = seeing()): void {
    const { shown } = need();
    const { orbit, camera } = view;
    if (stand === 'overview') overview = view.look();
    stand = 'free';
    at = 0;
    // Nothing is left of the last drag.
    orbit.enableDamping = false;
    orbit.update();
    orbit.enableDamping = true;
    camera.up.set(0, 1, 0);
    const stance = stanceOf(from);
    const { eye, target } = spotOf({ ...stance, reach: Math.min(orbit.maxDistance * 0.99, Math.max(orbit.minDistance * 1.01, stance.reach)) });
    view.frameScan(shown.shape, eye, target);
    go();
    refresh();
  }

  function go(): void {
    const free = stand === 'free';
    if (!free) glide = null;
    // In a ride along placed views, taking the controls leads back to placing.
    pilot.moves = free || (way === 'place' && rideable());
    pilot.flies = flight !== null;
    view.orbit.enabled = stand === 'overview' || (free && !flight);
    view.onStep = free ? (flight || pilot.busy || glide ? steer : null) : playing || stand === 'ride' ? advance : null;
    view.wake();
  }

  function advance(dt: number): void {
    if (!path) return;
    if (playing && !filling) at += dt / path.duration;
    if (at >= 1 && loops(path)) at %= 1;
    else if (at >= 1 && playing) {
      at = 1;
      playing = false;
      go();
      return refresh();
    }
    follow();
  }

  /** One moment under the person's own control. */
  function steer(dt: number): void {
    const { room } = need();
    const usual = room.radius * FLY;
    const now = flight?.now ?? { ...(glide ?? atRest(stanceOf(view.look()))), ...stanceOf(view.look()) };
    const [right, up] = pilot.take();
    const next = flyOn({ ...now, owed: [now.owed[0] + right, now.owed[1] + up] }, pilot.stick(), dt, usual);
    const { eye, target } = spotOf(next);
    view.camera.position.fromArray(eye);
    view.orbit.target.fromArray(target);
    view.camera.lookAt(...target);
    view.camera.updateMatrixWorld();
    const moving = isMoving(next, usual);
    if (flight) {
      flight.now = next;
      if (moving) {
        flight.flown.push(next);
        flight.seconds += dt;
        const { trail } = flight;
        const [spot, last] = [mapped(eye), trail[trail.length - 1]];
        // Steps too small to see would only slow the map down in a long flight.
        if (!last || Math.hypot(spot[0] - last[0], spot[1] - last[1]) > map.extent * 0.005) trail.push(spot);
        const { middle } = room;
        if (Math.hypot(eye[0] - middle[0], eye[2] - middle[2]) > map.extent * 0.95) fitMap();
        if (flight.seconds > LONGEST) return land();
      }
      showMap();
    } else {
      glide = moving || pilot.busy ? next : null;
      if (!glide) go();
    }
  }

  function takeOff(): void {
    if (flight) return;
    const from = seeing();
    const { room } = need();
    // Or Space would press the button again.
    (document.activeElement as HTMLElement | null)?.blur();
    flight = { now: atRest({ ...stanceOf(from), reach: room.radius }), flown: [], trail: [], seconds: 0, from: way };
    way = 'fly';
    takeOver(from);
  }

  /** Ends the flight. What was flown is the path now, if it went anywhere. */
  function land(): void {
    if (!flight) return;
    const { flown, seconds, from } = flight;
    const { room, path } = need();
    flight = null;
    pilot.release();
    const track = flownTrack(flown, seconds, room.radius * NEAR);
    if (track) put({ version: 1, name: splat.name, duration: Math.max(2, Number(seconds.toFixed(1))), fov: fovOf(path, 0), track });
    else way = from;
    if (way === 'place') takeOver();
    else setView('ride');
  }

  /** Goes on with another way to make a path. What was made in the last one is still there on the way back. */
  function setWay(next: Way): void {
    if (flight) {
      if (next === 'fly') return;
      land();
    }
    const from = seeing();
    const { draw, fly, place } = kept.paths;
    way = next;
    editing = false;
    selected = null;
    if (next === 'fly') {
      if (!fly) return takeOff();
      if (path !== fly) {
        put(fly);
        if (stand === 'ride') at = 0;
        if (stand === 'free') setView('ride');
      }
    } else if (next === 'place') {
      if (place) put(place);
      return takeOver(from);
    } else {
      if (hasViews(need().path)) {
        put(draw ?? fresh());
        if (!draw) preset = 'Orbit';
        fitMap();
      }
      if (stand === 'free') setView('ride');
    }
    go();
    refresh();
  }

  /** The path through the placed views, as they are now. */
  function joinViews(): void {
    const { views, loop } = kept.placed.current;
    const { room, path: old } = need();
    const was = kept.paths.place;
    if (views.length) {
      const usual = (views: readonly Spot[], closed: boolean) =>
        Math.round(Math.min(USUAL[1], Math.max(USUAL[0], paceViews(views, closed).length / (room.radius * TRAVEL))));
      // Until someone picks a duration, it grows with the path.
      const picked = was && was.duration !== usual(was.track.views, was.track.closed);
      const closed = loop && views.length > 2;
      put({
        ...(was ?? { version: 1, name: splat.name, fov: fovOf(old, 0) }),
        duration: picked ? was.duration : usual(views, closed),
        track: paceViews(views, closed).track
      });
    } else {
      delete kept.paths.place;
      path = kept.paths.draw ?? fresh();
      splat.work.path = kept.paths.draw;
    }
    // One view is no path yet.
    if (stand !== 'free' && !rideable()) takeOver();
    refresh();
  }

  function placeViews(views: readonly Spot[], loop = kept.placed.current.loop): void {
    kept.placed.push({ views, loop });
    joinViews();
  }

  /** The view a command is about, counted from 1, or else the selected one. */
  function viewOf(a: Args): number {
    const { length } = kept.placed.current.views;
    if (a.view === undefined && selected === null) throw new Error('Select a view first');
    const index = a.view === undefined ? selected! : finite(a.view, 'view', 1, length) - 1;
    if (!Number.isInteger(index)) throw new Error('Invalid view');
    return index;
  }

  /** The view a command describes, or else what the camera sees. */
  const spotFrom = (a: Args): Spot =>
    a.eye === undefined && a.target === undefined ? seeing() : { eye: point3(a.eye), target: point3(a.target) };

  /** Where a new view goes: after the selected one, or between the two that the ride is between, or at the end. */
  function nextPlace(): number {
    const { path } = need();
    const { views } = kept.placed.current;
    if (selected !== null) return selected + 1;
    if (stand !== 'ride' || !hasViews(path) || path.track.flown) return views.length;
    return path.track.views.filter((v) => v.at <= progress(path, at)).length;
  }

  function addView(a: Args): void {
    const spot = spotFrom(a);
    if (way !== 'place') setWay('place');
    const { views } = kept.placed.current;
    const index = a.after === undefined ? nextPlace() : finite(a.after, 'place', 0, views.length);
    const here = stanceOf(spot);
    if ([views[index - 1], views[index]].some((v) => v && effort(...(unwound([stanceOf(v), here]) as [Stance, Stance]), here.reach) < here.reach * 1e-3))
      throw new Error('There is a view here already. Move first.');
    placeViews([...views.slice(0, index), spot, ...views.slice(index)]);
    if (selected !== null) selected = index;
    if (a.eye === undefined) takeOver(spot);
    else refresh();
  }

  const VIEW = { type: 'number', description: 'Its number, from 1. Without it, the selected one' } as const;
  const SPOT = { eye: { type: 'array', description: 'Where to stand, [x, y, z]. Without it, what the camera sees now' }, target: { type: 'array' } } as const;

  const commands = pageCommands(
    host,
    'camera',
    {
      ...view.commands(),
      getState: {
        about: 'The camera path as it would be saved, where the camera is on it, and the water that runs in the splat',
        readOnly: true,
        run: () => ({
          path: need().path,
          way,
          preset,
          view: stand,
          playing: playing && stand !== 'free',
          at,
          camera: seeing(),
          views: kept.placed.current.views.length,
          selected: selected === null ? null : selected + 1,
          flying: flight && { seconds: flight.seconds },
          clear: clearance?.ok ?? null,
          closest: clearance?.minClearanceFound ?? null,
          water: water && !filling ? { depth: water.depth, sun: water.sun, quality: water.quality } : null
        })
      },
      setWay: {
        about: 'Opens another way to make a path. Each one keeps the last path that was made with it',
        schema: { type: 'object', properties: { way: { type: 'string', enum: Object.values(WAYS) } }, required: ['way'] },
        run: (a) => {
          const next = Object.values(WAYS).find((w) => w === a.way);
          if (!next) throw new Error('Unknown way');
          setWay(next);
        }
      },
      setQuality: qualityCommand((quality) => {
        if (!water || filling) throw new Error('No water runs here');
        water.quality = quality;
        view.wake();
        refresh();
      }),
      startFlying: { about: 'Starts a flight from what the camera sees now. What is flown becomes the path', run: () => (need(), takeOff()) },
      stopFlying: { about: 'Ends the flight and plays it back', run: () => land() },
      steer: {
        about: 'Moves the camera in a flight or between placed views, as the keys do: -1 to 1 along each way, and degrees a second to the right and up',
        schema: {
          type: 'object',
          properties: Object.fromEntries([...['right', 'up', 'forward', 'turn', 'tilt', 'seconds'].map((k) => [k, { type: 'number' as const }]), ['fast', { type: 'boolean' as const }]])
        },
        run: async (a) => {
          const { right = 0, up = 0, forward = 0, turn = 0, tilt = 0, seconds = 1 } = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, k === 'fast' ? 0 : finite(v, k)]));
          if (stand !== 'free') throw new Error('Start flying or open Place Views first');
          pilot.hold({ move: [right, up, forward], turn: [turn, tilt], fast: a.fast === true });
          await new Promise((done) => setTimeout(done, Math.min(60, Math.max(0, seconds)) * 1000));
          if (!gone) pilot.hold(null);
        }
      },
      addView: {
        about: 'Places a view, and joins it with the others into a path. `after` 0 puts it first',
        schema: { type: 'object', properties: { ...SPOT, after: { type: 'number' } } },
        run: addView
      },
      selectView: {
        about: 'Selects a placed view, or none',
        schema: { type: 'object', properties: { view: VIEW } },
        run: (a) => {
          selected = a.view == null ? null : viewOf(a);
          refresh();
        }
      },
      goToView: {
        about: 'Puts the camera where a view was placed',
        schema: { type: 'object', properties: { view: VIEW } },
        run: (a) => {
          selected = viewOf(a);
          takeOver(kept.placed.current.views[selected]);
        }
      },
      replaceView: {
        about: 'Puts what the camera sees now in the place of a view',
        schema: { type: 'object', properties: { view: VIEW, ...SPOT } },
        run: (a) => {
          const [index, spot] = [viewOf(a), spotFrom(a)];
          placeViews(kept.placed.current.views.map((v, i) => (i === index ? spot : v)));
        }
      },
      deleteView: {
        about: 'Takes a view out of the path',
        schema: { type: 'object', properties: { view: VIEW } },
        run: (a) => {
          const index = viewOf(a);
          selected = null;
          placeViews(kept.placed.current.views.filter((_, i) => i !== index));
        }
      },
      setLoop: {
        about: 'Leads the path from the last placed view back to the first',
        schema: { type: 'object', properties: { loop: { type: 'boolean' } }, required: ['loop'] },
        run: (a) => {
          const { views } = kept.placed.current;
          if (views.length < 3) throw new Error('A loop takes three views');
          placeViews(views, a.loop === true);
        }
      },
      ...Object.fromEntries(
        (['undo', 'redo'] as const).map((back) => [
          back,
          {
            about: `Takes back ${back === 'undo' ? 'the last change' : 'the last undo'} of the placed views`,
            run: () => {
              kept.placed[back]();
              joinViews();
            }
          }
        ])
      ),
      setPreset: {
        about: 'Starts over with a path that is ready to use',
        schema: { type: 'object', properties: { preset: { type: 'string', enum: Object.values(PRESETS) } }, required: ['preset'] },
        run: (a) => {
          const found = Object.entries(PRESETS).find(([, id]) => id === a.preset);
          if (!found) throw new Error('Unknown path');
          const { room } = need();
          redraw({ track: { points: aroundRoom(room, found[1]), closed: true }, ...(found[1] === 'lowpass' && { height: low(room) }) }, found[0]);
        }
      },
      setPoints: {
        about: 'The path from above, as a closed loop of [x, z] points',
        schema: { type: 'object', properties: { points: { type: 'array', items: { type: 'array' }, minItems: 3 } }, required: ['points'] },
        run: (a) => redraw({ track: { points: a.points as Vec2[], closed: true } }, null)
      },
      setTarget: {
        about: 'Keeps the camera on a point of the splat',
        schema: { type: 'object', properties: { target: { type: 'array' } } },
        run: (a) => change({ look: { mode: 'subject', target: a.target === undefined ? need().room.middle : point3(a.target) } })
      },
      lookAhead: { about: 'Points the camera along the path', run: () => change({ look: { mode: 'ahead', lead: 0.15 } }) },
      setPath: {
        about: 'Seconds from start to end, field of view in degrees, and for a drawn path its height above the ground in splat units',
        schema: { type: 'object', properties: { height: { type: 'number' }, duration: { type: 'number' }, fov: { type: 'number' } } },
        run: (a) => {
          put({
            ...(a.height === undefined ? need().path : { ...drawn(), height: { mode: 'aboveGround', value: finite(a.height, 'height', 0) } }),
            ...(a.duration !== undefined && { duration: finite(a.duration, 'duration', 1, 600) }),
            ...(a.fov !== undefined && { fov: finite(a.fov, 'field of view', 5, 150) })
          });
          refresh();
        }
      },
      liftClear: {
        about: 'Raises a drawn path until nothing is in the way',
        run: () => {
          const { room, shown } = need();
          const path = drawn();
          const { safeHeight } = computeAutoLiftHeight(path, documentOf(shown), room.radius * 0.06, water?.levelAt);
          if (safeHeight) change({ height: { mode: 'aboveGround', value: safeHeight } });
        }
      },
      setView: {
        about: 'Rides along the path, or looks at it from outside',
        schema: { type: 'object', properties: { view: { type: 'string', enum: ['ride', 'overview'] } }, required: ['view'] },
        run: (a) => {
          land();
          setView(a.view === 'overview' ? 'overview' : 'ride');
        }
      },
      setTime: {
        about: 'Goes to a spot on the path, from 0 to 1',
        schema: { type: 'object', properties: { at: { type: 'number' } }, required: ['at'] },
        run: (a) => {
          const to = finite(a.at, 'time', 0, 1);
          land();
          if (stand === 'free') setView('ride');
          at = loops(need().path) ? to % 1 : to;
          playing = false;
          go();
          refresh();
        }
      },
      setPaused: {
        about: 'Stops the camera where it is',
        schema: { type: 'object', properties: { paused: { type: 'boolean' } }, required: ['paused'] },
        run: (a) => {
          land();
          playing = a.paused !== true;
          if (stand === 'free') return playing && setView('ride');
          if (playing && at >= 1) at = 0;
          go();
          refresh();
        }
      },
      reset: {
        about: 'Back to the start of the path',
        run: () => {
          land();
          at = 0;
          playing = true;
          if (stand === 'free') return setView('ride');
          go();
          refresh();
        }
      }
    },
    fail
  );

  function run(name: string, args = {}): void {
    frame.fail('');
    commands.run(name, args);
  }

  function press(name: string): void {
    if (name in PRESETS) return run('setPreset', { preset: PRESETS[name] });
    if (name in WAYS) return run('setWay', { way: WAYS[name] });
    if (name === 'Edit Points') {
      editing = !editing;
      return refresh();
    }
    if (name === 'Flight') return run(flight ? 'stopFlying' : 'startFlying');
    if (name === 'Loop') return run('setLoop', { loop: !kept.placed.current.loop });
    if (name === 'Pause') return run('setPaused', { paused: playing && stand !== 'free' });
    const quality = pressedQuality(name);
    if (quality) return run('setQuality', { quality });
    if (name === 'Ride' || name === 'Overview') return run('setView', { view: name.toLowerCase() });
    const command = {
      Reset: 'reset',
      Lift: 'liftClear',
      'Focus Target': 'setTarget',
      'Look Ahead': 'lookAhead',
      'Add View': 'addView',
      'Move To': 'goToView',
      Replace: 'replaceView',
      Delete: 'deleteView',
      Undo: 'undo',
      Redo: 'redo'
    }[name];
    if (command) run(command);
  }

  function slide(key: string, value: number): void {
    if (path) run(key === 'time' ? 'setTime' : 'setPath', { [key === 'time' ? 'at' : key]: value });
  }

  const aroundRoom = ({ middle, radius }: Room, id: FlightPresetId) => buildPresetPoints(id, radius, [middle[0], middle[2]]);
  const low = ({ heights: [lowest, usual] }: Room) => ({ mode: 'aboveGround' as const, value: lowest + (usual - lowest) * 0.45 });

  /** Until what is in the view now has been on screen. */
  const seen = async (device: GPUDevice) => {
    const frame = () => new Promise(requestAnimationFrame);
    for (let k = 0; k < 2; k++) await frame();
    await device.queue.onSubmittedWorkDone();
    await frame();
  };

  /** Lets the water of the splat run in the view, once the splat itself was seen. */
  async function fill(): Promise<void> {
    const { device } = view;
    if (!device) throw new Error('Running water needs WebGPU: Chrome, or Safari 26 and later.');
    await seen(device);
    const { openWater, SplatWater, waterBudgetFor } = await import('../../play/src/modes/water/openWater');
    const budget = waterBudgetFor(device);
    const made = await openWater(splat, undefined, undefined, budget.maxPackedSplats);
    if (gone || !made) return;
    water = new SplatWater(view, device, made, splat.work.water, budget);
    if (!(await water.settle())) return;
    // Water is solid to what is drawn after it, and the path has to show through it.
    for (const material of [line.material, plane.material, target.material, spotLook[1]]) material.depthTest = false;
    // The first frame with water takes longer than the others.
    await seen(device);
  }

  const ready = view.start();
  frame.say(`Loading ${splat.name}…`);
  Promise.all([showOpen(splat), ready]).then(([next]) => {
    if (gone) return;
    shown = next;
    room = roomOf(next);
    path = splat.work.path ?? kept.paths.draw ?? null;
    if (!path) {
      preset = 'Orbit';
      path = fresh(room);
    }
    way = wayOf(path);
    overview = host.look ?? homeLook(next);
    view.open(next, overview);
    for (const m of [plane, target]) m.scale.setScalar(room.radius);
    fitMap();
    if (hasWater(splat)) {
      filling = fill().catch(fail).then(() => {
        filling = null;
        if (gone) return;
        view.wake();
        refresh();
      });
    }
    go();
    refresh();
  }).catch(fail);

  return {
    canvas: () => frame.canvas,
    recording(on) {
      view.filming = on;
      water?.setFilming(on);
      // A path with two ends is filmed from its start. Overview is filmed as it is.
      const begin = () => {
        if (view.filming && stand !== 'overview' && path && hasViews(path) && rideable()) run('reset');
      };
      // The film starts once the water stands.
      return on && filling ? filling.then(begin) : begin();
    },
    look: () => (stand === 'ride' ? overview : view.look()),
    tryTurn(by) {
      if (by && path) {
        land();
        if (stand === 'ride') setView('overview');
      }
      view.tryTurn(by);
    },
    unmount() {
      // Leaving in the middle of a flight keeps it.
      land();
      gone = true;
      pilot.dispose();
      clearTimeout(checking);
      commands.unregister();
      water?.stop();
      map.dispose();
      line.geometry.dispose();
      line.material.dispose();
      for (const { geometry, material } of [plane, target, { geometry: spotLook[0], material: spotLook[1] }]) {
        geometry.dispose();
        material.dispose();
      }
      void ready.then(() => view.dispose(), () => {});
      root.replaceChildren();
    }
  };
}
