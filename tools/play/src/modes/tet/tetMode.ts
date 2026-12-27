import * as THREE from 'three';
import { createWorld, type SoftBody, type World } from 'nedo-web-sim';
import {
  createGeometryFromTetMesh,
  createThreeBinding,
  type ThreeBinding
} from 'nedo-web-sim/three';
import {
  createCancelledController,
  type PlayModeController,
  type PlayModeHost
} from '../../runtime/modeTypes';
import { getDemoFile } from '../../splat/demoScenes';
import { parseSplatFile } from '../../splat/loaders';
import type {
  SplatTetBinding,
  TetCageData,
  TetMaterialPresetId,
  TetObjectId,
  TetProceduralSplatId,
  TetSplatCloud
} from './types';
import { TET_MATERIAL_PRESETS, TET_MATERIAL_PRESET_ORDER } from './presets';
import { buildTetCageForCloud } from './tetCage';
import { embedSplatsInTetCage } from './barycentricEmbed';
import { createProceduralTetSplat, normalizeTetSplatCloud } from './proceduralSplats';
import { FloorShadow, sampleSplats } from './floorShadow';
import { liftObject, turnCloud, type LiftedObject, type RawCloud } from './liftObject';
import { SoftBodyGrabController } from './grabController';
import { createStudio, paint } from './studio';
import {
  TetSplatDeformRenderer,
  type TetSplatRenderOptions
} from './TetSplatDeformRenderer';

interface ActiveTetObject {
  cloud: TetSplatCloud;
  cage: TetCageData;
  body: SoftBody;
  splatRenderer: TetSplatDeformRenderer;
  grabController: SoftBodyGrabController;
  cageWireMesh: THREE.Mesh;
  cageWireBinding: ThreeBinding;
  restPositions: Float32Array;
  binding: SplatTetBinding;
  shadowPoints: Float32Array;
}

const FIXED_DT = 1 / 300;
const MAX_SUBSTEPS = 5;
const DROP_HEIGHT_BASE = 0.52;

const OBJECT_LABELS: Record<TetObjectId, string> = {
  'teddy-bear': 'Teddy Bear',
  'sr-22': 'SR-22',
  'gummy-bear': 'Gummy Bear',
  'jelly-torus': 'Jelly Torus',
  'marbled-orb': 'Marbled Orb',
  'layered-cube': 'Layered Cube'
};

/** Scans served from the demo folder, and what each feels like. */
const SCANS: Partial<Record<TetObjectId, { file: string; material: TetMaterialPresetId }>> = {
  'teddy-bear': { file: 'teddy-bear.splat', material: 'plush' },
  'sr-22': { file: 'sr-22.splat', material: 'jelly' }
};

/** Cage cells along the longest side. More cells bend in smaller places and cost more to simulate. */
const DRAWN_CAGE = 5;
const SCAN_CAGE = 11;
const MAX_CAGE = 14;

const SCAN_BACKDROP = 0x0b0d13;

/** Half a turn around the left-right axis: many scan files are stored upside down. */
const HALF_TURN = [1, 0, 0, 0] as const;

/** A scan being squished, kept as read so its settings can change without opening it again. */
interface OpenScan {
  readonly raw: RawCloud;
  readonly name: string;
  /** Keep the main object only, or everything in the file. */
  objectOnly: boolean;
  flipped: boolean;
  /** The main object, once it has been lifted out: that takes seconds for a big scan. */
  lifted?: LiftedObject;
}

const lift = (scan: OpenScan): LiftedObject => (scan.lifted ??= liftObject(scan.raw));

export async function createTetMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, hudContainer } = host;
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  if (!device) {
    throw new Error('Squish mode requires WebGPU compute.');
  }

  host.setStatus('Initializing NeDO Soft-Body solver…');
  const isMobile = runtime.gpuProfile === 'mobile';
  // Loaded before anything is on screen, so leaving Squish meanwhile can't disturb the next mode.
  const firstObject = getDemoFile(SCANS['teddy-bear']!.file);
  const world: World = await createWorld({
    device,
    weights: weightsAsset.bytes,
    backend: 'webgpu',
    precision: weightsAsset.precision,
    gravity: [0, -9.81, 0],
    fixedDt: FIXED_DT,
    maxSubsteps: isMobile ? 4 : MAX_SUBSTEPS,
    solverIterations: isMobile ? 4 : 5,
    contact: {
      dat: true,
      tetInversionGuard: true,
      tetMinJacobian: 0.08,
      selfContact: false,
      bodyContactRadius: 0.004,
      bodyContactStiffness: 1800
    },
    preloadPipelines: isMobile ? [] : ['tet']
  });
  if (isMobile) {
    await world.warmPipelines(['tet']);
  }
  await firstObject;
  if (host.isCancelled()) {
    world.dispose();
    return createCancelledController('tet', 'Squish');
  }

  world.addCollider({ type: 'plane', normal: [0, 1, 0], offset: 0, friction: 0.65, label: 'floor' });
  world.addCollider({ type: 'plane', normal: [1, 0, 0], offset: -1.4, friction: 0.3, label: 'wall-left' });
  world.addCollider({ type: 'plane', normal: [-1, 0, 0], offset: -1.4, friction: 0.3, label: 'wall-right' });
  world.addCollider({ type: 'plane', normal: [0, 0, 1], offset: -1.4, friction: 0.3, label: 'wall-back' });
  world.addCollider({ type: 'plane', normal: [0, 0, -1], offset: -1.4, friction: 0.3, label: 'wall-front' });

  const drawnStudio = createStudio(false);
  const scanStudio = createStudio(true);
  const floorShadow = new FloorShadow();
  scene.add(drawnStudio.group, scanStudio.group, floorShadow.mesh);

  runtime.configureCamera([0.0, 0.58, 1.38], [0, 0.24, 0], {
    fov: 42,
    near: 0.05,
    far: 30,
    minDistance: 0.45,
    maxDistance: 4.5,
    maxPolarAngle: Math.PI * 0.495,
    dampingFactor: 0.07
  });

  const filmLook = { toneMapping: renderer.toneMapping, background: scene.background };

  /**
   * Scans already have the colors of their photos, and their splats are trained to blend in screen colors.
   * So for a scan everything here is painted in screen colors and nothing is converted on the way out.
   */
  const useScreenColors = (on: boolean) => {
    renderer.toneMapping = on ? THREE.NoToneMapping : filmLook.toneMapping;
    renderer.outputColorSpace = on ? THREE.LinearSRGBColorSpace : THREE.SRGBColorSpace;
    scene.background = on ? paint(SCAN_BACKDROP, true) : filmLook.background;
    drawnStudio.group.visible = !on;
    scanStudio.group.visible = on;
    renderOptions.screenColors = on;
  };

  let active: ActiveTetObject | null = null;
  let currentPreset: TetMaterialPresetId = 'jelly';
  let currentObjectId: TetObjectId = 'teddy-bear';
  /** The scan on show, or null for a drawn shape. */
  let scan: OpenScan | null = null;
  let isOwnFile = false;
  let loading = 0;
  let cageResolution = DRAWN_CAGE;
  let paused = false;
  let showCage = false;
  let accumulator = 0;
  let disposed = false;

  const renderOptions: TetSplatRenderOptions = {
    splatScale: 1.0,
    useCovDeform: true,
    strainHeatmapMix: 0.0
  };

  hudContainer.innerHTML = `
    <div class="ui-group glass play-group">
      ${(Object.keys(OBJECT_LABELS) as TetObjectId[]).map(
        (id) => `<button type="button" class="play-btn" data-tet-obj="${id}">${OBJECT_LABELS[id]}</button>`
      ).join('')}
    </div>
    <div class="ui-group glass play-group" data-tet-file hidden>
      <button type="button" class="play-btn" data-tet-action="object-only" title="Keep the main object and leave out the ground and sky">Object Only</button>
      <button type="button" class="play-btn" data-tet-action="flip" title="Turn it the other way up">Flip</button>
    </div>
    <div class="ui-group glass play-group">
      ${TET_MATERIAL_PRESET_ORDER.map(
        (id) =>
          `<button type="button" class="play-btn${id === currentPreset ? ' active' : ''}" data-tet-mat="${id}">${TET_MATERIAL_PRESETS[id].label}</button>`
      ).join('')}
    </div>
    <div class="ui-group glass play-group">
      <button type="button" class="play-btn primary" data-tet-action="drop">Drop</button>
      <button type="button" class="play-btn" data-tet-action="bounce">Bounce</button>
      <button type="button" class="play-btn" data-tet-action="toss">Toss</button>
      <button type="button" class="play-btn active" data-tet-action="cov">Cov Σ'</button>
      <button type="button" class="play-btn" data-tet-action="cage">Cage</button>
      <button type="button" class="play-btn" data-tet-action="pause">Pause</button>
      <label class="ui-inline play-label">Strain<input type="range" min="0" max="1" step="0.05" value="0" data-tet-strain /></label>
      <label class="ui-inline play-label">Scale<input type="range" min="0.5" max="1.8" step="0.05" value="1" data-tet-scale /></label>
      <label class="ui-inline play-label">Cage Res<input type="range" min="3" max="${MAX_CAGE}" step="1" value="5" data-tet-res /></label>
    </div>
  `;

  const strainInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-strain]')!;
  const scaleInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-scale]')!;
  const resInput = hudContainer.querySelector<HTMLInputElement>('[data-tet-res]')!;
  const covBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="cov"]')!;
  const cageBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="cage"]')!;
  const pauseBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="pause"]')!;
  const fileGroup = hudContainer.querySelector<HTMLElement>('[data-tet-file]')!;
  const objectOnlyBtn = hudContainer.querySelector<HTMLButtonElement>('[data-tet-action="object-only"]')!;

  const setActive = (selector: string, attr: string, value: string) => {
    hudContainer.querySelectorAll<HTMLButtonElement>(selector).forEach((b) => {
      b.classList.toggle('active', b.getAttribute(attr) === value);
    });
  };

  const getStatusParts = (): string[] => {
    if (!active) return ['Squish', 'Initializing…'];
    const name = isOwnFile ? active.cloud.name : OBJECT_LABELS[currentObjectId];
    return [
      'Squish',
      name,
      `${(active.cloud.count / 1000).toFixed(1)}k splats`,
      `${active.cage.tetCount} tets`,
      TET_MATERIAL_PRESETS[currentPreset].label,
      `WebGPU ${world.precision}`
    ];
  };

  const refreshStatus = () => {
    if (!disposed) host.setStatus(getStatusParts().join(' · '));
  };

  const syncHud = () => {
    setActive('[data-tet-obj]', 'data-tet-obj', isOwnFile ? '' : currentObjectId);
    fileGroup.hidden = !isOwnFile;
    objectOnlyBtn.classList.toggle('active', scan?.objectOnly === true);
    setActive('[data-tet-mat]', 'data-tet-mat', currentPreset);
    covBtn.classList.toggle('active', Boolean(renderOptions.useCovDeform));
    cageBtn.classList.toggle('active', showCage);
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.classList.toggle('active', paused);
    strainInput.value = String(renderOptions.strainHeatmapMix ?? 0);
    scaleInput.value = String(renderOptions.splatScale ?? 1);
    resInput.value = String(cageResolution);
  };

  const disposeActiveObject = () => {
    if (!active) return;
    const old = active;
    active = null;

    old.grabController.dispose();
    scene.remove(old.grabController.gizmoGroup);

    old.cageWireBinding.dispose();
    scene.remove(old.cageWireMesh);
    old.cageWireMesh.geometry.dispose();
    (old.cageWireMesh.material as THREE.Material).dispose();

    scene.remove(old.splatRenderer.mesh);
    old.splatRenderer.dispose();

    world.removeBody(old.body);
  };

  const spawnCloud = (cloud: TetSplatCloud) => {
    disposeActiveObject();
    useScreenColors(scan !== null);

    const cage = buildTetCageForCloud(cloud, {
      mode: 'conforming',
      resolution: cageResolution,
      paddingFraction: 0.08,
      flatBottom: true
    });
    const binding = embedSplatsInTetCage(cloud, cage);

    const spec = TET_MATERIAL_PRESETS[currentPreset];
    const body = world.addSoftBody({
      positions: cage.positions,
      tetrahedra: cage.tetrahedra,
      material: spec.material,
      fixInvertedRestTets: true,
      selfContact: false,
      renderExport: true,
      label: cloud.name
    });

    world.step(1);

    const splatRenderer = new TetSplatDeformRenderer(renderer, device, cloud, cage, binding);
    scene.add(splatRenderer.mesh);

    const wireGeo = createGeometryFromTetMesh(cage.positions, cage.tetrahedra);
    const wireMat = new THREE.MeshBasicMaterial({
      color: paint(0x38bdf8, scan !== null),
      wireframe: true,
      transparent: true,
      opacity: 0.38,
      depthTest: true
    });
    const cageWireMesh = new THREE.Mesh(wireGeo, wireMat);
    cageWireMesh.visible = showCage;
    cageWireMesh.renderOrder = 20;
    scene.add(cageWireMesh);

    const cageWireBinding = createThreeBinding({
      renderer,
      world,
      body,
      mesh: cageWireMesh,
      syncNormals: false
    });

    const grabController = new SoftBodyGrabController(body, cage, scan !== null);
    scene.add(grabController.gizmoGroup);

    active = {
      cloud,
      cage,
      body,
      splatRenderer,
      grabController,
      cageWireMesh,
      cageWireBinding,
      restPositions: new Float32Array(cage.positions),
      binding,
      shadowPoints: new Float32Array(Math.min(1500, cloud.count) * 3)
    };

    accumulator = 0;
    syncHud();
    refreshStatus();
  };

  /** Build the soft body again from what is on show, after a change to the cage or the scan. */
  const respawn = () => {
    if (!scan) {
      spawnCloud(
        createProceduralTetSplat(currentObjectId as TetProceduralSplatId, {
          targetCount: 14_000,
          baseY: DROP_HEIGHT_BASE
        })
      );
      return;
    }
    let cloud = scan.raw;
    if (scan.objectOnly) cloud = lift(scan).cloud;
    if (scan.flipped) cloud = turnCloud(cloud, HALF_TURN);
    spawnCloud(
      normalizeTetSplatCloud(
        { ...cloud, name: scan.name },
        {
          targetExtent: 0.44,
          byBulk: true,
          baseY: DROP_HEIGHT_BASE,
          maxSplats: isMobile ? 65_536 : 262_144
        }
      )
    );
  };

  const spawnProcedural = (id: TetProceduralSplatId) => {
    if (scan) cageResolution = DRAWN_CAGE;
    currentObjectId = id;
    scan = null;
    isOwnFile = false;
    respawn();
  };

  const showScan = (next: OpenScan, ownFile: boolean) => {
    if (!scan) cageResolution = isMobile ? DRAWN_CAGE : SCAN_CAGE;
    scan = next;
    isOwnFile = ownFile;
    respawn();
  };

  /** `replaced` means something else was picked while this was loading. */
  const spawnObject = async (id: TetObjectId): Promise<'shown' | 'missing' | 'replaced'> => {
    const ticket = ++loading;
    const source = SCANS[id];
    if (!source) {
      spawnProcedural(id as TetProceduralSplatId);
      return 'shown';
    }
    host.setStatus(`Loading ${OBJECT_LABELS[id]}…`);
    const buffer = await getDemoFile(source.file);
    if (disposed || ticket !== loading) return 'replaced';
    if (!buffer) {
      host.setStatus(`${OBJECT_LABELS[id]} could not be loaded.`);
      return 'missing';
    }
    currentObjectId = id;
    currentPreset = source.material;
    showScan(
      {
        raw: parseSplatFile(buffer, source.file, { normalize: false, flipY: false }),
        name: OBJECT_LABELS[id],
        objectOnly: id !== 'teddy-bear',
        flipped: false
      },
      false
    );
    return 'shown';
  };

  const applyMaterial = (id: TetMaterialPresetId) => {
    currentPreset = id;
    if (active) {
      active.body.setMaterial(TET_MATERIAL_PRESETS[id].material);
      active.body.wake();
    }
    syncHud();
    refreshStatus();
  };

  const setPaused = (next: boolean): boolean => {
    paused = next;
    syncHud();
    return paused;
  };

  const dropObject = (extraHeight = 0.24) => {
    if (!active) return;
    const shifted = new Float32Array(active.restPositions);
    for (let i = 1; i < shifted.length; i += 3) {
      shifted[i] += extraHeight;
    }
    active.body.reset(shifted);
    active.grabController.notifyReset(shifted);
    setPaused(false);
  };

  const bounceObject = () => {
    if (!active) return;
    active.body.wake();
    active.body.applyImpulse([0, 6.5, 0]);
    setPaused(false);
  };

  const tossObject = () => {
    if (!active) return;
    const angle = Math.random() * Math.PI * 2;
    active.body.wake();
    active.body.applyImpulse([Math.cos(angle) * 4.2, 5.2, Math.sin(angle) * 4.2]);
    setPaused(false);
  };

  const loadSplatFile = async (file: File): Promise<void> => {
    if (disposed) return;
    host.setStatus(`Parsing ${file.name}…`);
    const ticket = ++loading;
    const buf = await file.arrayBuffer();
    if (disposed || ticket !== loading) return;
    const raw = parseSplatFile(buf, file.name, { normalize: false, flipY: false });
    // Lifting an object off its ground also turns it upright. Without ground, a .ply is usually upside down.
    const opened: OpenScan = { raw, name: file.name.replace(/\.(ply|splat)$/i, ''), objectOnly: true, flipped: false };
    opened.flipped = file.name.toLowerCase().endsWith('.ply') && !lift(opened).hadGround;
    showScan(opened, true);
  };

  /** Change how the open file is used. Does nothing for the built-in objects. */
  const setScan = (next: { objectOnly?: boolean; flipped?: boolean }): boolean => {
    if (!scan || !isOwnFile) return false;
    scan.objectOnly = next.objectOnly ?? scan.objectOnly;
    scan.flipped = next.flipped ?? scan.flipped;
    respawn();
    return true;
  };

  // Pointer grab & yank
  const pointerNdc = new THREE.Vector2();
  const setPointerNdc = (ev: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
  };

  const onPointerDown = (ev: PointerEvent) => {
    if (disposed || ev.button !== 0 || !active) return;
    setPointerNdc(ev);
    const hit = active.grabController.tryGrab(pointerNdc, camera);
    if (hit) {
      orbit.enabled = false;
      canvas.setPointerCapture(ev.pointerId);
    }
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (disposed || !active?.grabController.isGrabbing) return;
    setPointerNdc(ev);
    active.grabController.moveGrab(pointerNdc, camera);
  };

  const onPointerUp = (ev: PointerEvent) => {
    if (disposed || !active?.grabController.isGrabbing) return;
    active.grabController.release();
    orbit.enabled = true;
    if (canvas.hasPointerCapture(ev.pointerId)) {
      canvas.releasePointerCapture(ev.pointerId);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (disposed || ev.target instanceof HTMLInputElement) return;
    if (ev.code === 'Space') {
      ev.preventDefault();
      setPaused(!paused);
    } else if (ev.key === 'r' || ev.key === 'R') {
      dropObject(0.24);
    } else if (ev.key === 'c' || ev.key === 'C') {
      showCage = !showCage;
      if (active) active.cageWireMesh.visible = showCage;
      syncHud();
    }
  };

  const onHudClick = (ev: MouseEvent) => {
    if (disposed) return;
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;

    const obj = btn.dataset.tetObj as TetObjectId | undefined;
    if (obj) {
      void spawnObject(obj);
      return;
    }

    const mat = btn.dataset.tetMat as TetMaterialPresetId | undefined;
    if (mat) {
      applyMaterial(mat);
      return;
    }

    switch (btn.dataset.tetAction) {
      case 'drop':
        dropObject(0.24);
        break;
      case 'bounce':
        bounceObject();
        break;
      case 'toss':
        tossObject();
        break;
      case 'cov':
        renderOptions.useCovDeform = !renderOptions.useCovDeform;
        syncHud();
        break;
      case 'cage':
        showCage = !showCage;
        if (active) active.cageWireMesh.visible = showCage;
        syncHud();
        break;
      case 'pause':
        setPaused(!paused);
        break;
      case 'object-only':
        setScan({ objectOnly: !scan?.objectOnly });
        break;
      case 'flip':
        setScan({ flipped: !scan?.flipped });
        break;
    }
  };

  const onStrainInput = () => {
    renderOptions.strainHeatmapMix = Number(strainInput.value);
  };
  const onScaleInput = () => {
    renderOptions.splatScale = Number(scaleInput.value);
  };
  const onResChange = () => {
    cageResolution = Math.max(3, Math.min(MAX_CAGE, Math.round(Number(resInput.value))));
    respawn();
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('keydown', onKeyDown);
  hudContainer.addEventListener('click', onHudClick);
  strainInput.addEventListener('input', onStrainInput);
  scaleInput.addEventListener('input', onScaleInput);
  resInput.addEventListener('change', onResChange);

  // Start with the teddy bear, or the drawn bear when its file is not served.
  if ((await spawnObject('teddy-bear')) === 'missing') spawnProcedural('gummy-bear');

  return {
    modeId: 'tet',
    label: 'Squish',
    stepFrame(dt, viewportWidth, viewportHeight) {
      if (disposed || !active) return;

      let substeps = 0;
      if (!paused) {
        const clampedDt = Math.min(0.05, Math.max(0.001, dt));
        accumulator = Math.min(accumulator + clampedDt, MAX_SUBSTEPS * FIXED_DT);
        substeps = Math.min(MAX_SUBSTEPS, Math.floor(accumulator / FIXED_DT));
        accumulator -= substeps * FIXED_DT;
      }

      const encoder = device.createCommandEncoder({ label: 'play-tet-frame' });

      if (substeps > 0) {
        world.encodeStep(encoder, substeps, { exportRender: true });
      }

      if (showCage) {
        active.cageWireBinding.update(encoder);
      }

      active.splatRenderer.encodeUpdate(
        encoder,
        active.body.getPositionBufferView(),
        camera,
        viewportWidth,
        viewportHeight,
        renderOptions,
        runtime.gpuTimer
      );

      device.queue.submit([encoder.finish()]);
      active.grabController.syncFromGpu();
      sampleSplats(active.binding, active.cage, active.grabController.positions, active.shadowPoints);
      floorShadow.update(active.shadowPoints);
    },
    loadSplatFile,
    getStatusParts,
    getSceneSlug() {
      return `squish-${isOwnFile ? active?.cloud.name ?? 'custom' : currentObjectId}`;
    },
    getState() {
      return {
        objectId: isOwnFile ? 'custom' : currentObjectId,
        objectOnly: scan?.objectOnly ?? null,
        flipped: scan?.flipped ?? null,
        objectName: active?.cloud.name ?? currentObjectId,
        material: currentPreset,
        splatCount: active?.cloud.count ?? 0,
        tetCount: active?.cage.tetCount ?? 0,
        vertexCount: active?.cage.vertexCount ?? 0,
        cageResolution,
        showCage,
        paused,
        useCovDeform: Boolean(renderOptions.useCovDeform),
        strainHeatmapMix: renderOptions.strainHeatmapMix ?? 0,
        splatScale: renderOptions.splatScale ?? 1,
        precision: world.precision
      };
    },
    setPaused,
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([
        world.readTelemetry(),
        world.readDiagnostics()
      ]);
      return {
        bodies,
        diagnostics: {
          stepCount: diagnostics.stepCount,
          nanDetected: diagnostics.nanDetected,
          maxSpeed: diagnostics.maxSpeed
        }
      };
    },
    runCommand(name, args) {
      switch (name) {
        case 'setTetObject': {
          const obj = String(args?.object ?? 'teddy-bear') as TetObjectId;
          if (!(obj in OBJECT_LABELS)) {
            return { ok: false, error: `Unknown tet object "${obj}"` };
          }
          return spawnObject(obj).then((result) => ({
            ok: result === 'shown',
            objectId: obj,
            splatCount: active?.cloud.count ?? 0,
            tetCount: active?.cage.tetCount ?? 0
          }));
        }
        case 'setTetScan': {
          const ok = setScan({
            objectOnly: typeof args?.objectOnly === 'boolean' ? args.objectOnly : undefined,
            flipped: typeof args?.flipped === 'boolean' ? args.flipped : undefined
          });
          return ok
            ? { ok, objectOnly: scan?.objectOnly, flipped: scan?.flipped, splatCount: active?.cloud.count ?? 0 }
            : { ok, error: 'Open a .ply or .splat file in Squish first' };
        }
        case 'setTetMaterial': {
          const mat = String(args?.material ?? 'jelly') as TetMaterialPresetId;
          if (!(mat in TET_MATERIAL_PRESETS)) {
            return { ok: false, error: `Unknown tet material "${mat}"` };
          }
          applyMaterial(mat);
          return { ok: true, material: mat };
        }
        case 'setTetParams': {
          if (typeof args?.useCovDeform === 'boolean') {
            renderOptions.useCovDeform = args.useCovDeform;
          }
          if (typeof args?.showCage === 'boolean') {
            showCage = args.showCage;
            if (active) active.cageWireMesh.visible = showCage;
          }
          if (typeof args?.strainHeatmapMix === 'number') {
            renderOptions.strainHeatmapMix = Math.max(0, Math.min(1, args.strainHeatmapMix));
          }
          if (typeof args?.splatScale === 'number') {
            renderOptions.splatScale = Math.max(0.25, Math.min(2.5, args.splatScale));
          }
          if (typeof args?.cageResolution === 'number') {
            const nextRes = Math.max(3, Math.min(MAX_CAGE, Math.round(args.cageResolution)));
            if (nextRes !== cageResolution) {
              cageResolution = nextRes;
              respawn();
            }
          }
          syncHud();
          return {
            ok: true,
            useCovDeform: Boolean(renderOptions.useCovDeform),
            showCage,
            strainHeatmapMix: renderOptions.strainHeatmapMix ?? 0,
            splatScale: renderOptions.splatScale ?? 1,
            cageResolution
          };
        }
        case 'dropTet':
          dropObject(typeof args?.extraHeight === 'number' ? args.extraHeight : 0.24);
          return { ok: true };
        case 'bounceTet':
          bounceObject();
          return { ok: true };
        case 'tossTet':
          tossObject();
          return { ok: true };
        default:
          return { ok: false, error: `Unsupported tet command "${name}"` };
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      hudContainer.removeEventListener('click', onHudClick);
      strainInput.removeEventListener('input', onStrainInput);
      scaleInput.removeEventListener('input', onScaleInput);
      resInput.removeEventListener('change', onResChange);

      orbit.enabled = true;
      useScreenColors(false);
      disposeActiveObject();

      scene.remove(drawnStudio.group, scanStudio.group, floorShadow.mesh);
      drawnStudio.dispose();
      scanStudio.dispose();
      floorShadow.dispose();

      world.dispose();
      hudContainer.innerHTML = '';
    }
  };
}
