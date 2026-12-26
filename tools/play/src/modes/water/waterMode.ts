import * as THREE from 'three';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../../runtime/modeTypes';
import { getAtelierScene, getSr22Scene } from '../../splat/demoScenes';
import { parseSplatFile } from '../../splat/loaders';
import type { GaussianSplatScene } from '../../splat/types';
import { bedAt, buildBedMap, clearestSpot, hoseArea, levelFloorCover, volumeAtLevel, type BedMap } from './bedMap';
import { MAX_BALLS } from './waterWgsl';
import { WaterSim, type BallKind } from './WaterSim';
import { WaterView } from './WaterView';

interface SceneSetup {
  readonly key: 'sr22' | 'atelier' | 'custom';
  readonly name: string;
  readonly scene: GaussianSplatScene;
  readonly depth: number;
  /** Where the camera starts. Without one it frames the water. */
  readonly eye?: readonly [number, number, number];
  readonly target?: readonly [number, number, number];
  readonly sky: readonly [number, number, number];
  readonly sunAzimuthDeg: number;
}

/** Grid cells along the longer side of the water. */
const CELLS = 448;
/** Seconds it takes to pour the first fill. */
const FILL_SECONDS = 10;
const LEVEL_STEPS = 96;
/** Fastest the water may rise under the hose, in meters per second. Faster stacks up a cone. */
const POUR_SPEED = 0.32;
/** Upright scans cover their floor 0.39 to 3.2 times, ones tilted 8° or more at most 0.15. */
const MIN_FLOOR_COVER = 0.25;
/** Seconds the drain stays open after the depth is lowered. */
const DRAIN_SECONDS = 4;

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

  host.setStatus('Loading Cirrus SR-22…');
  const sr22 = await getSr22Scene();
  if (host.isCancelled()) return createCancelledController('water', 'Water');

  const setups: Record<'sr22' | 'atelier', () => SceneSetup | null> = {
    sr22: () =>
      sr22 && {
        key: 'sr22',
        name: 'Cirrus SR-22',
        scene: sr22,
        depth: 0.24,
        eye: [3.3, 1.75, 2.9],
        target: [-0.1, 0.2, 0.2],
        sky: [0.6, 0.76, 0.98],
        sunAzimuthDeg: 40
      },
    atelier: () => ({
      key: 'atelier',
      name: 'Atelier Room',
      scene: getAtelierScene(),
      depth: 0.34,
      eye: [-0.5, 1.95, 3.6],
      target: [0.1, 0.35, -0.2],
      sky: [0.5, 0.47, 0.42],
      sunAzimuthDeg: 48
    })
  };

  let setup: SceneSetup = setups.sr22() ?? setups.atelier()!;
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

  const applySun = () => {
    const el = THREE.MathUtils.degToRad(sunDeg);
    const az = THREE.MathUtils.degToRad(setup.sunAzimuthDeg);
    sim.sun.set(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
    view?.shading.setSun(sim.sun);
  };

  const startOver = () => {
    sim.clear();
    poured = 0;
    dropped = 0;
    touchSeconds = 0;
    drainSeconds = 0;
  };

  const show = (next: SceneSetup) => {
    setup = next;
    depth = next.depth;
    host.setStatus(`Finding the floor in ${next.name}…`);
    const bed = buildBedMap(next.scene, { cells: CELLS });
    const old = sim as WaterSim | undefined;
    sim = new WaterSim(renderer, device, bed);
    const [hx, hz] = clearestSpot(bed);
    table = levelTable(bed, 1.4);
    // A bigger fill pours over a wider circle.
    const flow = table.volumeFor(bed.floorY + next.depth) / FILL_SECONDS;
    sim.hose = [hx, hz, Math.max(0.35, Math.sqrt(flow / (Math.PI * POUR_SPEED)))];
    pourArea = Math.max(0.01, hoseArea(bed, ...sim.hose));
    floorFound = levelFloorCover(next.scene, bed) >= MIN_FLOOR_COVER;
    if (view) {
      view.use(sim, next.scene);
    } else {
      view = new WaterView(next.scene, sim, { depthBias: 0.00018, renderOrder: 20 });
      view.splats.onSort = (ms, bytes, thread) => {
        runtime.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
        runtime.perf.count('sorts');
        runtime.perf.count('sortUploadBytes', bytes);
      };
      group.add(view.group);
    }
    old?.dispose();
    view.setSky(...next.sky);
    applySun();
    startOver();
    const [w, d] = sim.size;
    const span = Math.max(w, d);
    const target = next.target ?? [bed.x0 + w / 2, bed.floorY + 0.3, bed.z0 + d / 2];
    const eye = next.eye ?? [target[0] + span * 0.5, target[1] + span * 0.3, target[2] + span * 0.5];
    runtime.configureCamera(eye, target, {
      fov: 45,
      near: 0.05,
      far: 60,
      minDistance: 0.6,
      maxDistance: 14,
      maxPolarAngle: Math.PI * 0.47,
      dampingFactor: 0.06
    });
    syncHud();
  };

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn" data-water-scene="sr22">SR-22</button>
      <button type="button" class="play-btn" data-water-scene="atelier">Atelier</button>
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
      <label class="ui-inline play-label">Depth<input type="range" min="0.02" max="0.9" step="0.01" data-depth /></label>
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
    depthInput.value = String(depth);
    sunInput.value = String(sunDeg);
    find('[data-action="caustics"]').classList.toggle('active', caustics);
    find('[data-action="stir"]').classList.toggle('active', stirring);
    const pause = find('[data-action="pause"]');
    pause.classList.toggle('active', paused);
    pause.textContent = paused ? 'Resume' : 'Pause';
  };

  const stillLevel = () => table.levelFor(poured);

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
        if (bedAt(sim.bed, tx, tz) < sim.bed.floorY + 0.1) {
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
    if (pick === 'sr22' || pick === 'atelier') {
      const next = setups[pick]();
      if (next) show(next);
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
      const wanted = table.volumeFor(sim.bed.floorY + depth);
      const pouring = floorFound && poured < wanted - 1e-6;
      if (pouring && seconds > 0) {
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
      sim.pullUp = pouring ? 0 : 0.08;
      sim.pullDown = pouring ? 0 : drainSeconds > 0 ? 1.2 : 0.08;
      if (touchSeconds <= 0) sim.touch[3] = 0;
      else touchSeconds -= seconds;

      const { shading } = view;
      shading.level.value = level;
      shading.crest.value = level + (pouring ? 0.6 : 0.3);
      shading.caustics.value = caustics ? 1 : 0;
      view.setStream(pouring && !paused ? [sim.hose[0], sim.hose[1]] : null, level + 2.4, sim.bed.floorY);

      const encoder = device.createCommandEncoder({ label: 'play-water' });
      sim.encode(encoder, seconds, runtime.gpuTimer?.writes('water'));
      device.queue.submit([encoder.finish()]);
      view.render(renderer, scene, camera, width, height, sim.ballCount);
    },
    async loadSplatFile(file) {
      if (disposed) return;
      host.setStatus(`Parsing ${file.name}…`);
      const buffer = await file.arrayBuffer();
      if (disposed) return;
      const parsed = parseSplatFile(buffer, file.name, { normalize: true, flipY: true });
      show({
        key: 'custom',
        name: file.name.replace(/\.(ply|splat)$/i, ''),
        scene: parsed,
        depth: 0.25,
        sky: [0.6, 0.76, 0.98],
        sunAzimuthDeg: 40
      });
    },
    getStatusParts: () => [
      'Water',
      setup.name,
      `${(setup.scene.count / 1000).toFixed(0)}k splats`,
      floorFound ? `${poured.toFixed(1)} m³` : 'No level floor found. Water needs a scan that stands upright.',
      `${sim.bed.nx}×${sim.bed.nz} grid`,
      ...(sim.ballCount > 0 ? [`${sim.ballCount} ${sim.ballCount === 1 ? 'ball' : 'balls'}`] : [])
    ],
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
          const key = args?.scene === 'atelier' ? 'atelier' : 'sr22';
          const next = setups[key]();
          if (!next) return { ok: false, error: 'SR-22 demo splat unavailable' };
          show(next);
          return { ok: true, scene: setup.name };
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
      view?.dispose();
      sim.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
