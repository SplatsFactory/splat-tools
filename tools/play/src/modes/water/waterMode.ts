import * as THREE from 'three';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../../runtime/modeTypes';
import { parseSplatFile } from '../../splat/loaders';
import { bedAt, buildBedMap, clearestSpot, hoseArea, levelFloorCover, volumeAtLevel, type BedMap } from './bedMap';
import { MAX_BALLS } from './waterWgsl';
import { GRAVITY, WaterSim, type BallKind } from './WaterSim';
import { WaterView, outdoorBackdrop, type BackdropScene, type WaterLook } from './WaterView';
import { Falls } from './Falls';
import type { MovingWater } from './movingWater';
import { buildShoreBed } from './shoreBed';
import { Spring } from './Spring';
import { buildSpringBed, traceRun } from './springRun';
import {
  WATER_SCENES,
  customWaterSetup,
  gravityFor,
  isWaterSceneKey,
  loadWaterSetup,
  type WaterSceneKey,
  type WaterSetup
} from './waterScenes';

/** Grid cells along the longer side of the water. */
const CELLS = 448;
/** Seconds it takes to pour the first fill. */
const FILL_SECONDS = 10;
const LEVEL_STEPS = 96;
/** Fastest the water may rise under the hose, in meters per second. Faster stacks up a cone. */
const POUR_SPEED = 0.32;
/** Upright scans cover their floor 0.39 to 3.2 times, ones tilted 8° or more at most 0.15. */
const MIN_FLOOR_COVER = 0.25;
/** Ways water can take down a spring. */
const SPRING_PATHS = 1_600;
const SPRING_CELLS = 320;
const NOTICE_SECONDS = 6;
/** Seconds the drain stays open after the depth is lowered. */
const DRAIN_SECONDS = 4;

type SharedLook = Omit<WaterLook, 'sky' | 'shore' | 'moving'>;

const ROOM_LOOK: SharedLook = {
  absorb: [0.55, 0.13, 0.08],
  tint: [0.016, 0.105, 0.115],
  clear: true,
  ripples: 0,
  gravity: GRAVITY,
  mirrorReach: 1.6
};
const SPRING_LOOK: SharedLook = { ...ROOM_LOOK, absorb: [1.5, 0.7, 0.9], tint: [0.03, 0.06, 0.05], mirrorReach: 1.2, mirrorSplats: 260_000, overlap: 0.2 };
const LAKE_LOOK: Omit<SharedLook, 'gravity'> = {
  absorb: [9, 4, 5],
  tint: [0.012, 0.05, 0.04],
  clear: false,
  ripples: 0.028,
  mirrorReach: 4,
  mirrorSplats: 220_000
};

/** Lookup between how much water is in the scene and how high it stands. */
function levelTable(map: BedMap, top: number): { levelFor(volume: number): number; volumeFor(level: number): number } {
  const volumes = new Float64Array(LEVEL_STEPS + 1);
  for (let k = 0; k <= LEVEL_STEPS; k++) volumes[k] = volumeAtLevel(map, map.floorY + (top * k) / LEVEL_STEPS);
  return {
    volumeFor(level) {
      const t = Math.min(LEVEL_STEPS, Math.max(0, ((level - map.floorY) / top) * LEVEL_STEPS));
      const k = Math.min(LEVEL_STEPS - 1, Math.floor(t));
      return volumes[k] + (volumes[k + 1] - volumes[k]) * (t - k);
    },
    levelFor(volume) {
      let k = 0;
      while (k < LEVEL_STEPS - 1 && volumes[k + 1] < volume) k++;
      const span = Math.max(1e-9, volumes[k + 1] - volumes[k]);
      const t = Math.min(1, Math.max(0, (volume - volumes[k]) / span));
      return map.floorY + (top * (k + t)) / LEVEL_STEPS;
    }
  };
}

export async function createWaterMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, hudContainer } = host;
  const { scene, camera, orbit, renderer, device, canvas } = runtime;
  if (!device) throw new Error('Water mode requires WebGPU compute.');

  const asked = new URLSearchParams(window.location.search).get('scene');
  /** A message that holds the status line, which is otherwise rewritten all the time. */
  let notice: { readonly text: string; readonly until: number } | null = null;
  const say = (text: string, seconds = Infinity) => {
    notice = { text, until: performance.now() + seconds * 1000 };
    host.setStatus(text);
    return notice;
  };
  const labelOf = (key: WaterSceneKey) => WATER_SCENES.find((s) => s.key === key)!.label;
  const load = async (key: WaterSceneKey) => {
    const loading = say(`Loading ${labelOf(key)}…`);
    try {
      return await loadWaterSetup(key);
    } finally {
      // A newer choice may have put up its own message.
      if (notice === loading) notice = null;
    }
  };
  const first = (isWaterSceneKey(asked) ? await load(asked) : null) ?? (await load('sr22')) ?? (await load('atelier'))!;
  if (host.isCancelled()) return createCancelledController('water', 'Water');

  let setup: WaterSetup = first;
  let moving: MovingWater | null = null;
  let spring: Spring | null = null;
  /** Counts scene changes, so a slow download cannot replace a newer choice. */
  let changes = 0;
  let sim: WaterSim;
  let view: WaterView | null = null;
  let table: ReturnType<typeof levelTable>;
  let depth = setup.depth;
  let sunDeg = 58;
  let caustics = true;
  let paused = false;
  let stirring = false;
  let disposed = false;
  /** Water poured so far, in cubic meters. Drained and refilled levels settle to exactly this. */
  let poured = 0;
  let touchSeconds = 0;
  let drainSeconds = 0;
  /** Open floor under the hose, in square meters. */
  let pourArea = 1;
  let floorFound = true;
  let dropped = 0;
  let clock = 0;

  const group = new THREE.Group();
  group.name = 'PlayWater';
  scene.add(group);
  const plainExposure = renderer.toneMappingExposure;

  const applySun = () => {
    const el = THREE.MathUtils.degToRad(sunDeg);
    const az = THREE.MathUtils.degToRad(setup.sunAzimuthDeg);
    sim.sun.set(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
    view?.shading.setSun(sim.sun);
  };

  const startOver = () => {
    if (setup.lake) {
      depth = setup.depth;
      sim.fill(sim.bed.floorY + depth);
      poured = table.volumeFor(sim.bed.floorY + depth);
    } else if (setup.spring) {
      // The hollow holds a little water already. The tap opens on a dry ledge.
      depth = setup.depth;
      sim.fill(setup.spring.shape.pool.start);
      spring?.clear();
      poured = 0;
    } else {
      sim.clear();
      poured = 0;
    }
    dropped = 0;
    touchSeconds = 0;
    drainSeconds = 0;
  };

  const show = (next: WaterSetup) => {
    changes++;
    setup = next;
    depth = next.depth;
    host.setStatus(next.lake || next.spring ? `Filling ${next.name}…` : `Finding the floor in ${next.name}…`);
    const { lake } = next;
    const source = next.spring;
    const gravity = gravityFor(next);
    const paths = source ? traceRun(source.shape, source.beds, SPRING_PATHS) : [];
    const bed = lake
      ? buildShoreBed(lake, CELLS)
      : source
        ? buildSpringBed(source.shape, source.beds, paths, SPRING_CELLS)
        : buildBedMap(next.scene, { cells: CELLS });
    const old = { sim: sim as WaterSim | undefined, moving };
    sim = new WaterSim(
      renderer,
      device,
      bed,
      lake ? { gravity, openBorder: 0.7, breeze: 0, ballScale: 0.45 } : source ? { breeze: 0.4, ballScale: 0.4 } : {}
    );
    sim.lightsBed = !lake;
    spring = source ? new Spring(next.scene, paths) : null;
    moving = spring ?? (lake?.crest ? new Falls(renderer, device, sim, next.scene, lake.crest, gravity) : null);
    table = levelTable(bed, 1.4);
    if (lake || source) {
      sim.hose = [...(next.dropAt ?? [0, 0]), 0.35];
      floorFound = true;
    } else {
      const [hx, hz] = clearestSpot(bed);
      // A bigger fill pours over a wider circle.
      const flow = table.volumeFor(bed.floorY + next.depth) / FILL_SECONDS;
      sim.hose = [hx, hz, Math.max(0.35, Math.sqrt(flow / (Math.PI * POUR_SPEED)))];
      pourArea = Math.max(0.01, hoseArea(bed, ...sim.hose));
      floorFound = levelFloorCover(next.scene, bed) >= MIN_FLOOR_COVER;
    }
    const look: WaterLook = lake
      ? { ...LAKE_LOOK, sky: next.sky, gravity, shore: lake.shore, moving: moving ?? undefined, arch: lake.crest && [...lake.crest.center, lake.crest.radius] }
      : source
        ? { ...SPRING_LOOK, sky: next.sky, moving: moving ?? undefined }
        : { ...ROOM_LOOK, sky: next.sky };
    const drawn = moving?.scene ?? next.scene;
    if (view) {
      view.use(sim, look, drawn);
    } else {
      view = new WaterView(drawn, sim, look, { depthBias: 0.00018, renderOrder: 20 });
      view.splats.onSort = (ms, bytes, thread) => {
        runtime.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
        runtime.perf.count('sorts');
        runtime.perf.count('sortUploadBytes', bytes);
      };
      group.add(view.group);
    }
    old.sim?.dispose();
    old.moving?.dispose();
    renderer.toneMappingExposure = plainExposure * (next.exposure ?? 1);
    (scene as BackdropScene).backgroundNode = next.outdoors ? outdoorBackdrop(next.sky) : null;
    applySun();
    startOver();
    const [w, d] = sim.size;
    const span = Math.max(w, d);
    const target = next.target ?? [bed.x0 + w / 2, bed.floorY + 0.3, bed.z0 + d / 2];
    const eye = next.eye ?? [target[0] + span * 0.5, target[1] + span * 0.3, target[2] + span * 0.5];
    runtime.configureCamera(eye, target, {
      fov: 45,
      near: 0.05,
      far: next.far ?? 60,
      minDistance: 0.6,
      maxDistance: next.maxDistance ?? 14,
      maxPolarAngle: Math.PI * 0.47,
      dampingFactor: 0.06
    });
    syncHud();
  };

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      ${WATER_SCENES.map((s) => `<button type="button" class="play-btn" data-water-scene="${s.key}">${s.label}</button>`).join('')}
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn primary" data-ball="beach">Beach Ball</button>
      <button type="button" class="play-btn" data-ball="buoy">Buoy</button>
      <button type="button" class="play-btn" data-ball="steel">Steel Ball</button>
      <button type="button" class="play-btn" data-action="stir" title="Drag to stir the water instead of turning the camera">Stir</button>
      <button type="button" class="play-btn" data-action="reset">Reset</button>
      <button type="button" class="play-btn" data-action="pause">Pause</button>
    </div>
    <div class="ui-group glass play-group">
      <label class="ui-inline play-label"><span data-depth-label>Depth</span><input type="range" step="any" data-depth /></label>
      <label class="ui-inline play-label">Sun<input type="range" min="25" max="85" step="1" data-sun /></label>
      <button type="button" class="play-btn active" data-action="caustics">Caustics</button>
    </div>
  `;
  const find = <T extends HTMLElement>(selector: string) => hudContainer.querySelector<T>(selector)!;
  const depthInput = find<HTMLInputElement>('[data-depth]');
  const sunInput = find<HTMLInputElement>('[data-sun]');

  const syncHud = () => {
    hudContainer.querySelectorAll<HTMLButtonElement>('[data-water-scene]').forEach((b) => {
      b.classList.toggle('active', b.dataset.waterScene === setup.key);
    });
    depthInput.min = String(setup.depths[0]);
    depthInput.max = String(setup.depths[1]);
    depthInput.value = String(depth);
    find('[data-depth-label]').textContent = setup.lake ? 'Lake level' : setup.spring ? 'Flow' : 'Depth';
    find('[data-action="caustics"]').hidden = setup.lake !== undefined;
    sunInput.value = String(sunDeg);
    find('[data-action="caustics"]').classList.toggle('active', caustics);
    find('[data-action="stir"]').classList.toggle('active', stirring);
    const pause = find('[data-action="pause"]');
    pause.classList.toggle('active', paused);
    pause.textContent = paused ? 'Resume' : 'Pause';
  };

  const stillLevel = () => (setup.spring ? setup.spring.shape.pool.level : table.levelFor(poured));

  const lakeStatus = () => {
    const over = (stillLevel() - (setup.lake?.crest?.y ?? 0)) * setup.metersPerUnit;
    return over > 0 ? `${over.toFixed(1)} m of water over the dam` : `Lake ${(-over).toFixed(1)} m below the dam`;
  };

  const dropBall = (kind: BallKind, center?: readonly number[]) => {
    const slot = dropped++ % MAX_BALLS;
    // Spread drops around the hose on a golden-angle spiral, skipping anything solid.
    let x = center?.[0] ?? sim.hose[0];
    let z = center?.[2] ?? sim.hose[1];
    if (!center) {
      for (let k = 0; k < 24; k++) {
        const turn = (slot + k * 5) * 2.39996;
        const away = 0.25 + 0.16 * Math.sqrt(slot + k);
        const tx = sim.hose[0] + Math.cos(turn) * away;
        const tz = sim.hose[1] + Math.sin(turn) * away;
        if (bedAt(sim.bed, tx, tz) < (setup.spring ? stillLevel() : sim.bed.floorY + 0.1)) {
          x = tx;
          z = tz;
          break;
        }
      }
    }
    sim.addBall(kind, [x, center?.[1] ?? stillLevel() + 0.75, z], slot);
    return slot;
  };

  const splash = (x: number, z: number, strength = 1) => {
    sim.touch = [x, z, 0.13, 0.07 * strength];
    touchSeconds = 0.09;
  };

  const setDepth = (value: number) => {
    if (setup.spring) {
      depth = Math.min(1, Math.max(0, value));
      return;
    }
    const before = table.volumeFor(sim.bed.floorY + depth);
    depth = Math.min(1.2, Math.max(0, value));
    const wanted = table.volumeFor(sim.bed.floorY + depth);
    // Lowering drains everywhere at once; raising turns the hose back on.
    if (wanted < before && wanted < poured) {
      poured = wanted;
      drainSeconds = DRAIN_SECONDS;
    }
  };

  const setPaused = (value: boolean) => {
    paused = value;
    syncHud();
    return paused;
  };

  show(setup);
  if (isWaterSceneKey(asked) && setup.key !== asked) {
    say(`${labelOf(asked)} is not available here. This is ${setup.name}.`, NOTICE_SECONDS);
  }

  /** Loads and shows a built-in scene. The one on screen keeps running until it is ready. */
  const open = async (key: WaterSceneKey): Promise<boolean> => {
    const change = ++changes;
    const next = await load(key);
    if (disposed || change !== changes) return false;
    if (next) show(next);
    else say(`${labelOf(key)} is not available here.`, NOTICE_SECONDS);
    return next !== null;
  };

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  const waterUnder = (ev: PointerEvent): THREE.Vector3 | null => {
    const rect = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    plane.constant = -stillLevel();
    if (!raycaster.ray.intersectPlane(plane, hit)) return null;
    const { x0, z0 } = sim.bed;
    const [w, d] = sim.size;
    return hit.x > x0 && hit.z > z0 && hit.x < x0 + w && hit.z < z0 + d ? hit : null;
  };
  let press: { x: number; y: number; id: number } | null = null;
  const onPointerDown = (ev: PointerEvent) => {
    if (disposed || ev.button !== 0 || !ev.isPrimary) return;
    press = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
    if (!stirring) return;
    const p = waterUnder(ev);
    if (!p) return;
    orbit.enabled = false;
    canvas.setPointerCapture(ev.pointerId);
    sim.touch = [p.x, p.z, 0.12, 0.05];
    touchSeconds = Infinity;
  };
  const onPointerMove = (ev: PointerEvent) => {
    if (disposed || touchSeconds !== Infinity || press?.id !== ev.pointerId) return;
    const p = waterUnder(ev);
    if (p) sim.touch = [p.x, p.z, 0.12, 0.05];
  };
  const onPointerUp = (ev: PointerEvent) => {
    if (disposed || press?.id !== ev.pointerId) return;
    const moved = Math.hypot(ev.clientX - press.x, ev.clientY - press.y);
    press = null;
    if (touchSeconds === Infinity) {
      touchSeconds = 0;
      orbit.enabled = true;
      return;
    }
    // A click splashes; a drag turned the camera.
    if (moved > 5 || ev.type === 'pointercancel') return;
    const p = waterUnder(ev);
    if (p) splash(p.x, p.z);
  };
  const onHudClick = (ev: MouseEvent) => {
    const button = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button || disposed) return;
    const pick = button.dataset.waterScene;
    if (isWaterSceneKey(pick)) {
      void open(pick);
    } else if (button.dataset.ball) {
      dropBall(button.dataset.ball as BallKind);
    } else if (button.dataset.action === 'stir') {
      stirring = !stirring;
      syncHud();
    } else if (button.dataset.action === 'caustics') {
      caustics = !caustics;
      syncHud();
    } else if (button.dataset.action === 'reset') {
      startOver();
    } else if (button.dataset.action === 'pause') {
      setPaused(!paused);
    }
  };
  const onDepth = () => setDepth(Number(depthInput.value));
  const onSun = () => {
    sunDeg = Number(sunInput.value);
    applySun();
  };
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  hudContainer.addEventListener('click', onHudClick);
  depthInput.addEventListener('input', onDepth);
  sunInput.addEventListener('input', onSun);

  return {
    modeId: 'water',
    label: 'Water',
    stepFrame(dt, width, height) {
      if (disposed || !view) return;
      // Below 30 fps the water slows down instead of taking steps too long to stay stable.
      const seconds = paused ? 0 : Math.min(dt, 1 / 30);
      clock += seconds;
      const wanted = setup.spring ? 0 : table.volumeFor(sim.bed.floorY + depth);
      const pouring = floorFound && poured < wanted - 1e-6;
      if (spring && setup.spring) {
        sim.hoseRate = 0;
        spring.open = depth;
        sim.inflow = (spring.openedAt(spring.travel) * setup.spring.shape.litersPerSecond) / 1000;
      } else if (setup.lake) {
        // The river upstream keeps a lake at its level, so it refills all over rather than from a hose.
        sim.hoseRate = 0;
        poured = wanted;
      } else if (pouring && seconds > 0) {
        const full = Math.max(wanted, table.volumeFor(sim.bed.floorY + setup.depth));
        const flow = Math.min((wanted - poured) / seconds, full / FILL_SECONDS);
        sim.hoseRate = flow / pourArea;
        poured += flow * seconds;
      } else {
        sim.hoseRate = 0;
      }
      const level = stillLevel();
      sim.targetLevel = level;
      // The water levels out by itself. This only cancels rounding, except while draining.
      drainSeconds = Math.max(0, drainSeconds - seconds);
      sim.pullUp = pouring || spring ? 0 : setup.lake ? 0.25 : 0.08;
      sim.pullDown = pouring || spring ? 0 : drainSeconds > 0 ? 1.2 : 0.08;
      if (touchSeconds <= 0) sim.touch[3] = 0;
      else touchSeconds -= seconds;

      const { shading } = view;
      shading.level.value = level;
      shading.crest.value = level + (pouring ? 0.6 : 0.3);
      shading.caustics.value = caustics ? 1 : 0;
      view.setStream(pouring && !paused && !setup.lake ? [sim.hose[0], sim.hose[1]] : null, level + 2.4, sim.bed.floorY);

      const encoder = device.createCommandEncoder({ label: 'play-water' });
      sim.encode(encoder, seconds, runtime.gpuTimer?.writes('water'));
      moving?.encode(encoder, seconds);
      device.queue.submit([encoder.finish()]);
      view.render(renderer, scene, camera, width, height, sim.ballCount);
    },
    async loadSplatFile(file) {
      if (disposed) return;
      host.setStatus(`Parsing ${file.name}…`);
      const buffer = await file.arrayBuffer();
      if (disposed) return;
      const parsed = parseSplatFile(buffer, file.name, { normalize: true, flipY: true });
      show(customWaterSetup(file.name.replace(/\.(ply|splat)$/i, ''), parsed));
    },
    getStatusParts: () => {
      if (notice && performance.now() < notice.until) return [notice.text];
      return [
        'Water',
        setup.name,
        `${(setup.scene.count / 1000).toFixed(0)}k splats`,
        setup.lake
          ? lakeStatus()
          : setup.spring
            ? `${(depth * setup.spring.shape.litersPerSecond).toFixed(1)} liters a second`
            : floorFound
              ? `${poured.toFixed(1)} m³`
              : 'No level floor found. Water needs a scan that stands upright.',
        `${sim.bed.nx}×${sim.bed.nz} grid`,
        ...(sim.ballCount > 0 ? [`${sim.ballCount} ${sim.ballCount === 1 ? 'ball' : 'balls'}`] : [])
      ];
    },
    getSceneSlug: () => `water-${setup.key}`,
    getState: () => ({
      scene: setup.name,
      splatCount: setup.scene.count,
      depth,
      sunDeg,
      caustics,
      paused,
      stirring,
      poured,
      stillLevel: stillLevel(),
      floorY: sim.bed.floorY,
      floorFound,
      grid: [sim.bed.nx, sim.bed.nz],
      hose: sim.hose.slice(0, 2),
      seconds: clock,
      balls: sim.ballCount
    }),
    setPaused,
    async readTelemetry() {
      // Read these first: water keeps pouring while the GPU answers.
      const asked = { poured, stillLevel: stillLevel(), floorY: sim.bed.floorY };
      const { balls, ...water } = await sim.measure();
      return { bodies: balls, diagnostics: { ...water, ...asked } };
    },
    runCommand(name, args) {
      switch (name) {
        case 'setWaterScene': {
          const key = args?.scene;
          if (!isWaterSceneKey(key)) return { ok: false, error: `Unknown water scene "${String(key)}"` };
          return open(key).then((ok) => (ok ? { ok, scene: key } : { ok, error: `Scene "${key}" is not available here` }));
        }
        case 'setWaterParams': {
          if (typeof args?.depth === 'number' && Number.isFinite(args.depth)) setDepth(args.depth);
          if (typeof args?.sunDeg === 'number' && Number.isFinite(args.sunDeg)) {
            sunDeg = Math.min(85, Math.max(20, args.sunDeg));
            applySun();
          }
          if (typeof args?.caustics === 'boolean') caustics = args.caustics;
          syncHud();
          return { ok: true, depth, sunDeg, caustics };
        }
        case 'splashWater':
          splash(
            Number(args?.x ?? sim.hose[0]),
            Number(args?.z ?? sim.hose[1]),
            typeof args?.strength === 'number' ? args.strength : 1
          );
          return { ok: true };
        case 'dropWaterBall': {
          const kind = String(args?.kind ?? 'beach');
          if (kind !== 'beach' && kind !== 'buoy' && kind !== 'steel') {
            return { ok: false, error: `Unknown ball "${kind}"` };
          }
          return { ok: true, slot: dropBall(kind, args?.center as number[] | undefined) };
        }
        case 'resetWater':
          startOver();
          return { ok: true };
        default:
          return { ok: false, error: `Unsupported water command "${name}"` };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      hudContainer.removeEventListener('click', onHudClick);
      depthInput.removeEventListener('input', onDepth);
      sunInput.removeEventListener('input', onSun);
      orbit.enabled = true;
      scene.remove(group);
      renderer.toneMappingExposure = plainExposure;
      (scene as BackdropScene).backgroundNode = null;
      view?.dispose();
      moving?.dispose();
      sim.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
