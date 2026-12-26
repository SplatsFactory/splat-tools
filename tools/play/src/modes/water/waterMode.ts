import * as THREE from 'three';
import { collidersName, validateColliderDocument, type ColliderDocumentV1 } from '@splat-tools/contracts';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../../runtime/modeTypes';
import { getDemoScan } from '../../splat/demoScenes';
import { UPRIGHT, parseSplatFile, turnScene } from '../../splat/loaders';
import { fileWaterSetup } from './fileWater';
import { WaterRun } from './WaterRun';
import type { BallKind } from './WaterSim';
import {
  WATER_SCENES,
  customWaterSetup,
  isWaterSceneKey,
  loadWaterSetup,
  type WaterSceneKey,
  type WaterSetup
} from './waterScenes';

const NOTICE_SECONDS = 6;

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

  /** Counts scene changes, so a slow download cannot replace a newer choice. */
  let changes = 0;
  let stirring = false;
  let disposed = false;
  const run = new WaterRun(renderer, device, scene);
  run.onSort = (ms, bytes, thread) => {
    runtime.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
    runtime.perf.count('sorts');
    runtime.perf.count('sortUploadBytes', bytes);
  };

  const show = (next: WaterSetup) => {
    changes++;
    host.setStatus(next.lake || next.spring ? `Filling ${next.name}…` : `Finding the floor in ${next.name}…`);
    run.show(next);
    const { bed, size: [w, d] } = run.sim;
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
    const { setup } = run;
    hudContainer.querySelectorAll<HTMLButtonElement>('[data-water-scene]').forEach((b) => {
      b.classList.toggle('active', b.dataset.waterScene === setup.key);
    });
    depthInput.min = String(setup.depths[0]);
    depthInput.max = String(setup.depths[1]);
    depthInput.value = String(run.depth);
    find('[data-depth-label]').textContent = setup.lake ? 'Lake level' : setup.spring ? 'Flow' : 'Depth';
    find('[data-action="caustics"]').hidden = setup.lake !== undefined;
    sunInput.value = String(run.sunDeg);
    find('[data-action="caustics"]').classList.toggle('active', run.caustics);
    find('[data-action="stir"]').classList.toggle('active', stirring);
    const pause = find('[data-action="pause"]');
    pause.classList.toggle('active', run.paused);
    pause.textContent = run.paused ? 'Resume' : 'Pause';
  };

  const lakeStatus = () => {
    const { lipY, metersPerUnit } = run.setup;
    if (lipY === undefined) return 'Lake';
    const over = (run.stillLevel() - lipY) * metersPerUnit;
    return over > 0 ? `${over.toFixed(1)} m of water over the edge` : `Water ${(-over).toFixed(1)} m below the edge`;
  };

  const setPaused = (value: boolean) => {
    run.paused = value;
    syncHud();
    return run.paused;
  };

  show(first);
  if (isWaterSceneKey(asked) && first.key !== asked) {
    say(`${labelOf(asked)} is not available here. This is ${first.name}.`, NOTICE_SECONDS);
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

  const inTray = (name: string) => host.getTrayFiles().find((f) => f.name === name);
  const withoutEnding = (name: string) => name.replace(/\.(ply|splat)$/i, '');
  const readWater = (input: unknown): ColliderDocumentV1 => {
    const checked = validateColliderDocument(input);
    if (!checked.ok) throw new Error(checked.errors[0]);
    return checked.value;
  };

  /** Shows a scan the user opened, with the water that Physics saved for it if there is any. */
  const openScan = async (file: File, saved?: ColliderDocumentV1): Promise<boolean> => {
    const change = ++changes;
    const opening = say(`Opening ${file.name}…`);
    try {
      const marks = saved ? undefined : inTray(collidersName(file.name));
      const [buffer, water] = await Promise.all([file.arrayBuffer(), marks ? marks.text().then((t) => readWater(JSON.parse(t))) : saved]);
      if (disposed || change !== changes) return false;
      const scan = turnScene(parseSplatFile(buffer, file.name), water?.scene?.rotation ?? UPRIGHT);
      const name = withoutEnding(file.name);
      show((water && fileWaterSetup(name, scan, water)) ?? customWaterSetup(name, scan));
      return true;
    } finally {
      if (notice === opening) notice = null;
    }
  };

  /** Opens water that Physics saved. Its scan must be in the Tray, unless it comes with the site. */
  const openWater = async (input: unknown): Promise<boolean> => {
    const saved = readWater(input);
    const name = saved.scene?.file;
    if (!saved.water?.length) throw new Error('This file has no water');
    if (!name) throw new Error('This file does not name its scan');
    const file = inTray(name);
    if (file) return openScan(file, saved);
    const change = ++changes;
    const scan = await getDemoScan(name, withoutEnding(name));
    if (disposed || change !== changes) return false;
    if (!scan) throw new Error(`Add ${name} to the Tray first`);
    const { rotation } = saved.scene!;
    show(fileWaterSetup(withoutEnding(name), rotation ? turnScene(scan, rotation) : scan, saved)!);
    return true;
  };

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const waterUnder = (ev: PointerEvent): THREE.Vector3 | null => {
    const rect = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return run.under(raycaster.ray);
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
    run.press(p.x, p.z);
  };
  const onPointerMove = (ev: PointerEvent) => {
    if (disposed || !run.pressed || press?.id !== ev.pointerId) return;
    const p = waterUnder(ev);
    if (p) run.press(p.x, p.z);
  };
  const onPointerUp = (ev: PointerEvent) => {
    if (disposed || press?.id !== ev.pointerId) return;
    const moved = Math.hypot(ev.clientX - press.x, ev.clientY - press.y);
    press = null;
    if (run.pressed) {
      run.letGo();
      orbit.enabled = true;
      return;
    }
    // A click splashes; a drag turned the camera.
    if (moved > 5 || ev.type === 'pointercancel') return;
    const p = waterUnder(ev);
    if (p) run.splash(p.x, p.z);
  };
  const onHudClick = (ev: MouseEvent) => {
    const button = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button || disposed) return;
    const pick = button.dataset.waterScene;
    if (isWaterSceneKey(pick)) {
      void open(pick);
    } else if (button.dataset.ball) {
      run.dropBall(button.dataset.ball as BallKind);
    } else if (button.dataset.action === 'stir') {
      stirring = !stirring;
      syncHud();
    } else if (button.dataset.action === 'caustics') {
      run.caustics = !run.caustics;
      syncHud();
    } else if (button.dataset.action === 'reset') {
      run.startOver();
      syncHud();
    } else if (button.dataset.action === 'pause') {
      setPaused(!run.paused);
    }
  };
  const onDepth = () => run.setDepth(Number(depthInput.value));
  const onSun = () => run.setSun(Number(sunInput.value));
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
      if (!disposed) run.frame(dt, camera, width, height, runtime.gpuTimer?.writes('water'));
    },
    async loadSplatFile(file) {
      if (!disposed) await openScan(file);
    },
    getStatusParts: () => {
      if (notice && performance.now() < notice.until) return [notice.text];
      const { setup, sim, floorFound } = run;
      return [
        'Water',
        setup.name,
        `${(setup.scene.count / 1000).toFixed(0)}k splats`,
        setup.lake
          ? lakeStatus()
          : setup.spring
            ? `${(run.depth * setup.spring.shape.litersPerSecond).toFixed(1)} liters a second`
            : floorFound
              ? `${run.poured.toFixed(1)} m³`
              : 'No level floor found. Water needs a scan that stands upright.',
        `${sim.bed.nx}×${sim.bed.nz} grid`,
        ...(sim.ballCount > 0 ? [`${sim.ballCount} ${sim.ballCount === 1 ? 'ball' : 'balls'}`] : [])
      ];
    },
    getSceneSlug: () => `water-${run.setup.key}`,
    getState: () => ({
      scene: run.setup.name,
      splatCount: run.setup.scene.count,
      depth: run.depth,
      sunDeg: run.sunDeg,
      caustics: run.caustics,
      paused: run.paused,
      stirring,
      poured: run.poured,
      stillLevel: run.stillLevel(),
      floorY: run.sim.bed.floorY,
      floorFound: run.floorFound,
      grid: [run.sim.bed.nx, run.sim.bed.nz],
      hose: run.sim.hose.slice(0, 2),
      seconds: run.clock,
      balls: run.sim.ballCount
    }),
    setPaused,
    async readTelemetry() {
      // Read these first: water keeps pouring while the GPU answers.
      const asked = { poured: run.poured, stillLevel: run.stillLevel(), floorY: run.sim.bed.floorY };
      const { balls, ...water } = await run.sim.measure();
      return { bodies: balls, diagnostics: { ...water, ...asked } };
    },
    runCommand(name, args) {
      switch (name) {
        case 'setWaterScene': {
          const key = args?.scene;
          if (!isWaterSceneKey(key)) return { ok: false, error: `Unknown water scene "${String(key)}"` };
          return open(key).then((ok) => (ok ? { ok, scene: key } : { ok, error: `Scene "${key}" is not available here` }));
        }
        case 'openWater':
          return openWater(args?.document).then(
            (ok) => ({ ok, scene: run.setup.name }),
            (e: Error) => {
              say(e.message, NOTICE_SECONDS);
              return { ok: false, error: e.message };
            }
          );
        case 'setWaterParams': {
          if (typeof args?.depth === 'number' && Number.isFinite(args.depth)) run.setDepth(args.depth);
          if (typeof args?.sunDeg === 'number' && Number.isFinite(args.sunDeg)) {
            run.setSun(Math.min(85, Math.max(20, args.sunDeg)));
          }
          if (typeof args?.caustics === 'boolean') run.caustics = args.caustics;
          syncHud();
          return { ok: true, depth: run.depth, sunDeg: run.sunDeg, caustics: run.caustics };
        }
        case 'splashWater':
          run.splash(
            Number(args?.x ?? run.sim.hose[0]),
            Number(args?.z ?? run.sim.hose[1]),
            typeof args?.strength === 'number' ? args.strength : 1
          );
          return { ok: true };
        case 'dropWaterBall': {
          const kind = String(args?.kind ?? 'beach');
          if (kind !== 'beach' && kind !== 'buoy' && kind !== 'steel') {
            return { ok: false, error: `Unknown ball "${kind}"` };
          }
          return { ok: true, slot: run.dropBall(kind, args?.center as number[] | undefined) };
        }
        case 'resetWater':
          run.startOver();
          syncHud();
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
      run.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
