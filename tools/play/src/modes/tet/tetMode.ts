import * as THREE from 'three';
import { createWorld, type SoftBody, type World } from 'nedo-web-sim';
import {
  createGeometryFromTetMesh,
  createThreeBinding,
  type ThreeBinding
} from 'nedo-web-sim/three';
import { finite } from '@splat-tools/ui';
import { createCancelledController, type PlayModeController, type PlayModeHost } from '../../runtime/modeTypes';
import { loadSplat } from '../../splat/openSplat';
import type {
  SplatTetBinding,
  TetCageData,
  TetMaterialPresetId,
  TetProceduralSplatId,
  TetSplatCloud
} from './types';
import { TET_MATERIAL_PRESETS } from './presets';
import { buildTetCageForCloud } from './tetCage';
import { embedSplatsInTetCage } from './barycentricEmbed';
import { createProceduralTetSplat, normalizeTetSplatCloud } from './proceduralSplats';
import { FloorShadow, sampleSplats } from './floorShadow';
import { liftObject, type LiftedObject } from './liftObject';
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

/** What the examples feel like. */
const FEEL: Readonly<Record<string, TetMaterialPresetId>> = { bear: 'plush' };

/** Cage cells along the longest side. More cells bend in smaller places and cost more to simulate. */
const DRAWN_CAGE = 5;
const SCAN_CAGE = 11;
export const CAGE = { min: 3, max: 14 } as const;

const SCAN_BACKDROP = 0x0b0d13;

/** The shapes that are drawn on the spot. */
export const DRAWN = ['gummy-bear', 'jelly-torus', 'marbled-orb', 'layered-cube'] as const satisfies readonly TetProceduralSplatId[];

/** Makes the open splat, or a drawn shape, soft. */
export async function createSquishMode(host: PlayModeHost): Promise<PlayModeController> {
  const { runtime, splat } = host;
  const { scene, camera, orbit, renderer, device, canvas, weightsAsset } = runtime;
  if (!device) {
    throw new Error('Squish needs WebGPU, which this browser does not have.');
  }

  host.say(`Loading ${splat.name}…`);
  const isMobile = runtime.gpuProfile === 'mobile';
  // Loaded before anything is on screen, so leaving Squish meanwhile can't disturb the next mode.
  const loading = loadSplat(splat);
  loading.catch(() => {});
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
  const raw = await loading.catch((error) => {
    world.dispose();
    throw error;
  });
  let lifted: LiftedObject | null = null;
  // The bear has nothing around it.
  if (splat.id !== 'bear' && !host.isCancelled()) {
    host.say('Picking out the main object…');
    await new Promise((done) => setTimeout(done, 30));
    if (!host.isCancelled()) lifted = liftObject(raw);
  }
  if (host.isCancelled()) {
    world.dispose();
    return createCancelledController('squish');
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
  let feel: TetMaterialPresetId = FEEL[splat.id] ?? 'jelly';
  /** The drawn shape on show, or null for the open splat. */
  let drawn: TetProceduralSplatId | null = null;
  /** Keep the main object only, or everything in the file. */
  let objectOnly = lifted !== null;
  let cageResolution = isMobile ? DRAWN_CAGE : SCAN_CAGE;
  let paused = false;
  let showCage = false;
  let accumulator = 0;
  let disposed = false;

  const renderOptions: TetSplatRenderOptions = {
    splatScale: 1.0,
    useCovDeform: true,
    strainHeatmapMix: 0.0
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
    useScreenColors(drawn === null);

    const cage = buildTetCageForCloud(cloud, {
      mode: 'conforming',
      resolution: cageResolution,
      paddingFraction: 0.08,
      flatBottom: true
    });
    const binding = embedSplatsInTetCage(cloud, cage);

    const spec = TET_MATERIAL_PRESETS[feel];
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
      color: paint(0x38bdf8, drawn === null),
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

    const grabController = new SoftBodyGrabController(body, cage, drawn === null);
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
    host.changed();
  };

  /** Builds the soft body again from what is on show. */
  const respawn = () => {
    if (drawn) return spawnCloud(createProceduralTetSplat(drawn, { targetCount: 14_000, baseY: DROP_HEIGHT_BASE }));
    const cloud = objectOnly ? (lifted ??= liftObject(raw)).cloud : raw;
    spawnCloud(
      normalizeTetSplatCloud(
        { ...cloud, name: splat.name },
        { targetExtent: 0.44, byBulk: true, baseY: DROP_HEIGHT_BASE, maxSplats: isMobile ? 65_536 : 262_144 }
      )
    );
  };

  const setPaused = (next: boolean) => {
    paused = next;
    host.changed();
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

  const setCage = (on: boolean) => {
    showCage = on;
    if (active) active.cageWireMesh.visible = on;
    host.changed();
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
      setCage(!showCage);
    }
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('keydown', onKeyDown);

  respawn();

  return {
    modeId: 'squish',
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
    getState: () => ({
      shape: drawn ?? 'splat',
      objectOnly: drawn === null && objectOnly,
      material: feel,
      paused,
      cage: showCage,
      cageDetail: cageResolution,
      strain: renderOptions.strainHeatmapMix ?? 0,
      size: renderOptions.splatScale ?? 1,
      splatCount: active?.cloud.count ?? 0,
      tetCount: active?.cage.tetCount ?? 0,
      vertexCount: active?.cage.vertexCount ?? 0,
      precision: world.precision
    }),
    run(command, args) {
      switch (command) {
        case 'setShape': {
          const next = args.shape === 'splat' ? null : DRAWN.find((d) => d === args.shape);
          if (next === undefined) throw new Error('Unknown shape');
          if ((next === null) !== (drawn === null)) cageResolution = next || isMobile ? DRAWN_CAGE : SCAN_CAGE;
          drawn = next;
          return respawn();
        }
        case 'setObjectOnly':
          objectOnly = args.on === true;
          return drawn ? host.changed() : respawn();
        case 'setMaterial': {
          const id = String(args.material);
          if (!Object.hasOwn(TET_MATERIAL_PRESETS, id)) throw new Error('Unknown material');
          feel = id as TetMaterialPresetId;
          active?.body.setMaterial(TET_MATERIAL_PRESETS[feel].material);
          active?.body.wake();
          return host.changed();
        }
        case 'setLook':
          if (args.strain !== undefined) renderOptions.strainHeatmapMix = finite(args.strain, 'strain', 0, 1);
          if (args.size !== undefined) renderOptions.splatScale = finite(args.size, 'size', 0.25, 2.5);
          if (args.cage !== undefined) setCage(args.cage === true);
          if (args.cageDetail !== undefined) {
            const next = Math.round(finite(args.cageDetail, 'cage detail', CAGE.min, CAGE.max));
            if (next !== cageResolution) {
              cageResolution = next;
              return respawn();
            }
          }
          return host.changed();
        case 'drop':
          return dropObject(args.height === undefined ? undefined : finite(args.height, 'height', 0, 2));
        case 'bounce':
          return bounceObject();
        case 'toss':
          return tossObject();
        default:
          throw new Error(`Cannot ${command} here`);
      }
    },
    setPaused,
    reset() {
      respawn();
      setPaused(false);
    },
    // It lies in a studio, away from where it was scanned.
    look: () => null,
    async readTelemetry() {
      const [bodies, diagnostics] = await Promise.all([world.readTelemetry(), world.readDiagnostics()]);
      return { bodies, diagnostics };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);

      orbit.enabled = true;
      useScreenColors(false);
      disposeActiveObject();

      scene.remove(drawnStudio.group, scanStudio.group, floorShadow.mesh);
      drawnStudio.dispose();
      scanStudio.dispose();
      floorShadow.dispose();

      world.dispose();
    }
  };
}
