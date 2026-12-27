import * as T from 'three';
import {
  evaluateFlightClearance,
  validateFlightDocument,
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
  type Look,
  type Page,
  type ToolHost
} from '@splat-tools/ui';
import { SplatView } from '../../play/src/splat/SplatView';
import { documentOf, homeLook, showOpen, type Shown } from '../../play/src/splat/work';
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
import { FlightMapCanvas } from './mapCanvas';
import './camera.css';

const PRESETS: Readonly<Record<string, FlightPresetId>> = { Orbit: 'orbit', 'Figure-8': 'figure8', 'Low Pass': 'lowpass' };
const SECONDS = [4, 30] as const;
const FOV = [35, 90] as const;
/** Over everything else, so the path is never hidden. */
const OVER = 30;

const PANEL =
  section(
    'Path',
    row('Draw', 'Edit Points'),
    '<canvas class="cam-map" width="568" height="568" aria-label="The path from above"></canvas>',
    row(...Object.keys(PRESETS)),
    `<div data-close hidden>${row(button('Lift Path Clear', 'Lift', 'title="Part of the path goes through the splat or very close to it"'))}</div>`
  ) +
  section(
    'Camera',
    row('Focus Target', 'Look Ahead'),
    `<div class="ui-lines">${slider('height', 'Height', 0, 1, 'any')}${slider('duration', 'Duration', ...SECONDS, 1)}${slider('fov', 'FOV', ...FOV, 1)}</div>`
  );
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

const pointsOf = ({ track }: FlightDocumentV1): readonly Vec2[] => {
  if ('points' in track) return track.points;
  const { center, radius } = track.circle;
  return buildPresetPoints('orbit', radius, center);
};
const heightOf = ({ height }: FlightDocumentV1): number => height.value ?? height.profile?.[0][1] ?? 1.5;
const fovOf = ({ fov = 55 }: FlightDocumentV1, at: number): number => (typeof fov === 'number' ? fov : interpolateProfile(fov, at));

/** Draws a camera path around the open splat, and rides along it. */
export function mountCamera(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat!;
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
  let drawing = true;
  let riding = true;
  let playing = true;
  /** How far along the path, from 0 to 1. */
  let at = 0;
  /** Where the camera stands in Overview. */
  let overview: Look = host.look ?? { eye: [0, 0, 1], target: [0, 0, 0] };
  let clearance: FlightClearanceReport | null = null;
  let checking = 0;

  const line = new T.Line(new T.BufferGeometry(), new T.LineBasicMaterial({ color: 0x38bdf8 }));
  const plane = new T.Mesh(new T.ConeGeometry(0.033, 0.08, 8).rotateX(Math.PI / 2), new T.MeshBasicMaterial({ color: 0x4ade80 }));
  const target = new T.Mesh(new T.SphereGeometry(0.023, 14, 12), new T.MeshBasicMaterial({ color: 0xfacc15 }));
  const marks = new T.Group().add(line, plane, target);
  line.frustumCulled = false;
  for (const m of [line, plane, target]) m.renderOrder = OVER;
  marks.visible = false;
  view.scene.add(marks);

  const map = new FlightMapCanvas(frame.get<HTMLCanvasElement>('.cam-map'), {
    onPointsChange: (points) => run('setPoints', { points }),
    onTargetChange: (to) => run('setTarget', { target: to })
  });

  const fail = (error: unknown) => {
    if (gone) return;
    frame.say('');
    frame.fail(errorText(error));
  };
  const need = () => {
    if (!shown || !room || !path) throw new Error('The splat is still loading');
    return { shown, room, path };
  };
  const targetOf = ({ look }: FlightDocumentV1): Vec3 | null =>
    look?.mode === 'ahead' ? null : look?.mode === 'subject' ? look.target : look?.mode === 'keys' ? look.keys[0].target : need().room.middle;

  /** Changes the path. From here on it belongs to the splat: it can be saved, and is there after a visit to another page. */
  function change(next: Partial<FlightDocumentV1>, from: string | null = preset): void {
    const doc = { ...need().path, ...next };
    const check = validateFlightDocument(doc);
    if (!check.ok) throw new Error(check.errors[0]);
    path = splat.work.path = doc;
    preset = from;
    refresh();
  }

  function refresh(): void {
    if (gone || !shown || !room || !path) return;
    const { metersPerUnit } = shown.solids.current;
    const height = heightOf(path);
    const meters = height * metersPerUnit;
    frame.press('Draw', drawing);
    frame.press('Edit Points', !drawing);
    frame.choose(Object.keys(PRESETS), preset);
    frame.press('Focus Target', path.look?.mode !== 'ahead');
    frame.press('Look Ahead', path.look?.mode === 'ahead');
    frame.slide('height', height, `${meters.toFixed(Math.abs(meters) < 10 ? 2 : 0)} m`, [room.heights[0], Math.max(room.heights[2], height)]);
    frame.slide('duration', path.duration, `${Number(path.duration.toFixed(1))} s`, [SECONDS[0], Math.max(SECONDS[1], path.duration)]);
    frame.slide('fov', fovOf(path, 0), `${Math.round(fovOf(path, 0))}°`);
    frame.choose(['Ride', 'Overview'], riding ? 'Ride' : 'Overview');
    frame.rename('Pause', playing ? 'Pause' : 'Play');
    showPath();
    check();
    follow();
  }

  function showPath(): void {
    const { path, room } = need();
    const steps = 128;
    const spots = Array.from({ length: steps + 1 }, (_, i) => new T.Vector3(...evaluateCameraPose(path, (i % steps) / steps, room.ground).position));
    line.geometry.dispose();
    line.geometry = new T.BufferGeometry().setFromPoints(spots);
    line.material.color.set(clearance && !clearance.ok ? 0xf87171 : 0x38bdf8);
    const look = targetOf(path);
    target.visible = look !== null;
    if (look) target.position.fromArray(look);
    marks.visible = !riding;
  }

  /** Looks for spots where the path hits the splat, once the person stops changing it. */
  function check(): void {
    clearTimeout(checking);
    checking = window.setTimeout(() => {
      if (gone) return;
      const { path, room, shown } = need();
      clearance = evaluateFlightClearance(path, documentOf(shown), { minClearance: room.radius * 0.06, samples: 96 });
      frame.show('[data-close]', !clearance.ok);
      showPath();
      follow();
    }, 250);
  }

  /** Puts the camera, or its marker, where it is on the path now. */
  function follow(): void {
    const { path, room } = need();
    const pose = evaluateCameraPose(path, at, room.ground);
    const { camera } = view;
    const fov = riding ? fovOf(path, at) : 45;
    if (camera.fov !== fov) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
    if (riding) {
      camera.position.fromArray(pose.position);
      camera.lookAt(...pose.lookAt);
      camera.updateMatrixWorld();
    } else {
      plane.position.fromArray(pose.position);
      plane.lookAt(...pose.lookAt);
    }
    time.value = String(at);
    clock.textContent = `${(at * path.duration).toFixed(1)} s / ${path.duration.toFixed(1)} s`;
    map.updateState({
      points: [...pointsOf(path)],
      lookTarget: targetOf(path) ?? room.middle,
      lookMode: path.look?.mode === 'ahead' ? 'ahead' : 'subject',
      playheadS: at,
      drawMode: drawing,
      clearance,
      samplePath: sampleClosedCatmullRomXZ,
      simplifyStroke: simplifyClosedStroke
    });
    view.wake();
  }

  /** Riding, the path steers the camera on every frame. In Overview the person does. */
  function setView(ride: boolean): void {
    const { shown } = need();
    if (riding && !ride) {
      view.camera.up.set(0, 1, 0);
      view.frameScan(shown.shape, overview.eye, overview.target);
    } else if (!riding && ride) overview = view.look();
    riding = ride;
    view.orbit.enabled = !ride;
    go();
    refresh();
  }

  function go(): void {
    view.onStep =
      playing || riding
        ? (dt) => {
            if (!path) return;
            if (playing) at = (at + dt / path.duration) % 1;
            follow();
          }
        : null;
  }

  const commands = pageCommands(
    host,
    'camera',
    {
      ...view.commands(),
      getState: {
        about: 'The camera path as it would be saved, and where the camera is on it',
        readOnly: true,
        run: () => ({ path: need().path, preset, view: riding ? 'ride' : 'overview', playing, at, clear: clearance?.ok ?? null, closest: clearance?.minClearanceFound ?? null })
      },
      setPreset: {
        about: 'Starts over with a path that is ready to use',
        schema: { type: 'object', properties: { preset: { type: 'string', enum: Object.values(PRESETS) } }, required: ['preset'] },
        run: (a) => {
          const found = Object.entries(PRESETS).find(([, id]) => id === a.preset);
          if (!found) throw new Error('Unknown path');
          const { room } = need();
          change({ track: { points: aroundRoom(room, found[1]), closed: true }, ...(found[1] === 'lowpass' && { height: low(room) }) }, found[0]);
        }
      },
      setPoints: {
        about: 'The path from above, as a closed loop of [x, z] points',
        schema: { type: 'object', properties: { points: { type: 'array', items: { type: 'array' }, minItems: 3 } }, required: ['points'] },
        run: (a) => change({ track: { points: a.points as Vec2[], closed: true } }, null)
      },
      setTarget: {
        about: 'Keeps the camera on a point of the splat',
        schema: { type: 'object', properties: { target: { type: 'array' } } },
        run: (a) => change({ look: { mode: 'subject', target: a.target === undefined ? need().room.middle : point3(a.target) } })
      },
      lookAhead: { about: 'Points the camera along the path', run: () => change({ look: { mode: 'ahead', lead: 0.15 } }) },
      setPath: {
        about: 'Height above the ground in splat units, seconds for one round, and field of view in degrees',
        schema: { type: 'object', properties: { height: { type: 'number' }, duration: { type: 'number' }, fov: { type: 'number' } } },
        run: (a) =>
          change({
            ...(a.height !== undefined && { height: { mode: 'aboveGround', value: finite(a.height, 'height', 0) } }),
            ...(a.duration !== undefined && { duration: finite(a.duration, 'duration', 1, 600) }),
            ...(a.fov !== undefined && { fov: finite(a.fov, 'field of view', 5, 150) })
          })
      },
      liftClear: {
        about: 'Raises the path until nothing is in the way',
        run: () => {
          const { path, room, shown } = need();
          const { safeHeight } = computeAutoLiftHeight(path, documentOf(shown), room.radius * 0.06);
          if (safeHeight) change({ height: { mode: 'aboveGround', value: safeHeight } });
        }
      },
      setView: {
        about: 'Rides along the path, or looks at it from outside',
        schema: { type: 'object', properties: { view: { type: 'string', enum: ['ride', 'overview'] } }, required: ['view'] },
        run: (a) => setView(a.view !== 'overview')
      },
      setTime: {
        about: 'Goes to a spot on the path, from 0 to 1',
        schema: { type: 'object', properties: { at: { type: 'number' } }, required: ['at'] },
        run: (a) => {
          at = finite(a.at, 'time', 0, 1) % 1;
          playing = false;
          go();
          refresh();
        }
      },
      setPaused: {
        about: 'Stops the camera where it is',
        schema: { type: 'object', properties: { paused: { type: 'boolean' } }, required: ['paused'] },
        run: (a) => {
          playing = a.paused !== true;
          go();
          refresh();
        }
      },
      reset: {
        about: 'Back to the start of the path',
        run: () => {
          at = 0;
          playing = true;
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
    if (name === 'Draw' || name === 'Edit Points') {
      drawing = name === 'Draw';
      return refresh();
    }
    if (name === 'Pause') return run('setPaused', { paused: playing });
    if (name === 'Ride' || name === 'Overview') return run('setView', { view: name.toLowerCase() });
    const command = { Reset: 'reset', Lift: 'liftClear', 'Focus Target': 'setTarget', 'Look Ahead': 'lookAhead' }[name];
    if (command) run(command);
  }

  function slide(key: string, value: number): void {
    if (path) run(key === 'time' ? 'setTime' : 'setPath', { [key === 'time' ? 'at' : key]: value });
  }

  const aroundRoom = ({ middle, radius }: Room, id: FlightPresetId) => buildPresetPoints(id, radius, [middle[0], middle[2]]);
  const low = ({ heights: [lowest, usual] }: Room) => ({ mode: 'aboveGround' as const, value: lowest + (usual - lowest) * 0.45 });

  const ready = view.start();
  frame.say(`Loading ${splat.name}…`);
  Promise.all([showOpen(splat), ready]).then(([next]) => {
    if (gone) return;
    shown = next;
    room = roomOf(next);
    const { middle, radius, heights } = room;
    if (splat.work.path) path = splat.work.path;
    else {
      preset = 'Orbit';
      path = buildFlightDocumentFromDraft({
        name: splat.name,
        points: aroundRoom(room, 'orbit'),
        heightMeters: heights[1],
        durationSec: 12,
        lookMode: 'subject',
        lookTarget: middle,
        fov: 55
      });
    }
    overview = host.look ?? homeLook(next);
    view.open(next, overview);
    view.orbit.enabled = false;
    for (const m of [plane, target]) m.scale.setScalar(radius);
    const center: Vec2 = [middle[0], middle[2]];
    const far = Math.max(...pointsOf(path).map((p) => Math.hypot(p[0] - center[0], p[1] - center[1])));
    map.setSplatFootprint(next.cloud, center, Math.max(radius * 1.5, far * 1.1), (next.shape.floor ?? -Infinity) + radius * 0.03);
    frame.say('');
    go();
    refresh();
  }).catch(fail);

  return {
    canvas: () => frame.canvas,
    recording(on) {
      view.filming = on;
      // A film of the ride starts where the ride does.
      if (on && riding && path) run('reset');
    },
    look: () => (riding ? overview : view.look()),
    tryTurn(by) {
      if (by && riding && path) setView(false);
      view.tryTurn(by);
    },
    unmount() {
      gone = true;
      clearTimeout(checking);
      commands.unregister();
      map.dispose();
      line.geometry.dispose();
      line.material.dispose();
      for (const m of [plane, target]) {
        m.geometry.dispose();
        m.material.dispose();
      }
      void ready.then(() => view.dispose(), () => {});
      root.replaceChildren();
    }
  };
}
